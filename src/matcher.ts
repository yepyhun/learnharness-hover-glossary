/**
 * Language-agnostic O(N) token-level Trie matcher (0 dependencies, 0 language-specific regexes).
 *
 * Two complementary buckets resolved by global longest-match-first:
 * 1. Strict-Code Char Trie: exact case-sensitive match for short acronyms, mixed-case codes,
 *    and digit/symbol formulas with Unicode alphanumeric boundary guards.
 * 2. Separator-Aware Folded Token Trie: NFD-folded + lowercase + sharp-S folded tokens
 *    preserving space vs hyphen transitions, with bounded prefix matching (L >= 5).
 */
import type { PluginInlineDecorationRange } from "learnharness-plugin-api";
import { foldText, normalizeSubSuper } from "./types.ts";

export interface MatchableEntry {
	slug: string;
	term: string;
	aliases?: readonly string[];
	strictCase?: boolean;
	muted?: boolean;
}

type SeparatorKind = "none" | "space" | "hyphen" | "slash" | "other";

interface RawToken {
	start: number;
	end: number;
	folded: string;
	sepBefore: SeparatorKind;
}

interface StrictTrieNode {
	children: Map<string, StrictTrieNode>;
	slug?: string;
	isCanonical?: boolean;
}

interface PrefixBucketEntry {
	token: string;
	node: FoldedTrieNode;
	maxTailFinal: number;
	maxTailMid: number;
}

interface FoldedLookup {
	exact: Map<string, FoldedTrieNode>;
	prefix5: Map<string, PrefixBucketEntry[]>;
}

interface FoldedTrieNode {
	slug?: string;
	isCanonical?: boolean;
	spaceNext?: FoldedLookup;
	hyphenNext?: FoldedLookup;
	slashNext?: FoldedLookup;
}

interface MatchCandidate {
	start: number;
	end: number;
	key: string;
	tailSum: number;
	isCanonical: boolean;
	isStrict: boolean;
}

const IS_ALNUM_RE = /[\p{L}\p{N}\p{M}]/u;
const IS_LOWER_LETTER_RE = /\p{Ll}/u;
const PURE_LETTER_TAIL_RE = /^\p{L}+$/u;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const MATCHER_HYPHEN_RE = /[\u2010\u2011]/g;
const SPACE_SEP_RE = /^\s+$/;
const HYPHEN_SEP_RE = /^[-\u2010\u2011\u2013]$/;
const SLASH_SEP_RE = /^\/$/;
// Keep bounded digit formulas (e.g. 9x2+2, 9x3+0) atomic, and keep ion charge '+'
// only when NOT followed by another letter/digit (so Ca2+ channels stays intact while mitochondria+ATP splits).
const RAW_TOKEN_RE =
	/(?<![\p{L}\p{N}\p{M}_])\d+(?:[\u00d7+]\d+)+(?![\p{L}\p{N}\p{M}_])|[\p{L}\p{N}\p{M}_]+(?:\+(?![\p{L}\p{N}]))?/gu;

const MIN_PREFIX_STEM_LEN = 5;
const MAX_FINAL_TAIL = 6;
const MAX_MID_TAIL = 3;
const TAIL_RATIO = 0.65;
const DENSE_SEGMENT_TREE_THRESHOLD = 64;

/**
 * 1:1 UTF-16 normalization for matcher scans & indexing:
 * - ASCII fast-path returns input untouched.
 * - Normalizes BMP sub/superscripts + U+2010/U+2011 hyphen variants to ASCII '-'.
 * - Preserves U+2013 en-dash untouched so strict boundary rules (e.g. ER–Golgi) stay exact.
 */
function normalizeMatcherText(text: string): string {
	if (!NON_ASCII_RE.test(text)) return text;
	const sub = normalizeSubSuper(text);
	MATCHER_HYPHEN_RE.lastIndex = 0;
	if (!MATCHER_HYPHEN_RE.test(sub)) return sub;
	MATCHER_HYPHEN_RE.lastIndex = 0;
	return sub.replace(MATCHER_HYPHEN_RE, "-");
}

