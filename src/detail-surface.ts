/**
 * Hover Glossary Detail & Edit Drawer rendered inside ctx.ui.openSurface(...).
 *
 * - Context guard (W5): shows "Ask in side-chat" ONLY on /chat/* routes; on non-chat routes
 *   (e.g. /plugins/concept-glossary/overview) hides it and offers ctx.app.openSession(chatId).
 * - On "Ask in side-chat": reads live element.closest("[data-source-message-id]") FIRST,
 *   calls surfaceHandle.dispose() FIRST (clears host inert), THEN calls ctx.app.openSideChat(...).
 */
import type {
	PluginFrontendContext,
	PluginInlineDecoratorEvent,
	PluginSurfaceProps,
	PluginWidgetHandle,
} from "learnharness-plugin-api";
import {
	QUICK_ASK_MAX_CARD_CONTEXT_LEN,
	QUICK_ASK_MAX_COURSE_TAG_LEN,
	QUICK_ASK_MAX_HISTORY_TURNS,
	QUICK_ASK_MAX_QUESTION_LEN,
	QUICK_ASK_MAX_TURN_LEN,
	type QuickAskResponse,
	type QuickAskTurn,
} from "./quick-ask.ts";
import {
	DEFAULT_GLOSSARY_LABELS,
	MAX_QUICK_SUMMARY_LEN,
	MAX_SENSE_LABEL_LEN,
	MAX_TERM_LEN,
	MOST_LOOKED_UP_THRESHOLD,
	entryEditFingerprint,
	formatGlossaryLabel,
	formatSensePillLabel,
	type GlossaryEntry,
	type GlossaryIndexItem,
	type GlossaryKind,
	type GlossaryUiLabels,
	type GlossaryUpsertInput,
} from "./types.ts";

const BACKDROP_DISMISS_EXCLUDE_SELECTOR =
	'[data-interaction-popup-host], [role="dialog"], [role="menu"], [data-radix-popper-content-wrapper], button[aria-label="Close"]';

function isExcludedBackdropTarget(target: EventTarget | null, rootEl: HTMLElement | null): boolean {
	if (!target || typeof target !== "object") return true;
	const node = target as Node;
	if (rootEl && typeof rootEl.contains === "function" && rootEl.contains(node)) {
		return true;
	}
	const el =
		(node as HTMLElement).nodeType === 1
			? (node as HTMLElement)
			: ((node as Node).parentElement ?? null);
	if (el && typeof el.closest === "function" && el.closest(BACKDROP_DISMISS_EXCLUDE_SELECTOR)) {
		return true;
	}
	return false;
}

function isScrollElScrollbarHit(scrollEl: HTMLElement | null, ev: PointerEvent): boolean {
	if (!scrollEl || ev.target !== scrollEl || typeof scrollEl.getBoundingClientRect !== "function") {
		return false;
	}
	const rect = scrollEl.getBoundingClientRect();
	return (
		rect.width > 0 &&
		(ev.clientX >= rect.left + scrollEl.clientWidth || ev.clientY >= rect.top + scrollEl.clientHeight)
	);
}

export function isChatRoute(pathname: string): boolean {
	return /^\/chat\/[^/]+/.test(pathname);
}

export interface DetailSurfaceOptions {
	slug?: string;
	candidateSlugs?: readonly string[];
	getIndexItem?: (slug: string) => GlossaryIndexItem | undefined;
	createNew?: boolean;
	initialEdit?: boolean;
	focusQuickAsk?: boolean;
	cardContext?: string;
	activeCourseTag?: string;
	trigger?: PluginInlineDecoratorEvent;
	signal?: AbortSignal;
	labels?: Readonly<GlossaryUiLabels>;
	recordLookup(slug: string): void;
	onMutated?: () => void;
}

interface QuickAskMessageItem {
	id: number;
	role: "user" | "assistant";
	text: string;
	modelLabel?: string;
	appended?: boolean;
	appending?: boolean;
	appendError?: string;
}

function resolveActiveCourseTag(
	entry: GlossaryEntry,
	preferredCourseTag?: string,
): string {
	const preferred = preferredCourseTag?.trim();
	if (preferred) return preferred.slice(0, QUICK_ASK_MAX_COURSE_TAG_LEN);
	const firstDetailTag = entry.detailsByCourse[0]?.courseTag?.trim();
	if (firstDetailTag) return firstDetailTag.slice(0, QUICK_ASK_MAX_COURSE_TAG_LEN);
	const firstSourceTag = entry.sources.find((s) => s.courseTag?.trim())?.courseTag?.trim();
	if (firstSourceTag) return firstSourceTag.slice(0, QUICK_ASK_MAX_COURSE_TAG_LEN);
	return "General";
}

function readLiveSourceMessageId(
	trigger: PluginInlineDecoratorEvent | undefined,
	entry: GlossaryEntry,
): string | undefined {
	const el = trigger?.element;
	if (el && typeof el.closest === "function") {
		const holder = el.closest("[data-source-message-id]");
		const liveId = holder?.getAttribute?.("data-source-message-id");
		if (typeof liveId === "string" && liveId.trim()) {
			return liveId.trim();
		}
	}
	if (trigger?.sourceMessageId && trigger.sourceMessageId.trim()) {
		return trigger.sourceMessageId.trim();
	}
	return entry.sources.find((s) => s.messageId)?.messageId;
}

