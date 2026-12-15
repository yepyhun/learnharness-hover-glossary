/**
 * Portaled Hover Tooltip Controller (z-index: 80, Emil motion discipline).
 *
 * - 180ms cold open delay; 0ms warm open within 400ms of prior close (data-instant="true").
 * - 120ms hover bridge allowing pointer movement onto the tooltip card.
 * - Sustained hover >= 800ms triggers silent recordLookup (timer always cleared on leave/dispose).
 * - Fine-pointer gated via matchMedia("(hover: hover) and (pointer: fine)") for pointer events;
 *   keyboard focusin still opens cleanly.
 * - Viewport clamped with 8px margin and trigger-aligned transform-origin.
 */
import type { PluginInlineDecoratorEvent } from "learnharness-plugin-api";
import {
	DEFAULT_GLOSSARY_LABELS,
	MOST_LOOKED_UP_THRESHOLD,
	formatGlossaryLabel,
	formatSensePillLabel,
	type GlossaryIndexItem,
	type GlossaryUiLabels,
} from "./types.ts";

export const TOOLTIP_COLD_DELAY_MS = 180;
export const TOOLTIP_WARM_WINDOW_MS = 400;
export const TOOLTIP_HOVER_BRIDGE_MS = 120;
export const TOOLTIP_EXIT_MS = 100;
export const TOOLTIP_LOOKUP_DWELL_MS = 800;
const VIEWPORT_MARGIN_PX = 8;
const TRIGGER_GAP_PX = 6;

export interface TooltipControllerDeps {
	getEntry(slug: string): GlossaryIndexItem | undefined;
	onMute(slug: string): void | Promise<void>;
	onOpenDetail?: (
		slug: string,
		candidateSlugs: string[],
		trigger: PluginInlineDecoratorEvent,
	) => void;
	onAskInSideChat?: (slug: string, trigger: PluginInlineDecoratorEvent) => void;
	canAskInSideChat?: () => boolean;
	onQuickAsk?: (
		slug: string,
		candidateSlugs: string[],
		trigger: PluginInlineDecoratorEvent,
	) => void;
	getLabels?: () => Readonly<GlossaryUiLabels>;
	onSustainedHover(slug: string): void;
	now?: () => number;
	isFinePointer?: () => boolean;
}

function defaultIsFinePointer(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return true;
	}
	try {
		return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
	} catch {
		return true;
	}
}

function resolvePortalHost(triggerEl: HTMLElement | null | undefined): HTMLElement | null {
	if (typeof document === "undefined") return null;
	if (triggerEl && typeof triggerEl.closest === "function") {
		const layerEl = triggerEl.closest("[data-interaction-layer]");
		const layerId = layerEl?.getAttribute?.("data-interaction-layer");
		if (layerEl && layerId) {
			const hosts = layerEl.querySelectorAll("[data-interaction-popup-host]");
			for (let i = 0; i < hosts.length; i++) {
				const candidate = hosts[i] as HTMLElement;
				if (candidate.getAttribute("data-interaction-popup-host") === layerId) {
					return candidate;
				}
			}
		}
	}
	return document.body ?? null;
}

export class GlossaryTooltipController {
	private readonly deps: TooltipControllerDeps;
	private readonly now: () => number;
	private readonly isFinePointer: () => boolean;

	private portalEl: HTMLDivElement | null = null;
	private activeSlug: string | null = null;
	private activeCandidateSlugs: string[] = [];
	private activeTrigger: PluginInlineDecoratorEvent | null = null;
	private pointerInsideTooltip = false;
	private docListenersAttached = false;
	private lastClosedAt = -Infinity;
	private disposed = false;

	private openTimer: ReturnType<typeof setTimeout> | null = null;
	private closeTimer: ReturnType<typeof setTimeout> | null = null;
	private exitTimer: ReturnType<typeof setTimeout> | null = null;
	private lookupTimer: ReturnType<typeof setTimeout> | null = null;

	private readonly handleDocPointerDown = (event: Event) => {
		if (!this.portalEl) return;
		const target = event.target as Node | null;
		if (target && this.portalEl.contains(target)) return;
		this.closeImmediate();
	};

