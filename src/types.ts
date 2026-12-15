/**
 * Core domain types, bounds, and pure normalization helpers for concept-glossary.
 * Zero external dependencies — shared safely by frontend and backend bundles.
 */

export const GLOSSARY_STORE_VERSION = 1 as const;

/** Host-validated notification topic (matches LearnHarness `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`). */
export const GLOSSARY_UPDATED_TOPIC = "glossary.updated";

export const MAX_TERM_LEN = 120;
export const MAX_SENSE_LABEL_LEN = 48;
export const MAX_QUICK_SUMMARY_LEN = 180;
export const MAX_LOCALE_LABEL_LEN = 120;
export const MAX_DETAIL_MARKDOWN_LEN = 2000;
export const MAX_DETAIL_NEAR_CAP_GUARD = 120;
export const MAX_COURSE_TAG_LEN = 80;
export const MAX_COURSE_DETAILS = 20;
export const MAX_ALIASES = 16;
export const MAX_PROCESS_STEPS = 12;
export const MAX_STEP_LEN = 240;
export const MAX_SOURCES = 10;
export const MAX_EXCERPT_LEN = 400;
export const MAX_CHAT_TITLE_LEN = 160;
export const MAX_SLUG_LEN = 96;

export const LOOKUP_COOLDOWN_MS = 30 * 60 * 1000;
export const MOST_LOOKED_UP_THRESHOLD = 3;

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);

export type GlossaryKind = "concept" | "process";
export type GlossarySummaryOrigin = "seed" | "llm" | "user";

export interface GlossaryCourseDetail {
	courseTag: string;
	markdown: string;
	updatedAt: string;
}

export interface GlossarySource {
	chatId: string;
	messageId?: string;
	chatTitle?: string;
	courseTag?: string;
	excerpt?: string;
	addedAt: string;
}

export interface GlossaryEntry {
	slug: string;
	term: string;
	senseLabel?: string;
	kind: GlossaryKind;
	aliases: string[];
	strictCase?: boolean;
	quickSummary: string;
	summaryOrigin?: GlossarySummaryOrigin;
	processSteps?: string[];
	detailsByCourse: GlossaryCourseDetail[];
	sources: GlossarySource[];
	muted: boolean;
	lookupCount: number;
	lastLookedUpAt?: string;
	createdAt: string;
	updatedAt: string;
}

export interface GlossaryWatermarks {
	chatMessages: Record<string, number>;
	sideChatMessages: Record<string, number>;
	seededChats: Record<string, string>;
}

export interface GlossaryStoreData {
	version: typeof GLOSSARY_STORE_VERSION;
	entries: Record<string, GlossaryEntry>;
	watermarks: GlossaryWatermarks;
}

export interface GlossaryIndexItem {
	slug: string;
	term: string;
	senseLabel?: string;
	kind: GlossaryKind;
	aliases: string[];
	strictCase?: boolean;
	quickSummary: string;
	courseTags: string[];
	chatIds?: string[];
	muted: boolean;
	lookupCount: number;
	lastLookedUpAt?: string;
	updatedAt: string;
}

export interface GlossaryUiLabels {
	concept: string;
	process: string;
	askAboutIt: string;
	askInSideChat: string;
	mute: string;
	unmute: string;
	alreadyKnow: string;
	muted: string;
	lookedUpCount: string;
	summaryHeading: string;
	detailedNotesHeading: string;
	processStepsHeading: string;
	sourcesHeading: string;
	edit: string;
	delete: string;
	confirmDelete: string;
	save: string;
	cancel: string;
	addConcept: string;
	searchPlaceholder: string;
	mostLookedUp: string;
	filterAll: string;
	filterMuted: string;
	allCourses: string;
	addToGlossary: string;
	openSourceChat: string;
	openChat: string;
	emptyState: string;
	otherMeanings: string;
	senseLabelField: string;
	senseDisambiguateHint: string;
	quickAsk: string;
	quickAskPlaceholder: string;
	quickAskSend: string;
	quickAskThinking: string;
	quickAskAppendNote: string;
	quickAskAppended: string;
	quickAskError: string;
}

