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
	onAskInSideChat?: (slug: string, trigger: PluginInlineDecoratorEvent) => void;
	canAskInSideChat?: () => boolean;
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

export class GlossaryTooltipController {
	private readonly deps: TooltipControllerDeps;
	private readonly now: () => number;
	private readonly isFinePointer: () => boolean;

	private portalEl: HTMLDivElement | null = null;
	private activeSlug: string | null = null;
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

	handleEnter(info: PluginInlineDecoratorEvent): void {
		if (this.disposed) return;
		const isKeyboardFocus = info.inputType === "keyboard";
		if (!isKeyboardFocus && (info.inputType === "touch" || !this.isFinePointer())) {
			return;
		}

		const entry = this.deps.getEntry(info.key);
		if (!entry || entry.muted) return;

		this.clearTimer("close");
		this.clearTimer("exit");

		// If already open on the exact same element & slug, keep it open
		if (this.isOpen && this.activeSlug === info.key && this.activeTrigger?.element === info.element) {
			return;
		}

		this.clearTimer("open");
		const warm = this.isOpen || this.now() - this.lastClosedAt <= TOOLTIP_WARM_WINDOW_MS;
		const delay = warm || isKeyboardFocus ? 0 : TOOLTIP_COLD_DELAY_MS;

		if (delay === 0) {
			this.show(entry, info, warm);
		} else {
			this.openTimer = setTimeout(() => {
				this.openTimer = null;
				if (this.disposed) return;
				const latest = this.deps.getEntry(info.key);
				if (!latest || latest.muted) return;
				this.show(latest, info, false);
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
			this.activeTrigger = null;
		}, TOOLTIP_EXIT_MS);
	}

	private show(
		entry: GlossaryIndexItem,
		trigger: PluginInlineDecoratorEvent,
		instant: boolean,
	): void {
		if (typeof document === "undefined" || !document.body) return;

		this.clearTimer("lookup");
		this.activeSlug = entry.slug;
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

			document.body.appendChild(el);
			this.portalEl = el;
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

		// Sustained hover >= 800ms -> silent lookup tracking (never remounts prose!)
		const targetSlug = entry.slug;
		this.lookupTimer = setTimeout(() => {
			this.lookupTimer = null;
			if (this.disposed || this.activeSlug !== targetSlug || !this.isOpen) return;
			this.deps.onSustainedHover(targetSlug);
		}, TOOLTIP_LOOKUP_DWELL_MS);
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
		title.textContent = entry.term;
		header.appendChild(title);

		const kindBadge = document.createElement("span");
		kindBadge.className = "cg-badge";
		kindBadge.textContent = entry.kind === "process" ? labels.process : labels.concept;
		header.appendChild(kindBadge);

		el.appendChild(header);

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

		if (this.deps.onAskInSideChat && this.deps.canAskInSideChat?.() !== false) {
			const askBtn = document.createElement("button");
			askBtn.type = "button";
			askBtn.className = "cg-btn cg-btn--xs";
			askBtn.setAttribute("data-action", "ask-side-chat");
			askBtn.textContent = labels.askAboutIt;
			askBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				this.closeImmediate();
				this.deps.onAskInSideChat?.(entry.slug, trigger);
			});
			actions.appendChild(askBtn);
		}

		const muteBtn = document.createElement("button");
		muteBtn.type = "button";
		muteBtn.className = "cg-btn cg-btn--xs";
		muteBtn.setAttribute("data-action", "mute");
		muteBtn.textContent = labels.mute;
		muteBtn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			this.closeImmediate();
			void this.deps.onMute(entry.slug);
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
