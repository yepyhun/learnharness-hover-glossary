/**
 * Spoiler-safe DOM decorator for Flashcards `.fc-answer` containers.
 *
 * - Strict spoiler boundary: decorates ONLY text nodes inside `.fc-root .fc-answer`
 *   (covers review cards `.fc-review-card .fc-answer` and preview cards `.fc-preview-card .fc-answer`).
 *   Never touches question prose, card titles, buttons, inputs, or non-answer containers.
 * - Reuses `GlossaryMatcher.matchText` and emits spans matching host `.lh-plugin-inline-decorator`
 *   classes/attributes so host & glossary CSS and `GlossaryTooltipController` work seamlessly.
 * - Language-agnostic course-tag inference from nearby Flashcards headings / active deck labels
 *   against loaded glossary `courseTags` (zero hardcoded subject lists).
 * - Coalesced `MutationObserver` with revision/text-fingerprint tracking prevents loops and double-wrapping.
 */
import type { PluginInlineDecoratorEvent, PluginInlineDecoratorScope } from "learnharness-plugin-api";
import type { GlossaryMatchContext, GlossaryMatcher } from "./matcher.ts";
import { QUICK_ASK_MAX_CARD_CONTEXT_LEN } from "./quick-ask.ts";
import { foldText, type GlossaryIndexItem } from "./types.ts";

export const FLASHCARDS_ANSWER_SELECTOR = ".fc-root .fc-answer";
export const INLINE_DECORATOR_CLASS = "lh-plugin-inline-decorator";
export const GLOSSARY_DECORATOR_QUALIFIED_ID = "concept-glossary/glossary-terms";
export const FLASHCARDS_DECORATOR_SCOPE: PluginInlineDecoratorScope = "practice:settled";
export const DOM_DECORATED_ATTR = "data-cg-dom-decorated";
export const COURSE_TAGS_ATTR = "data-cg-course-tags";
export const GLOSSARY_SLUG_ATTR = "data-glossary-slug";
export const MATCH_GROUP_ATTR = "data-cg-match-group";
export const MATCHED_TEXT_ATTR = "data-cg-matched-text";
export const GROUP_HOVER_ATTR = "data-cg-group-hover";

const POINTER_FOCUS_SUPPRESSION_MS = 300;
const MAX_DECORATIONS_PER_RUN = 200;
const MATCH_GROUP_ID_RE = /^\d+$/;
const HIERARCHICAL_SUBTAG_SEP_RE = /^(?:\s*[\u2013\u2014\-:|/]\s+|:\s+)(.+)$/;

const GENERIC_COURSE_TAGS_FOLDED: ReadonlySet<string> = new Set(["general", "knowledge graph"]);

const TRANSPARENT_INLINE_TAGS: ReadonlySet<string> = new Set([
	"strong",
	"b",
	"em",
	"i",
	"u",
	"s",
	"del",
	"ins",
	"mark",
	"small",
	"abbr",
	"cite",
	"q",
	"dfn",
	"time",
	"var",
	"bdi",
	"bdo",
	"span",
]);

const SKIP_ELEMENT_TAGS: ReadonlySet<string> = new Set([
	"code",
	"pre",
	"a",
	"button",
	"input",
	"textarea",
	"select",
	"script",
	"style",
	"svg",
	"math",
	"kbd",
]);

const SIGNIFICANT_TOKEN_RE = /[\p{L}\p{N}]{3,}/gu;
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;
const TREE_ROW_SELECTOR = '.fc-tree-row, [data-plugin-tree-row], [role="treeitem"], li';
const DECK_OCCURRENCE_CHILD_RE = /^(deck:[^:]+):/;
const ARCHIVE_KEY_RE = /^archive(?::|$)/i;

export interface KnownCourseTag {
	readonly raw: string;
	readonly folded: string;
	readonly tokens: readonly string[];
	readonly parentFolded?: string;
	readonly parentRaw?: string;
	readonly suffixFolded?: string;
	readonly distinctSuffixTokens?: readonly string[];
}

export interface FlashcardsDecoratorDeps {
	getMatcher(): GlossaryMatcher;
	onEnter(event: PluginInlineDecoratorEvent, context?: GlossaryMatchContext): void;
	onLeave(event: PluginInlineDecoratorEvent): void;
	onActivate(event: PluginInlineDecoratorEvent, context?: GlossaryMatchContext): void;
	now?: () => number;
	rootDocument?: Document;
}

interface AnswerDecorationState {
	revision: number;
	textFingerprint: string;
	courseTagsKey: string;
	spanCount: number;
}

function extractSignificantTokens(folded: string): string[] {
	const tokens: string[] = [];
	const seen = new Set<string>();
	SIGNIFICANT_TOKEN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = SIGNIFICANT_TOKEN_RE.exec(folded)) !== null) {
		const tok = match[0];
		if (!seen.has(tok)) {
			seen.add(tok);
			tokens.push(tok);
		}
	}
	return tokens;
}

function commonPrefixLength(a: string, b: string): number {
	const limit = Math.min(a.length, b.length);
	let i = 0;
	while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
		i++;
	}
	return i;
}

/**
 * Language-agnostic token similarity check supporting exact matches and bounded
 * inflectional prefix overlap (min 5 shared leading chars and >= 70% of shorter token).
 */
function tokensMatch(a: string, b: string): boolean {
	if (a === b) return true;
	const minLen = Math.min(a.length, b.length);
	if (minLen < 5) return false;
	const prefixLen = commonPrefixLength(a, b);
	return prefixLen >= Math.max(5, Math.ceil(minLen * 0.7));
}

/**
 * Bounded 4+ char abbreviation prefix match used only as a secondary token match
 * for multi-token course tags after another token already matched strictly.
 */
function isAbbreviationPrefixMatch(tagTok: string, headingTok: string): boolean {
	return headingTok.length >= 4 && tagTok.length > headingTok.length && tagTok.startsWith(headingTok);
}

function containsWholeSubstring(haystack: string, needle: string): boolean {
	if (!needle || needle.length > haystack.length) return false;
	let start = 0;
	while (start <= haystack.length - needle.length) {
		const idx = haystack.indexOf(needle, start);
		if (idx < 0) return false;
		const leftOk = idx === 0 || !ALNUM_CHAR_RE.test(haystack[idx - 1]!);
		const rightIdx = idx + needle.length;
		const rightOk = rightIdx === haystack.length || !ALNUM_CHAR_RE.test(haystack[rightIdx]!);
		if (leftOk && rightOk) return true;
		start = idx + 1;
	}
	return false;
}