export const DEFAULT_GLOSSARY_LABELS: Readonly<GlossaryUiLabels> = Object.freeze({
	concept: "Concept",
	process: "Process",
	askAboutIt: "Ask about it",
	askInSideChat: "Ask in side-chat",
	mute: "Mute",
	unmute: "Unmute",
	alreadyKnow: "Already know (mute)",
	muted: "Muted",
	lookedUpCount: "Looked up {count}\u00d7",
	summaryHeading: "Summary",
	detailedNotesHeading: "Detailed Notes",
	processStepsHeading: "Process Steps",
	sourcesHeading: "Sources",
	edit: "Edit",
	delete: "Delete",
	confirmDelete: "Confirm delete",
	save: "Save",
	cancel: "Cancel",
	addConcept: "+ Add concept",
	searchPlaceholder: "Search concepts, aliases, or notes...",
	mostLookedUp: "Most looked up",
	filterAll: "All",
	filterMuted: "Muted",
	allCourses: "All courses",
	addToGlossary: "+ Glossary",
	openSourceChat: "Open source chat",
	openChat: "Open chat",
	emptyState: "No concepts yet. Study a session or add your first concept.",
	otherMeanings: "Other meanings",
	senseLabelField: "Sense / context label",
	senseDisambiguateHint: "Optional short qualifier when a term has multiple meanings",
	quickAsk: "Quick Ask",
	quickAskPlaceholder: "Ask a quick question about this concept...",
	quickAskSend: "Send",
	quickAskThinking: "Thinking...",
	quickAskAppendNote: "Append to notes",
	quickAskAppended: "Appended",
	quickAskError: "Could not get an answer.",
});

export interface GlossaryIndexResponse {
	revision: number;
	entries: GlossaryIndexItem[];
	labels?: Partial<GlossaryUiLabels>;
	loadError?: string;
}

export interface GlossaryUpsertInput {
	slug?: string;
	term: string;
	senseLabel?: string;
	kind?: GlossaryKind;
	aliases?: string[];
	strictCase?: boolean;
	quickSummary: string;
	summaryOrigin?: GlossarySummaryOrigin;
	processSteps?: string[];
	/** Alias for processSteps accepted from tools/extractors. */
	steps?: string[];
	/** Single course detail markdown to append/update under courseTag. */
	detail?: string;
	courseTag?: string;
	detailsByCourse?: Array<{
		courseTag: string;
		markdown: string;
		updatedAt?: string;
	}>;
	source?: Omit<GlossarySource, "addedAt"> & { addedAt?: string };
	sources?: GlossarySource[];
	muted?: boolean;
	/** Preserve existing quickSummary when merging background auto-extracted data. */
	preserveExistingSummary?: boolean;
	/** Replace aliases/processSteps/detailsByCourse instead of merging (manual Edit form). */
	replaceCollections?: boolean;
	/** Optimistic concurrency guard: must match existing.updatedAt when editing. */
	expectedUpdatedAt?: string;
	/** Optimistic concurrency guard: must match entryEditFingerprint(existing) when editing. */
	expectedFingerprint?: string;
}

export interface GlossaryRecordLookupResult {
	recorded: boolean;
	lookupCount?: number;
	lastLookedUpAt?: string;
	reason?: "cooldown" | "not_found";
}

export interface GlossaryUpdatedEvent {
	revision: number;
	count: number;
}

export interface GlossaryCaptureSelectionInput {
	text: string;
	chatId?: string;
	sourceMessageId?: string;
	chatTitle?: string;
	courseTag?: string;
	excerpt?: string;
}

export function isForbiddenKey(key: string): boolean {
	return FORBIDDEN_KEYS.has(key);
}

const NON_ASCII_RE = /[^\x00-\x7f]/;
const SUB_SUPER_RE = /[\u00b2\u00b3\u00b9\u2070\u2074-\u207b\u2080-\u208b]/g;
const SUB_SUPER_MAP: Readonly<Record<string, string>> = {
	"\u2070": "0",
	"\u00b9": "1",
	"\u00b2": "2",
	"\u00b3": "3",
	"\u2074": "4",
	"\u2075": "5",
	"\u2076": "6",
	"\u2077": "7",
	"\u2078": "8",
	"\u2079": "9",
	"\u207a": "+",
	"\u207b": "-",
	"\u2080": "0",
	"\u2081": "1",
	"\u2082": "2",
	"\u2083": "3",
	"\u2084": "4",
	"\u2085": "5",
	"\u2086": "6",
	"\u2087": "7",
	"\u2088": "8",
	"\u2089": "9",
	"\u208a": "+",
	"\u208b": "-",
};