/**
 * Auto-strict single-token classifier (upward-only strictCase).
 * explicitStrictCase === true forces strict; false/undefined auto-classify single-token codes.
 */
export function isStrictCodeTerm(raw: string, explicitStrictCase?: boolean): boolean {
	const trimmedRaw = raw.trim();
	const t = normalizeMatcherText(trimmedRaw);
	if (!t) return false;
	if (explicitStrictCase === true) return true;
	if (/\s/.test(t)) return false;
	// Hyphen/non-breaking-hyphen/en-dash compounds ending in a >=3-letter lowercase word stay folded for inflection.
	if (/[-\u2010\u2011\u2013]\p{Ll}{3,}$/u.test(t)) return false;

	// 1. All-caps acronym (2..6 chars): ER, COPI, COPII, SNARE, NADPH, FADH2, M6P, TGN, ATP
	if (t.length >= 2 && t.length <= 6 && /^[A-Z0-9]+$/.test(t)) return true;
	// 2. 2-char TitleCase symbol/code: Rb, Ly, Ca, Fe
	if (/^[A-Z][a-z]$/.test(t)) return true;
	// 3. Mixed-case non-initial uppercase (<= 8 chars): dER, mRNA, cAMP, pH, v-SNARE, NaCl
	if (t.length <= 8 && /[A-Z]/.test(t.slice(1))) return true;
	// 4. Short digit/symbol formula token or trailing anion/charge-minus symbol (<= 8 chars; rejects bare 1-char signs)
	if (
		t.length <= 8 &&
		(/[0-9+/_]/.test(t) ||
			/^[A-Z][a-z]?-$/.test(t) ||
			(t.length >= 2 && /[\u207b\u208b\u2212]$/.test(trimmedRaw)))
	) {
		return true;
	}
	return false;
}

function charAtCodePoint(text: string, index: number): string {
	if (index < 0 || index >= text.length) return "";
	const cp = text.codePointAt(index);
	return cp === undefined ? "" : String.fromCodePoint(cp);
}

function charBeforeCodePoint(text: string, index: number): string {
	if (index <= 0 || index > text.length) return "";
	const code = text.charCodeAt(index - 1);
	if (code >= 0xdc00 && code <= 0xdfff && index >= 2) {
		const high = text.charCodeAt(index - 2);
		if (high >= 0xd800 && high <= 0xdbff) {
			return text.slice(index - 2, index);
		}
	}
	return text[index - 1] ?? "";
}

function isAsciiAlnum(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) // a-z
	);
}

function isUnicodeAlnum(ch: string): boolean {
	if (ch.length === 0) return false;
	const code = ch.charCodeAt(0);
	if (code < 128) return isAsciiAlnum(code);
	return IS_ALNUM_RE.test(ch);
}

function hasStrictLeftBoundary(text: string, index: number): boolean {
	if (index === 0) return true;
	const code = text.charCodeAt(index - 1);
	if (code < 128) {
		return !isAsciiAlnum(code) && code !== 45; // '-'
	}
	const prev = charBeforeCodePoint(text, index);
	return !isUnicodeAlnum(prev) && prev !== "-";
}

function hasStrictRightBoundary(text: string, end: number): boolean {
	if (end === text.length) return true;
	const code = text.charCodeAt(end);
	if (code < 128) {
		if (code === 45) {
			if (end + 1 >= text.length) return false;
			const nextCode = text.charCodeAt(end + 1);
			if (nextCode < 128) return nextCode >= 97 && nextCode <= 122;
			return IS_LOWER_LETTER_RE.test(charAtCodePoint(text, end + 1));
		}
		return !isAsciiAlnum(code);
	}
	const next = charAtCodePoint(text, end);
	return !isUnicodeAlnum(next);
}

function classifySeparator(gap: string): SeparatorKind {
	if (SPACE_SEP_RE.test(gap)) return "space";
	if (HYPHEN_SEP_RE.test(gap)) return "hyphen";
	if (SLASH_SEP_RE.test(gap)) return "slash";
	return "other";
}