export function openDetailSurface(
	ctx: PluginFrontendContext,
	options: DetailSurfaceOptions,
): PluginWidgetHandle<PluginSurfaceProps> {
	if (options.slug && !options.createNew) {
		// Fire-and-forget silent lookup tracking on drawer open
		options.recordLookup(options.slug);
	}

	const labels = options.labels ?? DEFAULT_GLOSSARY_LABELS;
	const normalizedCandidates: string[] = [];
	if (options.candidateSlugs) {
		for (const s of options.candidateSlugs) {
			if (s && !normalizedCandidates.includes(s)) {
				normalizedCandidates.push(s);
			}
		}
	}
	if (options.slug && normalizedCandidates.length > 0 && !normalizedCandidates.includes(options.slug)) {
		normalizedCandidates.unshift(options.slug);
	}

	let handleRef: PluginWidgetHandle<PluginSurfaceProps> | null = null;
	let currentEntry: GlossaryEntry | null = null;
	let currentRootEl: HTMLElement | null = null;
	let editing = options.createNew === true || options.initialEdit === true;
	let confirmDelete = false;
	let loading = !options.createNew;
	let errorMessage = "";
	let loadSeq = 0;
	let quickAskOpen = options.focusQuickAsk === true;
	let shouldFocusQuickAskInput = options.focusQuickAsk === true;
	let quickAskMessages: QuickAskMessageItem[] = [];
	let quickAskDraft = "";
	let quickAskPending = false;
	let quickAskError = "";
	let quickAskSeq = 0;
	let quickAskMsgId = 0;
	let activeMountHandles: Array<{ dispose(): void }> = [];

	const disposeChildren = () => {
		for (const h of activeMountHandles) {
			try {
				h.dispose();
			} catch {
				// ignore child disposal errors
			}
		}
		activeMountHandles = [];
	};

	const loadSense = (
		slug: string,
		container: HTMLElement,
		signal: AbortSignal,
		opts?: { resetEditing?: boolean; recordLookup?: boolean },
	) => {
		const seq = ++loadSeq;
		if (opts?.recordLookup) {
			options.recordLookup(slug);
		}
		void ctx
			.call<{ entry: GlossaryEntry | null }>("glossary.get", { slug })
			.then((res) => {
				if (seq !== loadSeq || signal.aborted) return;
				currentEntry = res.entry;
				loading = false;
				if (opts?.resetEditing) {
					editing = false;
					confirmDelete = false;
					errorMessage = "";
					quickAskMessages = [];
					quickAskDraft = "";
					quickAskPending = false;
					quickAskError = "";
					quickAskSeq++;
				}
				if (currentEntry) {
					handleRef?.update({ title: currentEntry.term });
				}
				render(container, signal);
			})
			.catch((err) => {
				if (seq !== loadSeq || signal.aborted) return;
				loading = false;
				errorMessage = (err as Error).message;
				render(container, signal);
			});
	};

	const render = (container: HTMLElement, signal: AbortSignal) => {
		if (signal.aborted) return;
		disposeChildren();
		container.textContent = "";

		const root = document.createElement("div");
		root.className = "cg-surface";
		currentRootEl = root;
		container.appendChild(root);

		if (loading) {
			const loadingEl = document.createElement("p");
			loadingEl.className = "cg-surface-summary";
			loadingEl.textContent = "Loading concept details...";
			root.appendChild(loadingEl);
			return;
		}

		if (editing) {
			renderEditForm(root, currentEntry, ctx, signal, {
				isNew: !currentEntry,
				labels,
				onCancel: () => {
					if (!currentEntry) {
						handleRef?.dispose();
					} else {
						editing = false;
						errorMessage = "";
						render(container, signal);
					}
				},
				onSaved: (saved) => {
					currentEntry = saved;
					editing = false;
					confirmDelete = false;
					errorMessage = "";
					options.onMutated?.();
					handleRef?.update({ title: saved.term });
					render(container, signal);
				},
				onReloaded: (latest) => {
					if (signal.aborted) return;
					if (!latest) {
						editing = false;
						currentEntry = null;
						confirmDelete = false;
						errorMessage = "This glossary entry was deleted.";
						render(container, signal);
						return;
					}
					currentEntry = latest;
					editing = true;
					confirmDelete = false;
					errorMessage = "";
					handleRef?.update({ title: latest.term });
					render(container, signal);
				},
			});
			return;
		}

		if (!currentEntry) {
			const missing = document.createElement("p");
			missing.className = "cg-surface-summary";
			missing.textContent = errorMessage || "This glossary entry is no longer available.";
			root.appendChild(missing);
			return;
		}

		const entry = currentEntry;
		const onChatPage = isChatRoute(ctx.app.pathname());

		// Header
		const header = document.createElement("div");
		header.className = "cg-surface-header";

		const titleWrap = document.createElement("div");
		titleWrap.className = "cg-surface-title-wrap";

		const titleEl = document.createElement("h2");
		titleEl.className = "cg-surface-title";
		titleEl.textContent = entry.term;
		titleWrap.appendChild(titleEl);

		const badges = document.createElement("div");
		badges.className = "cg-surface-badges";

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

		if (entry.lookupCount >= MOST_LOOKED_UP_THRESHOLD) {
			const lookupBadge = document.createElement("span");
			lookupBadge.className = "cg-badge cg-badge--lookup";
			lookupBadge.setAttribute("data-testid", "lookup-badge");
			lookupBadge.textContent = formatGlossaryLabel(labels, "lookedUpCount", { count: entry.lookupCount });
			badges.appendChild(lookupBadge);
		}

		if (entry.muted) {
			const mutedBadge = document.createElement("span");
			mutedBadge.className = "cg-badge cg-badge--muted";
			mutedBadge.textContent = labels.muted;
			badges.appendChild(mutedBadge);
		}

		titleWrap.appendChild(badges);
		header.appendChild(titleWrap);
		root.appendChild(header);

		// Multi-sense switcher when >= 2 candidate senses exist
		if (normalizedCandidates.length >= 2) {
			const sensesRow = document.createElement("div");
			sensesRow.className = "cg-surface-senses";
			sensesRow.setAttribute("data-testid", "surface-sense-switcher");
			sensesRow.setAttribute("role", "tablist");
			sensesRow.setAttribute("aria-label", labels.otherMeanings);

			const primaryIdxItem = options.getIndexItem?.(normalizedCandidates[0]!);
			const primaryTerm = primaryIdxItem?.term ?? entry.term;
			for (let idx = 0; idx < normalizedCandidates.length; idx++) {
				const candSlug = normalizedCandidates[idx]!;
				const isSelected = candSlug === entry.slug;
				const idxItem = options.getIndexItem?.(candSlug);
				const pillLabel = idxItem
					? formatSensePillLabel(idxItem, primaryTerm, idx)
					: candSlug === entry.slug
						? formatSensePillLabel(
								{
									term: entry.term,
									senseLabel: entry.senseLabel,
									courseTags: entry.detailsByCourse.map((d) => d.courseTag),
								},
								primaryTerm,
								idx,
							)
						: `#${idx + 1}`;
				const pill = document.createElement("button");
				pill.type = "button";
				pill.className = isSelected ? "cg-sense-pill cg-sense-pill--active" : "cg-sense-pill";
				pill.setAttribute("role", "tab");
				pill.setAttribute("data-slug", candSlug);
				pill.setAttribute("aria-selected", String(isSelected));
				pill.textContent = pillLabel;
				pill.addEventListener("click", () => {
					if (candSlug !== currentEntry?.slug) {
						loadSense(candSlug, container, signal, { resetEditing: true, recordLookup: true });
					}
				});
				sensesRow.appendChild(pill);
			}
			root.appendChild(sensesRow);
		}

		// Action bar
		const actionBar = document.createElement("div");
		actionBar.className = "cg-surface-actions";

		if (onChatPage) {
			const askBtn = document.createElement("button");
			askBtn.type = "button";
			askBtn.className = "cg-btn cg-btn--primary";
			askBtn.setAttribute("data-action", "ask-side-chat");
			askBtn.textContent = labels.askInSideChat;
			askBtn.addEventListener("click", () => {
				// 1. Read live sourceMessageId BEFORE disposing surface
				const liveSourceMessageId = readLiveSourceMessageId(options.trigger, entry);
				const quote = options.trigger?.matchedText?.trim() || entry.term;
				// 2. Dispose surface FIRST so host clears inert before side-thread focuses
				handleRef?.dispose();
				// 3. Open side-chat with quote only (empty composer, never pre-fills draft)
				ctx.app.openSideChat({
					...(liveSourceMessageId ? { sourceMessageId: liveSourceMessageId } : {}),
					quote,
					anchor: null,
				});
			});
			actionBar.appendChild(askBtn);
		} else {
			const quickAskBtn = document.createElement("button");
			quickAskBtn.type = "button";
			quickAskBtn.className = "cg-btn cg-btn--primary";
			quickAskBtn.setAttribute("data-action", "quick-ask");
			quickAskBtn.setAttribute("aria-expanded", String(quickAskOpen));
			quickAskBtn.textContent = labels.quickAsk;
			quickAskBtn.addEventListener("click", () => {
				quickAskOpen = !quickAskOpen;
				if (quickAskOpen) {
					shouldFocusQuickAskInput = true;
				}
				render(container, signal);
			});
			actionBar.appendChild(quickAskBtn);

			if (entry.sources[0]?.chatId) {
				const firstChatId = entry.sources[0].chatId;
				const openSessionBtn = document.createElement("button");
				openSessionBtn.type = "button";
				openSessionBtn.className = "cg-btn";
				openSessionBtn.setAttribute("data-action", "open-source-session");
				openSessionBtn.textContent = labels.openSourceChat;
				openSessionBtn.addEventListener("click", () => {
					handleRef?.dispose();
					ctx.app.openSession(firstChatId);
				});
				actionBar.appendChild(openSessionBtn);
			}
		}

		const muteBtn = document.createElement("button");
		muteBtn.type = "button";
		muteBtn.className = "cg-btn";
		muteBtn.setAttribute("data-action", "toggle-mute");
		muteBtn.textContent = entry.muted ? labels.unmute : labels.alreadyKnow;
		muteBtn.addEventListener("click", async () => {
			try {
				const res = await ctx.call<{ entry: GlossaryEntry }>("glossary.mute", {
					slug: entry.slug,
					muted: !entry.muted,
				});
				if (signal.aborted) return;
				currentEntry = res.entry;
				options.onMutated?.();
				render(container, signal);
			} catch (err) {
				errorMessage = (err as Error).message;
				render(container, signal);
			}
		});
		actionBar.appendChild(muteBtn);

		const editBtn = document.createElement("button");
		editBtn.type = "button";
		editBtn.className = "cg-btn";
		editBtn.setAttribute("data-action", "edit");
		editBtn.textContent = labels.edit;
		editBtn.addEventListener("click", () => {
			editing = true;
			confirmDelete = false;
			render(container, signal);
		});
		actionBar.appendChild(editBtn);

		if (!confirmDelete) {
			const deleteBtn = document.createElement("button");
			deleteBtn.type = "button";
			deleteBtn.className = "cg-btn cg-btn--danger";
			deleteBtn.setAttribute("data-action", "delete");
			deleteBtn.textContent = labels.delete;
			deleteBtn.addEventListener("click", () => {
				confirmDelete = true;
				render(container, signal);
			});
			actionBar.appendChild(deleteBtn);
		} else {
			const confirmBtn = document.createElement("button");
			confirmBtn.type = "button";
			confirmBtn.className = "cg-btn cg-btn--danger";
			confirmBtn.setAttribute("data-action", "confirm-delete");
			confirmBtn.textContent = labels.confirmDelete;
			confirmBtn.addEventListener("click", async () => {
				try {
					await ctx.call("glossary.delete", { slug: entry.slug });
					options.onMutated?.();
					handleRef?.dispose();
				} catch (err) {
					errorMessage = (err as Error).message;
					confirmDelete = false;
					render(container, signal);
				}
			});
			actionBar.appendChild(confirmBtn);

			const cancelDelBtn = document.createElement("button");
			cancelDelBtn.type = "button";
			cancelDelBtn.className = "cg-btn cg-btn--ghost";
			cancelDelBtn.textContent = labels.cancel;
			cancelDelBtn.addEventListener("click", () => {
				confirmDelete = false;
				render(container, signal);
			});
			actionBar.appendChild(cancelDelBtn);
		}

		root.appendChild(actionBar);

		if (errorMessage) {
			const errEl = document.createElement("p");
			errEl.className = "cg-form-error";
			errEl.textContent = errorMessage;
			root.appendChild(errEl);
		}

		// Inline Quick Ask panel (non-chat routes only, e.g. Flashcards / Overview)
		if (!onChatPage && quickAskOpen) {
			const qaSec = document.createElement("section");
			qaSec.className = "cg-surface-section cg-quick-ask";
			qaSec.setAttribute("data-section", "quick-ask");

			const qaHeading = document.createElement("h3");
			qaHeading.className = "cg-surface-section-title";
			qaHeading.textContent = labels.quickAsk;
			qaSec.appendChild(qaHeading);

			if (quickAskMessages.length > 0 || quickAskPending) {
				const messagesEl = document.createElement("div");
				messagesEl.className = "cg-qa-messages";
				messagesEl.setAttribute("data-testid", "quick-ask-messages");

				for (const msg of quickAskMessages) {
					const msgEl = document.createElement("div");
					msgEl.className =
						msg.role === "user" ? "cg-qa-msg cg-qa-msg--user" : "cg-qa-msg cg-qa-msg--assistant";
					msgEl.setAttribute("data-role", msg.role);

					const bodyEl = document.createElement("div");
					bodyEl.className = "cg-qa-msg-body";
					if (msg.role === "assistant" && typeof ctx.ui?.mountMarkdown === "function") {
						const mdHandle = ctx.ui.mountMarkdown(bodyEl, { text: msg.text }, { signal });
						activeMountHandles.push(mdHandle);
					} else {
						bodyEl.textContent = msg.text;
					}
					msgEl.appendChild(bodyEl);

					if (msg.role === "assistant") {
						const footerEl = document.createElement("div");
						footerEl.className = "cg-qa-msg-footer";

						if (msg.modelLabel) {
							const modelEl = document.createElement("span");
							modelEl.className = "cg-qa-model";
							modelEl.textContent = msg.modelLabel;
							footerEl.appendChild(modelEl);
						}

						const appendBtn = document.createElement("button");
						appendBtn.type = "button";
						appendBtn.className = "cg-btn cg-btn--xs";
						appendBtn.setAttribute("data-action", "append-quick-ask-note");
						appendBtn.textContent = msg.appended ? labels.quickAskAppended : labels.quickAskAppendNote;
						appendBtn.disabled = Boolean(msg.appended || msg.appending);
						appendBtn.addEventListener("click", async () => {
							if (signal.aborted || msg.appended || msg.appending || !currentEntry) return;
							const liveEntry = currentEntry;
							const targetCourseTag = resolveActiveCourseTag(liveEntry, options.activeCourseTag);
							msg.appending = true;
							msg.appendError = undefined;
							render(container, signal);
							try {
								const payload: GlossaryUpsertInput = {
									slug: liveEntry.slug,
									term: liveEntry.term,
									...(liveEntry.senseLabel ? { senseLabel: liveEntry.senseLabel } : {}),
									kind: liveEntry.kind,
									quickSummary: liveEntry.quickSummary,
									summaryOrigin: "user",
									preserveExistingSummary: true,
									courseTag: targetCourseTag,
									detail: msg.text,
								};
								const res = await ctx.call<{ entry?: GlossaryEntry }>("glossary.upsert", payload);
								if (signal.aborted) return;
								if (res?.entry) {
									currentEntry = res.entry;
								}
								msg.appending = false;
								msg.appended = true;
								options.onMutated?.();
								render(container, signal);
							} catch (err) {
								if (signal.aborted) return;
								msg.appending = false;
								msg.appendError =
									err instanceof Error && err.message ? err.message : labels.quickAskError;
								render(container, signal);
							}
						});
						footerEl.appendChild(appendBtn);
						msgEl.appendChild(footerEl);

						if (msg.appendError) {
							const appendErrEl = document.createElement("p");
							appendErrEl.className = "cg-form-error";
							appendErrEl.textContent = msg.appendError;
							msgEl.appendChild(appendErrEl);
						}
					}

					messagesEl.appendChild(msgEl);
				}

				if (quickAskPending) {
					const statusEl = document.createElement("div");
					statusEl.className = "cg-qa-status";
					statusEl.setAttribute("data-testid", "quick-ask-loading");
					statusEl.textContent = labels.quickAskThinking;
					messagesEl.appendChild(statusEl);
				}

				qaSec.appendChild(messagesEl);
			}

			if (quickAskError) {
				const qaErrEl = document.createElement("p");
				qaErrEl.className = "cg-form-error";
				qaErrEl.setAttribute("data-testid", "quick-ask-error");
				qaErrEl.textContent = quickAskError;
				qaSec.appendChild(qaErrEl);
			}

			const composer = document.createElement("div");
			composer.className = "cg-qa-composer";

			const qaInput = document.createElement("textarea");
			qaInput.className = "cg-textarea cg-qa-input";
			qaInput.rows = 2;
			qaInput.maxLength = QUICK_ASK_MAX_QUESTION_LEN;
			qaInput.placeholder = labels.quickAskPlaceholder;
			qaInput.value = quickAskDraft;
			qaInput.disabled = quickAskPending;
			qaInput.setAttribute("data-testid", "quick-ask-input");
			qaInput.setAttribute("aria-label", labels.quickAsk);

			const sendBtn = document.createElement("button");
			sendBtn.type = "button";
			sendBtn.className = "cg-btn cg-btn--primary cg-qa-send";
			sendBtn.setAttribute("data-action", "quick-ask-send");
			sendBtn.textContent = quickAskPending ? labels.quickAskThinking : labels.quickAskSend;
			sendBtn.disabled = quickAskPending || !quickAskDraft.trim();

			const submitQuickAsk = async () => {
				if (signal.aborted || quickAskPending || !currentEntry) return;
				const question = quickAskDraft.trim();
				if (!question) return;

				const liveEntry = currentEntry;
				const history: QuickAskTurn[] = quickAskMessages
					.slice(-QUICK_ASK_MAX_HISTORY_TURNS)
					.map((m) => ({
						role: m.role,
						text: m.text.slice(0, QUICK_ASK_MAX_TURN_LEN),
					}));
				const courseTag = resolveActiveCourseTag(liveEntry, options.activeCourseTag);
				const cardContext = options.cardContext?.trim();

				const userMsg: QuickAskMessageItem = {
					id: ++quickAskMsgId,
					role: "user",
					text: question,
				};
				quickAskMessages.push(userMsg);
				quickAskDraft = "";
				quickAskError = "";
				quickAskPending = true;
				const reqSeq = ++quickAskSeq;
				render(container, signal);

				try {
					const res = await ctx.call<QuickAskResponse>("glossary.quickAsk", {
						slug: liveEntry.slug,
						question: question.slice(0, QUICK_ASK_MAX_QUESTION_LEN),
						...(courseTag ? { courseTag: courseTag.slice(0, QUICK_ASK_MAX_COURSE_TAG_LEN) } : {}),
						...(cardContext
							? { cardContext: cardContext.slice(0, QUICK_ASK_MAX_CARD_CONTEXT_LEN) }
							: {}),
						...(history.length > 0 ? { history } : {}),
					});
					if (signal.aborted || reqSeq !== quickAskSeq) return;
					const answer = typeof res?.answer === "string" ? res.answer.trim() : "";
					if (!answer) {
						throw new Error(labels.quickAskError);
					}
					quickAskMessages.push({
						id: ++quickAskMsgId,
						role: "assistant",
						text: answer,
						...(res.modelLabel ? { modelLabel: res.modelLabel } : {}),
					});
					quickAskPending = false;
					shouldFocusQuickAskInput = true;
					render(container, signal);
				} catch (err) {
					if (signal.aborted || reqSeq !== quickAskSeq) return;
					// Restore draft and drop failed trailing user turn for clean retry
					const last = quickAskMessages[quickAskMessages.length - 1];
					if (last && last.id === userMsg.id) {
						quickAskMessages.pop();
					}
					quickAskDraft = question;
					quickAskPending = false;
					quickAskError =
						err instanceof Error && err.message ? err.message : labels.quickAskError;
					shouldFocusQuickAskInput = true;
					render(container, signal);
				}
			};

			// Critical keyboard guard: prevent Flashcards review shortcuts (Space, 1-4, etc.)
			// while still allowing Escape to bubble and close the drawer.
			const stopNonEscapeKey = (ev: Event) => {
				const keyEv = ev as KeyboardEvent;
				if (keyEv.key === "Escape") return;
				keyEv.stopPropagation();
			};
			qaInput.addEventListener("keyup", stopNonEscapeKey);
			qaInput.addEventListener("keypress", stopNonEscapeKey);
			qaInput.addEventListener("keydown", (ev) => {
				const keyEv = ev as KeyboardEvent;
				if (keyEv.key === "Escape") return;
				keyEv.stopPropagation();
				if (keyEv.key === "Enter" && !keyEv.shiftKey && !keyEv.isComposing) {
					keyEv.preventDefault();
					void submitQuickAsk();
				}
			});

			qaInput.addEventListener("input", () => {
				quickAskDraft = qaInput.value;
				sendBtn.disabled = quickAskPending || !quickAskDraft.trim();
			});

			sendBtn.addEventListener("click", () => {
				void submitQuickAsk();
			});

			composer.appendChild(qaInput);
			composer.appendChild(sendBtn);
			qaSec.appendChild(composer);
			root.appendChild(qaSec);

			if (shouldFocusQuickAskInput && !quickAskPending) {
				shouldFocusQuickAskInput = false;
				qaInput.focus?.();
			}
		}

		// Tier 1: Compact Summary (hover essence)
		const summarySec = document.createElement("section");
		summarySec.className = "cg-surface-section cg-surface-section--summary";
		summarySec.setAttribute("data-section", "summary");
		const summaryHeading = document.createElement("h3");
		summaryHeading.className = "cg-surface-section-title";
		summaryHeading.textContent = labels.summaryHeading;
		summarySec.appendChild(summaryHeading);

		const summaryText = document.createElement("p");
		summaryText.className = "cg-surface-summary";
		summaryText.textContent = entry.quickSummary;
		summarySec.appendChild(summaryText);

		if (entry.aliases.length > 0) {
			const aliasText = document.createElement("p");
			aliasText.className = "cg-source-excerpt";
			aliasText.textContent = `Aliases: ${entry.aliases.join(", ")}`;
			summarySec.appendChild(aliasText);
		}
		root.appendChild(summarySec);

		// Process steps (omitted if empty)
		if (entry.processSteps && entry.processSteps.length > 0) {
			const stepsSec = document.createElement("section");
			stepsSec.className = "cg-surface-section";
			stepsSec.setAttribute("data-section", "process-steps");
			const stepsHeading = document.createElement("h3");
			stepsHeading.className = "cg-surface-section-title";
			stepsHeading.textContent = labels.processStepsHeading;
			stepsSec.appendChild(stepsHeading);

			const list = document.createElement("ol");
			list.className = "cg-steps-list";
			for (const step of entry.processSteps) {
				const li = document.createElement("li");
				li.textContent = step;
				list.appendChild(li);
			}
			stepsSec.appendChild(list);
			root.appendChild(stepsSec);
		}

		// Tier 2: Detailed Notes (full explanation / course history, omitted if empty)
		if (entry.detailsByCourse.length > 0) {
			const detailsSec = document.createElement("section");
			detailsSec.className = "cg-surface-section cg-surface-section--details";
			detailsSec.setAttribute("data-section", "details");
			const detailsHeading = document.createElement("h3");
			detailsHeading.className = "cg-surface-section-title";
			detailsHeading.textContent = labels.detailedNotesHeading;
			detailsSec.appendChild(detailsHeading);

			for (const detail of entry.detailsByCourse) {
				const block = document.createElement("div");
				block.className = "cg-course-detail";

				const blockHead = document.createElement("div");
				blockHead.className = "cg-course-detail-header";
				const tagEl = document.createElement("span");
				tagEl.textContent = detail.courseTag;
				blockHead.appendChild(tagEl);
				block.appendChild(blockHead);

				const mdHost = document.createElement("div");
				block.appendChild(mdHost);
				if (typeof ctx.ui?.mountMarkdown === "function") {
					const mdHandle = ctx.ui.mountMarkdown(mdHost, { text: detail.markdown }, { signal });
					activeMountHandles.push(mdHandle);
				} else {
					mdHost.textContent = detail.markdown;
				}
				detailsSec.appendChild(block);
			}
			root.appendChild(detailsSec);
		}

		// Sources (omitted if empty)
		if (entry.sources.length > 0) {
			const sourcesSec = document.createElement("section");
			sourcesSec.className = "cg-surface-section";
			sourcesSec.setAttribute("data-section", "sources");
			const sourcesHeading = document.createElement("h3");
			sourcesHeading.className = "cg-surface-section-title";
			sourcesHeading.textContent = labels.sourcesHeading;
			sourcesSec.appendChild(sourcesHeading);

			for (const source of entry.sources) {
				const item = document.createElement("div");
				item.className = "cg-source-item";

				const meta = document.createElement("div");
				meta.className = "cg-source-meta";
				const titleSpan = document.createElement("strong");
				titleSpan.textContent = source.chatTitle || source.chatId;
				meta.appendChild(titleSpan);
				if (source.courseTag) {
					const sep = document.createTextNode(` \u00b7 ${source.courseTag}`);
					meta.appendChild(sep);
				}
				if (source.excerpt) {
					const exc = document.createElement("p");
					exc.className = "cg-source-excerpt";
					exc.textContent = source.excerpt;
					meta.appendChild(exc);
				}
				item.appendChild(meta);

				if (!onChatPage) {
					const openBtn = document.createElement("button");
					openBtn.type = "button";
					openBtn.className = "cg-btn cg-btn--xs";
					openBtn.setAttribute("data-action", "open-session");
					openBtn.textContent = labels.openChat;
					openBtn.addEventListener("click", () => {
						handleRef?.dispose();
						ctx.app.openSession(source.chatId);
					});
					item.appendChild(openBtn);
				}

				sourcesSec.appendChild(item);
			}
			root.appendChild(sourcesSec);
		}
	};

	handleRef = ctx.ui.openSurface(
		{
			title: options.createNew ? "New Glossary Concept" : (options.slug ?? "Concept Details"),
			background: "dimmed",
			content: (container, signal) => {
				render(container, signal);

				// Click-outside-to-close backdrop dismiss (mirrors host useBackdropDismiss)
				const doc = container.ownerDocument ?? (typeof document !== "undefined" ? document : null);
				let armed = false;
				let armedPointerId: number | null = null;
				let backdropDetached = false;

				const onPointerDown = (rawEv: Event) => {
					const ev = rawEv as PointerEvent;
					armed = false;
					armedPointerId = null;
					if (editing || signal.aborted) return;
					if (!ev.isPrimary || ev.button !== 0) return;
					if (isExcludedBackdropTarget(ev.target, currentRootEl)) return;
					if (isScrollElScrollbarHit(container.parentElement, ev)) return;
					armed = true;
					armedPointerId = typeof ev.pointerId === "number" ? ev.pointerId : null;
				};

				const onPointerUp = (rawEv: Event) => {
					const ev = rawEv as PointerEvent;
					if (!armed) return;
					const expectedPointerId = armedPointerId;
					armed = false;
					armedPointerId = null;
					if (editing || signal.aborted) return;
					if (!ev.isPrimary || ev.button !== 0) return;
					if (
						expectedPointerId !== null &&
						typeof ev.pointerId === "number" &&
						ev.pointerId !== expectedPointerId
					) {
						return;
					}
					if (isExcludedBackdropTarget(ev.target, currentRootEl)) return;
					if (isScrollElScrollbarHit(container.parentElement, ev)) return;
					handleRef?.dispose();
				};

				const onPointerCancel = () => {
					armed = false;
					armedPointerId = null;
				};

				const detachBackdrop = () => {
					if (backdropDetached) return;
					backdropDetached = true;
					armed = false;
					armedPointerId = null;
					if (doc) {
						doc.removeEventListener("pointerdown", onPointerDown, true);
						doc.removeEventListener("pointerup", onPointerUp, true);
						doc.removeEventListener("pointercancel", onPointerCancel, true);
					}
				};

				if (doc) {
					doc.addEventListener("pointerdown", onPointerDown, { capture: true, signal });
					doc.addEventListener("pointerup", onPointerUp, { capture: true, signal });
					doc.addEventListener("pointercancel", onPointerCancel, { capture: true, signal });
					signal.addEventListener("abort", detachBackdrop, { once: true });
				}

				if (options.slug && !options.createNew) {
					loadSense(options.slug, container, signal);
				}
				return () => {
					quickAskSeq++;
					quickAskPending = false;
					signal.removeEventListener("abort", detachBackdrop);
					detachBackdrop();
					currentRootEl = null;
					disposeChildren();
				};
			},
		},
		{ signal: options.signal ?? ctx.signal },
	);

	return handleRef;
}

