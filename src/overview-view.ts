/**
 * Searchable Sidebar Overview View (break-ui hardened for 0/1/500+ entries & 320px width).
 *
 * Features:
 * - Debounced search (150ms) across term, aliases, summary, and course tags.
 * - Filters: All (active), Most looked up (lookupCount >= 3, sorted lookupCount DESC / lastLookedUpAt DESC),
 *   Muted, and per-course dropdown.
 * - Paginated (50 entries/page) with tabular-nums counters and proper singular/plural labels.
 * - Corrupt-file recovery warning banner when loadError is present.
 * - Inline Mute/Unmute, Edit, Delete, and "+ Add concept" CTA.
 */
import type { PluginFrontendContext } from "learnharness-plugin-api";
import { openDetailSurface } from "./detail-surface.ts";
import {
	DEFAULT_GLOSSARY_LABELS,
	MOST_LOOKED_UP_THRESHOLD,
	foldText,
	formatGlossaryLabel,
	type GlossaryIndexItem,
	type GlossaryUiLabels,
} from "./types.ts";

export const OVERVIEW_PAGE_SIZE = 50;
export const OVERVIEW_SEARCH_DEBOUNCE_MS = 150;

export type OverviewFilterMode = "active" | "most_looked_up" | "muted";

export interface OverviewFilterState {
	mode: OverviewFilterMode;
	search: string;
	courseTag: string;
	page: number;
}

function resolveSiblingSlugs(
	entries: readonly GlossaryIndexItem[],
	item: GlossaryIndexItem,
): string[] | undefined {
	const targetFolded = foldText(item.term);
	const siblings = entries
		.filter((e) => e.slug !== item.slug && foldText(e.term) === targetFolded)
		.sort((a, b) => a.slug.localeCompare(b.slug))
		.map((e) => e.slug);
	return siblings.length > 0 ? [item.slug, ...siblings] : undefined;
}

export function formatConceptCount(count: number): string {
	return count === 1 ? "1 concept" : `${count} concepts`;
}

export function filterAndSortOverviewEntries(
	entries: readonly GlossaryIndexItem[],
	filter: Pick<OverviewFilterState, "mode" | "search" | "courseTag">,
): GlossaryIndexItem[] {
	const foldedQuery = foldText(filter.search.trim());
	const courseFilter = filter.courseTag && filter.courseTag !== "all" ? filter.courseTag : "";

	const filtered = entries.filter((entry) => {
		if (filter.mode === "muted") {
			if (!entry.muted) return false;
		} else if (filter.mode === "most_looked_up") {
			if (entry.muted || entry.lookupCount < MOST_LOOKED_UP_THRESHOLD) return false;
		} else {
			if (entry.muted) return false;
		}

		if (courseFilter && !entry.courseTags.includes(courseFilter)) {
			return false;
		}

		if (foldedQuery) {
			const hay = foldText(
				`${entry.term} ${entry.senseLabel ?? ""} ${entry.aliases.join(" ")} ${entry.quickSummary} ${entry.courseTags.join(" ")}`,
			);
			if (!hay.includes(foldedQuery)) return false;
		}
		return true;
	});

	filtered.sort((a, b) => {
		if (filter.mode === "most_looked_up") {
			if (b.lookupCount !== a.lookupCount) return b.lookupCount - a.lookupCount;
			const aTs = a.lastLookedUpAt ? Date.parse(a.lastLookedUpAt) : 0;
			const bTs = b.lastLookedUpAt ? Date.parse(b.lastLookedUpAt) : 0;
			if (bTs !== aTs) return bTs - aTs;
			return a.term.localeCompare(b.term);
		}
		const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
		if (timeDiff !== 0) return timeDiff;
		return a.term.localeCompare(b.term);
	});

	return filtered;
}