function tokenizeRaw(text: string): RawToken[] {
	const norm = normalizeMatcherText(text);
	const tokens: RawToken[] = [];
	RAW_TOKEN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	let prevEnd = -1;
	while ((match = RAW_TOKEN_RE.exec(norm)) !== null) {
		const raw = match[0];
		const start = match.index;
		const end = start + raw.length;
		const sepBefore: SeparatorKind = prevEnd < 0 ? "none" : classifySeparator(norm.slice(prevEnd, start));
		tokens.push({
			start,
			end,
			folded: foldText(raw),
			sepBefore,
		});
		prevEnd = end;
	}
	return tokens;
}

function createFoldedLookup(): FoldedLookup {
	return {
		exact: new Map(),
		prefix5: new Map(),
	};
}

function computeMaxTail(stemLen: number): number {
	return Math.min(MAX_FINAL_TAIL, Math.floor(stemLen * TAIL_RATIO));
}

function insertFoldedLookupToken(lookup: FoldedLookup, foldedToken: string): FoldedTrieNode {
	let node = lookup.exact.get(foldedToken);
	if (!node) {
		node = {};
		lookup.exact.set(foldedToken, node);
		if (foldedToken.length >= MIN_PREFIX_STEM_LEN) {
			const key5 = foldedToken.slice(0, MIN_PREFIX_STEM_LEN);
			const maxTailFinal = computeMaxTail(foldedToken.length);
			const maxTailMid = Math.min(MAX_MID_TAIL, maxTailFinal);
			let bucket = lookup.prefix5.get(key5);
			if (!bucket) {
				bucket = [];
				lookup.prefix5.set(key5, bucket);
			}
			bucket.push({
				token: foldedToken,
				node,
				maxTailFinal,
				maxTailMid,
			});
		}
	}
	return node;
}

function insertStrictTerm(root: StrictTrieNode, term: string, slug: string, isCanonical: boolean): void {
	const normalized = normalizeMatcherText(term);
	let node = root;
	for (let i = 0; i < normalized.length; i++) {
		const ch = normalized[i]!;
		let child = node.children.get(ch);
		if (!child) {
			child = { children: new Map() };
			node.children.set(ch, child);
		}
		node = child;
	}
	if (!node.slug) {
		node.slug = slug;
		node.isCanonical = isCanonical;
	}
}

function insertFoldedTerm(rootLookup: FoldedLookup, rawTerm: string, slug: string, isCanonical: boolean): void {
	const trimmed = normalizeMatcherText(rawTerm.trim());
	const tokens = tokenizeRaw(trimmed);
	if (tokens.length === 0) return;
	// Reject terms where leading/trailing non-word symbols (e.g. "+ side", "- end", "$+$ end")
	// would be stripped by tokenization and collapse into an unrelated bare word.
	if (tokens[0]!.start !== 0 || tokens[tokens.length - 1]!.end !== trimmed.length) return;
	// Reject terms with unsupported internal punctuation separators (e.g. "foo. bar").
	for (let i = 1; i < tokens.length; i++) {
		const sep = tokens[i]!.sepBefore;
		if (sep !== "space" && sep !== "hyphen" && sep !== "slash") return;
	}
	let currentLookup = rootLookup;
	let node: FoldedTrieNode | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (i > 0) {
			if (!node) return;
			if (tok.sepBefore === "space") {
				currentLookup = node.spaceNext ?? (node.spaceNext = createFoldedLookup());
			} else if (tok.sepBefore === "hyphen") {
				currentLookup = node.hyphenNext ?? (node.hyphenNext = createFoldedLookup());
			} else if (tok.sepBefore === "slash") {
				currentLookup = node.slashNext ?? (node.slashNext = createFoldedLookup());
			} else {
				return;
			}
		}
		node = insertFoldedLookupToken(currentLookup, tok.folded);
	}
	if (node && !node.slug) {
		node.slug = slug;
		node.isCanonical = isCanonical;
	}
}