function renderEditForm(
	root: HTMLElement,
	existing: GlossaryEntry | null,
	ctx: PluginFrontendContext,
	signal: AbortSignal,
	callbacks: {
		isNew: boolean;
		labels: Readonly<GlossaryUiLabels>;
		onCancel: () => void;
		onSaved: (entry: GlossaryEntry) => void;
		onReloaded: (entry: GlossaryEntry | null) => void;
	},
): void {
	const { labels } = callbacks;
	const form = document.createElement("form");
	form.className = "cg-form";

	const heading = document.createElement("h2");
	heading.className = "cg-surface-title";
	heading.textContent = callbacks.isNew ? "Add Glossary Concept" : `${labels.edit}: ${existing?.term ?? ""}`;
	form.appendChild(heading);

	// Term input
	const termField = createField("Term", "input", {
		value: existing?.term ?? "",
		maxLength: MAX_TERM_LEN,
		placeholder: "e.g. COPI, Lysosome, Glycolysis",
		name: "term",
	});
	form.appendChild(termField.wrapper);

	// Optional sense/context label input
	const senseField = createField(labels.senseLabelField, "input", {
		value: existing?.senseLabel ?? "",
		maxLength: MAX_SENSE_LABEL_LEN,
		placeholder: labels.senseDisambiguateHint,
		name: "senseLabel",
	});
	form.appendChild(senseField.wrapper);

	// Kind select
	const kindWrap = document.createElement("div");
	kindWrap.className = "cg-field";
	const kindLabel = document.createElement("label");
	kindLabel.className = "cg-field-label";
	kindLabel.textContent = "Type";
	const kindSelect = document.createElement("select");
	kindSelect.className = "cg-select";
	kindSelect.name = "kind";
	for (const [val, label] of [["concept", labels.concept], ["process", labels.process]] as const) {
		const opt = document.createElement("option");
		opt.value = val;
		opt.textContent = label;
		if ((existing?.kind ?? "concept") === val) opt.selected = true;
		kindSelect.appendChild(opt);
	}
	kindWrap.appendChild(kindLabel);
	kindWrap.appendChild(kindSelect);
	form.appendChild(kindWrap);

	// Quick summary with live N/180 tabular counter
	const summaryWrap = document.createElement("div");
	summaryWrap.className = "cg-field";
	const summaryLabel = document.createElement("label");
	summaryLabel.className = "cg-field-label";
	const summaryTextSpan = document.createElement("span");
	summaryTextSpan.textContent = labels.summaryHeading;
	const summaryCounter = document.createElement("span");
	summaryCounter.className = "cg-tabular";
	summaryLabel.appendChild(summaryTextSpan);
	summaryLabel.appendChild(summaryCounter);
	const summaryInput = document.createElement("textarea");
	summaryInput.className = "cg-textarea";
	summaryInput.name = "quickSummary";
	summaryInput.maxLength = MAX_QUICK_SUMMARY_LEN;
	summaryInput.placeholder = `Crisp hover summary with core terms (max ${MAX_QUICK_SUMMARY_LEN} chars)`;
	summaryInput.value = existing?.quickSummary ?? "";
	const updateCounter = () => {
		summaryCounter.textContent = `${summaryInput.value.length}/${MAX_QUICK_SUMMARY_LEN}`;
	};
	updateCounter();
	summaryInput.addEventListener("input", updateCounter);
	summaryWrap.appendChild(summaryLabel);
	summaryWrap.appendChild(summaryInput);
	form.appendChild(summaryWrap);

	// Aliases
	const aliasField = createField("Aliases (comma-separated)", "input", {
		value: existing?.aliases.join(", ") ?? "",
		placeholder: "Optional synonyms or inflected stems",
		name: "aliases",
	});
	form.appendChild(aliasField.wrapper);

	// Process steps
	const stepsField = createField("Process steps (one per line)", "textarea", {
		value: existing?.processSteps?.join("\n") ?? "",
		placeholder: "Optional ordered steps",
		name: "processSteps",
	});
	form.appendChild(stepsField.wrapper);

	// Course tag + Markdown detail
	const firstDetail = existing?.detailsByCourse[0];
	const courseField = createField("Course / semester tag", "input", {
		value: firstDetail?.courseTag ?? "",
		placeholder: "e.g. Cell Biology",
		name: "courseTag",
	});
	form.appendChild(courseField.wrapper);

	const detailField = createField(`${labels.detailedNotesHeading} (Markdown)`, "textarea", {
		value: firstDetail?.markdown ?? "",
		placeholder: "Fuller explanation, mechanisms, quantitative facts, or exam takeaways",
		name: "detail",
	});
	form.appendChild(detailField.wrapper);

	const errorEl = document.createElement("p");
	errorEl.className = "cg-form-error";
	form.appendChild(errorEl);

	const btnRow = document.createElement("div");
	btnRow.className = "cg-surface-actions";

	const saveBtn = document.createElement("button");
	saveBtn.type = "submit";
	saveBtn.className = "cg-btn cg-btn--primary";
	saveBtn.setAttribute("data-action", "save");
	saveBtn.textContent = labels.save;
	btnRow.appendChild(saveBtn);

	const cancelBtn = document.createElement("button");
	cancelBtn.type = "button";
	cancelBtn.className = "cg-btn";
	cancelBtn.textContent = labels.cancel;
	cancelBtn.addEventListener("click", callbacks.onCancel);
	btnRow.appendChild(cancelBtn);

	form.appendChild(btnRow);

	let reloadBtn: HTMLButtonElement | null = null;
	const showReloadLatestButton = () => {
		if (!existing || reloadBtn) return;
		reloadBtn = document.createElement("button");
		reloadBtn.type = "button";
		reloadBtn.className = "cg-btn";
		reloadBtn.setAttribute("data-action", "reload-latest");
		reloadBtn.textContent = "Reload latest";
		reloadBtn.addEventListener("click", async () => {
			if (signal.aborted || !reloadBtn) return;
			try {
				reloadBtn.disabled = true;
				const latestRes = await ctx.call<{ entry: GlossaryEntry | null }>("glossary.get", {
					slug: existing.slug,
				});
				if (signal.aborted) return;
				callbacks.onReloaded(latestRes.entry ?? null);
			} catch (reloadErr) {
				if (signal.aborted) return;
				errorEl.textContent = reloadErr instanceof Error ? reloadErr.message : String(reloadErr);
				if (reloadBtn) reloadBtn.disabled = false;
			}
		});
		btnRow.appendChild(reloadBtn);
	};

	form.addEventListener("submit", async (ev) => {
		ev.preventDefault();
		if (signal.aborted) return;
		errorEl.textContent = "";
		const term = termField.input.value.trim();
		const senseLabel = senseField.input.value.trim();
		const quickSummary = summaryInput.value.trim();
		if (!term) {
			errorEl.textContent = "Term is required.";
			return;
		}
		if (!quickSummary) {
			errorEl.textContent = "Quick summary is required.";
			return;
		}

		const aliases = aliasField.input.value
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		const processSteps = stepsField.input.value
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		const courseTag = courseField.input.value.trim() || "General";
		const detail = detailField.input.value.trim();

		const payload: GlossaryUpsertInput = {
			...(existing
				? {
						slug: existing.slug,
						expectedUpdatedAt: existing.updatedAt,
						expectedFingerprint: entryEditFingerprint(existing),
					}
				: {}),
			term,
			...(senseLabel ? { senseLabel } : {}),
			kind: kindSelect.value as GlossaryKind,
			quickSummary,
			summaryOrigin: "user",
			aliases,
			processSteps,
			...(detail
				? {
						detailsByCourse: [
							{ courseTag, markdown: detail },
							...(existing?.detailsByCourse.filter(
								(d) => d.courseTag.toLowerCase() !== courseTag.toLowerCase(),
							) ?? []),
						],
					}
				: existing
					? { detailsByCourse: existing.detailsByCourse }
					: {}),
			replaceCollections: true,
		};

		try {
			saveBtn.disabled = true;
			const res = await ctx.call<{ entry: GlossaryEntry }>("glossary.upsert", payload);
			if (signal.aborted) return;
			callbacks.onSaved(res.entry);
		} catch (err) {
			if (signal.aborted) return;
			const msg = err instanceof Error ? err.message : String(err);
			errorEl.textContent = msg;
			if (existing && /modified concurrently|deleted while editing/i.test(msg)) {
				showReloadLatestButton();
			}
		} finally {
			if (!signal.aborted) {
				saveBtn.disabled = false;
			}
		}
	});

	root.appendChild(form);
}

function createField(
	labelText: string,
	kind: "input" | "textarea",
	opts: { value: string; placeholder?: string; maxLength?: number; name: string },
): { wrapper: HTMLDivElement; input: HTMLInputElement | HTMLTextAreaElement } {
	const wrapper = document.createElement("div");
	wrapper.className = "cg-field";
	const label = document.createElement("label");
	label.className = "cg-field-label";
	label.textContent = labelText;
	const input =
		kind === "textarea"
			? document.createElement("textarea")
			: document.createElement("input");
	input.className = kind === "textarea" ? "cg-textarea" : "cg-input";
	input.name = opts.name;
	input.value = opts.value;
	if (opts.placeholder) input.placeholder = opts.placeholder;
	if (opts.maxLength) input.maxLength = opts.maxLength;
	wrapper.appendChild(label);
	wrapper.appendChild(input);
	return { wrapper, input };
}
