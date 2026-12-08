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
	MAX_QUICK_SUMMARY_LEN,
	MAX_TERM_LEN,
	MOST_LOOKED_UP_THRESHOLD,
	type GlossaryEntry,
	type GlossaryKind,
	type GlossaryUpsertInput,
} from "./types.ts";

export function isChatRoute(pathname: string): boolean {
	return /^\/chat\/[^/]+/.test(pathname);
}

export interface DetailSurfaceOptions {
	slug?: string;
	createNew?: boolean;
	initialEdit?: boolean;
	trigger?: PluginInlineDecoratorEvent;
	signal?: AbortSignal;
	recordLookup(slug: string): void;
	onMutated?: () => void;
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

	let handleRef: PluginWidgetHandle<PluginSurfaceProps> | null = null;
	let currentEntry: GlossaryEntry | null = null;
	let editing = options.createNew === true || options.initialEdit === true;
	let confirmDelete = false;
	let loading = !options.createNew;
	let errorMessage = "";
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

	const render = (container: HTMLElement, signal: AbortSignal) => {
		if (signal.aborted) return;
		disposeChildren();
		container.textContent = "";

		const root = document.createElement("div");
		root.className = "cg-surface";
		container.appendChild(root);

		if (loading) {
			const loadingEl = document.createElement("p");
			loadingEl.className = "cg-surface-summary";
			loadingEl.textContent = "Loading concept details...";
			root.appendChild(loadingEl);
			return;
		}

		if (editing) {
			renderEditForm(root, currentEntry, ctx, {
				isNew: !currentEntry,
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

		const kindBadge = document.createElement("span");
		kindBadge.className = "cg-badge";
		kindBadge.textContent = entry.kind === "process" ? "Process" : "Concept";
		badges.appendChild(kindBadge);

		if (entry.lookupCount >= MOST_LOOKED_UP_THRESHOLD) {
			const lookupBadge = document.createElement("span");
			lookupBadge.className = "cg-badge cg-badge--lookup";
			lookupBadge.setAttribute("data-testid", "lookup-badge");
			lookupBadge.textContent = `Looked up ${entry.lookupCount}\u00d7`;
			badges.appendChild(lookupBadge);
		}

		if (entry.muted) {
			const mutedBadge = document.createElement("span");
			mutedBadge.className = "cg-badge cg-badge--muted";
			mutedBadge.textContent = "Muted";
			badges.appendChild(mutedBadge);
		}

		titleWrap.appendChild(badges);
		header.appendChild(titleWrap);
		root.appendChild(header);

		// Action bar
		const actionBar = document.createElement("div");
		actionBar.className = "cg-surface-actions";

		if (onChatPage) {
			const askBtn = document.createElement("button");
			askBtn.type = "button";
			askBtn.className = "cg-btn cg-btn--primary";
			askBtn.setAttribute("data-action", "ask-side-chat");
			askBtn.textContent = "Ask in side-chat";
			askBtn.addEventListener("click", () => {
				// 1. Read live sourceMessageId BEFORE disposing surface
				const liveSourceMessageId = readLiveSourceMessageId(options.trigger, entry);
				const quote = options.trigger?.matchedText?.trim() || entry.term;
				const draft = `Explain "${entry.term}" in more detail here.`;
				// 2. Dispose surface FIRST so host clears inert before side-thread focuses
				handleRef?.dispose();
				// 3. Open side-chat (never auto-sends)
				ctx.app.openSideChat({
					...(liveSourceMessageId ? { sourceMessageId: liveSourceMessageId } : {}),
					quote,
					draft,
					anchor: null,
				});
			});
			actionBar.appendChild(askBtn);
		} else if (entry.sources[0]?.chatId) {
			const firstChatId = entry.sources[0].chatId;
			const openSessionBtn = document.createElement("button");
			openSessionBtn.type = "button";
			openSessionBtn.className = "cg-btn cg-btn--primary";
			openSessionBtn.setAttribute("data-action", "open-source-session");
			openSessionBtn.textContent = "Open source chat";
			openSessionBtn.addEventListener("click", () => {
				handleRef?.dispose();
				ctx.app.openSession(firstChatId);
			});
			actionBar.appendChild(openSessionBtn);
		}

		const muteBtn = document.createElement("button");
		muteBtn.type = "button";
		muteBtn.className = "cg-btn";
		muteBtn.setAttribute("data-action", "toggle-mute");
		muteBtn.textContent = entry.muted ? "Unmute" : "Already know (mute)";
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
		editBtn.textContent = "Edit";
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
			deleteBtn.textContent = "Delete";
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
			confirmBtn.textContent = "Confirm delete";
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
			cancelDelBtn.textContent = "Cancel";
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

		// Quick summary
		const summarySec = document.createElement("section");
		summarySec.className = "cg-surface-section";
		const summaryHeading = document.createElement("h3");
		summaryHeading.className = "cg-surface-section-title";
		summaryHeading.textContent = "Summary";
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
			const stepsHeading = document.createElement("h3");
			stepsHeading.className = "cg-surface-section-title";
			stepsHeading.textContent = "Process Steps";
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

		// Course / semester detail history (omitted if empty)
		if (entry.detailsByCourse.length > 0) {
			const detailsSec = document.createElement("section");
			detailsSec.className = "cg-surface-section";
			const detailsHeading = document.createElement("h3");
			detailsHeading.className = "cg-surface-section-title";
			detailsHeading.textContent = "Course Notes";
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
			const sourcesHeading = document.createElement("h3");
			sourcesHeading.className = "cg-surface-section-title";
			sourcesHeading.textContent = "Sources";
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
					openBtn.textContent = "Open chat";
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
				if (options.slug && !options.createNew) {
					void ctx
						.call<{ entry: GlossaryEntry | null }>("glossary.get", { slug: options.slug })
						.then((res) => {
							if (signal.aborted) return;
							currentEntry = res.entry;
							loading = false;
							if (currentEntry) {
								handleRef?.update({ title: currentEntry.term });
							}
							render(container, signal);
						})
						.catch((err) => {
							if (signal.aborted) return;
							loading = false;
							errorMessage = (err as Error).message;
							render(container, signal);
						});
				}
				return () => {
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
	callbacks: {
		isNew: boolean;
		onCancel: () => void;
		onSaved: (entry: GlossaryEntry) => void;
	},
): void {
	const form = document.createElement("form");
	form.className = "cg-form";

	const heading = document.createElement("h2");
	heading.className = "cg-surface-title";
	heading.textContent = callbacks.isNew ? "Add Glossary Concept" : `Edit: ${existing?.term ?? ""}`;
	form.appendChild(heading);

	// Term input
	const termField = createField("Term", "input", {
		value: existing?.term ?? "",
		maxLength: MAX_TERM_LEN,
		placeholder: "e.g. COPI, Lysosome, Glycolysis",
		name: "term",
	});
	form.appendChild(termField.wrapper);

	// Kind select
	const kindWrap = document.createElement("div");
	kindWrap.className = "cg-field";
	const kindLabel = document.createElement("label");
	kindLabel.className = "cg-field-label";
	kindLabel.textContent = "Type";
	const kindSelect = document.createElement("select");
	kindSelect.className = "cg-select";
	kindSelect.name = "kind";
	for (const [val, label] of [["concept", "Concept"], ["process", "Process"]] as const) {
		const opt = document.createElement("option");
		opt.value = val;
		opt.textContent = label;
		if ((existing?.kind ?? "concept") === val) opt.selected = true;
		kindSelect.appendChild(opt);
	}
	kindWrap.appendChild(kindLabel);
	kindWrap.appendChild(kindSelect);
	form.appendChild(kindWrap);

	// Quick summary with live N/120 tabular counter
	const summaryWrap = document.createElement("div");
	summaryWrap.className = "cg-field";
	const summaryLabel = document.createElement("label");
	summaryLabel.className = "cg-field-label";
	const summaryTextSpan = document.createElement("span");
	summaryTextSpan.textContent = "Quick summary";
	const summaryCounter = document.createElement("span");
	summaryCounter.className = "cg-tabular";
	summaryLabel.appendChild(summaryTextSpan);
	summaryLabel.appendChild(summaryCounter);
	const summaryInput = document.createElement("textarea");
	summaryInput.className = "cg-textarea";
	summaryInput.name = "quickSummary";
	summaryInput.maxLength = MAX_QUICK_SUMMARY_LEN;
	summaryInput.placeholder = `Instant plain-language hover cue (max ${MAX_QUICK_SUMMARY_LEN} chars)`;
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

	const detailField = createField("Detailed notes (Markdown)", "textarea", {
		value: firstDetail?.markdown ?? "",
		placeholder: "Optional deeper explanation or exam takeaways",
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
	saveBtn.textContent = "Save";
	btnRow.appendChild(saveBtn);

	const cancelBtn = document.createElement("button");
	cancelBtn.type = "button";
	cancelBtn.className = "cg-btn";
	cancelBtn.textContent = "Cancel";
	cancelBtn.addEventListener("click", callbacks.onCancel);
	btnRow.appendChild(cancelBtn);

	form.appendChild(btnRow);

	form.addEventListener("submit", async (ev) => {
		ev.preventDefault();
		errorEl.textContent = "";
		const term = termField.input.value.trim();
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
			...(existing ? { slug: existing.slug } : {}),
			term,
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
			callbacks.onSaved(res.entry);
		} catch (err) {
			errorEl.textContent = (err as Error).message;
		} finally {
			saveBtn.disabled = false;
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