/** Collect distinct non-generic courseTags from loaded glossary index entries. */
export function collectKnownCourseTags(entries: readonly GlossaryIndexItem[]): KnownCourseTag[] {
	const byFolded = new Map<string, KnownCourseTag>();
	for (const entry of entries) {
		if (entry.muted || !Array.isArray(entry.courseTags)) continue;
		for (const rawTag of entry.courseTags) {
			if (typeof rawTag !== "string") continue;
			const cleaned = rawTag.replace(/\s+/g, " ").trim();
			if (!cleaned) continue;
			const folded = foldText(cleaned);
			if (!folded || GENERIC_COURSE_TAGS_FOLDED.has(folded) || byFolded.has(folded)) continue;
			const tokens = extractSignificantTokens(folded);
			if (tokens.length === 0) continue;
			byFolded.set(folded, { raw: cleaned, folded, tokens });
		}
	}

	const allBase = Array.from(byFolded.values());
	return allBase.map((tag) => {
		let rootParent: KnownCourseTag | undefined;
		let rootSuffixFolded: string | undefined;
		for (const candidate of allBase) {
			if (candidate.folded === tag.folded || candidate.folded.length >= tag.folded.length) continue;
			if (!tag.folded.startsWith(candidate.folded)) continue;
			const remainder = tag.folded.slice(candidate.folded.length);
			const sepMatch = HIERARCHICAL_SUBTAG_SEP_RE.exec(remainder);
			if (!sepMatch) continue;
			const suffix = sepMatch[1]!.trim();
			if (!suffix) continue;
			if (!rootParent || candidate.folded.length < rootParent.folded.length) {
				rootParent = candidate;
				rootSuffixFolded = suffix;
			}
		}
		if (!rootParent || !rootSuffixFolded) {
			return tag;
		}
		const rawSuffixTokens = extractSignificantTokens(rootSuffixFolded);
		const distinctSuffixTokens = rawSuffixTokens.filter(
			(st) => !rootParent!.tokens.some((pt) => tokensMatch(pt, st)),
		);
		return {
			...tag,
			parentFolded: rootParent.folded,
			parentRaw: rootParent.raw,
			suffixFolded: rootSuffixFolded,
			distinctSuffixTokens,
		};
	});
}

/**
 * Match candidate heading/deck text strings against known glossary course tags.
 * Pure, deterministic, and 100% language-agnostic (zero hardcoded subjects).
 */
export function matchCourseTagsFromTexts(
	texts: readonly string[],
	knownTags: readonly KnownCourseTag[],
): string[] {
	if (texts.length === 0 || knownTags.length === 0) return [];

	const knownByFolded = new Map<string, KnownCourseTag>();
	for (const tag of knownTags) {
		knownByFolded.set(tag.folded, tag);
	}
	const scored = new Map<string, { raw: string; score: number }>();

	for (const rawText of texts) {
		const cleaned = rawText.replace(/\s+/g, " ").trim();
		if (!cleaned) continue;
		const foldedHeading = foldText(cleaned);
		if (!foldedHeading) continue;
		const headingTokens = extractSignificantTokens(foldedHeading);

		for (const tag of knownTags) {
			let score = 0;

			// 1. Full folded tag appears as a bounded substring of heading (strongest signal)
			if (tag.folded.length >= 3 && containsWholeSubstring(foldedHeading, tag.folded)) {
				score = Math.max(score, 300 + tag.folded.length);
			}

			// 2. Concise heading/deck name is a bounded substring of a longer courseTag
			if (
				score === 0 &&
				foldedHeading.length >= 4 &&
				headingTokens.length >= 1 &&
				containsWholeSubstring(tag.folded, foldedHeading)
			) {
				score = Math.max(score, (tag.parentFolded ? 210 : 220) + foldedHeading.length);
			}

			// 3. Significant token / inflectional prefix overlap (+ bounded 4+ char abbreviation for multi-token tags)
			if (headingTokens.length > 0) {
				let strictOverlap = 0;
				let abbrevOverlap = 0;
				const usedHeadingTokens = new Set<string>();
				const unmatchedTagTokens: string[] = [];
				for (const tagTok of tag.tokens) {
					const strictHit = headingTokens.find(
						(hTok) => !usedHeadingTokens.has(hTok) && tokensMatch(tagTok, hTok),
					);
					if (strictHit !== undefined) {
						strictOverlap++;
						usedHeadingTokens.add(strictHit);
					} else {
						unmatchedTagTokens.push(tagTok);
					}
				}
				if (tag.tokens.length >= 2 && strictOverlap >= 1) {
					for (const tagTok of unmatchedTagTokens) {
						const abbrevHit = headingTokens.find(
							(hTok) =>
								!usedHeadingTokens.has(hTok) &&
								isAbbreviationPrefixMatch(tagTok, hTok),
						);
						if (abbrevHit !== undefined) {
							abbrevOverlap++;
							usedHeadingTokens.add(abbrevHit);
						}
					}
				}
				const totalOverlap = strictOverlap + abbrevOverlap;

				if (tag.parentFolded) {
					const suffixMatched =
						tag.distinctSuffixTokens && tag.distinctSuffixTokens.length > 0
							? tag.distinctSuffixTokens.every((st) =>
									headingTokens.some((ht) => tokensMatch(st, ht)),
								)
							: Boolean(tag.suffixFolded && containsWholeSubstring(foldedHeading, tag.suffixFolded));
					if (suffixMatched) {
						const parent = knownByFolded.get(tag.parentFolded);
						const isSingleTokenParent = parent !== undefined && parent.tokens.length === 1;
						const singleTokenParentMatch =
							isSingleTokenParent &&
							parent.tokens[0]!.length >= 5 &&
							headingTokens.some((ht) => tokensMatch(parent.tokens[0]!, ht));
						if (totalOverlap >= 2 || singleTokenParentMatch) {
							const subTagScore = isSingleTokenParent
								? Math.min(119, 110 + strictOverlap * 4 + abbrevOverlap * 2)
								: Math.min(219, 190 + strictOverlap * 4 + abbrevOverlap * 2);
							score = Math.max(score, subTagScore);
						}
					}
				} else if (totalOverlap >= 2) {
					const baseScore = totalOverlap === tag.tokens.length ? 220 : 200;
					score = Math.max(score, baseScore + strictOverlap * 10 + abbrevOverlap * 6);
				} else if (strictOverlap === 1 && tag.tokens.length === 1 && tag.tokens[0]!.length >= 5) {
					score = Math.max(score, 120 + tag.tokens[0]!.length);
				}
			}

			if (score > 0) {
				const prev = scored.get(tag.folded);
				if (!prev || score > prev.score) {
					scored.set(tag.folded, { raw: tag.raw, score });
				}
			}
		}
	}

	return Array.from(scored.values())
		.sort((a, b) => b.score - a.score || a.raw.localeCompare(b.raw))
		.map((item) => item.raw);
}