/**
 * 1:1 UTF-16 code-unit normalization of BMP Unicode sub/superscript digits and signs
 * to ASCII equivalents (preserves exact character indices: output.length === input.length).
 */
export function normalizeSubSuper(input: string): string {
	if (!NON_ASCII_RE.test(input)) return input;
	SUB_SUPER_RE.lastIndex = 0;
	if (!SUB_SUPER_RE.test(input)) return input;
	SUB_SUPER_RE.lastIndex = 0;
	return input.replace(SUB_SUPER_RE, (ch) => SUB_SUPER_MAP[ch] ?? ch);
}

const TYPO_DASH_RE = /[\u2010-\u2015]/g;
const TYPO_APOSTROPHE_RE = /[\u2018\u2019\u201a\u201b\u02bc]/g;
const TYPO_QUOTE_RE = /[\u201c\u201d\u201e\u201f]/g;

/**
 * 1:1 typographical punctuation folding for non-ASCII strings:
 * dashes (U+2010..U+2015 -> "-"), apostrophes -> "'", quotes -> '"', NBSP -> " ".
 * Deliberately excludes U+2212 MINUS SIGN and U+00D7 MULTIPLICATION SIGN to preserve scientific hash guards.
 */
export function normalizeTypography(input: string): string {
	return input
		.replace(TYPO_DASH_RE, "-")
		.replace(TYPO_APOSTROPHE_RE, "'")
		.replace(TYPO_QUOTE_RE, '"')
		.replace(/\u00a0/g, " ");
}

/**
 * Language-agnostic diacritic, typographical punctuation, sub/superscript, and case folding:
 * sub/superscript -> typography -> NFD decomposition -> strip combining marks -> German sharp S -> lowercase.
 * Fast-paths pure ASCII tokens directly to .toLowerCase() (mathematically identical).
 */
export function foldText(input: string): string {
	if (!NON_ASCII_RE.test(input)) {
		return input.toLowerCase();
	}
	return normalizeTypography(normalizeSubSuper(input))
		.normalize("NFD")
		.replace(/\p{M}+/gu, "")
		.replace(/\u00df/g, "ss")
		.replace(/\u1e9e/g, "ss")
		.toLowerCase();
}

/** Trim and clamp text cleanly at word boundary without exceeding maxLen. */
export function clampText(input: string, maxLen: number): string {
	const cleaned = input.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxLen) return cleaned;
	if (maxLen <= 1) return cleaned.slice(0, maxLen);
	const slice = cleaned.slice(0, maxLen - 1);
	const lastSpace = slice.lastIndexOf(" ");
	const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice;
	return `${cut.trimEnd()}\u2026`;
}

const CONTENT_STEM_TOKEN_RE = /[\p{L}\p{N}]{5,}/gu;
export const GENERIC_COURSE_TAGS_FOLDED: ReadonlySet<string> = new Set(["general", "knowledge graph"]);

/**
 * Language-agnostic content stem extractor (0 stopwords, 0 language tables):
 * folds text, extracts Unicode letter/digit tokens >= 5 chars, takes first 5 code units,
 * and excludes any stems present in excludeStems.
 */
export function extractContentStems(
	text: string,
	excludeStems?: ReadonlySet<string>,
): Set<string> {
	const stems = new Set<string>();
	if (!text) return stems;
	const folded = foldText(text);
	CONTENT_STEM_TOKEN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = CONTENT_STEM_TOKEN_RE.exec(folded)) !== null) {
		const stem = match[0].slice(0, 5);
		if (!excludeStems || !excludeStems.has(stem)) {
			stems.add(stem);
		}
	}
	return stems;
}

/** Shared pure pill-label formatter for Tooltip & Detail Surface multi-sense switchers. */
export function formatSensePillLabel(
	entry: Pick<GlossaryIndexItem, "term" | "senseLabel" | "courseTags">,
	primaryTerm: string,
	index: number,
): string {
	const senseLabel = entry.senseLabel?.trim();
	if (senseLabel) return senseLabel;
	if (primaryTerm && foldText(entry.term) !== foldText(primaryTerm)) {
		return entry.term;
	}
	for (const tag of entry.courseTags) {
		const trimmed = tag.trim();
		if (!trimmed) continue;
		if (!GENERIC_COURSE_TAGS_FOLDED.has(foldText(trimmed))) {
			return trimmed;
		}
	}
	return `#${index + 1}`;
}