	private readonly handleDocKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			this.closeImmediate();
		}
	};

	constructor(deps: TooltipControllerDeps) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
		this.isFinePointer = deps.isFinePointer ?? defaultIsFinePointer;
	}

	private attachDocListeners(): void {
		if (this.docListenersAttached || typeof document === "undefined") return;
		document.addEventListener("pointerdown", this.handleDocPointerDown, true);
		document.addEventListener("keydown", this.handleDocKeyDown, true);
		this.docListenersAttached = true;
	}

	private detachDocListeners(): void {
		if (!this.docListenersAttached || typeof document === "undefined") return;
		document.removeEventListener("pointerdown", this.handleDocPointerDown, true);
		document.removeEventListener("keydown", this.handleDocKeyDown, true);
		this.docListenersAttached = false;
	}

	get isOpen(): boolean {
		return this.portalEl !== null && this.portalEl.getAttribute("data-state") === "open";
	}

	get currentSlug(): string | null {
		return this.activeSlug;
	}

	private filterActiveCandidates(rawCandidates: readonly string[]): string[] {
		const out: string[] = [];
		const seen = new Set<string>();
		for (const slug of rawCandidates) {
			if (!slug || seen.has(slug)) continue;
			const entry = this.deps.getEntry(slug);
			if (entry && !entry.muted) {
				seen.add(slug);
				out.push(slug);
			}
		}
		return out;
	}

	handleEnter(info: PluginInlineDecoratorEvent, candidateSlugs?: readonly string[]): void {
		if (this.disposed) return;
		const isKeyboardFocus = info.inputType === "keyboard";
		if (!isKeyboardFocus && (info.inputType === "touch" || !this.isFinePointer())) {
			return;
		}

		const rawCandidates = candidateSlugs && candidateSlugs.length > 0 ? candidateSlugs : [info.key];
		const activeCandidates = this.filterActiveCandidates(rawCandidates);
		if (activeCandidates.length === 0) return;

		this.clearTimer("close");
		this.clearTimer("exit");

		// Same-element re-entry: preserve user's currently selected sense (never snap back to Sense 1)
		if (
			this.isOpen &&
			this.activeTrigger?.element === info.element &&
			this.activeSlug &&
			activeCandidates.includes(this.activeSlug)
		) {
			this.activeCandidateSlugs = activeCandidates;
			return;
		}

		const primarySlug = activeCandidates[0]!;
		const entry = this.deps.getEntry(primarySlug);
		if (!entry || entry.muted) return;

		this.clearTimer("open");
		const warm = this.isOpen || this.now() - this.lastClosedAt <= TOOLTIP_WARM_WINDOW_MS;
		const delay = warm || isKeyboardFocus ? 0 : TOOLTIP_COLD_DELAY_MS;

		if (delay === 0) {
			this.show(entry, info, warm, activeCandidates);
		} else {
			this.openTimer = setTimeout(() => {
				this.openTimer = null;
				if (this.disposed) return;
				const latestCandidates = this.filterActiveCandidates(rawCandidates);
				if (latestCandidates.length === 0) return;
				const latest = this.deps.getEntry(latestCandidates[0]!);
				if (!latest || latest.muted) return;
				this.show(latest, info, false, latestCandidates);
			}, delay);
		}
	}

	handleLeave(_info?: PluginInlineDecoratorEvent): void {
		if (this.disposed) return;
		this.clearTimer("open");
		this.clearTimer("lookup");
		if (!this.portalEl) return;

		this.clearTimer("close");
		this.closeTimer = setTimeout(() => {
			this.closeTimer = null;
			if (!this.pointerInsideTooltip) {
				this.startExit();
			}
		}, TOOLTIP_HOVER_BRIDGE_MS);
	}

	closeImmediate(): void {
		this.clearAllTimers();
		this.pointerInsideTooltip = false;
		if (this.portalEl) {
			this.lastClosedAt = this.now();
			this.portalEl.remove();
			this.portalEl = null;
		}
		this.detachDocListeners();
		this.activeSlug = null;
		this.activeCandidateSlugs = [];
		this.activeTrigger = null;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.closeImmediate();
		this.detachDocListeners();
	}

	private clearTimer(which: "open" | "close" | "exit" | "lookup"): void {
		if (which === "open" && this.openTimer !== null) {
			clearTimeout(this.openTimer);
			this.openTimer = null;
		} else if (which === "close" && this.closeTimer !== null) {
			clearTimeout(this.closeTimer);
			this.closeTimer = null;
		} else if (which === "exit" && this.exitTimer !== null) {
			clearTimeout(this.exitTimer);
			this.exitTimer = null;
		} else if (which === "lookup" && this.lookupTimer !== null) {
			clearTimeout(this.lookupTimer);
			this.lookupTimer = null;
		}
	}

	private clearAllTimers(): void {
		this.clearTimer("open");
		this.clearTimer("close");
		this.clearTimer("exit");
		this.clearTimer("lookup");
	}

	private startExit(): void {
		this.clearTimer("lookup");
		if (!this.portalEl) return;
		this.portalEl.removeAttribute("data-instant");
		this.portalEl.setAttribute("data-state", "closing");
		this.lastClosedAt = this.now();
		this.clearTimer("exit");
		this.exitTimer = setTimeout(() => {
			this.exitTimer = null;
			if (this.portalEl) {
				this.portalEl.remove();
				this.portalEl = null;
			}
			this.detachDocListeners();
			this.activeSlug = null;
			this.activeCandidateSlugs = [];
			this.activeTrigger = null;
		}, TOOLTIP_EXIT_MS);
	}

	private startLookupTimer(targetSlug: string): void {
		this.clearTimer("lookup");
		// Sustained hover >= 800ms -> silent lookup tracking (never remounts prose!)
		this.lookupTimer = setTimeout(() => {
			this.lookupTimer = null;
			if (this.disposed || this.activeSlug !== targetSlug || !this.isOpen) return;
			this.deps.onSustainedHover(targetSlug);
		}, TOOLTIP_LOOKUP_DWELL_MS);
	}

	private switchSenseInPlace(targetSlug: string): void {
		if (this.disposed || !this.portalEl || !this.activeTrigger) return;
		const targetEntry = this.deps.getEntry(targetSlug);
		if (!targetEntry || targetEntry.muted) return;

		const el = this.portalEl;
		const doc = el.ownerDocument ?? (typeof document !== "undefined" ? document : null);
		const hadFocusInside = Boolean(doc?.activeElement && el.contains(doc.activeElement));

		this.activeSlug = targetEntry.slug;
		el.setAttribute("data-slug", targetEntry.slug);
		this.startLookupTimer(targetEntry.slug);
		this.renderContent(el, targetEntry, this.activeTrigger);
		this.positionTooltip(el, this.activeTrigger.element);

		if (hadFocusInside) {
			const pills = el.querySelectorAll(".cg-sense-pill");
			for (let i = 0; i < pills.length; i++) {
				const btn = pills[i] as HTMLButtonElement;
				if (btn.getAttribute("data-slug") === targetEntry.slug) {
					btn.focus?.();
					break;
				}
			}
		}
	}

	private show(
		entry: GlossaryIndexItem,
		trigger: PluginInlineDecoratorEvent,
		instant: boolean,
		candidateSlugs: string[],
	): void {
		const portalHost = resolvePortalHost(trigger.element);
		if (typeof document === "undefined" || !portalHost) return;

		this.clearTimer("lookup");
		this.activeSlug = entry.slug;
		this.activeCandidateSlugs = [...candidateSlugs];
		this.activeTrigger = trigger;

		if (!this.portalEl) {
			const el = document.createElement("div");
			el.className = "cg-tooltip";
			el.setAttribute("role", "tooltip");
			el.style.zIndex = "80";

			el.addEventListener("pointerenter", () => {
				this.pointerInsideTooltip = true;
				this.clearTimer("close");
				this.clearTimer("exit");
			});
			el.addEventListener("mouseenter", () => {
				this.pointerInsideTooltip = true;
				this.clearTimer("close");
				this.clearTimer("exit");
			});
			el.addEventListener("pointerleave", () => {
				this.pointerInsideTooltip = false;
				this.handleLeave();
			});
			el.addEventListener("mouseleave", () => {
				this.pointerInsideTooltip = false;
				this.handleLeave();
			});

			portalHost.appendChild(el);
			this.portalEl = el;
		} else if (this.portalEl.parentElement !== portalHost) {
			portalHost.appendChild(this.portalEl);
		}
		this.attachDocListeners();

		const el = this.portalEl;
		el.setAttribute("data-slug", entry.slug);
		if (instant) {
			el.setAttribute("data-instant", "true");
		} else {
			el.removeAttribute("data-instant");
		}

		this.renderContent(el, entry, trigger);
		this.positionTooltip(el, trigger.element);
		el.setAttribute("data-state", "open");

		this.startLookupTimer(entry.slug);
	}

	private renderContent(
		el: HTMLDivElement,
		entry: GlossaryIndexItem,
		trigger: PluginInlineDecoratorEvent,
	): void {
		const labels = this.deps.getLabels?.() ?? DEFAULT_GLOSSARY_LABELS;
		el.textContent = "";

		const header = document.createElement("div");
		header.className = "cg-tooltip-header";

		const title = document.createElement("h4");
		title.className = "cg-tooltip-title";
		if (this.deps.onOpenDetail) {
			const titleBtn = document.createElement("button");
			titleBtn.type = "button";
			titleBtn.className = "cg-tooltip-title-btn";
			titleBtn.textContent = entry.term;
			titleBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				const slugToOpen = this.activeSlug ?? entry.slug;
				const candidates = [...this.activeCandidateSlugs];
				this.closeImmediate();
				this.deps.onOpenDetail?.(slugToOpen, candidates, trigger);
			});
			title.appendChild(titleBtn);
		} else {
			title.textContent = entry.term;
		}
		header.appendChild(title);

		const badges = document.createElement("div");
		badges.className = "cg-tooltip-badges";

		if (entry.senseLabel) {
			const senseBadge = document.createElement("span");
			senseBadge.className = "cg-badge cg-badge--sense";
			senseBadge.textContent = entry.senseLabel;
			badges.appendChild(senseBadge);
		}

		const kindBadge = document.createElement("span");
		kindBadge.className = "cg-badge";
		kindBadge.textContent = entry.kind === "process" ? labels.process : labels.concept;
		badges.appendChild(kindBadge);

		header.appendChild(badges);
		el.appendChild(header);

		// Multi-sense pill switcher when >= 2 active non-muted senses collide
		const candidateEntries: GlossaryIndexItem[] = [];
		for (const candSlug of this.activeCandidateSlugs) {
			const cand = this.deps.getEntry(candSlug);
			if (cand && !cand.muted) {
				candidateEntries.push(cand);
			}
		}
		if (candidateEntries.length > 1) {
			const sensesRow = document.createElement("div");
			sensesRow.className = "cg-tooltip-senses";
			sensesRow.setAttribute("data-testid", "tooltip-sense-switcher");
			sensesRow.setAttribute("role", "tablist");
			sensesRow.setAttribute("aria-label", labels.otherMeanings);

			const primaryTerm = candidateEntries[0]!.term;
			const maxVisible = 4;
			const visible = candidateEntries.slice(0, maxVisible);
			for (let idx = 0; idx < visible.length; idx++) {
				const cand = visible[idx]!;
				const isSelected = cand.slug === entry.slug;
				const pill = document.createElement("button");
				pill.type = "button";
				pill.className = isSelected ? "cg-sense-pill cg-sense-pill--active" : "cg-sense-pill";
				pill.setAttribute("role", "tab");
				pill.setAttribute("data-slug", cand.slug);
				pill.setAttribute("aria-selected", String(isSelected));
				pill.textContent = formatSensePillLabel(cand, primaryTerm, idx);
				pill.addEventListener("click", (ev) => {
					ev.stopPropagation();
					if (cand.slug !== this.activeSlug) {
						this.switchSenseInPlace(cand.slug);
					}
				});
				sensesRow.appendChild(pill);
			}

			if (candidateEntries.length > maxVisible) {
				const overflowCount = candidateEntries.length - maxVisible;
				const moreBtn = document.createElement("button");
				moreBtn.type = "button";
				moreBtn.className = "cg-sense-pill cg-sense-pill--more";
				moreBtn.setAttribute("data-action", "more-senses");
				moreBtn.textContent = `+${overflowCount}`;
				moreBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					const slugToOpen = this.activeSlug ?? entry.slug;
					const candidates = [...this.activeCandidateSlugs];
					this.closeImmediate();
					this.deps.onOpenDetail?.(slugToOpen, candidates, trigger);
				});
				sensesRow.appendChild(moreBtn);
			}

			el.appendChild(sensesRow);
		}

		const summary = document.createElement("p");
		summary.className = "cg-tooltip-summary";
		summary.textContent = entry.quickSummary;
		el.appendChild(summary);

		const footer = document.createElement("div");
		footer.className = "cg-tooltip-footer";

		if (entry.lookupCount >= MOST_LOOKED_UP_THRESHOLD) {
			const lookupBadge = document.createElement("span");
			lookupBadge.className = "cg-badge cg-badge--lookup";
			lookupBadge.textContent = formatGlossaryLabel(labels, "lookedUpCount", { count: entry.lookupCount });
			footer.appendChild(lookupBadge);
		} else {
			const spacer = document.createElement("span");
			footer.appendChild(spacer);
		}

		const actions = document.createElement("div");
		actions.className = "cg-tooltip-actions";

		const canSideChat = Boolean(this.deps.onAskInSideChat && this.deps.canAskInSideChat?.() !== false);
		if (canSideChat) {
			const askBtn = document.createElement("button");
			askBtn.type = "button";
			askBtn.className = "cg-btn cg-btn--xs";
			askBtn.setAttribute("data-action", "ask-side-chat");
			askBtn.textContent = labels.askAboutIt;
			askBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				const slugToAsk = this.activeSlug ?? entry.slug;
				this.closeImmediate();
				this.deps.onAskInSideChat?.(slugToAsk, trigger);
			});
			actions.appendChild(askBtn);
		} else if (this.deps.onQuickAsk) {
			const quickAskBtn = document.createElement("button");
			quickAskBtn.type = "button";
			quickAskBtn.className = "cg-btn cg-btn--xs";
			quickAskBtn.setAttribute("data-action", "quick-ask");
			quickAskBtn.textContent = labels.quickAsk;
			quickAskBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				const slugToAsk = this.activeSlug ?? entry.slug;
				const candidates = [...this.activeCandidateSlugs];
				this.closeImmediate();
				this.deps.onQuickAsk?.(slugToAsk, candidates, trigger);
			});
			actions.appendChild(quickAskBtn);
		}

		const muteBtn = document.createElement("button");
		muteBtn.type = "button";
		muteBtn.className = "cg-btn cg-btn--xs";
		muteBtn.setAttribute("data-action", "mute");
		muteBtn.textContent = labels.mute;
		muteBtn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			const slugToMute = this.activeSlug ?? entry.slug;
			this.closeImmediate();
			void this.deps.onMute(slugToMute);
		});
		actions.appendChild(muteBtn);

		footer.appendChild(actions);
		el.appendChild(footer);
	}

	private positionTooltip(el: HTMLDivElement, triggerEl: HTMLElement): void {
		const vw = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 1024;
		const vh = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 768;

		const triggerRect = typeof triggerEl.getBoundingClientRect === "function"
			? triggerEl.getBoundingClientRect()
			: { left: 16, top: 64, right: 96, bottom: 84, width: 80, height: 20 };

		const tipRect = typeof el.getBoundingClientRect === "function"
			? el.getBoundingClientRect()
			: { width: 320, height: 110, left: 0, top: 0, right: 320, bottom: 110 };

		const tipWidth = tipRect.width > 0 ? tipRect.width : Math.min(320, vw - VIEWPORT_MARGIN_PX * 2);
		const tipHeight = tipRect.height > 0 ? tipRect.height : 110;

		const spaceBelow = vh - triggerRect.bottom - VIEWPORT_MARGIN_PX;
		const spaceAbove = triggerRect.top - VIEWPORT_MARGIN_PX;
		const placeAbove = spaceBelow < tipHeight + TRIGGER_GAP_PX && spaceAbove >= spaceBelow;

		const rawTop = placeAbove
			? triggerRect.top - tipHeight - TRIGGER_GAP_PX
			: triggerRect.bottom + TRIGGER_GAP_PX;
		const clampedTop = Math.max(VIEWPORT_MARGIN_PX, Math.min(rawTop, vh - tipHeight - VIEWPORT_MARGIN_PX));

		const triggerCenterX = triggerRect.left + triggerRect.width / 2;
		const rawLeft = triggerCenterX - tipWidth / 2;
		const clampedLeft = Math.max(VIEWPORT_MARGIN_PX, Math.min(rawLeft, vw - tipWidth - VIEWPORT_MARGIN_PX));

		const originX = Math.max(12, Math.min(tipWidth - 12, triggerCenterX - clampedLeft));
		const originY = placeAbove ? "100%" : "0%";

		el.style.left = `${Math.round(clampedLeft)}px`;
		el.style.top = `${Math.round(clampedTop)}px`;
		el.style.transformOrigin = `${Math.round(originX)}px ${originY}`;
	}
}