function isHiddenElement(el: Element): boolean {
	if ((el as HTMLElement).hidden === true) return true;
	if (el.hasAttribute("hidden")) return true;
	if (el.getAttribute("aria-hidden") === "true") return true;
	return false;
}

function collectVisibleTexts(root: ParentNode, selectors: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const selector of selectors) {
		const nodes = root.querySelectorAll(selector);
		for (let i = 0; i < nodes.length; i++) {
			const el = nodes[i]!;
			if (isHiddenElement(el)) continue;
			const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
			if (text && !seen.has(text)) {
				seen.add(text);
				out.push(text);
			}
		}
	}
	return out;
}

function isDeckOccurrenceKey(key: string): boolean {
	return key.startsWith("deck:") && !key.includes(":p:") && !key.includes(":cue:");
}

function findDeckLabelByKey(library: Element, deckKey: string): string | null {
	const candidates = library.querySelectorAll("[data-fc-occurrence], [data-plugin-tree-row]");
	for (let i = 0; i < candidates.length; i++) {
		const node = candidates[i]!;
		if (
			node.getAttribute("data-fc-occurrence") === deckKey ||
			node.getAttribute("data-plugin-tree-row") === deckKey
		) {
			const labelEl = node.querySelector(".fc-tree-label");
			const text = (labelEl?.textContent ?? "").replace(/\s+/g, " ").trim();
			if (text) return text;
		}
	}
	return null;
}

function resolveDeckLabelForRow(targetEl: Element, row: Element, library: Element): string | null {
	const occEl = targetEl.closest("[data-fc-occurrence]");
	const occKey =
		(occEl && row.contains(occEl) ? occEl.getAttribute("data-fc-occurrence") : null) ??
		row.getAttribute("data-fc-occurrence") ??
		row.getAttribute("data-plugin-tree-row") ??
		row.querySelector("[data-fc-occurrence]")?.getAttribute("data-fc-occurrence") ??
		null;

	if (occKey) {
		if (ARCHIVE_KEY_RE.test(occKey)) return null;
		const childMatch = DECK_OCCURRENCE_CHILD_RE.exec(occKey);
		if (childMatch) {
			return findDeckLabelByKey(library, childMatch[1]!);
		}
	}

	const labelEl = row.querySelector(".fc-tree-label");
	const text = (labelEl?.textContent ?? "").replace(/\s+/g, " ").trim();
	return text || null;
}