/** Clamp multiline Markdown text at newline/word boundary within final 20% while preserving line breaks. */
export function clampMarkdown(input: string, maxLen: number): string {
	const cleaned = input.replace(/\r\n/g, "\n").trim();
	if (cleaned.length <= maxLen) return cleaned;
	if (maxLen <= 1) return cleaned.slice(0, maxLen);
	const slice = cleaned.slice(0, maxLen - 1);
	let cut = slice;
	if (!/\s/.test(cleaned[maxLen - 1]!)) {
		const snapFloor = Math.floor(maxLen * 0.8);
		const lastBreak = Math.max(
			slice.lastIndexOf("\n"),
			slice.lastIndexOf(" "),
			slice.lastIndexOf("\t"),
		);
		if (lastBreak >= snapFloor) {
			cut = slice.slice(0, lastBreak);
		}
	}
	return `${cut.trimEnd()}\u2026`;
}

/** Deterministic 16-hex-char (64-bit) FNV-1a hash (pure JS, browser + Node identical). */
function stableHash64(input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x811c9dc5 ^ 0x9e3779b9;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		h1 ^= c;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= c + i;
		h2 = Math.imul(h2, 0x01000193);
	}
	return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/** Deterministic 8-hex-char FNV-1a hash (pure JS, browser + Node identical). */
function shortStableHash(input: string): string {
	return stableHash64(input).slice(0, 8);
}

/**
 * Deterministic collision-disambiguated slug guaranteed <= MAX_SLUG_LEN (96)
 * even with fallback suffixes ("-2", "-3", ...).
 */
export function disambiguateSlug(baseSlug: string, identityKey: string, suffix = ""): string {
	const hash8 = shortStableHash(identityKey);
	const cleanSuffix = suffix.slice(0, Math.max(0, MAX_SLUG_LEN - 10));
	const maxPrefixLen = Math.max(1, MAX_SLUG_LEN - 9 - cleanSuffix.length);
	const trimmedBase = baseSlug.trim().slice(0, maxPrefixLen).replace(/-+$/g, "") || "term";
	let slug = `${trimmedBase}-${hash8}${cleanSuffix}`;
	if (isForbiddenKey(slug)) {
		const safePrefixMax = Math.max(1, MAX_SLUG_LEN - 14 - cleanSuffix.length);
		slug = `term-${trimmedBase.slice(0, safePrefixMax)}-${hash8}${cleanSuffix}`;
	}
	return slug.slice(0, MAX_SLUG_LEN);
}

/**
 * Deterministic 64-bit edit fingerprint covering user-editable and extractor-merged content fields.
 * Deliberately excludes lookupCount, lastLookedUpAt, and sources so silent hover lookups
 * never trigger false optimistic-concurrency conflicts.
 */
export function entryEditFingerprint(
	entry: Pick<
		GlossaryEntry,
		| "term"
		| "senseLabel"
		| "kind"
		| "aliases"
		| "strictCase"
		| "quickSummary"
		| "summaryOrigin"
		| "processSteps"
		| "detailsByCourse"
		| "muted"
		| "updatedAt"
	>,
): string {
	const canonical = JSON.stringify({
		term: entry.term,
		senseLabel: entry.senseLabel ?? null,
		kind: entry.kind,
		aliases: entry.aliases,
		strictCase: entry.strictCase ?? null,
		quickSummary: entry.quickSummary,
		summaryOrigin: entry.summaryOrigin ?? null,
		processSteps: entry.processSteps ?? [],
		detailsByCourse: entry.detailsByCourse.map((d) => [d.courseTag, d.markdown]),
		muted: entry.muted,
		updatedAt: entry.updatedAt,
	});
	return stableHash64(canonical);
}

/** Matches leading or trailing polarity/charge signs (+, -, U+2212) after sub/superscript folding. */
export const POLARITY_SIGN_EDGE_RE = /^[+\-\u2212]|[+\-\u2212]$/;