export interface OverviewViewDeps {
	ctx: PluginFrontendContext;
	getSnapshot(): { entries: GlossaryIndexItem[]; loadError?: string };
	getLabels?: () => Readonly<GlossaryUiLabels>;
	subscribe(listener: () => void): () => void;
	recordLookup(slug: string): void;
	refreshIndex(): Promise<void>;
	searchDebounceMs?: number;
}

export function mountOverviewView(
	deps: OverviewViewDeps,
	container: HTMLElement,
	signal: AbortSignal,
): () => void {
	const debounceMs = deps.searchDebounceMs ?? OVERVIEW_SEARCH_DEBOUNCE_MS;
	const state: OverviewFilterState = {
		mode: "active",
		search: "",
		courseTag: "all",
		page: 1,
	};
	let bannerDismissed = false;
	let searchTimer: ReturnType<typeof setTimeout> | null = null;
	let confirmingDeleteSlug: string | null = null;

	// Build persistent shell so search input never loses focus on re-render
	container.textContent = "";
	const root = document.createElement("div");
	root.className = "cg-overview";
	container.appendChild(root);

	const bannerHost = document.createElement("div");
	root.appendChild(bannerHost);

	const topBar = document.createElement("div");
	topBar.className = "cg-overview-top";

	const countEl = document.createElement("span");
	countEl.className = "cg-overview-count";
	countEl.setAttribute("data-testid", "overview-count");
	topBar.appendChild(countEl);

	const getLabels = (): Readonly<GlossaryUiLabels> => deps.getLabels?.() ?? DEFAULT_GLOSSARY_LABELS;
	const addBtn = document.createElement("button");
	addBtn.type = "button";
	addBtn.className = "cg-btn cg-btn--primary";
	addBtn.setAttribute("data-action", "add-concept");
	addBtn.textContent = getLabels().addConcept;
	addBtn.addEventListener("click", () => {
		openDetailSurface(deps.ctx, {
			createNew: true,
			signal,
			labels: getLabels(),
			recordLookup: deps.recordLookup,
			onMutated: () => {
				void deps.refreshIndex();
			},
		});
	});
	topBar.appendChild(addBtn);
	root.appendChild(topBar);

	const controls = document.createElement("div");
	controls.className = "cg-overview-controls";

	const searchInput = document.createElement("input");
	searchInput.type = "search";
	searchInput.className = "cg-input";
	searchInput.placeholder = getLabels().searchPlaceholder;
	searchInput.setAttribute("aria-label", "Search glossary concepts");
	searchInput.addEventListener("input", () => {
		if (searchTimer !== null) clearTimeout(searchTimer);
		const value = searchInput.value;
		if (debounceMs <= 0) {
			state.search = value;
			state.page = 1;
			renderList();
			return;
		}
		searchTimer = setTimeout(() => {
			searchTimer = null;
			state.search = value;
			state.page = 1;
			renderList();
		}, debounceMs);
	});
	controls.appendChild(searchInput);

	const filtersRow = document.createElement("div");
	filtersRow.className = "cg-overview-filters";

	const modeButtons = new Map<OverviewFilterMode, HTMLButtonElement>();
	const modes: Array<[OverviewFilterMode, string]> = [
		["active", "All"],
		["most_looked_up", "Most looked up"],
		["muted", "Muted"],
	];
	for (const [mode, label] of modes) {
		const chip = document.createElement("button");
		chip.type = "button";
		chip.className = "cg-filter-chip";
		chip.setAttribute("data-filter", mode);
		chip.setAttribute("aria-pressed", String(state.mode === mode));
		chip.textContent = label;
		chip.addEventListener("click", () => {
			state.mode = mode;
			state.page = 1;
			confirmingDeleteSlug = null;
			for (const [m, btn] of modeButtons) {
				btn.setAttribute("aria-pressed", String(m === mode));
			}
			renderList();
		});
		modeButtons.set(mode, chip);
		filtersRow.appendChild(chip);
	}

	const courseSelect = document.createElement("select");
	courseSelect.className = "cg-select";
	courseSelect.style.width = "auto";
	courseSelect.style.maxWidth = "100%";
	courseSelect.setAttribute("aria-label", "Filter by course");
	courseSelect.addEventListener("change", () => {
		state.courseTag = courseSelect.value;
		state.page = 1;
		renderList();
	});
	filtersRow.appendChild(courseSelect);
	controls.appendChild(filtersRow);
	root.appendChild(controls);

	const listHost = document.createElement("div");
	listHost.className = "cg-overview-list";
	root.appendChild(listHost);

	const paginationHost = document.createElement("div");
	root.appendChild(paginationHost);

	const renderCourseOptions = (entries: readonly GlossaryIndexItem[], labels: Readonly<GlossaryUiLabels>) => {
		const tags = Array.from(
			new Set(entries.flatMap((e) => e.courseTags)),
		).sort((a, b) => a.localeCompare(b));
		if (tags.length === 0) {
			courseSelect.style.display = "none";
			state.courseTag = "all";
			return;
		}
		courseSelect.style.display = "";
		if (state.courseTag !== "all" && !tags.includes(state.courseTag)) {
			state.courseTag = "all";
		}
		courseSelect.textContent = "";
		const allOpt = document.createElement("option");
		allOpt.value = "all";
		allOpt.textContent = labels.allCourses;
		courseSelect.appendChild(allOpt);
		for (const tag of tags) {
			const opt = document.createElement("option");
			opt.value = tag;
			opt.textContent = tag;
			if (tag === state.courseTag) opt.selected = true;
			courseSelect.appendChild(opt);
		}
	};

	const renderList = () => {
		if (signal.aborted) return;
		const { entries, loadError } = deps.getSnapshot();
		const labels = getLabels();

		// Keep persistent shell labels synced with live locale overrides
		addBtn.textContent = labels.addConcept;
		searchInput.placeholder = labels.searchPlaceholder;
		modeButtons.get("active")!.textContent = labels.filterAll;
		modeButtons.get("most_looked_up")!.textContent = labels.mostLookedUp;
		modeButtons.get("muted")!.textContent = labels.filterMuted;

		// Recovery banner
		bannerHost.textContent = "";
		if (loadError && !bannerDismissed) {
			const banner = document.createElement("div");
			banner.className = "cg-banner";
			banner.setAttribute("role", "alert");
			const msg = document.createElement("span");
			msg.textContent = loadError;
			banner.appendChild(msg);

			const dismissBtn = document.createElement("button");
			dismissBtn.type = "button";
			dismissBtn.className = "cg-btn cg-btn--xs";
			dismissBtn.textContent = "Dismiss";
			dismissBtn.addEventListener("click", () => {
				bannerDismissed = true;
				bannerHost.textContent = "";
			});
			banner.appendChild(dismissBtn);
			bannerHost.appendChild(banner);
		}

		renderCourseOptions(entries, labels);

		const matching = filterAndSortOverviewEntries(entries, state);
		const totalPages = Math.max(1, Math.ceil(matching.length / OVERVIEW_PAGE_SIZE));
		if (state.page > totalPages) state.page = totalPages;
		if (state.page < 1) state.page = 1;

		countEl.textContent = formatConceptCount(matching.length);

		listHost.textContent = "";
		paginationHost.textContent = "";

		if (entries.length === 0) {
			const empty = document.createElement("div");
			empty.className = "cg-empty";
			empty.setAttribute("data-testid", "overview-empty");
			const txt = document.createElement("p");
			txt.textContent = labels.emptyState;
			empty.appendChild(txt);

			const cta = document.createElement("button");
			cta.type = "button";
			cta.className = "cg-btn cg-btn--primary";
			cta.textContent = labels.addConcept;
			cta.addEventListener("click", () => addBtn.click());
			empty.appendChild(cta);
			listHost.appendChild(empty);
			return;
		}

		if (matching.length === 0) {
			const empty = document.createElement("div");
			empty.className = "cg-empty";
			empty.setAttribute("data-testid", "overview-no-matches");
			const txt = document.createElement("p");
			txt.textContent =
				state.mode === "most_looked_up"
					? "No concepts have been looked up 3 or more times yet."
					: state.mode === "muted"
						? "No muted concepts."
						: "No matching concepts.";
			empty.appendChild(txt);

			if (state.search || state.courseTag !== "all" || state.mode !== "active") {
				const resetBtn = document.createElement("button");
				resetBtn.type = "button";
				resetBtn.className = "cg-btn";
				resetBtn.textContent = "Reset filters";
				resetBtn.addEventListener("click", () => {
					state.mode = "active";
					state.search = "";
					state.courseTag = "all";
					state.page = 1;
					searchInput.value = "";
					for (const [m, btn] of modeButtons) {
						btn.setAttribute("aria-pressed", String(m === "active"));
					}
					renderList();
				});
				empty.appendChild(resetBtn);
			}
			listHost.appendChild(empty);
			return;
		}

		const startIdx = (state.page - 1) * OVERVIEW_PAGE_SIZE;
		const pageItems = matching.slice(startIdx, startIdx + OVERVIEW_PAGE_SIZE);

		for (const item of pageItems) {
			const row = document.createElement("article");
			row.className = "cg-overview-row";
			row.setAttribute("data-slug", item.slug);

			const mainCol = document.createElement("div");
			mainCol.className = "cg-overview-row-main";
			mainCol.setAttribute("role", "button");
			mainCol.setAttribute("tabindex", "0");
			const openRow = () => {
				const latestEntries = deps.getSnapshot().entries;
				openDetailSurface(deps.ctx, {
					slug: item.slug,
					candidateSlugs: resolveSiblingSlugs(latestEntries, item),
					getIndexItem: (s) => deps.getSnapshot().entries.find((e) => e.slug === s),
					signal,
					labels: getLabels(),
					recordLookup: deps.recordLookup,
					onMutated: () => {
						void deps.refreshIndex();
					},
				});
			};
			mainCol.addEventListener("click", openRow);
			mainCol.addEventListener("keydown", (ev) => {
				if (ev.key === "Enter" || ev.key === " ") {
					ev.preventDefault();
					openRow();
				}
			});

			const head = document.createElement("div");
			head.className = "cg-overview-row-head";

			const termEl = document.createElement("span");
			termEl.className = "cg-overview-term";
			termEl.textContent = item.term;
			head.appendChild(termEl);

			if (item.senseLabel) {
				const senseBadge = document.createElement("span");
				senseBadge.className = "cg-badge cg-badge--sense";
				senseBadge.textContent = item.senseLabel;
				head.appendChild(senseBadge);
			}

			const kindBadge = document.createElement("span");
			kindBadge.className = "cg-badge";
			kindBadge.textContent = item.kind === "process" ? labels.process : labels.concept;
			head.appendChild(kindBadge);

			if (item.lookupCount >= MOST_LOOKED_UP_THRESHOLD) {
				const lookupBadge = document.createElement("span");
				lookupBadge.className = "cg-badge cg-badge--lookup";
				lookupBadge.textContent = formatGlossaryLabel(labels, "lookedUpCount", { count: item.lookupCount });
				head.appendChild(lookupBadge);
			}

			mainCol.appendChild(head);

			const summaryEl = document.createElement("p");
			summaryEl.className = "cg-overview-summary";
			summaryEl.textContent = item.quickSummary;
			mainCol.appendChild(summaryEl);

			row.appendChild(mainCol);

			const actions = document.createElement("div");
			actions.className = "cg-overview-row-actions";

			const muteBtn = document.createElement("button");
			muteBtn.type = "button";
			muteBtn.className = "cg-btn cg-btn--xs";
			muteBtn.setAttribute("data-action", item.muted ? "unmute" : "mute");
			muteBtn.textContent = item.muted ? labels.unmute : labels.mute;
			muteBtn.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				try {
					await deps.ctx.call("glossary.mute", { slug: item.slug, muted: !item.muted });
					await deps.refreshIndex();
				} catch {
					// Avoid unhandled rejection on failed mute click
				}
			});
			actions.appendChild(muteBtn);

			const editBtn = document.createElement("button");
			editBtn.type = "button";
			editBtn.className = "cg-btn cg-btn--xs";
			editBtn.setAttribute("data-action", "edit");
			editBtn.textContent = labels.edit;
			editBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				const latestEntries = deps.getSnapshot().entries;
				openDetailSurface(deps.ctx, {
					slug: item.slug,
					candidateSlugs: resolveSiblingSlugs(latestEntries, item),
					getIndexItem: (s) => deps.getSnapshot().entries.find((e) => e.slug === s),
					initialEdit: true,
					signal,
					labels: getLabels(),
					recordLookup: deps.recordLookup,
					onMutated: () => {
						void deps.refreshIndex();
					},
				});
			});
			actions.appendChild(editBtn);

			if (confirmingDeleteSlug === item.slug) {
				const confirmBtn = document.createElement("button");
				confirmBtn.type = "button";
				confirmBtn.className = "cg-btn cg-btn--xs cg-btn--danger";
				confirmBtn.setAttribute("data-action", "confirm-delete");
				confirmBtn.textContent = labels.confirmDelete;
				confirmBtn.addEventListener("click", async (ev) => {
					ev.stopPropagation();
					confirmingDeleteSlug = null;
					try {
						await deps.ctx.call("glossary.delete", { slug: item.slug });
						await deps.refreshIndex();
					} catch {
						// Avoid unhandled rejection on failed delete click
					}
				});
				actions.appendChild(confirmBtn);
			} else {
				const delBtn = document.createElement("button");
				delBtn.type = "button";
				delBtn.className = "cg-btn cg-btn--xs cg-btn--danger";
				delBtn.setAttribute("data-action", "delete");
				delBtn.textContent = labels.delete;
				delBtn.addEventListener("click", (ev) => {
					ev.stopPropagation();
					confirmingDeleteSlug = item.slug;
					renderList();
				});
				actions.appendChild(delBtn);
			}

			row.appendChild(actions);
			listHost.appendChild(row);
		}

		if (totalPages > 1) {
			const pager = document.createElement("div");
			pager.className = "cg-pagination";
			pager.setAttribute("data-testid", "overview-pagination");

			const prevBtn = document.createElement("button");
			prevBtn.type = "button";
			prevBtn.className = "cg-btn cg-btn--xs";
			prevBtn.textContent = "Previous";
			prevBtn.disabled = state.page <= 1;
			prevBtn.addEventListener("click", () => {
				if (state.page > 1) {
					state.page -= 1;
					renderList();
				}
			});
			pager.appendChild(prevBtn);

			const pageInfo = document.createElement("span");
			pageInfo.className = "cg-tabular";
			pageInfo.textContent = `Page ${state.page} of ${totalPages}`;
			pager.appendChild(pageInfo);

			const nextBtn = document.createElement("button");
			nextBtn.type = "button";
			nextBtn.className = "cg-btn cg-btn--xs";
			nextBtn.textContent = "Next";
			nextBtn.disabled = state.page >= totalPages;
			nextBtn.addEventListener("click", () => {
				if (state.page < totalPages) {
					state.page += 1;
					renderList();
				}
			});
			pager.appendChild(nextBtn);

			paginationHost.appendChild(pager);
		}
	};

	const unsubscribe = deps.subscribe(renderList);
	renderList();

	const onAbort = () => {
		if (searchTimer !== null) {
			clearTimeout(searchTimer);
			searchTimer = null;
		}
		unsubscribe();
	};
	signal.addEventListener("abort", onAbort, { once: true });

	return () => {
		signal.removeEventListener("abort", onAbort);
		onAbort();
	};
}