function collectVisibleDeckLabels(library: Element): string[] {
	const hasTreeAttrs =
		library.querySelector("[data-fc-occurrence], [data-plugin-tree-row]") !== null;
	if (!hasTreeAttrs) {
		return collectVisibleTexts(library, [".fc-tree-label"]);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	const labels = library.querySelectorAll(".fc-tree-label");
	for (let i = 0; i < labels.length; i++) {
		const labelEl = labels[i]!;
		if (isHiddenElement(labelEl)) continue;
		const container = labelEl.closest("[data-fc-occurrence], [data-plugin-tree-row]");
		if (!container || !library.contains(container) || isHiddenElement(container)) continue;

		const occAttr = container.getAttribute("data-fc-occurrence");
		const rowAttr = container.getAttribute("data-plugin-tree-row");
		if (occAttr !== null) {
			if (!isDeckOccurrenceKey(occAttr)) continue;
			const parentRow = container.closest("[data-plugin-tree-row]");
			if (parentRow && library.contains(parentRow) && isHiddenElement(parentRow)) continue;
		} else if (rowAttr !== null) {
			const depth = container.getAttribute("data-plugin-tree-depth");
			if (!isDeckOccurrenceKey(rowAttr) || (depth !== null && depth !== "0")) continue;
		} else {
			continue;
		}

		const text = (labelEl.textContent ?? "").replace(/\s+/g, " ").trim();
		if (text && !seen.has(text)) {
			seen.add(text);
			out.push(text);
		}
	}
	return out;
}

export interface InferCourseTagsOptions {
	readonly lastActivatedDeckLabel?: string | null;
}

/**
 * Infer relevant glossary courseTags for a `.fc-answer` element using tiered DOM locality:
 * 1. Headings inside the owning `.fc-root` (e.g. `.fc-review-title`, `.fc-dialog-heading`, deck title).
 * 1.5. Last deck row activated by click/keyboard inside `.fc-library`.
 * 2. Active/selected/checked deck labels or headings in `.fc-library`.
 * 2.5. Unambiguous single-course fallback when all visible `.fc-library .fc-tree-label` rows resolve to one courseTag.
 * 3. Top-level document heading / `document.title` fallback.
 */
export function inferCourseTagsForAnswer(
	answerEl: HTMLElement,
	knownTags: readonly KnownCourseTag[],
	options?: InferCourseTagsOptions,
): string[] {
	if (knownTags.length === 0) return [];
	const doc = answerEl.ownerDocument ?? (typeof document !== "undefined" ? document : null);

	// Tier 1: Local `.fc-root` headings (highest locality; never polluted by background decks)
	const fcRoot = typeof answerEl.closest === "function" ? answerEl.closest(".fc-root") : null;
	if (fcRoot) {
		const localTexts = collectVisibleTexts(fcRoot, [
			".fc-review-title",
			".fc-dialog-heading",
			".fc-deck-title",
			".fc-breadcrumb",
			"h1",
			"h2",
			"h3",
		]);
		const localMatch = matchCourseTagsFromTexts(localTexts, knownTags);
		if (localMatch.length > 0) return localMatch;
	}

	// Tier 1.5: Last deck row activated inside `.fc-library` (e.g. direct Review button click)
	const activatedDeckLabel = options?.lastActivatedDeckLabel?.trim();
	if (activatedDeckLabel) {
		const activatedMatch = matchCourseTagsFromTexts([activatedDeckLabel], knownTags);
		if (activatedMatch.length > 0) return activatedMatch;
	}

	if (!doc) return [];

	// Tier 2: Active / selected deck context inside `.fc-library`
	const library = doc.querySelector(".fc-library");
	if (library) {
		const libraryTexts = collectVisibleTexts(library, [
			".fc-deck-title",
			".fc-active-deck",
			'[aria-selected="true"] .fc-tree-label',
			'[aria-selected="true"]',
			'[aria-current="true"] .fc-tree-label',
			'[aria-current="page"] .fc-tree-label',
			"h1",
			"h2",
		]);
		// Checked deck rows in Flashcards library tree
		const checkboxes = library.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
		for (let i = 0; i < checkboxes.length; i++) {
			const box = checkboxes[i]!;
			if (!box.checked) continue;
			const row = box.closest(TREE_ROW_SELECTOR);
			const text = row && library.contains(row) ? resolveDeckLabelForRow(box, row, library) : null;
			if (text && !libraryTexts.includes(text)) {
				libraryTexts.push(text);
			}
		}
		const libraryMatch = matchCourseTagsFromTexts(libraryTexts, knownTags);
		if (libraryMatch.length > 0) return libraryMatch;

		// Tier 2.5: Unambiguous visible `.fc-library` deck-row fallback
		// (only when every visible deck row resolves to the same single root courseTag)
		const visibleDeckLabels = collectVisibleDeckLabels(library);
		if (visibleDeckLabels.length > 0) {
			const byRaw = new Map<string, KnownCourseTag>();
			for (const tag of knownTags) {
				byRaw.set(tag.raw, tag);
			}
			const distinctRoots = new Set<string>();
			let allMatched = true;
			for (const label of visibleDeckLabels) {
				const matched = matchCourseTagsFromTexts([label], knownTags);
				if (matched.length === 0) {
					allMatched = false;
					break;
				}
				const topTag = matched[0]!;
				const rootTag = byRaw.get(topTag)?.parentRaw ?? topTag;
				distinctRoots.add(rootTag);
				if (distinctRoots.size > 1) break;
			}
			if (allMatched && distinctRoots.size === 1) {
				return Array.from(distinctRoots);
			}
		}
	}

	// Tier 3: Document heading / title fallback
	const docTexts = collectVisibleTexts(doc, ["main h1", '[role="main"] h1', "h1"]);
	if (typeof doc.title === "string" && doc.title.trim()) {
		docTexts.push(doc.title.trim());
	}
	return matchCourseTagsFromTexts(docTexts, knownTags);
}

function isSkippedElement(el: Element): boolean {
	if (SKIP_ELEMENT_TAGS.has(el.tagName.toLowerCase())) return true;
	if (
		el.hasAttribute("data-katex") ||
		el.hasAttribute("data-plugin-decorator") ||
		el.hasAttribute(GLOSSARY_SLUG_ATTR) ||
		el.hasAttribute("data-lh-glossary-term") ||
		el.hasAttribute(DOM_DECORATED_ATTR)
	) {
		return true;
	}
	const classAttr = el.getAttribute("class");
	if (classAttr) {
		const classes = classAttr.trim().split(/\s+/);
		for (let i = 0; i < classes.length; i++) {
			const name = classes[i]!;
			if (
				name === "katex" ||
				name.startsWith("katex-") ||
				name === "math" ||
				name.startsWith("math-")
			) {
				return true;
			}
		}
	}
	return false;
}

interface RunTextSlice {
	readonly node: Text;
	readonly start: number;
	readonly end: number;
}

interface InlineRun {
	readonly text: string;
	readonly slices: readonly RunTextSlice[];
}

interface NodeSlice {
	readonly localStart: number;
	readonly localEnd: number;
	readonly key: string;
	readonly groupId: string | null;
	readonly matchedText: string | null;
	readonly tabbable: boolean;
}

/**
 * Partition descendant text nodes of `answerEl` into isolated inline text runs.
 * Transparent formatting elements (`strong`, `em`, `span`, etc.) flow across one run
 * without flushing; skipped subtrees (`code`, `a`, `.katex`, etc.) and all block/void/non-allowlisted
 * elements (including `sub`/`sup`, `br`, `li`) act as hard run boundaries.
 */
function collectInlineRuns(answerEl: HTMLElement): InlineRun[] {
	const runs: InlineRun[] = [];
	let currentSlices: RunTextSlice[] = [];
	let currentChunks: string[] = [];
	let currentLen = 0;

	const flush = () => {
		if (currentSlices.length === 0) return;
		const text = currentChunks.join("");
		if (text.trim().length > 0) {
			runs.push({ text, slices: currentSlices });
		}
		currentSlices = [];
		currentChunks = [];
		currentLen = 0;
	};

	const walkChildren = (parent: Node) => {
		const children = parent.childNodes;
		for (let i = 0; i < children.length; i++) {
			const child = children[i]!;
			const nt = child.nodeType;
			if (nt === 8) continue;
			if (nt === 3) {
				const value = child.nodeValue ?? "";
				if (value.length === 0) continue;
				const start = currentLen;
				const end = start + value.length;
				currentSlices.push({ node: child as Text, start, end });
				currentChunks.push(value);
				currentLen = end;
				continue;
			}
			if (nt === 1) {
				const el = child as Element;
				if (isSkippedElement(el)) {
					flush();
					continue;
				}
				if (TRANSPARENT_INLINE_TAGS.has(el.tagName.toLowerCase())) {
					walkChildren(el);
				} else {
					flush();
					walkChildren(el);
					flush();
				}
			}
		}
	};

	walkChildren(answerEl);
	flush();
	return runs;
}

/**
 * Cleanly remove all `[data-cg-dom-decorated="1"]` wrapper spans inside `root`
 * and normalize affected parent elements back into contiguous text nodes.
 */
export function unwrapElement(root: HTMLElement): number {
	const spans = Array.from(root.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`));
	if (spans.length === 0) return 0;
	const doc = root.ownerDocument ?? (typeof document !== "undefined" ? document : null);
	if (!doc) return 0;
	const dirtyParents = new Set<Node>();
	let removed = 0;
	for (const span of spans) {
		const parent = span.parentNode;
		if (!parent) continue;
		parent.replaceChild(doc.createTextNode(span.textContent ?? ""), span);
		dirtyParents.add(parent);
		removed++;
	}
	for (const parent of dirtyParents) {
		if (typeof (parent as Element).normalize === "function") {
			(parent as Element).normalize();
		}
	}
	return removed;
}

function targetElement(target: EventTarget | null): Element | null {
	if (!target || typeof target !== "object" || !("nodeType" in target)) return null;
	const node = target as Node;
	return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function normalizePointerType(value: unknown): "mouse" | "pen" | "touch" {
	if (value === "pen" || value === "touch") return value;
	return "mouse";
}

function parseStoredCourseTags(span: HTMLElement): string[] | undefined {
	const raw = span.getAttribute(COURSE_TAGS_ATTR);
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			const tags = parsed.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
			return tags.length > 0 ? tags : undefined;
		}
	} catch {
		// Ignore malformed attribute
	}
	return undefined;
}

/** Read inferred courseTags persisted on a decorated Flashcards span. */
export function getStoredCourseTags(el: HTMLElement | null | undefined): string[] | undefined {
	if (!el || typeof el.getAttribute !== "function") return undefined;
	return parseStoredCourseTags(el);
}

/**
 * Spoiler-safe card context extractor: reads trimmed text ONLY from the owning
 * Flashcards `.fc-answer` element (never question prose), bounded to <= maxLen chars.
 */
export function extractCardContextFromElement(
	el: HTMLElement | null | undefined,
	maxLen = QUICK_ASK_MAX_CARD_CONTEXT_LEN,
): string | undefined {
	if (!el || typeof el.closest !== "function") return undefined;
	const answerEl = el.closest(FLASHCARDS_ANSWER_SELECTOR) ?? el.closest(".fc-answer");
	if (!answerEl) return undefined;
	const raw = (answerEl.textContent ?? "")
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (!raw) return undefined;
	return raw.length <= maxLen ? raw : raw.slice(0, maxLen).trim();
}

export class FlashcardsGlossaryDecorator {
	private readonly deps: FlashcardsDecoratorDeps;
	private readonly now: () => number;
	private readonly doc: Document | null;

	private knownCourseTags: KnownCourseTag[] = [];
	private revision = 0;
	private disposed = false;
	private mutating = false;
	private sweepScheduled = false;

	private observer: MutationObserver | null = null;
	private readonly trackedAnswers = new Set<HTMLElement>();
	private readonly answerState = new WeakMap<HTMLElement, AnswerDecorationState>();

	private nextMatchGroupId = 0;
	private hoveredSpan: HTMLElement | null = null;
	private hoveredGroupSpans: HTMLElement[] = [];
	private hoveredInput: PluginInlineDecoratorEvent["inputType"] = "mouse";
	private focusedSpan: HTMLElement | null = null;
	private focusedGroupSpans: HTMLElement[] = [];
	private pointerDownActive = false;
	private lastPointerInteractionAt = -Infinity;
	private lastPointerType: "mouse" | "pen" | "touch" = "mouse";
	private lastActivatedDeckLabel: string | null = null;

	constructor(deps: FlashcardsDecoratorDeps) {
		this.deps = deps;
		this.now = deps.now ?? (() => Date.now());
		this.doc = deps.rootDocument ?? (typeof document !== "undefined" ? document : null);

		if (this.doc) {
			this.attachListeners(this.doc);
			this.attachObserver(this.doc);
			this.sweep();
		}
	}

	updateIndex(entries: readonly GlossaryIndexItem[]): void {
		if (this.disposed) return;
		this.knownCourseTags = collectKnownCourseTags(entries);
		this.revision++;
		this.sweep();
	}

	private trackAnswer(answerEl: HTMLElement): void {
		if (this.trackedAnswers.has(answerEl)) return;
		this.trackedAnswers.add(answerEl);
		answerEl.addEventListener("keydown", this.onKeyDownActivate);
	}

	private untrackAnswer(answerEl: HTMLElement): void {
		if (!this.trackedAnswers.has(answerEl)) return;
		this.trackedAnswers.delete(answerEl);
		this.answerState.delete(answerEl);
		answerEl.removeEventListener("keydown", this.onKeyDownActivate);
	}

	/** Synchronously scan and decorate all live `.fc-root .fc-answer` elements in the document. */
	sweep(): void {
		if (this.disposed || !this.doc) return;

		// Prune any disconnected tracked answers first
		for (const tracked of Array.from(this.trackedAnswers)) {
			if (!tracked.isConnected) {
				this.untrackAnswer(tracked);
			}
		}

		this.pruneDetachedInteractions();

		const answers = this.doc.querySelectorAll<HTMLElement>(FLASHCARDS_ANSWER_SELECTOR);
		if (answers.length === 0) return;

		const matcher = this.deps.getMatcher();
		for (let i = 0; i < answers.length; i++) {
			this.decorateAnswer(answers[i]!, matcher);
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.sweepScheduled = false;

		if (this.observer) {
			this.observer.disconnect();
			this.observer = null;
		}

		this.clearHover();
		this.clearFocus();
		this.lastActivatedDeckLabel = null;

		if (this.doc) {
			this.detachListeners(this.doc);
			this.mutating = true;
			try {
				for (const tracked of Array.from(this.trackedAnswers)) {
					tracked.removeEventListener("keydown", this.onKeyDownActivate);
					unwrapElement(tracked);
				}
				const remaining = this.doc.querySelectorAll<HTMLElement>(FLASHCARDS_ANSWER_SELECTOR);
				for (let i = 0; i < remaining.length; i++) {
					unwrapElement(remaining[i]!);
				}
			} finally {
				this.mutating = false;
			}
		}

		this.trackedAnswers.clear();
	}

	private scheduleSweep(): void {
		if (this.disposed || this.sweepScheduled || !this.doc) return;
		this.sweepScheduled = true;
		const run = () => {
			this.sweepScheduled = false;
			if (!this.disposed) {
				this.sweep();
			}
		};
		if (typeof queueMicrotask === "function") {
			queueMicrotask(run);
		} else {
			void Promise.resolve().then(run);
		}
	}

	private attachObserver(doc: Document): void {
		const target = doc.body;
		if (!target) return;
		const ObserverCtor =
			doc.defaultView?.MutationObserver ??
			(typeof MutationObserver !== "undefined" ? MutationObserver : undefined);
		if (typeof ObserverCtor !== "function") return;

		this.observer = new ObserverCtor(() => {
			if (this.disposed || this.mutating) return;
			// Fast-path early exit when outside Flashcards (0 overhead on chat/overview/settings)
			if (this.trackedAnswers.size === 0 && !doc.querySelector(FLASHCARDS_ANSWER_SELECTOR)) {
				return;
			}
			this.scheduleSweep();
		});
		this.observer.observe(target, { childList: true, subtree: true });
	}

	private decorateAnswer(answerEl: HTMLElement, matcher: GlossaryMatcher): void {
		if (!answerEl.isConnected) return;
		const doc = answerEl.ownerDocument ?? this.doc;
		if (!doc) return;

		const textFingerprint = answerEl.textContent ?? "";
		if (!textFingerprint.trim()) {
			const prev = this.answerState.get(answerEl);
			if (prev && prev.spanCount > 0) {
				this.runMuted(() => {
					unwrapElement(answerEl);
				});
			}
			this.untrackAnswer(answerEl);
			return;
		}

		const inferredTags = inferCourseTagsForAnswer(answerEl, this.knownCourseTags, {
			lastActivatedDeckLabel: this.lastActivatedDeckLabel,
		});
		const courseTagsKey = inferredTags.join("\u001f");
		const prev = this.answerState.get(answerEl);

		if (
			prev &&
			prev.revision === this.revision &&
			prev.textFingerprint === textFingerprint &&
			prev.courseTagsKey === courseTagsKey
		) {
			// Verify wrappers were not stripped by an external re-render with identical text
			const hasExistingSpans =
				prev.spanCount === 0 || answerEl.querySelector(`span[${DOM_DECORATED_ATTR}="1"]`) !== null;
			if (hasExistingSpans) return;
		}

		const matchContext: GlossaryMatchContext | undefined =
			inferredTags.length > 0 ? { courseTags: inferredTags } : undefined;
		const serializedCourseTags = inferredTags.length > 0 ? JSON.stringify(inferredTags) : null;

		let createdSpans = 0;
		this.runMuted(() => {
			// Clear active interactions if they belong to this answer before unwrapping
			if (this.hoveredSpan && answerEl.contains(this.hoveredSpan)) {
				this.clearHover();
			}
			if (this.focusedSpan && answerEl.contains(this.focusedSpan)) {
				this.clearFocus();
			}

			unwrapElement(answerEl);

			// Collect isolated inline text runs first (never mutate DOM while traversing)
			const runs = collectInlineRuns(answerEl);
			const slicesByNode = new Map<Text, NodeSlice[]>();

			for (const run of runs) {
				const ranges = matcher.matchText(run.text, matchContext);
				if (ranges.length === 0) continue;

				let cursor = 0;
				let countForRun = 0;

				for (const range of ranges) {
					if (countForRun >= MAX_DECORATIONS_PER_RUN) break;
					if (
						range.start < cursor ||
						range.end <= range.start ||
						range.end > run.text.length ||
						!range.key
					) {
						continue;
					}

					const overlapping: Array<{
						slice: RunTextSlice;
						localStart: number;
						localEnd: number;
						text: string;
					}> = [];
					for (let i = 0; i < run.slices.length; i++) {
						const s = run.slices[i]!;
						if (s.end <= range.start) continue;
						if (s.start >= range.end) break;
						const localStart = Math.max(range.start, s.start) - s.start;
						const localEnd = Math.min(range.end, s.end) - s.start;
						if (localEnd <= localStart) continue;
						const nodeText = s.node.nodeValue ?? "";
						overlapping.push({
							slice: s,
							localStart,
							localEnd,
							text: nodeText.slice(localStart, localEnd),
						});
					}
					if (overlapping.length === 0) continue;

					if (overlapping.length === 1) {
						const only = overlapping[0]!;
						let list = slicesByNode.get(only.slice.node);
						if (!list) {
							list = [];
							slicesByNode.set(only.slice.node, list);
						}
						list.push({
							localStart: only.localStart,
							localEnd: only.localEnd,
							key: range.key,
							groupId: null,
							matchedText: null,
							tabbable: true,
						});
					} else {
						const groupId = String(++this.nextMatchGroupId);
						const fullMatchedText = run.text.slice(range.start, range.end);
						let tabbableIdx = overlapping.findIndex((o) => o.text.trim().length > 0);
						if (tabbableIdx < 0) tabbableIdx = 0;
						for (let j = 0; j < overlapping.length; j++) {
							const seg = overlapping[j]!;
							let list = slicesByNode.get(seg.slice.node);
							if (!list) {
								list = [];
								slicesByNode.set(seg.slice.node, list);
							}
							list.push({
								localStart: seg.localStart,
								localEnd: seg.localEnd,
								key: range.key,
								groupId,
								matchedText: fullMatchedText,
								tabbable: j === tabbableIdx,
							});
						}
					}

					cursor = range.end;
					countForRun++;
				}
			}

			for (const [textNode, nodeSlices] of slicesByNode.entries()) {
				const parent = textNode.parentNode;
				if (!parent) continue;
				const text = textNode.nodeValue ?? "";
				nodeSlices.sort((a, b) => a.localStart - b.localStart);

				const frag = doc.createDocumentFragment();
				let cursor = 0;
				let emittedForNode = 0;

				for (const ns of nodeSlices) {
					if (ns.localStart < cursor || ns.localEnd <= ns.localStart || ns.localEnd > text.length) {
						continue;
					}
					if (ns.localStart > cursor) {
						frag.appendChild(doc.createTextNode(text.slice(cursor, ns.localStart)));
					}
					const span = doc.createElement("span");
					span.className = INLINE_DECORATOR_CLASS;
					span.setAttribute("data-plugin-decorator", GLOSSARY_DECORATOR_QUALIFIED_ID);
					span.setAttribute("data-decorator-key", ns.key);
					span.setAttribute("data-decorator-scope", FLASHCARDS_DECORATOR_SCOPE);
					span.setAttribute(GLOSSARY_SLUG_ATTR, ns.key);
					span.setAttribute(DOM_DECORATED_ATTR, "1");
					if (ns.tabbable) {
						span.setAttribute("tabindex", "0");
					}
					if (serializedCourseTags) {
						span.setAttribute(COURSE_TAGS_ATTR, serializedCourseTags);
					}
					if (ns.groupId !== null) {
						span.setAttribute(MATCH_GROUP_ATTR, ns.groupId);
					}
					if (ns.matchedText !== null) {
						span.setAttribute(MATCHED_TEXT_ATTR, ns.matchedText);
					}
					span.textContent = text.slice(ns.localStart, ns.localEnd);
					frag.appendChild(span);

					cursor = ns.localEnd;
					emittedForNode++;
					createdSpans++;
				}

				if (emittedForNode === 0) continue;
				if (cursor < text.length) {
					frag.appendChild(doc.createTextNode(text.slice(cursor)));
				}
				parent.replaceChild(frag, textNode);
			}
		});

		this.trackAnswer(answerEl);
		this.answerState.set(answerEl, {
			revision: this.revision,
			textFingerprint: answerEl.textContent ?? "",
			courseTagsKey,
			spanCount: createdSpans,
		});
	}

	private runMuted(fn: () => void): void {
		this.mutating = true;
		try {
			fn();
		} finally {
			// Drain mutation records generated by our own DOM updates so observer never loops
			try {
				this.observer?.takeRecords();
			} catch {
				// Synthetic observers may not implement takeRecords
			}
			this.mutating = false;
		}
	}

	private findDecoratedSpan(target: EventTarget | null): HTMLElement | null {
		const el = targetElement(target);
		if (!el || typeof el.closest !== "function") return null;
		const span = el.closest(`span[${DOM_DECORATED_ATTR}="1"]`) as HTMLElement | null;
		if (!span) return null;
		if (!span.closest(FLASHCARDS_ANSWER_SELECTOR)) return null;
		if (span.closest("button, a, summary")) return null;
		return span;
	}

	private getMatchGroupKey(span: HTMLElement): string | null {
		const val = span.getAttribute(MATCH_GROUP_ATTR);
		return val && MATCH_GROUP_ID_RE.test(val) ? val : null;
	}

	private isSameMatch(a: HTMLElement | null, b: HTMLElement | null): boolean {
		if (!a || !b) return false;
		if (a === b) return true;
		const groupA = this.getMatchGroupKey(a);
		if (!groupA) return false;
		const groupB = this.getMatchGroupKey(b);
		if (groupA !== groupB) return false;
		const answerA = typeof a.closest === "function" ? a.closest(".fc-answer") : null;
		const answerB = typeof b.closest === "function" ? b.closest(".fc-answer") : null;
		return answerA !== null && answerA === answerB;
	}

	private getGroupSpans(span: HTMLElement): HTMLElement[] {
		const groupId = this.getMatchGroupKey(span);
		if (!groupId) return [span];
		const answer = typeof span.closest === "function" ? span.closest(".fc-answer") : null;
		if (!answer) return [span];
		const matches = answer.querySelectorAll<HTMLElement>(
			`span[${DOM_DECORATED_ATTR}="1"][${MATCH_GROUP_ATTR}="${groupId}"]`,
		);
		return matches.length > 0 ? Array.from(matches) : [span];
	}

	private resolveGroupAnchor(span: HTMLElement): HTMLElement {
		const groupSpans = this.getGroupSpans(span);
		if (groupSpans.length <= 1) return span;
		let best = groupSpans[0]!;
		let bestLen = (best.textContent ?? "").trim().length;
		for (let i = 1; i < groupSpans.length; i++) {
			const candidate = groupSpans[i]!;
			const len = (candidate.textContent ?? "").trim().length;
			if (len > bestLen) {
				best = candidate;
				bestLen = len;
			}
		}
		return best;
	}

	private buildEventPayload(
		span: HTMLElement,
		inputType: PluginInlineDecoratorEvent["inputType"],
	): { detail: PluginInlineDecoratorEvent; context?: GlossaryMatchContext } | null {
		const key =
			span.getAttribute("data-decorator-key") || span.getAttribute(GLOSSARY_SLUG_ATTR) || "";
		if (!key) return null;
		const courseTags = parseStoredCourseTags(span);
		const anchor = this.resolveGroupAnchor(span);
		const matchedText = span.getAttribute(MATCHED_TEXT_ATTR) || span.textContent || "";
		return {
			detail: {
				element: anchor,
				key,
				matchedText,
				scope: FLASHCARDS_DECORATOR_SCOPE,
				inputType,
			},
			...(courseTags ? { context: { courseTags } } : {}),
		};
	}

	private clearHover(): void {
		if (!this.hoveredSpan) return;
		const span = this.hoveredSpan;
		const input = this.hoveredInput;
		const prevGroup = this.hoveredGroupSpans;
		this.hoveredSpan = null;
		this.hoveredGroupSpans = [];
		for (const s of prevGroup) {
			if (!this.focusedGroupSpans.includes(s)) {
				s.removeAttribute(GROUP_HOVER_ATTR);
			}
		}
		const payload = this.buildEventPayload(span, input);
		if (payload) {
			this.deps.onLeave(payload.detail);
		}
	}

	private clearFocus(): void {
		if (!this.focusedSpan) return;
		const span = this.focusedSpan;
		const prevGroup = this.focusedGroupSpans;
		this.focusedSpan = null;
		this.focusedGroupSpans = [];
		for (const s of prevGroup) {
			if (!this.hoveredGroupSpans.includes(s)) {
				s.removeAttribute(GROUP_HOVER_ATTR);
			}
		}
		const payload = this.buildEventPayload(span, "keyboard");
		if (payload) {
			this.deps.onLeave(payload.detail);
		}
	}

	private pruneDetachedInteractions(): void {
		if (this.hoveredSpan && !this.hoveredSpan.isConnected) {
			this.clearHover();
		}
		if (this.focusedSpan && !this.focusedSpan.isConnected) {
			this.clearFocus();
		}
	}

	private setLastActivatedDeckLabel(nextLabel: string | null): void {
		if (nextLabel !== this.lastActivatedDeckLabel) {
			this.lastActivatedDeckLabel = nextLabel;
			if (this.trackedAnswers.size > 0) {
				this.scheduleSweep();
			}
		}
	}

	private captureActivatedDeck(target: EventTarget | null): void {
		const el = targetElement(target);
		if (!el || typeof el.closest !== "function") return;
		const library = el.closest(".fc-library");
		if (!library) return;

		const row = el.closest(TREE_ROW_SELECTOR) ?? el.closest(".fc-tree-row-content");
		if (row && library.contains(row)) {
			this.setLastActivatedDeckLabel(resolveDeckLabelForRow(el, row, library));
			return;
		}

		// Non-row controls inside `.fc-library` (e.g. `.fc-scope-actions` "Review all" / "Review selected")
		// clear stale activated deck state so Tier 2 / Tier 2.5 govern cleanly.
		if (el.closest(".fc-scope-actions, button, [role='button'], a")) {
			this.setLastActivatedDeckLabel(null);
		}
	}

	private readonly onDocLibraryClick = (event: Event) => {
		if (this.disposed) return;
		this.captureActivatedDeck(event.target);
	};

	private readonly onDocLibraryKeyDown = (event: Event) => {
		if (this.disposed) return;
		const keyEvent = event as KeyboardEvent;
		if (
			keyEvent.repeat ||
			keyEvent.isComposing ||
			keyEvent.altKey ||
			keyEvent.ctrlKey ||
			keyEvent.metaKey
		) {
			return;
		}
		if (keyEvent.key !== "Enter" && keyEvent.key !== " ") return;
		this.captureActivatedDeck(event.target);
	};

	private readonly onDocPointerDown = (event: Event) => {
		this.pointerDownActive = true;
		this.lastPointerInteractionAt = this.now();
		this.lastPointerType = normalizePointerType((event as PointerEvent).pointerType);
	};

	private readonly onDocPointerEnd = () => {
		this.pointerDownActive = false;
		this.lastPointerInteractionAt = this.now();
	};

	private readonly onDocKeyDownSuppression = (event: Event) => {
		if ((event as KeyboardEvent).repeat) return;
		this.pointerDownActive = false;
		this.lastPointerInteractionAt = -Infinity;
	};

	private readonly onPointerEnterDelegated = (event: Event) => {
		if (this.disposed) return;
		const pointerEvent = event as PointerEvent;
		if (
			this.pointerDownActive &&
			typeof pointerEvent.buttons === "number" &&
			pointerEvent.buttons === 0
		) {
			this.pointerDownActive = false;
			this.lastPointerInteractionAt = this.now();
		}
		if (
			this.pointerDownActive ||
			(typeof pointerEvent.buttons === "number" && pointerEvent.buttons !== 0)
		) {
			return;
		}
		const span = this.findDecoratedSpan(event.target);
		if (!span) return;
		if (this.isSameMatch(span, this.hoveredSpan)) {
			this.hoveredSpan = span;
			return;
		}
		const related = targetElement((event as MouseEvent).relatedTarget);
		if (related && span.contains(related)) return;

		if (this.hoveredSpan) {
			this.clearHover();
		}
		const inputType =
			"pointerType" in pointerEvent && pointerEvent.pointerType
				? normalizePointerType(pointerEvent.pointerType)
				: this.lastPointerType;
		const payload = this.buildEventPayload(span, inputType);
		if (!payload) return;
		this.hoveredSpan = span;
		this.hoveredInput = inputType;
		if (inputType !== "touch") {
			const groupSpans = this.getGroupSpans(span);
			if (groupSpans.length > 1) {
				this.hoveredGroupSpans = groupSpans;
				for (const s of groupSpans) {
					s.setAttribute(GROUP_HOVER_ATTR, "1");
				}
			} else {
				this.hoveredGroupSpans = [];
			}
		} else {
			this.hoveredGroupSpans = [];
		}
		this.deps.onEnter(payload.detail, payload.context);
	};

	private readonly onPointerLeaveDelegated = (event: Event) => {
		if (this.disposed) return;
		const span = this.findDecoratedSpan(event.target);
		if (!span || !this.isSameMatch(span, this.hoveredSpan)) return;
		const related = targetElement((event as MouseEvent).relatedTarget);
		if (related && span.contains(related)) return;
		const relatedSpan = related ? this.findDecoratedSpan(related) : null;
		if (relatedSpan && this.isSameMatch(span, relatedSpan)) return;
		this.clearHover();
	};

	private readonly onFocusIn = (event: Event) => {
		if (this.disposed) return;
		const span = this.findDecoratedSpan(event.target);
		if (!span) return;
		if (
			this.pointerDownActive ||
			this.now() - this.lastPointerInteractionAt < POINTER_FOCUS_SUPPRESSION_MS
		) {
			return;
		}
		if (this.isSameMatch(span, this.focusedSpan)) {
			this.focusedSpan = span;
			return;
		}
		if (this.focusedSpan) {
			this.clearFocus();
		}
		const payload = this.buildEventPayload(span, "keyboard");
		if (!payload) return;
		this.focusedSpan = span;
		const groupSpans = this.getGroupSpans(span);
		if (groupSpans.length > 1) {
			this.focusedGroupSpans = groupSpans;
			for (const s of groupSpans) {
				s.setAttribute(GROUP_HOVER_ATTR, "1");
			}
		} else {
			this.focusedGroupSpans = [];
		}
		this.deps.onEnter(payload.detail, payload.context);
	};

	private readonly onFocusOut = (event: Event) => {
		if (this.disposed) return;
		const span = this.findDecoratedSpan(event.target);
		if (!span || !this.isSameMatch(span, this.focusedSpan)) return;
		const related = targetElement((event as FocusEvent).relatedTarget);
		const relatedSpan = related ? this.findDecoratedSpan(related) : null;
		if (relatedSpan && this.isSameMatch(span, relatedSpan)) return;
		this.clearFocus();
	};

	private readonly onClick = (event: Event) => {
		if (this.disposed) return;
		const span = this.findDecoratedSpan(event.target);
		if (!span) return;
		const view = this.doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
		const selection = view?.getSelection?.();
		if (selection && !selection.isCollapsed) return;
		const payload = this.buildEventPayload(span, this.lastPointerType);
		if (!payload) return;
		this.deps.onActivate(payload.detail, payload.context);
	};

	private readonly onKeyDownActivate = (event: Event) => {
		if (this.disposed) return;
		const keyEvent = event as KeyboardEvent;
		if (
			keyEvent.defaultPrevented ||
			keyEvent.isComposing ||
			keyEvent.altKey ||
			keyEvent.ctrlKey ||
			keyEvent.metaKey
		) {
			return;
		}
		if (keyEvent.key !== "Enter" && keyEvent.key !== " ") return;
		const span = this.findDecoratedSpan(event.target);
		if (!span) return;
		const payload = this.buildEventPayload(span, "keyboard");
		if (!payload) return;
		keyEvent.preventDefault();
		keyEvent.stopPropagation();
		this.deps.onActivate(payload.detail, payload.context);
	};

	private attachListeners(doc: Document): void {
		doc.addEventListener("pointerdown", this.onDocPointerDown, true);
		doc.addEventListener("pointerup", this.onDocPointerEnd, true);
		doc.addEventListener("pointercancel", this.onDocPointerEnd, true);
		doc.addEventListener("keydown", this.onDocKeyDownSuppression, true);
		doc.addEventListener("click", this.onDocLibraryClick, true);
		doc.addEventListener("keydown", this.onDocLibraryKeyDown, true);
		doc.addEventListener("pointerover", this.onPointerEnterDelegated);
		doc.addEventListener("mouseover", this.onPointerEnterDelegated);
		doc.addEventListener("pointerout", this.onPointerLeaveDelegated);
		doc.addEventListener("mouseout", this.onPointerLeaveDelegated);
		doc.addEventListener("focusin", this.onFocusIn);
		doc.addEventListener("focusout", this.onFocusOut);
		doc.addEventListener("click", this.onClick);
	}

	private detachListeners(doc: Document): void {
		doc.removeEventListener("pointerdown", this.onDocPointerDown, true);
		doc.removeEventListener("pointerup", this.onDocPointerEnd, true);
		doc.removeEventListener("pointercancel", this.onDocPointerEnd, true);
		doc.removeEventListener("keydown", this.onDocKeyDownSuppression, true);
		doc.removeEventListener("click", this.onDocLibraryClick, true);
		doc.removeEventListener("keydown", this.onDocLibraryKeyDown, true);
		doc.removeEventListener("pointerover", this.onPointerEnterDelegated);
		doc.removeEventListener("mouseover", this.onPointerEnterDelegated);
		doc.removeEventListener("pointerout", this.onPointerLeaveDelegated);
		doc.removeEventListener("mouseout", this.onPointerLeaveDelegated);
		doc.removeEventListener("focusin", this.onFocusIn);
		doc.removeEventListener("focusout", this.onFocusOut);
		doc.removeEventListener("click", this.onClick);
	}
}
