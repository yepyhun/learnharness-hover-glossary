/**
 * Hover Glossary frontend entrypoint (browser ES module bundle).
 *
 * - Registers spoiler-safe inline decorator (returns [] in teaching:prompt / practice:prompt).
 * - Registers SelectionToolbar "+ Glossary" action with validated SVG icon.
 * - Portals Emil-motion hover tooltip (z-index: 80) with >= 800ms silent lookup tracking.
 * - Opens Detail Surface drawer on click/Enter with context-aware "Ask in side-chat".
 * - Registers searchable, paginated Sidebar Overview view + sidebar launcher action.
 */
import type {
	PluginFrontendContext,
	PluginInlineDecoratorScope,
	PluginSurfaceProps,
	PluginWidgetHandle,
} from "learnharness-plugin-api";
import { isChatRoute, openDetailSurface } from "./detail-surface.ts";
import {
	FlashcardsGlossaryDecorator,
	extractCardContextFromElement,
	getStoredCourseTags,
} from "./flashcards-decorator.ts";
import {
	GlossaryMatcher,
	createGlossaryMatcher,
	type GlossaryMatchContext,
} from "./matcher.ts";
import { mountOverviewView } from "./overview-view.ts";
import { GlossaryTooltipController } from "./tooltip.ts";
import {
	DEFAULT_GLOSSARY_LABELS,
	GLOSSARY_UPDATED_TOPIC,
	LOOKUP_COOLDOWN_MS,
	foldText,
	mergeGlossaryLabels,
	type GlossaryEntry,
	type GlossaryIndexItem,
	type GlossaryIndexResponse,
	type GlossaryRecordLookupResult,
	type GlossaryUiLabels,
} from "./types.ts";

/** Strictly safe static SVG icon (passes host SVG hardening). */
export const GLOSSARY_ICON_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/><path d="M8 7h6"/><path d="M8 11h8"/></svg>';

export const GLOSSARY_DECORATOR_SCOPES: readonly PluginInlineDecoratorScope[] = [
	"teaching:settled",
	"practice:settled",
];

const SPOILER_PROMPT_SCOPES: ReadonlySet<string> = new Set([
	"teaching:prompt",
	"practice:prompt",
]);

const GENERIC_COURSE_TAGS_FOLDED: ReadonlySet<string> = new Set(["general", "knowledge graph"]);