function hasOverlap(accepted: readonly MatchCandidate[], start: number, end: number): boolean {
	// Binary search in accepted intervals sorted by start ascending.
	let lo = 0;
	let hi = accepted.length - 1;
	let pos = accepted.length;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		if (accepted[mid]!.start >= start) {
			pos = mid;
			hi = mid - 1;
		} else {
			lo = mid + 1;
		}
	}
	if (pos > 0 && accepted[pos - 1]!.end > start) return true;
	if (pos < accepted.length && accepted[pos]!.start < end) return true;
	return false;
}

function insertAcceptedSorted(accepted: MatchCandidate[], candidate: MatchCandidate): void {
	let lo = 0;
	let hi = accepted.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (accepted[mid]!.start < candidate.start) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	accepted.splice(lo, 0, candidate);
}

function lowerBoundInt32(arr: Int32Array, len: number, target: number): number {
	let lo = 0;
	let hi = len;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (arr[mid]! < target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

/**
 * O(K log K) coordinate-compressed segment-tree interval acceptance for dense candidate sets (> 64).
 * Produces exact longest-match-first non-overlapping output sorted ascending by start.
 */
function acceptNonOverlappingSegmentTree(validCandidates: readonly MatchCandidate[]): MatchCandidate[] {
	const n = validCandidates.length;
	const rawCoords = new Int32Array(n * 2);
	for (let i = 0; i < n; i++) {
		const c = validCandidates[i]!;
		rawCoords[i * 2] = c.start;
		rawCoords[i * 2 + 1] = c.end;
	}
	rawCoords.sort();

	let uniqueCount = 0;
	for (let i = 0; i < rawCoords.length; i++) {
		const v = rawCoords[i]!;
		if (uniqueCount === 0 || rawCoords[uniqueCount - 1] !== v) {
			rawCoords[uniqueCount++] = v;
		}
	}

	const elementarySlots = uniqueCount - 1;
	let treeSize = 1;
	while (treeSize < elementarySlots) {
		treeSize <<= 1;
	}
	const anyOccupied = new Uint8Array(treeSize * 2);
	const fullOccupied = new Uint8Array(treeSize * 2);

	const queryOverlap = (node: number, nl: number, nr: number, ql: number, qr: number): boolean => {
		if (qr <= nl || nr <= ql || anyOccupied[node] === 0) return false;
		if (fullOccupied[node] === 1 || (ql <= nl && nr <= qr)) return true;
		const mid = (nl + nr) >>> 1;
		return (
			queryOverlap(node << 1, nl, mid, ql, qr) ||
			queryOverlap((node << 1) | 1, mid, nr, ql, qr)
		);
	};

	const markOccupied = (node: number, nl: number, nr: number, ql: number, qr: number): void => {
		if (qr <= nl || nr <= ql || fullOccupied[node] === 1) return;
		if (ql <= nl && nr <= qr) {
			anyOccupied[node] = 1;
			fullOccupied[node] = 1;
			return;
		}
		const mid = (nl + nr) >>> 1;
		markOccupied(node << 1, nl, mid, ql, qr);
		markOccupied((node << 1) | 1, mid, nr, ql, qr);
		anyOccupied[node] = 1;
		if (fullOccupied[node << 1] === 1 && fullOccupied[(node << 1) | 1] === 1) {
			fullOccupied[node] = 1;
		}
	};

	const accepted: MatchCandidate[] = [];
	for (let i = 0; i < n; i++) {
		const cand = validCandidates[i]!;
		const l = lowerBoundInt32(rawCoords, uniqueCount, cand.start);
		const r = lowerBoundInt32(rawCoords, uniqueCount, cand.end);
		if (l >= r) continue;
		if (queryOverlap(1, 0, treeSize, l, r)) continue;
		markOccupied(1, 0, treeSize, l, r);
		accepted.push(cand);
	}

	accepted.sort((a, b) => a.start - b.start);
	return accepted;
}

export class GlossaryMatcher {
	private readonly strictRoot: StrictTrieNode = { children: new Map() };
	private readonly foldedRoot: FoldedLookup = createFoldedLookup();
	private readonly hasStrictEntries: boolean;
	private readonly hasFoldedEntries: boolean;

	constructor(entries: readonly MatchableEntry[]) {
		let strictCount = 0;
		let foldedCount = 0;

		const activeEntries = entries
			.filter((entry) => !entry.muted && Boolean(entry.slug))
			.sort((a, b) => a.slug.localeCompare(b.slug));

		const indexSurface = (
			surface: string,
			slug: string,
			strictCase: boolean | undefined,
			isCanonical: boolean,
		) => {
			if (surface.length < 2) return;
			if (isStrictCodeTerm(surface, strictCase)) {
				insertStrictTerm(this.strictRoot, surface, slug, isCanonical);
				strictCount++;
			} else {
				insertFoldedTerm(this.foldedRoot, surface, slug, isCanonical);
				foldedCount++;
			}
		};

		// Pass 1: canonical terms claim Trie slots first so aliases never hijack them.
		for (const entry of activeEntries) {
			const canonical = entry.term?.trim();
			if (canonical) {
				indexSurface(canonical, entry.slug, entry.strictCase === true ? true : undefined, true);
			}
		}

		// Pass 2: aliases only claim unoccupied Trie slots (per-surface auto-strict).
		for (const entry of activeEntries) {
			if (!entry.aliases) continue;
			for (const alias of entry.aliases) {
				if (typeof alias === "string") {
					const trimmed = alias.trim();
					if (trimmed) {
						indexSurface(trimmed, entry.slug, undefined, false);
					}
				}
			}
		}

		this.hasStrictEntries = strictCount > 0;
		this.hasFoldedEntries = foldedCount > 0;
	}

	matchText(text: string): PluginInlineDecorationRange[] {
		if (!text || (!this.hasStrictEntries && !this.hasFoldedEntries)) return [];

		const candidates: MatchCandidate[] = [];
		const normalizedText = normalizeMatcherText(text);

		if (this.hasStrictEntries) {
			this.scanStrict(normalizedText, candidates);
		}
		if (this.hasFoldedEntries) {
			this.scanFolded(normalizedText, candidates);
		}

		if (candidates.length === 0) return [];

		// Pre-filter invalid spans before threshold & coordinate compression (guarantees coords.length >= 2)
		const validCandidates: MatchCandidate[] = [];
		for (let i = 0; i < candidates.length; i++) {
			const cand = candidates[i]!;
			if (cand.start >= 0 && cand.end <= text.length && cand.start < cand.end) {
				validCandidates.push(cand);
			}
		}
		if (validCandidates.length === 0) return [];

		// Global longest-match-first: charLen DESC, tailSum ASC, canonical > alias, strict > folded, start ASC.
		validCandidates.sort((a, b) => {
			const lenDiff = (b.end - b.start) - (a.end - a.start);
			if (lenDiff !== 0) return lenDiff;
			if (a.tailSum !== b.tailSum) return a.tailSum - b.tailSum;
			if (a.isCanonical !== b.isCanonical) return a.isCanonical ? -1 : 1;
			if (a.isStrict !== b.isStrict) return a.isStrict ? -1 : 1;
			if (a.start !== b.start) return a.start - b.start;
			return a.key.localeCompare(b.key);
		});

		let accepted: MatchCandidate[];
		if (validCandidates.length <= DENSE_SEGMENT_TREE_THRESHOLD) {
			accepted = [];
			for (let i = 0; i < validCandidates.length; i++) {
				const cand = validCandidates[i]!;
				if (hasOverlap(accepted, cand.start, cand.end)) continue;
				insertAcceptedSorted(accepted, cand);
			}
		} else {
			accepted = acceptNonOverlappingSegmentTree(validCandidates);
		}

		return accepted.map((span) => ({
			start: span.start,
			end: span.end,
			key: span.key,
		}));
	}

	private scanStrict(text: string, out: MatchCandidate[]): void {
		const rootChildren = this.strictRoot.children;
		const len = text.length;
		for (let i = 0; i < len; i++) {
			const first = rootChildren.get(text[i]!);
			if (!first) continue;
			if (!hasStrictLeftBoundary(text, i)) continue;

			let node: StrictTrieNode | undefined = first;
			let j = i + 1;
			while (node) {
				if (node.slug && hasStrictRightBoundary(text, j)) {
					out.push({
						start: i,
						end: j,
						key: node.slug,
						tailSum: 0,
						isCanonical: node.isCanonical === true,
						isStrict: true,
					});
				}
				if (j >= len) break;
				node = node.children.get(text[j]!);
				j++;
			}
		}
	}

	private scanFolded(text: string, out: MatchCandidate[]): void {
		const tokens = tokenizeRaw(text);
		const n = tokens.length;
		if (n === 0) return;

		for (let i = 0; i < n; i++) {
			const startOffset = tokens[i]!.start;
			this.walkFolded(tokens, i, startOffset, this.foldedRoot, 0, out);
		}
	}

	private walkFolded(
		tokens: readonly RawToken[],
		idx: number,
		startOffset: number,
		lookup: FoldedLookup,
		tailSoFar: number,
		out: MatchCandidate[],
	): void {
		const tok = tokens[idx]!;
		const folded = tok.folded;

		// 1. Exact token match (tail = 0)
		const exactNode = lookup.exact.get(folded);
		if (exactNode) {
			if (exactNode.slug) {
				out.push({
					start: startOffset,
					end: tok.end,
					key: exactNode.slug,
					tailSum: tailSoFar,
					isCanonical: exactNode.isCanonical === true,
					isStrict: false,
				});
			}
			this.advanceFolded(tokens, idx, startOffset, exactNode, tailSoFar, out);
		}

		// 2. Bounded prefix match (stemLen >= 5, strictly longer token than stem)
		if (folded.length > MIN_PREFIX_STEM_LEN) {
			const bucket = lookup.prefix5.get(folded.slice(0, MIN_PREFIX_STEM_LEN));
			if (bucket) {
				for (let b = 0; b < bucket.length; b++) {
					const item = bucket[b]!;
					if (folded.length <= item.token.length) continue;
					const tail = folded.length - item.token.length;
					if (tail > item.maxTailFinal) continue;
					if (!folded.startsWith(item.token)) continue;
					// Inflection tails must be pure letters only (never digits or symbols).
					if (!PURE_LETTER_TAIL_RE.test(folded.slice(item.token.length))) continue;

					const nextTailSum = tailSoFar + tail;
					if (item.node.slug) {
						out.push({
							start: startOffset,
							end: tok.end,
							key: item.node.slug,
							tailSum: nextTailSum,
							isCanonical: item.node.isCanonical === true,
							isStrict: false,
						});
					}
					if (tail <= item.maxTailMid) {
						this.advanceFolded(tokens, idx, startOffset, item.node, nextTailSum, out);
					}
				}
			}
		}
	}

	private advanceFolded(
		tokens: readonly RawToken[],
		idx: number,
		startOffset: number,
		node: FoldedTrieNode,
		tailSoFar: number,
		out: MatchCandidate[],
	): void {
		const nextIdx = idx + 1;
		if (nextIdx >= tokens.length) return;
		const sep = tokens[nextIdx]!.sepBefore;
		const nextLookup =
			sep === "space"
				? node.spaceNext
				: sep === "hyphen"
					? node.hyphenNext
					: sep === "slash"
						? node.slashNext
						: undefined;
		if (!nextLookup) return;
		this.walkFolded(tokens, nextIdx, startOffset, nextLookup, tailSoFar, out);
	}
}

export function createGlossaryMatcher(entries: readonly MatchableEntry[]): GlossaryMatcher {
	return new GlossaryMatcher(entries);
}