export function hasPolarityEdgeSign(surface: string): boolean {
	return POLARITY_SIGN_EDGE_RE.test(foldText(surface.trim()));
}

/**
 * Deterministic slug generator:
 * - Diacritic variants fold to identical ASCII slugs (merge duplicates).
 * - Non-ASCII scripts (Greek, CJK, Cyrillic) and leading/trailing polarity/charge signs (+, -, U+2212)
 *   mint collision-free hash-suffixed slugs.
 * - Never returns prototype-pollution keys (__proto__, constructor, prototype).
 */
export function slugifyTerm(rawTerm: string): string {
	const trimmed = rawTerm.trim();
	if (!trimmed) throw new Error("Cannot generate slug for empty term");
	const folded = foldText(trimmed);
	const asciiBase = folded
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_SLUG_LEN - 10);
	const hasNonAscii = /[^\x00-\x7f]/.test(folded);
	const hasEdgePolarity = POLARITY_SIGN_EDGE_RE.test(folded);
	let slug: string;
	if (hasNonAscii || hasEdgePolarity || !asciiBase) {
		const hash = shortStableHash(folded);
		slug = asciiBase ? `${asciiBase}-${hash}` : `term-${hash}`;
	} else {
		slug = asciiBase;
	}
	if (isForbiddenKey(slug)) {
		slug = `term-${slug}-${shortStableHash(folded).slice(0, 4)}`;
	}
	return slug.slice(0, MAX_SLUG_LEN);
}

export function extractCourseTags(entry: Pick<GlossaryEntry, "detailsByCourse" | "sources">): string[] {
	const seen = new Set<string>();
	const tags: string[] = [];
	for (const d of entry.detailsByCourse) {
		if (d.courseTag && !seen.has(d.courseTag)) {
			seen.add(d.courseTag);
			tags.push(d.courseTag);
		}
	}
	for (const s of entry.sources) {
		if (s.courseTag && !seen.has(s.courseTag)) {
			seen.add(s.courseTag);
			tags.push(s.courseTag);
		}
	}
	return tags;
}

export function extractChatIds(entry: Pick<GlossaryEntry, "sources">): string[] {
	const seen = new Set<string>();
	const chatIds: string[] = [];
	for (const s of entry.sources) {
		const id = typeof s.chatId === "string" ? s.chatId.trim() : "";
		if (id && !seen.has(id)) {
			seen.add(id);
			chatIds.push(id);
		}
	}
	return chatIds;
}

export function toIndexItem(entry: GlossaryEntry): GlossaryIndexItem {
	return {
		slug: entry.slug,
		term: entry.term,
		...(entry.senseLabel ? { senseLabel: entry.senseLabel } : {}),
		kind: entry.kind,
		aliases: [...entry.aliases],
		...(entry.strictCase !== undefined ? { strictCase: entry.strictCase } : {}),
		quickSummary: entry.quickSummary,
		courseTags: extractCourseTags(entry),
		chatIds: extractChatIds(entry),
		muted: entry.muted,
		lookupCount: entry.lookupCount,
		...(entry.lastLookedUpAt !== undefined ? { lastLookedUpAt: entry.lastLookedUpAt } : {}),
		updatedAt: entry.updatedAt,
	};
}

export function mergeGlossaryLabels(overrides?: Partial<GlossaryUiLabels> | null): GlossaryUiLabels {
	const merged: GlossaryUiLabels = { ...DEFAULT_GLOSSARY_LABELS };
	if (!overrides || typeof overrides !== "object") return merged;
	for (const key of Object.keys(DEFAULT_GLOSSARY_LABELS) as Array<keyof GlossaryUiLabels>) {
		const raw = overrides[key];
		if (typeof raw === "string") {
			const clean = clampText(raw, MAX_LOCALE_LABEL_LEN);
			if (clean) merged[key] = clean;
		}
	}
	return merged;
}

export function formatGlossaryLabel(
	labels: Readonly<GlossaryUiLabels>,
	key: keyof GlossaryUiLabels,
	vars?: Record<string, string | number>,
): string {
	let text = labels[key] || DEFAULT_GLOSSARY_LABELS[key];
	if (vars) {
		for (const [k, v] of Object.entries(vars)) {
			text = text.replace(`{${k}}`, () => String(v));
		}
	}
	return text;
}