export function extractChatIdFromPathname(pathname: string): string | undefined {
	const match = /^\/chat\/([^/?#]+)/.exec(pathname);
	const raw = match?.[1];
	if (!raw) return undefined;
	let decoded = raw;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		decoded = raw;
	}
	const id = decoded.trim();
	if (!id || id === "new") return undefined;
	return id;
}

export interface ActivateFrontendOptions {
	now?: () => number;
	isFinePointer?: () => boolean;
	searchDebounceMs?: number;
}

export async function activate(
	ctx: PluginFrontendContext,
	options: ActivateFrontendOptions = {},
): Promise<() => void> {
	if (ctx.signal.aborted) return () => undefined;
	const now = options.now ?? (() => Date.now());

	let entriesList: GlossaryIndexItem[] = [];
	const entriesBySlug = new Map<string, GlossaryIndexItem>();
	const courseTagsByChatId = new Map<string, string[]>();
	let currentLabels: GlossaryUiLabels = { ...DEFAULT_GLOSSARY_LABELS };
	let loadError: string | undefined;
	let matcher: GlossaryMatcher = createGlossaryMatcher([]);
	const viewListeners = new Set<() => void>();
	const localLookupCooldown = new Map<string, number>();
	let activeSurface: PluginWidgetHandle<PluginSurfaceProps> | null = null;
	let selectionActionHandle: (() => void) | null = null;
	let registeredSelectionLabel: string | null = null;
	let tooltip: GlossaryTooltipController | null = null;
	let flashcardsDecorator: FlashcardsGlossaryDecorator | null = null;
	const unregisters: Array<() => void> = [];
	let refreshSeq = 0;
	let appliedRefreshSeq = 0;
	let disposed = false;

	const dispose = () => {
		if (disposed) return;
		disposed = true;
		ctx.signal.removeEventListener("abort", dispose);
		flashcardsDecorator?.dispose();
		flashcardsDecorator = null;
		tooltip?.dispose();
		tooltip = null;
		activeSurface?.dispose();
		activeSurface = null;
		if (selectionActionHandle) {
			try {
				selectionActionHandle();
			} catch {
				// best-effort cleanup
			}
			selectionActionHandle = null;
			registeredSelectionLabel = null;
		}
		viewListeners.clear();
		for (let i = unregisters.length - 1; i >= 0; i--) {
			try {
				unregisters[i]!();
			} catch {
				// best-effort cleanup
			}
		}
		unregisters.length = 0;
	};

	const notifyViews = () => {
		for (const listener of [...viewListeners]) {
			try {
				listener();
			} catch {
				// isolate view listener failure
			}
		}
	};

	const getCurrentMatchContext = (): GlossaryMatchContext | undefined => {
		const chatId = extractChatIdFromPathname(ctx.app.pathname());
		if (!chatId) return undefined;
		const courseTags = courseTagsByChatId.get(chatId);
		return courseTags && courseTags.length > 0 ? { chatId, courseTags } : { chatId };
	};

	const applyIndex = (res: GlossaryIndexResponse) => {
		entriesList = Array.isArray(res.entries) ? res.entries : [];
		currentLabels = mergeGlossaryLabels(res.labels);
		loadError = res.loadError;
		entriesBySlug.clear();
		courseTagsByChatId.clear();
		const chatTagSets = new Map<string, Set<string>>();
		for (const item of entriesList) {
			entriesBySlug.set(item.slug, item);
			if (!item.chatIds || item.chatIds.length === 0) continue;
			for (const chatId of item.chatIds) {
				if (!chatId) continue;
				let tagSet = chatTagSets.get(chatId);
				if (!tagSet) {
					tagSet = new Set();
					chatTagSets.set(chatId, tagSet);
				}
				for (const tag of item.courseTags) {
					const trimmed = tag.trim();
					if (trimmed && !GENERIC_COURSE_TAGS_FOLDED.has(foldText(trimmed))) {
						tagSet.add(trimmed);
					}
				}
			}
		}
		for (const [chatId, tagSet] of chatTagSets) {
			if (tagSet.size > 0) {
				courseTagsByChatId.set(chatId, Array.from(tagSet));
			}
		}
		matcher = createGlossaryMatcher(entriesList);
		syncSelectionAction(currentLabels.addToGlossary);
		flashcardsDecorator?.updateIndex(entriesList);
		ctx.refreshInlineDecorators();
		notifyViews();
	};

	const refreshIndex = async () => {
		if (disposed || ctx.signal.aborted) return;
		const seq = ++refreshSeq;
		try {
			const res = await ctx.call<GlossaryIndexResponse>("glossary.index");
			if (disposed || ctx.signal.aborted) return;
			if (seq < appliedRefreshSeq) return;
			appliedRefreshSeq = seq;
			applyIndex(res);
		} catch {
			// Ignore transient load error during activation/resync
		}
	};

	/**
	 * Fire-and-forget SILENT lookup recording (W-R2-1):
	 * - Frontend 30-min cooldown avoids redundant RPC calls.
	 * - NEVER calls ctx.refreshInlineDecorators() so active hover tooltips stay mounted!
	 */
	const recordLookupSilent = (slug: string) => {
		if (disposed || ctx.signal.aborted || !slug) return;
		const nowMs = now();
		const until = localLookupCooldown.get(slug) ?? 0;
		if (nowMs < until) return;
		localLookupCooldown.set(slug, nowMs + LOOKUP_COOLDOWN_MS);

		void ctx
			.call<GlossaryRecordLookupResult>("glossary.recordLookup", { slug })
			.then((res) => {
				if (disposed || ctx.signal.aborted || !res?.recorded) return;
				const item = entriesBySlug.get(slug);
				if (item && typeof res.lookupCount === "number") {
					item.lookupCount = res.lookupCount;
					if (res.lastLookedUpAt) item.lastLookedUpAt = res.lastLookedUpAt;
					// Update overview listeners ONLY — NEVER call ctx.refreshInlineDecorators()!
					notifyViews();
				}
			})
			.catch(() => {
				// Silent fire-and-forget
			});
	};

	const openEntrySurface = (
		slug: string,
		trigger?: Parameters<NonNullable<Parameters<PluginFrontendContext["registerInlineDecorator"]>[0]["onActivate"]>>[0],
		candidateSlugs?: readonly string[],
		extra?: { focusQuickAsk?: boolean; cardContext?: string; activeCourseTag?: string },
	) => {
		const cardContext = extra?.cardContext ?? extractCardContextFromElement(trigger?.element);
		const activeCourseTag = extra?.activeCourseTag ?? getStoredCourseTags(trigger?.element)?.[0];
		activeSurface?.dispose();
		activeSurface = openDetailSurface(ctx, {
			slug,
			trigger,
			candidateSlugs,
			...(extra?.focusQuickAsk ? { focusQuickAsk: true } : {}),
			...(cardContext ? { cardContext } : {}),
			...(activeCourseTag ? { activeCourseTag } : {}),
			getIndexItem: (s) => entriesBySlug.get(s),
			labels: currentLabels,
			recordLookup: recordLookupSilent,
			onMutated: () => {
				void refreshIndex();
			},
		});
	};

	// 2. SelectionToolbar "+ Glossary" action (dynamically synced with labels.addToGlossary)
	const syncSelectionAction = (label: string) => {
		if (disposed || ctx.signal.aborted) return;
		if (selectionActionHandle && registeredSelectionLabel === label) return;
		if (selectionActionHandle) {
			try {
				selectionActionHandle();
			} catch {
				// best-effort unregister before re-registering with updated label
			}
			selectionActionHandle = null;
			registeredSelectionLabel = null;
		}
		selectionActionHandle = ctx.registerSelectionAction({
			id: "add-to-glossary",
			label,
			ariaLabel: "Add selected text to Hover Glossary",
			icon: GLOSSARY_ICON_SVG,
			when(selCtx) {
				const trimmed = selCtx?.text?.trim() ?? "";
				return trimmed.length >= 2 && trimmed.length <= 500;
			},
			async run(selCtx) {
				const trimmed = selCtx?.text?.trim() ?? "";
				if (!trimmed) return false;
				const chatId = selCtx.sessionId || extractChatIdFromPathname(ctx.app.pathname());
				const res = await ctx.call<{ entry: GlossaryEntry }>("glossary.captureSelection", {
					text: trimmed,
					...(chatId ? { chatId } : {}),
					...(selCtx.sourceMessageId ? { sourceMessageId: selCtx.sourceMessageId } : {}),
					excerpt: trimmed.slice(0, 400),
				});
				if (!disposed && !ctx.signal.aborted) {
					await refreshIndex();
					if (res?.entry?.slug) {
						openEntrySurface(res.entry.slug);
					}
				}
				return true;
			},
		});
		registeredSelectionLabel = label;
	};

	try {
		tooltip = new GlossaryTooltipController({
			getEntry: (slug) => entriesBySlug.get(slug),
			getLabels: () => currentLabels,
			onMute: async (slug) => {
				try {
					await ctx.call("glossary.mute", { slug, muted: true });
					await refreshIndex();
				} catch {
					// Avoid unhandled rejection on failed mute click
				}
			},
			onOpenDetail: (slug, candidateSlugs, trigger) => {
				openEntrySurface(slug, trigger, candidateSlugs);
			},
			onQuickAsk: (slug, candidateSlugs, trigger) => {
				openEntrySurface(slug, trigger, candidateSlugs, { focusQuickAsk: true });
			},
			canAskInSideChat: () => isChatRoute(ctx.app.pathname()),
			onAskInSideChat: (slug, trigger) => {
				if (!isChatRoute(ctx.app.pathname())) return;
				const entry = entriesBySlug.get(slug);
				const holder =
					trigger.element && typeof trigger.element.closest === "function"
						? trigger.element.closest("[data-source-message-id]")
						: null;
				const liveAttr = holder?.getAttribute?.("data-source-message-id")?.trim();
				const sourceMessageId =
					liveAttr || (trigger.sourceMessageId && trigger.sourceMessageId.trim()) || undefined;
				const termLabel = entry?.term || trigger.matchedText?.trim() || slug;
				const quote = trigger.matchedText?.trim() || termLabel;
				recordLookupSilent(slug);
				ctx.app.openSideChat({
					...(sourceMessageId ? { sourceMessageId } : {}),
					quote,
					anchor: null,
				});
			},
			onSustainedHover: (slug) => {
				recordLookupSilent(slug);
			},
			now,
			isFinePointer: options.isFinePointer,
		});

		// 1. Spoiler-safe inline decorator (Q2A + Q5B)
		unregisters.push(
			ctx.registerInlineDecorator({
				id: "glossary-terms",
				scopes: GLOSSARY_DECORATOR_SCOPES,
				match(text, { scope }) {
					if (SPOILER_PROMPT_SCOPES.has(scope)) return [];
					return matcher.matchText(text, getCurrentMatchContext());
				},
				onEnter(info) {
					const candidateSlugs = matcher.resolveCandidatesForSpan(
						info.matchedText,
						info.key,
						getCurrentMatchContext(),
					);
					tooltip?.handleEnter(info, candidateSlugs);
				},
				onLeave(info) {
					tooltip?.handleLeave(info);
				},
				onActivate(info) {
					tooltip?.closeImmediate();
					const candidateSlugs = matcher.resolveCandidatesForSpan(
						info.matchedText,
						info.key,
						getCurrentMatchContext(),
					);
					openEntrySurface(candidateSlugs[0] ?? info.key, info, candidateSlugs);
				},
			}),
		);

		// 1b. Spoiler-safe Flashcards `.fc-answer` DOM decorator
		flashcardsDecorator = new FlashcardsGlossaryDecorator({
			getMatcher: () => matcher,
			onEnter(info, matchContext) {
				const candidateSlugs = matcher.resolveCandidatesForSpan(
					info.matchedText,
					info.key,
					matchContext,
				);
				tooltip?.handleEnter(info, candidateSlugs);
			},
			onLeave(info) {
				tooltip?.handleLeave(info);
			},
			onActivate(info, matchContext) {
				tooltip?.closeImmediate();
				const candidateSlugs = matcher.resolveCandidatesForSpan(
					info.matchedText,
					info.key,
					matchContext,
				);
				openEntrySurface(candidateSlugs[0] ?? info.key, info, candidateSlugs, {
					cardContext: extractCardContextFromElement(info.element),
					activeCourseTag: matchContext?.courseTags?.[0],
				});
			},
			now,
		});

		syncSelectionAction(currentLabels.addToGlossary);

		// 3. Sidebar Overview View + Sidebar Launcher Action
		unregisters.push(
			ctx.registerView({
				id: "overview",
				name: "Hover Glossary",
				mount: (container, mountSignal) =>
					mountOverviewView(
						{
							ctx,
							getSnapshot: () => ({ entries: entriesList, loadError }),
							getLabels: () => currentLabels,
							subscribe: (listener) => {
								viewListeners.add(listener);
								return () => viewListeners.delete(listener);
							},
							recordLookup: recordLookupSilent,
							refreshIndex,
							searchDebounceMs: options.searchDebounceMs,
						},
						container,
						mountSignal,
					),
			}),
		);

		unregisters.push(
			ctx.registerAction({
				id: "open-glossary",
				name: "Hover Glossary",
				icon: GLOSSARY_ICON_SVG,
				run: () => {
					ctx.app.openView("overview");
				},
			}),
		);

		unregisters.push(
			ctx.placeAction({
				id: "concept-glossary-sidebar",
				actionId: "open-glossary",
				location: "sidebar",
			}),
		);

		// 4. Live backend notifications + reconnect resync
		unregisters.push(
			ctx.onNotification((event) => {
				if (event.topic === GLOSSARY_UPDATED_TOPIC) {
					void refreshIndex();
				}
			}),
		);
		unregisters.push(
			ctx.onResync(() => {
				void refreshIndex();
			}),
		);

		// Initial index load
		await refreshIndex();
		if (ctx.signal.aborted) {
			dispose();
			return dispose;
		}

		ctx.cleanup(dispose);
		ctx.signal.addEventListener("abort", dispose, { once: true });
		return dispose;
	} catch (err) {
		dispose();
		throw err;
	}
}
