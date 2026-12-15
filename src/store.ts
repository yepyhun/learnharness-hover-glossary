/**
 * Hardened atomic JSON store for concept-glossary (6-Property State Verification).
 *
 * Guarantees:
 * - Versioned schema (version: 1) with Object.create(null) maps.
 * - Rejects __proto__ / constructor / prototype keys (fail-closed).
 * - Rejects symlinked dataDirectory, glossary.json, glossary.json.bak, and temp paths (lstatSync).
 * - Quarantines corrupt JSON to glossary.corrupt.<ts>.json and recovers from .bak (or empty + loadError).
 * - Preserves valid sibling entries when an individual entry is malformed.
 * - Serializes all writes via an async mutex with .bak + 0o600 tmp + 3x Windows EPERM/EBUSY rename retry.
 * - Silent recordLookup: 30-min per-slug cooldown (in-memory + persisted lastLookedUpAt), no revision bump.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isStrictCodeTerm } from "./matcher.ts";
import {
	DEFAULT_GLOSSARY_LABELS,
	GENERIC_COURSE_TAGS_FOLDED,
	GLOSSARY_STORE_VERSION,
	LOOKUP_COOLDOWN_MS,
	MAX_ALIASES,
	MAX_CHAT_TITLE_LEN,
	MAX_COURSE_DETAILS,
	MAX_COURSE_TAG_LEN,
	MAX_DETAIL_MARKDOWN_LEN,
	MAX_DETAIL_NEAR_CAP_GUARD,
	MAX_EXCERPT_LEN,
	MAX_LOCALE_LABEL_LEN,
	MAX_PROCESS_STEPS,
	MAX_QUICK_SUMMARY_LEN,
	MAX_SENSE_LABEL_LEN,
	MAX_SLUG_LEN,
	MAX_SOURCES,
	MAX_STEP_LEN,
	MAX_TERM_LEN,
	clampMarkdown,
	clampText,
	disambiguateSlug,
	entryEditFingerprint,
	extractContentStems,
	extractCourseTags,
	foldText,
	hasPolarityEdgeSign,
	isForbiddenKey,
	normalizeSubSuper,
	normalizeTypography,
	slugifyTerm,
	toIndexItem,
	type GlossaryCourseDetail,
	type GlossaryEntry,
	type GlossaryIndexItem,
	type GlossaryKind,
	type GlossaryRecordLookupResult,
	type GlossarySource,
	type GlossaryStoreData,
	type GlossarySummaryOrigin,
	type GlossaryUiLabels,
	type GlossaryUpsertInput,
	type GlossaryWatermarks,
} from "./types.ts";

const STORE_FILENAME = "glossary.json";
const BACKUP_FILENAME = "glossary.json.bak";
const LOCALE_FILENAME = "locale.json";
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_MAX_ATTEMPTS = 3;
const MAX_JSON_DEPTH = 24;
const VALID_SUMMARY_ORIGINS: ReadonlySet<string> = new Set(["seed", "llm", "user"]);
const CROSS_DEDUP_MIN_FOLDED_LEN = 5;
const SUBPHASE_SHORT_MARKER_RE = /^(?:[a-z0-9]{1,2}|iii)$/i;
const PARAPHRASE_CONTAINMENT_THRESHOLD = 0.72;
const PARAPHRASE_MIN_INCOMING_STEMS = 6;
const UNICODE_ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;

function normalizeSenseLabel(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = clampText(raw, MAX_SENSE_LABEL_LEN);
	return cleaned || undefined;
}

export function foldSenseLabel(label: string): string {
	return foldText(label).replace(/[\s-]+/g, " ").trim();
}

function countSharedStems(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
	let count = 0;
	for (const stem of smaller) {
		if (larger.has(stem)) count++;
	}
	return count;
}

function extractSummaryStems(
	summary: string,
	aliases: readonly string[],
	excludeStems: ReadonlySet<string>,
): Set<string> {
	return extractContentStems(`${summary} ${aliases.join(" ")}`, excludeStems);
}

function containsFoldedPhrase(haystack: string, needleLabel: string): boolean {
	const needle = foldSenseLabel(needleLabel);
	if (!needle) return false;
	const hay = foldText(haystack).replace(/[\s-]+/g, " ");
	let from = 0;
	while (from <= hay.length - needle.length) {
		const idx = hay.indexOf(needle, from);
		if (idx < 0) return false;
		const leftOk = idx === 0 || !UNICODE_ALNUM_CHAR_RE.test(hay[idx - 1]!);
		const afterIdx = idx + needle.length;
		const rightOk =
			afterIdx >= hay.length ||
			!UNICODE_ALNUM_CHAR_RE.test(hay[afterIdx]!) ||
			needle.length >= 5;
		if (leftOk && rightOk) return true;
		from = idx + 1;
	}
	return false;
}

function hasStructuralConflict(
	existing: GlossaryEntry,
	incomingKind: GlossaryKind | undefined,
	incomingSteps: readonly string[] | undefined,
): boolean {
	if (incomingKind !== undefined && existing.kind !== incomingKind) {
		return true;
	}
	const existingHasSteps = Boolean(existing.processSteps && existing.processSteps.length > 0);
	const incomingHasSteps = Boolean(incomingSteps && incomingSteps.length > 0);
	if (existingHasSteps && incomingHasSteps) {
		const existingStepStems = extractContentStems(existing.processSteps!.join(" "));
		const incomingStepStems = extractContentStems(incomingSteps!.join(" "));
		if (
			existingStepStems.size > 0 &&
			incomingStepStems.size > 0 &&
			countSharedStems(existingStepStems, incomingStepStems) === 0
		) {
			return true;
		}
	}
	if (existing.kind === "concept" && !existingHasSteps && incomingHasSteps) {
		return true;
	}
	return false;
}

function areSensesCompatible(
	existing: GlossaryEntry,
	incoming: GlossaryUpsertInput,
	incomingOrigin: GlossarySummaryOrigin,
	incomingSenseLabel: string | undefined,
	incomingSteps: readonly string[] | undefined,
): boolean {
	// Rule 1: Both have senseLabel -> compatible iff folded labels match
	if (existing.senseLabel && incomingSenseLabel) {
		return foldSenseLabel(existing.senseLabel) === foldSenseLabel(incomingSenseLabel);
	}

	const termExclude = extractContentStems(`${existing.term} ${incoming.term}`);
	const existingSummaryStems = extractSummaryStems(existing.quickSummary, existing.aliases, termExclude);
	const incomingSummaryStems = extractSummaryStems(incoming.quickSummary, incoming.aliases ?? [], termExclude);
	const sharedSummaryStems = countSharedStems(existingSummaryStems, incomingSummaryStems);
	const incomingChatId = incoming.source?.chatId?.trim();
	const sameChat = Boolean(incomingChatId && existing.sources.some((s) => s.chatId === incomingChatId));

	// Rule 2: incoming.senseLabel set, existing.senseLabel absent
	if (incomingSenseLabel && !existing.senseLabel) {
		if (existing.summaryOrigin === "seed") return true;
		const existingBody = [
			existing.term,
			...existing.aliases,
			existing.quickSummary,
			...existing.detailsByCourse.map((d) => d.markdown),
		].join(" ");
		if (containsFoldedPhrase(existingBody, incomingSenseLabel)) return true;
		const existingCourseTagsText = extractCourseTags(existing).join(" ");
		if (sharedSummaryStems >= 1 && containsFoldedPhrase(existingCourseTagsText, incomingSenseLabel)) {
			return true;
		}
		if (sameChat && sharedSummaryStems >= 1) return true;
		if (sharedSummaryStems >= 2 && !hasStructuralConflict(existing, incoming.kind, incomingSteps)) {
			return true;
		}
		return false;
	}

	// Rule 3: existing.senseLabel set, incoming.senseLabel absent
	if (existing.senseLabel && !incomingSenseLabel) {
		if (existing.summaryOrigin === "seed") return true;
		if (sameChat) return true;
		const incomingText = [
			incoming.quickSummary,
			incoming.detail ?? "",
			...(incoming.aliases ?? []),
		].join(" ");
		if (containsFoldedPhrase(incomingText, existing.senseLabel)) return true;
		if (sharedSummaryStems >= 1) return true;
		return false;
	}

	// Rule 4: Neither has senseLabel -> high-precision 4-signal structural fallback guard
	if (
		existing.summaryOrigin !== "seed" &&
		incomingOrigin !== "seed" &&
		Boolean(incomingChatId) &&
		!sameChat &&
		existingSummaryStems.size >= 4 &&
		incomingSummaryStems.size >= 4 &&
		sharedSummaryStems === 0 &&
		hasStructuralConflict(existing, incoming.kind, incomingSteps)
	) {
		return false;
	}
	return true;
}

function safeSlug(term: string): string | null {
	try {
		return slugifyTerm(term);
	} catch {
		return null;
	}
}

function normalizeStrictIdentity(term: string): string {
	return normalizeTypography(normalizeSubSuper(term.replace(/\s+/g, " ").trim()));
}

function canonicalIdentityKey(term: string, strictCase?: boolean): string {
	const trimmed = term.replace(/\s+/g, " ").trim();
	if (strictCase === true || isStrictCodeTerm(trimmed)) {
		return normalizeStrictIdentity(trimmed);
	}
	if (hasPolarityEdgeSign(trimmed)) {
		return foldText(trimmed);
	}
	return foldText(trimmed).replace(/[\s-]+/g, " ").trim();
}

function areCanonicalTermsCompatible(
	existing: Pick<GlossaryEntry, "term" | "strictCase">,
	incomingTerm: string,
	incomingStrictCase?: boolean,
): boolean {
	const existingTrimmed = existing.term.replace(/\s+/g, " ").trim();
	const incomingTrimmed = incomingTerm.replace(/\s+/g, " ").trim();
	if (
		existing.strictCase === true ||
		isStrictCodeTerm(existingTrimmed) ||
		incomingStrictCase === true ||
		isStrictCodeTerm(incomingTrimmed)
	) {
		return normalizeStrictIdentity(existingTrimmed) === normalizeStrictIdentity(incomingTrimmed);
	}
	if (hasPolarityEdgeSign(existingTrimmed) || hasPolarityEdgeSign(incomingTrimmed)) {
		return foldText(existingTrimmed) === foldText(incomingTrimmed);
	}
	return canonicalIdentityKey(existingTrimmed, false) === canonicalIdentityKey(incomingTrimmed, false);
}

function extractNonGenericCourseTagsFolded(
	entry: Pick<GlossaryEntry, "detailsByCourse" | "sources">,
): Set<string> {
	const tags = new Set<string>();
	for (const raw of extractCourseTags(entry)) {
		const folded = foldText(raw.trim());
		if (folded && !GENERIC_COURSE_TAGS_FOLDED.has(folded)) {
			tags.add(folded);
		}
	}
	return tags;
}

function sharesNonGenericCourseTag(
	a: ReadonlySet<string>,
	b: ReadonlySet<string>,
): boolean {
	for (const tag of a) {
		if (b.has(tag)) return true;
	}
	return false;
}

function isSafeCrossSurface(surface: string): boolean {
	const trimmed = surface.replace(/\s+/g, " ").trim();
	if (!trimmed) return false;
	if (isStrictCodeTerm(trimmed)) return false;
	if (hasPolarityEdgeSign(trimmed)) return false;
	return foldText(trimmed).length >= CROSS_DEDUP_MIN_FOLDED_LEN;
}

function isSubPhaseOrComponent(a: string, b: string): boolean {
	const tokensA = foldText(a).split(/[\s\-/]+/).filter(Boolean);
	const tokensB = foldText(b).split(/[\s\-/]+/).filter(Boolean);
	if (tokensA.length === 0 || tokensB.length === 0 || tokensA.length === tokensB.length) {
		return false;
	}
	const [shorter, longer] = tokensA.length < tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];
	for (let start = 0; start <= longer.length - shorter.length; start++) {
		let matched = true;
		for (let i = 0; i < shorter.length; i++) {
			if (longer[start + i] !== shorter[i]) {
				matched = false;
				break;
			}
		}
		if (matched) {
			const remaining = [...longer.slice(0, start), ...longer.slice(start + shorter.length)];
			if (remaining.length >= 2) return true;
			if (remaining.length === 1 && SUBPHASE_SHORT_MARKER_RE.test(remaining[0]!)) return true;
		}
	}
	return false;
}

function normalizeSummaryOrigin(raw: unknown): GlossarySummaryOrigin | undefined {
	return typeof raw === "string" && VALID_SUMMARY_ORIGINS.has(raw)
		? (raw as GlossarySummaryOrigin)
		: undefined;
}

function sleepSync(delayMs: number): void {
	if (delayMs <= 0) return;
	try {
		const sab = new SharedArrayBuffer(4);
		Atomics.wait(new Int32Array(sab), 0, 0, delayMs);
	} catch {
		const deadline = Date.now() + delayMs;
		while (Date.now() < deadline) {
			// synchronous backoff fallback
		}
	}
}

export function renameWithRetrySync(src: string, dest: string, beforeRetry?: () => void): void {
	let lastError: unknown;
	for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt++) {
		try {
			fs.renameSync(src, dest);
			return;
		} catch (error) {
			lastError = error;
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt >= RENAME_MAX_ATTEMPTS) {
				throw error;
			}
			sleepSync(attempt * 25);
			beforeRetry?.();
		}
	}
	throw lastError;
}

function createNullMap<V>(): Record<string, V> {
	return Object.create(null) as Record<string, V>;
}

function createEmptyWatermarks(): GlossaryWatermarks {
	return {
		chatMessages: createNullMap<number>(),
		sideChatMessages: createNullMap<number>(),
		seededChats: createNullMap<string>(),
	};
}

function createEmptyData(): GlossaryStoreData {
	return {
		version: GLOSSARY_STORE_VERSION,
		entries: createNullMap<GlossaryEntry>(),
		watermarks: createEmptyWatermarks(),
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertSafeKey(key: string, label: string): void {
	if (typeof key !== "string" || !key.trim()) {
		throw new Error(`Invalid ${label}: must be a non-empty string`);
	}
	if (isForbiddenKey(key)) {
		throw new Error(`Forbidden ${label}: ${key}`);
	}
	if (key.length > MAX_SLUG_LEN * 2) {
		throw new Error(`${label} exceeds maximum length`);
	}
}

interface DiskFingerprint {
	exists: boolean;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	ino: bigint;
}

const MISSING_FINGERPRINT: DiskFingerprint = Object.freeze({
	exists: false,
	size: 0n,
	mtimeNs: 0n,
	ctimeNs: 0n,
	ino: 0n,
});

function fingerprintFromStat(stat: fs.BigIntStats | null): DiskFingerprint {
	if (!stat) return MISSING_FINGERPRINT;
	return {
		exists: true,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		ino: stat.ino,
	};
}

function fingerprintsEqual(a: DiskFingerprint, b: DiskFingerprint): boolean {
	return (
		a.exists === b.exists &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs &&
		a.ino === b.ino
	);
}

function assertNotSymlinkSync(targetPath: string, requireDirectory = false): fs.BigIntStats | null {
	const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false, bigint: true });
	if (!stat) return null;
	if (stat.isSymbolicLink()) {
		throw new Error(`Refusing symlink path: ${targetPath}`);
	}
	if (requireDirectory && !stat.isDirectory()) {
		throw new Error(`Expected directory path: ${targetPath}`);
	}
	if (!requireDirectory && !stat.isFile()) {
		throw new Error(`Expected regular file path: ${targetPath}`);
	}
	return stat;
}

function readDiskFingerprintSync(filePath: string): DiskFingerprint {
	return fingerprintFromStat(assertNotSymlinkSync(filePath, false));
}

function hasForbiddenKeyDeep(value: unknown, depth = 0): boolean {
	if (depth > MAX_JSON_DEPTH || value === null || typeof value !== "object") return false;
	if (Array.isArray(value)) {
		for (const item of value) {
			if (hasForbiddenKeyDeep(item, depth + 1)) return true;
		}
		return false;
	}
	for (const key of Object.keys(value as Record<string, unknown>)) {
		if (isForbiddenKey(key)) return true;
		if (hasForbiddenKeyDeep((value as Record<string, unknown>)[key], depth + 1)) return true;
	}
	return false;
}

/**
 * Safely loads optional UI string overrides from `<dataDir>/locale.json`.
 * Fail-closed on symlinks, malformed JSON, prototype keys, or unknown keys.
 */
export function loadLocaleOverrides(dataDir: string): Partial<GlossaryUiLabels> | undefined {
	const localePath = path.join(dataDir, LOCALE_FILENAME);
	try {
		const dirStat = assertNotSymlinkSync(dataDir, true);
		if (!dirStat) return undefined;
		const fileStat = assertNotSymlinkSync(localePath, false);
		if (!fileStat) return undefined;
		const rawText = fs.readFileSync(localePath, "utf8");
		const parsed: unknown = JSON.parse(rawText);
		if (!isPlainRecord(parsed) || hasForbiddenKeyDeep(parsed)) return undefined;
		const out: Partial<GlossaryUiLabels> = {};
		let count = 0;
		for (const key of Object.keys(DEFAULT_GLOSSARY_LABELS) as Array<keyof GlossaryUiLabels>) {
			if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
			const val = parsed[key];
			if (typeof val !== "string") continue;
			const clean = clampText(val, MAX_LOCALE_LABEL_LEN);
			if (clean) {
				out[key] = clean;
				count++;
			}
		}
		return count > 0 ? out : undefined;
	} catch {
		return undefined;
	}
}

function normalizeAliases(raw: unknown, canonicalTerm: string): string[] {
	if (!Array.isArray(raw)) return [];
	const canonicalFolded = foldText(canonicalTerm);
	const seen = new Set<string>([canonicalFolded]);
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const cleaned = clampText(item, MAX_TERM_LEN);
		if (!cleaned) continue;
		const folded = foldText(cleaned);
		if (seen.has(folded)) continue;
		seen.add(folded);
		out.push(cleaned);
		if (out.length >= MAX_ALIASES) break;
	}
	return out;
}

function normalizeProcessSteps(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const cleaned = clampText(item, MAX_STEP_LEN);
		if (!cleaned) continue;
		out.push(cleaned);
		if (out.length >= MAX_PROCESS_STEPS) break;
	}
	return out.length > 0 ? out : undefined;
}

function normalizeCourseDetails(raw: unknown, fallbackNow: string): GlossaryCourseDetail[] {
	if (!Array.isArray(raw)) return [];
	const byTag = new Map<string, GlossaryCourseDetail>();
	for (const item of raw) {
		if (!isPlainRecord(item)) continue;
		if (typeof item.courseTag !== "string" || typeof item.markdown !== "string") continue;
		const courseTag = clampText(item.courseTag, MAX_COURSE_TAG_LEN);
		const markdown = clampMarkdown(item.markdown, MAX_DETAIL_MARKDOWN_LEN);
		if (!courseTag || !markdown) continue;
		const updatedAt = typeof item.updatedAt === "string" && !Number.isNaN(Date.parse(item.updatedAt))
			? item.updatedAt
			: fallbackNow;
		byTag.set(courseTag.toLowerCase(), { courseTag, markdown, updatedAt });
		if (byTag.size >= MAX_COURSE_DETAILS) break;
	}
	return Array.from(byTag.values());
}

function normalizeSources(raw: unknown, fallbackNow: string): GlossarySource[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Map<string, GlossarySource>();
	for (const item of raw) {
		if (!isPlainRecord(item)) continue;
		if (typeof item.chatId !== "string" || !item.chatId.trim() || isForbiddenKey(item.chatId)) continue;
		const chatId = item.chatId.trim().slice(0, 128);
		const messageId = typeof item.messageId === "string" && item.messageId.trim()
			? item.messageId.trim().slice(0, 128)
			: undefined;
		const chatTitle = typeof item.chatTitle === "string" && item.chatTitle.trim()
			? clampText(item.chatTitle, MAX_CHAT_TITLE_LEN)
			: undefined;
		const courseTag = typeof item.courseTag === "string" && item.courseTag.trim()
			? clampText(item.courseTag, MAX_COURSE_TAG_LEN)
			: undefined;
		const excerpt = typeof item.excerpt === "string" && item.excerpt.trim()
			? clampText(item.excerpt, MAX_EXCERPT_LEN)
			: undefined;
		const addedAt = typeof item.addedAt === "string" && !Number.isNaN(Date.parse(item.addedAt))
			? item.addedAt
			: fallbackNow;
		const dedupeKey = `${chatId}\u0000${messageId ?? ""}`;
		const prev = seen.get(dedupeKey);
		if (!prev || Date.parse(addedAt) >= Date.parse(prev.addedAt)) {
			seen.set(dedupeKey, {
				chatId,
				...(messageId ? { messageId } : {}),
				...(chatTitle ? { chatTitle } : {}),
				...(courseTag ? { courseTag } : {}),
				...(excerpt ? { excerpt } : {}),
				addedAt,
			});
		}
	}
	const sorted = Array.from(seen.values()).sort(
		(a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt),
	);
	if (sorted.length <= MAX_SOURCES) return sorted;

	// Pass 1: preserve newest source per distinct chatId (up to MAX_SOURCES)
	const selected: GlossarySource[] = [];
	const selectedIndices = new Set<number>();
	const seenChats = new Set<string>();
	for (let i = 0; i < sorted.length && selected.length < MAX_SOURCES; i++) {
		const src = sorted[i]!;
		if (!seenChats.has(src.chatId)) {
			seenChats.add(src.chatId);
			selected.push(src);
			selectedIndices.add(i);
		}
	}
	// Pass 2: fill remaining slots with newest remaining sources
	for (let i = 0; i < sorted.length && selected.length < MAX_SOURCES; i++) {
		if (selectedIndices.has(i)) continue;
		selected.push(sorted[i]!);
	}
	return selected.sort((a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt));
}

function normalizePersistedEntry(rawSlug: string, raw: unknown): GlossaryEntry | null {
	if (isForbiddenKey(rawSlug) || !rawSlug.trim() || rawSlug.length > MAX_SLUG_LEN) return null;
	if (!isPlainRecord(raw)) return null;
	if (hasForbiddenKeyDeep(raw)) return null;
	if (typeof raw.term !== "string" || !raw.term.trim()) return null;
	if (typeof raw.quickSummary !== "string") return null;

	const term = clampText(raw.term, MAX_TERM_LEN);
	if (!term) return null;
	const senseLabel = normalizeSenseLabel(raw.senseLabel);
	const nowIso = new Date().toISOString();
	const createdAt = typeof raw.createdAt === "string" && !Number.isNaN(Date.parse(raw.createdAt))
		? raw.createdAt
		: nowIso;
	const updatedAt = typeof raw.updatedAt === "string" && !Number.isNaN(Date.parse(raw.updatedAt))
		? raw.updatedAt
		: createdAt;
	const kind: GlossaryKind = raw.kind === "process" ? "process" : "concept";
	const rawSummary = raw.quickSummary.replace(/\s+/g, " ").trim();
	const quickSummary = clampText(rawSummary, MAX_QUICK_SUMMARY_LEN);
	const summaryOrigin = normalizeSummaryOrigin(raw.summaryOrigin);
	const aliases = normalizeAliases(raw.aliases, term);
	const processSteps = normalizeProcessSteps(raw.processSteps ?? raw.steps);
	const detailsByCourse = normalizeCourseDetails(raw.detailsByCourse, updatedAt);
	if (rawSummary.length > MAX_QUICK_SUMMARY_LEN && detailsByCourse.length === 0) {
		detailsByCourse.push({
			courseTag: "General",
			markdown: clampMarkdown(rawSummary, MAX_DETAIL_MARKDOWN_LEN),
			updatedAt,
		});
	}
	const sources = normalizeSources(raw.sources, updatedAt);
	const muted = raw.muted === true;
	const rawCount = raw.lookupCount;
	const lookupCount =
		typeof rawCount === "number" && Number.isSafeInteger(rawCount) && rawCount >= 0
			? rawCount
			: 0;
	const lastLookedUpAt =
		typeof raw.lastLookedUpAt === "string" && !Number.isNaN(Date.parse(raw.lastLookedUpAt))
			? raw.lastLookedUpAt
			: undefined;

	return {
		slug: rawSlug,
		term,
		...(senseLabel ? { senseLabel } : {}),
		kind,
		aliases,
		...(typeof raw.strictCase === "boolean" ? { strictCase: raw.strictCase } : {}),
		quickSummary,
		...(summaryOrigin ? { summaryOrigin } : {}),
		...(processSteps ? { processSteps } : {}),
		detailsByCourse,
		sources,
		muted,
		lookupCount,
		...(lastLookedUpAt ? { lastLookedUpAt } : {}),
		createdAt,
		updatedAt,
	};
}

function normalizeWatermarks(raw: unknown): GlossaryWatermarks {
	const out = createEmptyWatermarks();
	if (!isPlainRecord(raw)) return out;

	if (isPlainRecord(raw.chatMessages)) {
		for (const [k, v] of Object.entries(raw.chatMessages)) {
			if (isForbiddenKey(k) || !k.trim()) continue;
			if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
				out.chatMessages[k] = v;
			}
		}
	}
	if (isPlainRecord(raw.sideChatMessages)) {
		for (const [k, v] of Object.entries(raw.sideChatMessages)) {
			if (isForbiddenKey(k) || !k.trim()) continue;
			if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
				out.sideChatMessages[k] = v;
			}
		}
	}
	if (isPlainRecord(raw.seededChats)) {
		for (const [k, v] of Object.entries(raw.seededChats)) {
			if (isForbiddenKey(k) || !k.trim()) continue;
			if (typeof v === "string" && v.trim()) {
				out.seededChats[k] = v;
			}
		}
	}
	return out;
}

function parseStoreJson(rawJson: string): GlossaryStoreData {
	const parsed: unknown = JSON.parse(rawJson);
	if (!isPlainRecord(parsed)) {
		throw new Error("Glossary root must be a JSON object");
	}
	if (parsed.version !== GLOSSARY_STORE_VERSION) {
		throw new Error(`Unsupported glossary store version: ${String(parsed.version)}`);
	}
	if (!isPlainRecord(parsed.entries)) {
		throw new Error("Glossary entries field must be an object");
	}
	const entries = createNullMap<GlossaryEntry>();
	for (const key of Object.keys(parsed.entries)) {
		if (isForbiddenKey(key)) continue;
		const normalized = normalizePersistedEntry(key, parsed.entries[key]);
		if (normalized) {
			entries[normalized.slug] = normalized;
		}
	}
	return {
		version: GLOSSARY_STORE_VERSION,
		entries,
		watermarks: normalizeWatermarks(parsed.watermarks),
	};
}

function cloneEntry(entry: GlossaryEntry): GlossaryEntry {
	return {
		...entry,
		aliases: [...entry.aliases],
		...(entry.processSteps ? { processSteps: [...entry.processSteps] } : {}),
		detailsByCourse: entry.detailsByCourse.map((d) => ({ ...d })),
		sources: entry.sources.map((s) => ({ ...s })),
	};
}

export interface GlossaryWatermarkPatch {
	chatId?: string;
	chatMessageCount?: number;
	seededAt?: string;
	sideChatCounts?: Record<string, number>;
}

export interface GlossaryStoreOptions {
	now?: () => number;
	onExternalReload?: () => void;
}

export class GlossaryStore {
	readonly dataDirectory: string;
	readonly filePath: string;
	readonly backupPath: string;

	private data: GlossaryStoreData = createEmptyData();
	private _revision = 0;
	private _loadError?: string;
	private lastDiskStat: DiskFingerprint | null = null;
	private primaryKnownCorrupt = false;
	private writeChain: Promise<void> = Promise.resolve();
	private readonly lookupCooldownUntil = new Map<string, number>();
	private readonly now: () => number;
	private readonly onExternalReload?: () => void;

	constructor(dataDirectory: string, options: GlossaryStoreOptions = {}) {
		if (typeof dataDirectory !== "string" || !dataDirectory.trim()) {
			throw new Error("GlossaryStore requires a non-empty dataDirectory");
		}
		this.dataDirectory = path.resolve(dataDirectory);
		this.filePath = path.join(this.dataDirectory, STORE_FILENAME);
		this.backupPath = path.join(this.dataDirectory, BACKUP_FILENAME);
		this.now = options.now ?? (() => Date.now());
		this.onExternalReload = options.onExternalReload;
	}

	get revision(): number {
		return this._revision;
	}

	get loadError(): string | undefined {
		return this._loadError;
	}

	get count(): number {
		this.syncFromDisk({ failClosed: false });
		return Object.keys(this.data.entries).length;
	}

	/** Load from disk; reject symlinks, quarantine corrupt JSON, recover from .bak if valid. */
	load(): void {
		fs.mkdirSync(this.dataDirectory, { recursive: true });
		assertNotSymlinkSync(this.dataDirectory, true);
		const fileStat = assertNotSymlinkSync(this.filePath, false);
		assertNotSymlinkSync(this.backupPath, false);

		this._loadError = undefined;
		this.lookupCooldownUntil.clear();

		if (!fileStat) {
			this.data = createEmptyData();
			this.primaryKnownCorrupt = false;
			this.lastDiskStat = MISSING_FINGERPRINT;
			return;
		}

		try {
			const raw = fs.readFileSync(this.filePath, "utf8");
			this.data = parseStoreJson(raw);
			this.primaryKnownCorrupt = false;
			this.lastDiskStat = fingerprintFromStat(fileStat);
			return;
		} catch (primaryError) {
			const ts = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
			const quarantinePath = path.join(this.dataDirectory, `glossary.corrupt.${ts}.json`);
			let quarantined = false;
			try {
				renameWithRetrySync(this.filePath, quarantinePath);
				quarantined = true;
			} catch {
				// Best effort quarantine; primaryKnownCorrupt guards .bak below
			}

			// Attempt .bak recovery (separated from primary rewrite so rewrite failure never wipes RAM or .bak)
			let recovered: GlossaryStoreData | null = null;
			const bakStat = assertNotSymlinkSync(this.backupPath, false);
			if (bakStat) {
				try {
					const bakRaw = fs.readFileSync(this.backupPath, "utf8");
					recovered = parseStoreJson(bakRaw);
				} catch {
					recovered = null;
				}
			}

			if (recovered) {
				this.data = recovered;
				this.primaryKnownCorrupt = !quarantined;
				this.lastDiskStat = readDiskFingerprintSync(this.filePath);
				try {
					this.persistSync({ skipBackup: true });
					this._loadError = quarantined
						? `Glossary data file was corrupted (${(primaryError as Error).message}); quarantined to ${path.basename(quarantinePath)} and recovered from backup.`
						: `Glossary data file was corrupted (${(primaryError as Error).message}); replaced in place and recovered from backup.`;
				} catch (persistErr) {
					this.primaryKnownCorrupt = !quarantined;
					this.lastDiskStat = readDiskFingerprintSync(this.filePath);
					this._loadError = `Glossary data file was corrupted (${(primaryError as Error).message}); recovered from backup in memory (pending primary replacement: ${(persistErr as Error).message}).`;
				}
				return;
			}

			this.data = createEmptyData();
			this.primaryKnownCorrupt = !quarantined;
			this.lastDiskStat = readDiskFingerprintSync(this.filePath);
			this._loadError = quarantined
				? `Glossary data file was corrupted (${(primaryError as Error).message}); quarantined to ${path.basename(quarantinePath)} and started fresh.`
				: `Glossary data file was corrupted (${(primaryError as Error).message}); quarantine failed and started fresh.`;
		}
	}

	/**
	 * Detect external changes to glossary.json using 64-bit BigInt stat fingerprints.
	 * TOCTOU-safe: checks directory & file symlink/type stat strictly BEFORE reading.
	 */
	private syncFromDisk(opts?: { failClosed?: boolean; notify?: boolean }): boolean {
		if (this.lastDiskStat === null) return false;
		const failClosed = opts?.failClosed === true;
		const notify = opts?.notify !== false;

		let dirStat: fs.BigIntStats | null;
		let fileStat: fs.BigIntStats | null;
		try {
			dirStat = assertNotSymlinkSync(this.dataDirectory, true);
			fileStat = dirStat ? assertNotSymlinkSync(this.filePath, false) : null;
		} catch (error) {
			if (failClosed) throw error;
			return false;
		}

		const current = fingerprintFromStat(fileStat);
		if (fingerprintsEqual(current, this.lastDiskStat)) {
			return false;
		}

		if (!current.exists) {
			if (failClosed) {
				throw new Error("Glossary data file was removed externally; refusing to overwrite with stale in-memory state");
			}
			return false;
		}

		let parsed: GlossaryStoreData;
		try {
			const raw = fs.readFileSync(this.filePath, "utf8");
			parsed = parseStoreJson(raw);
		} catch (error) {
			if (failClosed) {
				throw new Error(`Glossary data file changed externally and could not be parsed: ${(error as Error).message}`);
			}
			return false;
		}

		this.data = parsed;
		this.primaryKnownCorrupt = false;
		this.lastDiskStat = current;
		this._loadError = undefined;
		this.lookupCooldownUntil.clear();
		this._revision++;
		if (notify) {
			this.onExternalReload?.();
		}
		return true;
	}

	private cloneWatermarks(): GlossaryWatermarks {
		const wm = createEmptyWatermarks();
		for (const [k, v] of Object.entries(this.data.watermarks.chatMessages)) wm.chatMessages[k] = v;
		for (const [k, v] of Object.entries(this.data.watermarks.sideChatMessages)) wm.sideChatMessages[k] = v;
		for (const [k, v] of Object.entries(this.data.watermarks.seededChats)) wm.seededChats[k] = v;
		return wm;
	}

	/** Strictly read-only canonical term family lookup (backed by areCanonicalTermsCompatible). */
	findByCanonicalTerm(term: string, strictCase?: boolean): GlossaryEntry[] {
		if (typeof term !== "string" || !term.trim()) return [];
		this.syncFromDisk({ failClosed: false });
		const trimmed = term.replace(/\s+/g, " ").trim();
		return Object.values(this.data.entries)
			.filter((entry) => areCanonicalTermsCompatible(entry, trimmed, strictCase))
			.sort((a, b) => a.slug.localeCompare(b.slug))
			.map(cloneEntry);
	}

	/** Strictly read-only entry lookup by slug. Never mutates lookupCount. */
	get(slug: string): GlossaryEntry | null {
		if (typeof slug !== "string" || !slug || isForbiddenKey(slug)) return null;
		this.syncFromDisk({ failClosed: false });
		const entry = this.data.entries[slug];
		return entry ? cloneEntry(entry) : null;
	}

	listEntries(): GlossaryEntry[] {
		this.syncFromDisk({ failClosed: false });
		return Object.keys(this.data.entries).map((slug) => cloneEntry(this.data.entries[slug]!));
	}

	listIndex(opts?: { notify?: boolean }): GlossaryIndexItem[] {
		this.syncFromDisk({ failClosed: false, notify: opts?.notify });
		return Object.keys(this.data.entries).map((slug) => toIndexItem(this.data.entries[slug]!));
	}

	getWatermarks(): GlossaryWatermarks {
		this.syncFromDisk({ failClosed: false });
		return this.cloneWatermarks();
	}

	isChatSeeded(chatId: string): boolean {
		if (!chatId || isForbiddenKey(chatId)) return false;
		this.syncFromDisk({ failClosed: false });
		return typeof this.data.watermarks.seededChats[chatId] === "string";
	}

	getChatMessageWatermark(chatId: string): number {
		if (!chatId || isForbiddenKey(chatId)) return 0;
		this.syncFromDisk({ failClosed: false });
		return this.data.watermarks.chatMessages[chatId] ?? 0;
	}

	getSideChatWatermark(chatId: string, threadId: string): number {
		const key = `${chatId}:${threadId}`;
		if (isForbiddenKey(chatId) || isForbiddenKey(threadId) || isForbiddenKey(key)) return 0;
		this.syncFromDisk({ failClosed: false });
		return this.data.watermarks.sideChatMessages[key] ?? 0;
	}

	/** Serialize mutations through a single FIFO promise chain with fail-closed external disk sync. */
	private enqueueWrite<T>(
		work: (reloaded: boolean) => T,
		opts?: { notifyOnExternalReload?: boolean },
	): Promise<T> {
		const notifyOnExternalReload = opts?.notifyOnExternalReload === true;
		const run = (): T => {
			const reloaded = this.syncFromDisk({
				failClosed: true,
				notify: notifyOnExternalReload,
			});
			try {
				return work(reloaded);
			} catch (error) {
				if (reloaded && !notifyOnExternalReload) {
					this.onExternalReload?.();
				}
				throw error;
			}
		};
		const next = this.writeChain.then(run, run);
		this.writeChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Verify disk fingerprint matches lastDiskStat (throw-only, never reloads inside persistSync). */
	private assertDiskUnchangedSync(): fs.BigIntStats | null {
		assertNotSymlinkSync(this.dataDirectory, true);
		const existingStat = assertNotSymlinkSync(this.filePath, false);
		if (this.lastDiskStat !== null) {
			const current = fingerprintFromStat(existingStat);
			if (!fingerprintsEqual(current, this.lastDiskStat)) {
				throw new Error("Glossary data file changed externally during write; aborting persist to prevent clobber");
			}
		}
		return existingStat;
	}

	/** Atomic persistence: symlink guard -> fingerprint check -> .bak -> 0o600 tmp -> pre-rename check -> 3x retry rename. */
	private persistSync(opts?: { skipBackup?: boolean }): void {
		fs.mkdirSync(this.dataDirectory, { recursive: true });
		const existingStat = this.assertDiskUnchangedSync();
		assertNotSymlinkSync(this.backupPath, false);

		const skipBackup = opts?.skipBackup === true || this.primaryKnownCorrupt;
		if (existingStat && !skipBackup) {
			fs.copyFileSync(this.filePath, this.backupPath);
		}

		const tmpPath = path.join(this.dataDirectory, `.glossary.${process.pid}.${randomUUID()}.tmp`);
		const serialized = JSON.stringify(this.data, null, 2);
		try {
			fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
			this.assertDiskUnchangedSync();
			renameWithRetrySync(tmpPath, this.filePath, () => {
				this.assertDiskUnchangedSync();
			});
			this.primaryKnownCorrupt = false;
			this.lastDiskStat = readDiskFingerprintSync(this.filePath);
		} catch (error) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Best-effort cleanup of temp file
			}
			throw error;
		}
	}

	private allocateFreshDisambiguatedSlug(baseSlug: string, identityKey: string): string {
		for (let attempt = 1; ; attempt++) {
			const suffix = attempt === 1 ? "" : `-${attempt}`;
			const candidateSlug = disambiguateSlug(baseSlug, identityKey, suffix);
			if (!this.data.entries[candidateSlug]) {
				return candidateSlug;
			}
		}
	}

	private resolveExistingEntryTier2(
		incomingSlug: string,
		rawTermTrimmed: string,
		incomingAliases: readonly string[],
		incomingStrictCase: boolean | undefined,
		input: GlossaryUpsertInput,
		incomingOrigin: GlossarySummaryOrigin,
		incomingSenseLabel: string | undefined,
		incomingSteps: readonly string[] | undefined,
	): { entry: GlossaryEntry; crossMatched: boolean } | null {
		// Tier 2: safe bidirectional canonical<->alias match with 3-surface, strictCase, sub-phase, conflict, and sense guards
		if (incomingStrictCase === true || !isSafeCrossSurface(rawTermTrimmed)) {
			return null;
		}
		const entries = Object.values(this.data.entries);

		// Direction 2a: existing entry aliases contain incoming canonical slug
		const matches2a = entries.filter(
			(entry) =>
				entry.strictCase !== true &&
				isSafeCrossSurface(entry.term) &&
				!isSubPhaseOrComponent(entry.term, rawTermTrimmed) &&
				entry.aliases.some((alias) => isSafeCrossSurface(alias) && safeSlug(alias) === incomingSlug) &&
				areSensesCompatible(entry, input, incomingOrigin, incomingSenseLabel, incomingSteps),
		);

		// Direction 2b: incoming safe aliases match existing canonical slug (always checked to guard 2a vs 2b conflicts)
		const safeIncomingAliasSlugs = new Set<string>();
		for (const alias of incomingAliases) {
			if (typeof alias !== "string" || !isSafeCrossSurface(alias)) continue;
			const aliasSlug = safeSlug(alias);
			if (aliasSlug) safeIncomingAliasSlugs.add(aliasSlug);
		}

		const matches2b =
			safeIncomingAliasSlugs.size > 0
				? entries.filter((entry) => {
						if (entry.strictCase === true || !isSafeCrossSurface(entry.term)) return false;
						const entrySlug = safeSlug(entry.term);
						return (
							entrySlug !== null &&
							safeIncomingAliasSlugs.has(entrySlug) &&
							!isSubPhaseOrComponent(entry.term, rawTermTrimmed) &&
							areSensesCompatible(entry, input, incomingOrigin, incomingSenseLabel, incomingSteps)
						);
					})
				: [];

		const candidateMap = new Map<string, GlossaryEntry>();
		for (const entry of matches2a) candidateMap.set(entry.slug, entry);
		for (const entry of matches2b) candidateMap.set(entry.slug, entry);
		if (candidateMap.size === 1) {
			const [only] = candidateMap.values();
			return { entry: only!, crossMatched: true };
		}
		return null;
	}

	private filterCanonicalCollidingAliases(
		slug: string,
		aliases: readonly string[],
		senseLabel: string | undefined,
		courseContext: Pick<GlossaryEntry, "detailsByCourse" | "sources">,
	): string[] {
		if (aliases.length === 0) return [];
		const others = Object.values(this.data.entries).filter((other) => other.slug !== slug);
		if (others.length === 0) return [...aliases];
		const foldedSense = senseLabel ? foldSenseLabel(senseLabel) : "";
		let selfCourseTags: Set<string> | undefined;
		return aliases.filter((alias) => {
			for (const other of others) {
				if (!areCanonicalTermsCompatible(other, alias)) continue;
				const otherFoldedSense = other.senseLabel ? foldSenseLabel(other.senseLabel) : "";
				const distinctNonEmptySenses = Boolean(
					foldedSense && otherFoldedSense && foldedSense !== otherFoldedSense,
				);
				if (distinctNonEmptySenses) {
					selfCourseTags ??= extractNonGenericCourseTagsFolded(courseContext);
					const otherCourseTags = extractNonGenericCourseTagsFolded(other);
					if (!sharesNonGenericCourseTag(selfCourseTags, otherCourseTags)) {
						continue;
					}
				}
				return false;
			}
			return true;
		});
	}

	private buildUpsertEntry(
		input: GlossaryUpsertInput,
		nowIso: string,
	): { slug: string; entry: GlossaryEntry; created: boolean } {
		if (!isPlainRecord(input)) {
			throw new Error("Invalid upsert payload");
		}
		if (typeof input.term !== "string" || !input.term.trim()) {
			throw new Error("Term must be a non-empty string");
		}
		const rawTermTrimmed = input.term.replace(/\s+/g, " ").trim();
		if (rawTermTrimmed.length > MAX_TERM_LEN) {
			throw new Error(`Term exceeds ${MAX_TERM_LEN} characters`);
		}
		if (typeof input.quickSummary !== "string" || !input.quickSummary.trim()) {
			throw new Error("quickSummary must be a non-empty string");
		}
		if (
			input.summaryOrigin !== undefined &&
			normalizeSummaryOrigin(input.summaryOrigin) === undefined
		) {
			throw new Error('summaryOrigin must be "seed", "llm", or "user"');
		}
		const incomingOrigin: GlossarySummaryOrigin = input.summaryOrigin ?? "user";

		let slug: string;
		if (input.slug !== undefined) {
			assertSafeKey(input.slug, "slug");
			slug = input.slug.trim();
			if (slug.length > MAX_SLUG_LEN) {
				throw new Error(`slug exceeds ${MAX_SLUG_LEN} characters`);
			}
		} else {
			slug = slugifyTerm(rawTermTrimmed);
		}
		assertSafeKey(slug, "slug");

		if (input.expectedUpdatedAt !== undefined) {
			if (typeof input.expectedUpdatedAt !== "string" || !input.expectedUpdatedAt.trim()) {
				throw new Error("Invalid expectedUpdatedAt: must be a non-empty string");
			}
		}
		if (input.expectedFingerprint !== undefined) {
			if (typeof input.expectedFingerprint !== "string" || !input.expectedFingerprint.trim()) {
				throw new Error("Invalid expectedFingerprint: must be a non-empty string");
			}
		}

		if (input.senseLabel !== undefined && typeof input.senseLabel !== "string") {
			throw new Error("senseLabel must be a string");
		}
		const incomingSenseLabel = normalizeSenseLabel(input.senseLabel);
		const rawSteps = input.processSteps ?? input.steps;
		const incomingSteps = rawSteps !== undefined ? normalizeProcessSteps(rawSteps) : undefined;
		const incomingAliases = input.aliases ?? [];
		let existing: GlossaryEntry | undefined;
		let crossMatched = false;
		if (input.slug !== undefined) {
			existing = this.data.entries[slug];
		} else {
			const baseSlug = slug;
			const senseFamily = Object.values(this.data.entries)
				.filter((entry) => areCanonicalTermsCompatible(entry, rawTermTrimmed, input.strictCase))
				.sort((a, b) => a.slug.localeCompare(b.slug));

			const buildSenseHint = (): string => {
				const parts: string[] = [];
				if (typeof input.courseTag === "string" && input.courseTag.trim()) {
					parts.push(foldText(input.courseTag.trim()));
				}
				if (typeof input.source?.chatId === "string" && input.source.chatId.trim()) {
					parts.push(input.source.chatId.trim());
				}
				const topStems = Array.from(
					extractSummaryStems(input.quickSummary, incomingAliases, extractContentStems(rawTermTrimmed)),
				)
					.sort()
					.slice(0, 4);
				if (topStems.length > 0) parts.push(topStems.join("-"));
				return parts.join("|") || "alt";
			};

			if (senseFamily.length === 0) {
				// Case 0: no canonical family member yet -> try sense-gated Tier 2 alias dedup, else check baseSlug collision
				const resolved = !input.replaceCollections
					? this.resolveExistingEntryTier2(
							baseSlug,
							rawTermTrimmed,
							incomingAliases,
							input.strictCase,
							input,
							incomingOrigin,
							incomingSenseLabel,
							incomingSteps,
						)
					: null;
				if (resolved) {
					existing = resolved.entry;
					slug = resolved.entry.slug;
					crossMatched = resolved.crossMatched;
				} else if (this.data.entries[baseSlug]) {
					// Incompatible occupant at baseSlug (e.g. CO vs Co, or renamed Meiosis at mitosis)
					slug = this.allocateFreshDisambiguatedSlug(
						baseSlug,
						canonicalIdentityKey(rawTermTrimmed, input.strictCase),
					);
				} else {
					slug = baseSlug;
				}
			} else if (incomingSenseLabel) {
				// Case 1: incoming has explicit senseLabel
				const incomingFoldedSense = foldSenseLabel(incomingSenseLabel);
				const exactSenseMatch = senseFamily.find(
					(entry) => entry.senseLabel && foldSenseLabel(entry.senseLabel) === incomingFoldedSense,
				);
				if (exactSenseMatch) {
					existing = exactSenseMatch;
					slug = exactSenseMatch.slug;
				} else {
					const unlabeledCompatible = senseFamily.filter(
						(entry) =>
							!entry.senseLabel &&
							areSensesCompatible(entry, input, incomingOrigin, incomingSenseLabel, incomingSteps),
					);
					if (unlabeledCompatible.length === 1) {
						existing = unlabeledCompatible[0]!;
						slug = existing.slug;
					} else {
						const identityKey = `${canonicalIdentityKey(rawTermTrimmed, input.strictCase)}::${incomingFoldedSense}`;
						slug = this.allocateFreshDisambiguatedSlug(baseSlug, identityKey);
						existing = undefined;
					}
				}
			} else if (senseFamily.length === 1) {
				// Case 2: incoming has no senseLabel, single canonical member
				const sole = senseFamily[0]!;
				if (
					input.replaceCollections ||
					areSensesCompatible(sole, input, incomingOrigin, incomingSenseLabel, incomingSteps)
				) {
					existing = sole;
					slug = sole.slug;
				} else {
					const identityKey = `${canonicalIdentityKey(rawTermTrimmed, input.strictCase)}::sense::${buildSenseHint()}`;
					slug = this.allocateFreshDisambiguatedSlug(baseSlug, identityKey);
					existing = undefined;
				}
			} else {
				// Case 3: incoming has no senseLabel, >= 2 senses already exist
				const incomingChatId = input.source?.chatId?.trim();
				const chatMatches = incomingChatId
					? senseFamily.filter((entry) => entry.sources.some((s) => s.chatId === incomingChatId))
					: [];
				if (chatMatches.length === 1) {
					existing = chatMatches[0]!;
					slug = existing.slug;
				} else {
					const incomingText = [
						input.quickSummary,
						input.detail ?? "",
						...incomingAliases,
					].join(" ");
					const labelMatches = senseFamily.filter(
						(entry) => entry.senseLabel && containsFoldedPhrase(incomingText, entry.senseLabel),
					);
					if (labelMatches.length === 1) {
						existing = labelMatches[0]!;
						slug = existing.slug;
					} else {
						const termExclude = extractContentStems(rawTermTrimmed);
						const incStems = extractSummaryStems(input.quickSummary, incomingAliases, termExclude);
						const scored = senseFamily
							.map((entry) => ({
								entry,
								score: countSharedStems(
									extractSummaryStems(entry.quickSummary, entry.aliases, termExclude),
									incStems,
								),
							}))
							.sort((a, b) => b.score - a.score || a.entry.slug.localeCompare(b.entry.slug));
						const top = scored[0]!;
						const second = scored[1]!;
						if (top.score >= 2 && (second.score === 0 || top.score >= second.score * 2)) {
							existing = top.entry;
							slug = top.entry.slug;
						} else {
							const identityKey = `${canonicalIdentityKey(rawTermTrimmed, input.strictCase)}::sense::${buildSenseHint()}`;
							slug = this.allocateFreshDisambiguatedSlug(baseSlug, identityKey);
							existing = undefined;
						}
					}
				}
			}
		}

		if (input.expectedUpdatedAt !== undefined || input.expectedFingerprint !== undefined) {
			if (!existing) {
				throw new Error("Glossary entry was deleted while editing");
			}
			if (input.expectedUpdatedAt !== undefined && existing.updatedAt !== input.expectedUpdatedAt) {
				throw new Error("Glossary entry was modified concurrently; reload the latest version before saving");
			}
			if (
				input.expectedFingerprint !== undefined &&
				entryEditFingerprint(existing) !== input.expectedFingerprint
			) {
				throw new Error("Glossary entry was modified concurrently; reload the latest version before saving");
			}
		}
		const created = !existing;
		const quickSummary = clampText(input.quickSummary, MAX_QUICK_SUMMARY_LEN);

		const protectedByOrigin = Boolean(
			existing?.quickSummary &&
			(
				(existing.summaryOrigin === "user" && incomingOrigin !== "user") ||
				(incomingOrigin === "seed" && existing.summaryOrigin !== "seed")
			),
		);
		const canUpgradeSeeded = existing?.summaryOrigin === "seed" && incomingOrigin !== "seed";
		const keepExistingSummary = Boolean(
			existing?.quickSummary &&
			(protectedByOrigin || (input.preserveExistingSummary && !canUpgradeSeeded)),
		);
		const nextSummaryOrigin: GlossarySummaryOrigin | undefined = keepExistingSummary
			? existing?.summaryOrigin
			: incomingOrigin;
		const finalTerm = crossMatched
			? existing!.term
			: existing && keepExistingSummary
				? existing.term
				: rawTermTrimmed;

		const rawMergedAliases = existing && !input.replaceCollections
			? normalizeAliases(
					[...existing.aliases, ...incomingAliases, ...(crossMatched ? [rawTermTrimmed] : [])],
					finalTerm,
				)
			: existing && !Array.isArray(input.aliases)
				? normalizeAliases(existing.aliases, finalTerm)
				: normalizeAliases(incomingAliases, finalTerm);

		let processSteps: string[] | undefined;
		if (rawSteps !== undefined) {
			processSteps = incomingSteps;
		} else if (existing) {
			processSteps = existing.processSteps ? [...existing.processSteps] : undefined;
		}

		const nextSenseLabel = input.replaceCollections
			? incomingSenseLabel
			: (existing?.senseLabel ?? incomingSenseLabel);

		const kind: GlossaryKind =
			input.kind === "process" || input.kind === "concept"
				? input.kind
				: processSteps && processSteps.length > 0
					? "process"
					: existing?.kind ?? "concept";

		const strictCase =
			typeof input.strictCase === "boolean"
				? input.strictCase
				: existing?.strictCase;

		// Merge course-tagged Markdown details
		const hasExplicitDetails =
			Array.isArray(input.detailsByCourse) ||
			(typeof input.detail === "string" && input.detail.trim().length > 0);
		const detailsMap = new Map<string, GlossaryCourseDetail>();
		if (existing && (!input.replaceCollections || !hasExplicitDetails)) {
			for (const d of existing.detailsByCourse) {
				detailsMap.set(d.courseTag.toLowerCase(), { ...d });
			}
		}
		if (Array.isArray(input.detailsByCourse)) {
			for (const d of normalizeCourseDetails(input.detailsByCourse, nowIso)) {
				detailsMap.set(d.courseTag.toLowerCase(), d);
			}
		}
		if (typeof input.detail === "string" && input.detail.trim()) {
			const tag = clampText(input.courseTag || "General", MAX_COURSE_TAG_LEN) || "General";
			const key = tag.toLowerCase();
			const incomingMd = clampMarkdown(input.detail, MAX_DETAIL_MARKDOWN_LEN);
			const prevDetail = detailsMap.get(key);
			if (prevDetail && !input.replaceCollections) {
				if (prevDetail.markdown.includes(incomingMd)) {
					// Lossless no-op: keep prevDetail untouched
				} else if (incomingMd.includes(prevDetail.markdown)) {
					detailsMap.set(key, { courseTag: prevDetail.courseTag, markdown: incomingMd, updatedAt: nowIso });
				} else {
					let skipAppend = false;
					if (incomingOrigin !== "user") {
						if (prevDetail.markdown.length >= MAX_DETAIL_MARKDOWN_LEN - MAX_DETAIL_NEAR_CAP_GUARD) {
							skipAppend = true;
						} else {
							const incomingStems = extractContentStems(incomingMd);
							if (incomingStems.size >= PARAPHRASE_MIN_INCOMING_STEMS) {
								const prevStems = extractContentStems(prevDetail.markdown);
								if (countSharedStems(incomingStems, prevStems) / incomingStems.size >= PARAPHRASE_CONTAINMENT_THRESHOLD) {
									skipAppend = true;
								}
							}
						}
					}
					if (!skipAppend) {
						const combined = clampMarkdown(`${prevDetail.markdown}\n\n${incomingMd}`, MAX_DETAIL_MARKDOWN_LEN);
						detailsMap.set(key, { courseTag: prevDetail.courseTag, markdown: combined, updatedAt: nowIso });
					}
				}
			} else {
				detailsMap.set(key, { courseTag: tag, markdown: incomingMd, updatedAt: nowIso });
			}
		}
		const detailsByCourse = Array.from(detailsMap.values()).slice(0, MAX_COURSE_DETAILS);

		// Merge sources (deduped by chatId + messageId)
		const combinedSources: unknown[] = [];
		if (existing) combinedSources.push(...existing.sources);
		if (Array.isArray(input.sources)) combinedSources.push(...input.sources);
		if (input.source) {
			combinedSources.push({
				...input.source,
				addedAt: input.source.addedAt ?? nowIso,
			});
		}
		const sources = normalizeSources(combinedSources, nowIso);
		const mergedAliases = this.filterCanonicalCollidingAliases(
			slug,
			rawMergedAliases,
			nextSenseLabel,
			{ detailsByCourse, sources },
		);

		const entry: GlossaryEntry = {
			slug,
			term: finalTerm,
			...(nextSenseLabel ? { senseLabel: nextSenseLabel } : {}),
			kind,
			aliases: mergedAliases,
			...(strictCase !== undefined ? { strictCase } : {}),
			quickSummary: keepExistingSummary ? existing!.quickSummary : quickSummary,
			...(nextSummaryOrigin ? { summaryOrigin: nextSummaryOrigin } : {}),
			...(processSteps ? { processSteps } : {}),
			detailsByCourse,
			sources,
			muted: typeof input.muted === "boolean" ? input.muted : existing?.muted ?? false,
			lookupCount: existing?.lookupCount ?? 0,
			...(existing?.lastLookedUpAt ? { lastLookedUpAt: existing.lastLookedUpAt } : {}),
			createdAt: existing?.createdAt ?? nowIso,
			updatedAt: nowIso,
		};

		return { slug, entry, created };
	}

	private applyWatermarkPatch(patch?: GlossaryWatermarkPatch): boolean {
		if (!patch) return false;
		let changed = false;
		if (patch.chatId && !isForbiddenKey(patch.chatId)) {
			if (
				typeof patch.chatMessageCount === "number" &&
				Number.isSafeInteger(patch.chatMessageCount) &&
				patch.chatMessageCount > (this.data.watermarks.chatMessages[patch.chatId] ?? 0)
			) {
				this.data.watermarks.chatMessages[patch.chatId] = patch.chatMessageCount;
				changed = true;
			}
			if (typeof patch.seededAt === "string" && patch.seededAt.trim()) {
				if (this.data.watermarks.seededChats[patch.chatId] !== patch.seededAt) {
					this.data.watermarks.seededChats[patch.chatId] = patch.seededAt;
					changed = true;
				}
			}
		}
		if (patch.sideChatCounts) {
			for (const [key, count] of Object.entries(patch.sideChatCounts)) {
				if (!key || isForbiddenKey(key)) continue;
				if (
					typeof count === "number" &&
					Number.isSafeInteger(count) &&
					count > (this.data.watermarks.sideChatMessages[key] ?? 0)
				) {
					this.data.watermarks.sideChatMessages[key] = count;
					changed = true;
				}
			}
		}
		return changed;
	}

	upsert(input: GlossaryUpsertInput): Promise<{ entry: GlossaryEntry; created: boolean; revision: number }> {
		return this.enqueueWrite(() => {
			const nowIso = new Date(this.now()).toISOString();
			const { slug, entry, created } = this.buildUpsertEntry(input, nowIso);
			const prevEntry = this.data.entries[slug];
			const prevRevision = this._revision;
			this.data.entries[slug] = entry;
			this._revision++;
			try {
				this.persistSync();
			} catch (error) {
				if (prevEntry) {
					this.data.entries[slug] = prevEntry;
				} else {
					delete this.data.entries[slug];
				}
				this._revision = prevRevision;
				throw error;
			}
			return { entry: cloneEntry(entry), created, revision: this._revision };
		});
	}

	/**
	 * Atomically upsert N entries + optional watermarks in <= 1 persistSync() with
	 * first-write-wins rollback for duplicate slugs in the same batch.
	 */
	upsertBatch(
		inputs: readonly GlossaryUpsertInput[],
		watermarks?: GlossaryWatermarkPatch,
	): Promise<{ entries: GlossaryEntry[]; createdCount: number; revision: number }> {
		return this.enqueueWrite((reloaded) => {
			if (!Array.isArray(inputs)) {
				throw new Error("Invalid upsertBatch payload");
			}
			const nowIso = new Date(this.now()).toISOString();
			const prevEntries = new Map<string, GlossaryEntry | undefined>();
			const prevWatermarks = watermarks ? this.cloneWatermarks() : null;
			const prevRevision = this._revision;
			const finalBySlug = new Map<string, GlossaryEntry>();
			let createdCount = 0;

			try {
				for (const input of inputs) {
					const built = this.buildUpsertEntry(input, nowIso);
					if (!prevEntries.has(built.slug)) {
						prevEntries.set(built.slug, this.data.entries[built.slug]);
					}
					if (built.created) {
						createdCount++;
					}
					this.data.entries[built.slug] = built.entry;
					finalBySlug.set(built.slug, built.entry);
				}

				if (finalBySlug.size > 1) {
					for (const [slug, entry] of finalBySlug.entries()) {
						const filteredAliases = this.filterCanonicalCollidingAliases(
							slug,
							entry.aliases,
							entry.senseLabel,
							entry,
						);
						if (filteredAliases.length !== entry.aliases.length) {
							const updatedEntry: GlossaryEntry = { ...entry, aliases: filteredAliases };
							this.data.entries[slug] = updatedEntry;
							finalBySlug.set(slug, updatedEntry);
						}
					}
				}

				const watermarksChanged = this.applyWatermarkPatch(watermarks);

				if (inputs.length === 0 && !watermarksChanged) {
					if (reloaded) {
						this.onExternalReload?.();
					}
					return { entries: [], createdCount: 0, revision: this._revision };
				}

				// Watermark-only commit persists in 1x persistSync without bumping _revision.
				if (inputs.length > 0) {
					this._revision++;
				}
				this.persistSync();

				if (inputs.length === 0 && reloaded) {
					this.onExternalReload?.();
				}
				return {
					entries: Array.from(finalBySlug.values(), cloneEntry),
					createdCount,
					revision: this._revision,
				};
			} catch (error) {
				for (const [slug, prevEntry] of prevEntries.entries()) {
					if (prevEntry) {
						this.data.entries[slug] = prevEntry;
					} else {
						delete this.data.entries[slug];
					}
				}
				if (prevWatermarks) {
					this.data.watermarks = prevWatermarks;
				}
				this._revision = prevRevision;
				throw error;
			}
		});
	}

	setMuted(slug: string, muted: boolean): Promise<{ entry: GlossaryEntry; revision: number }> {
		return this.enqueueWrite(() => {
			assertSafeKey(slug, "slug");
			if (typeof muted !== "boolean") {
				throw new Error("muted must be a boolean");
			}
			const existing = this.data.entries[slug];
			if (!existing) {
				throw new Error(`Glossary entry not found: ${slug}`);
			}
			const prevMuted = existing.muted;
			const prevUpdatedAt = existing.updatedAt;
			const prevRevision = this._revision;
			existing.muted = muted;
			existing.updatedAt = new Date(this.now()).toISOString();
			this._revision++;
			try {
				this.persistSync();
			} catch (error) {
				existing.muted = prevMuted;
				existing.updatedAt = prevUpdatedAt;
				this._revision = prevRevision;
				throw error;
			}
			return { entry: cloneEntry(existing), revision: this._revision };
		});
	}

	delete(slug: string): Promise<{ deleted: boolean; revision: number }> {
		return this.enqueueWrite((reloaded) => {
			assertSafeKey(slug, "slug");
			const prevEntry = this.data.entries[slug];
			if (!prevEntry) {
				if (reloaded) {
					this.onExternalReload?.();
				}
				return { deleted: false, revision: this._revision };
			}
			const prevCooldown = this.lookupCooldownUntil.get(slug);
			const prevRevision = this._revision;
			delete this.data.entries[slug];
			this.lookupCooldownUntil.delete(slug);
			this._revision++;
			try {
				this.persistSync();
			} catch (error) {
				this.data.entries[slug] = prevEntry;
				if (prevCooldown !== undefined) {
					this.lookupCooldownUntil.set(slug, prevCooldown);
				}
				this._revision = prevRevision;
				throw error;
			}
			return { deleted: true, revision: this._revision };
		});
	}

	/**
	 * Silent lookup tracking (W-R2-1):
	 * - Enforces >= 30-min per-slug cooldown (in-memory + persisted lastLookedUpAt).
	 * - No-ops cleanly if slug is missing/deleted.
	 * - Does NOT bump structural revision and caller MUST NOT emit glossary.updated!
	 */
	recordLookup(slug: string): Promise<GlossaryRecordLookupResult> {
		return this.enqueueWrite(() => {
			if (typeof slug !== "string" || !slug.trim() || isForbiddenKey(slug)) {
				return { recorded: false, reason: "not_found" };
			}
			const entry = this.data.entries[slug];
			if (!entry) {
				return { recorded: false, reason: "not_found" };
			}
			const nowMs = this.now();
			const memUntil = this.lookupCooldownUntil.get(slug) ?? 0;
			const persistedMs = entry.lastLookedUpAt ? Date.parse(entry.lastLookedUpAt) : Number.NaN;
			const persistedUntil = Number.isFinite(persistedMs) ? persistedMs + LOOKUP_COOLDOWN_MS : 0;
			const cooldownUntil = Math.max(memUntil, persistedUntil);
			if (nowMs < cooldownUntil) {
				this.lookupCooldownUntil.set(slug, cooldownUntil);
				return {
					recorded: false,
					reason: "cooldown",
					lookupCount: entry.lookupCount,
					...(entry.lastLookedUpAt ? { lastLookedUpAt: entry.lastLookedUpAt } : {}),
				};
			}

			const nowIso = new Date(nowMs).toISOString();
			const prevCount = entry.lookupCount;
			const prevLookedUpAt = entry.lastLookedUpAt;
			const prevCooldown = this.lookupCooldownUntil.get(slug);

			entry.lookupCount += 1;
			entry.lastLookedUpAt = nowIso;
			this.lookupCooldownUntil.set(slug, nowMs + LOOKUP_COOLDOWN_MS);
			try {
				this.persistSync();
			} catch (error) {
				entry.lookupCount = prevCount;
				if (prevLookedUpAt !== undefined) {
					entry.lastLookedUpAt = prevLookedUpAt;
				} else {
					delete entry.lastLookedUpAt;
				}
				if (prevCooldown !== undefined) {
					this.lookupCooldownUntil.set(slug, prevCooldown);
				} else {
					this.lookupCooldownUntil.delete(slug);
				}
				throw error;
			}
			return {
				recorded: true,
				lookupCount: entry.lookupCount,
				lastLookedUpAt: nowIso,
			};
		}, { notifyOnExternalReload: true });
	}

	/** Atomically update extraction watermarks (no structural revision bump unless entries changed). */
	updateWatermarks(patch: GlossaryWatermarkPatch): Promise<void> {
		return this.enqueueWrite(() => {
			const prevWatermarks = this.cloneWatermarks();
			if (this.applyWatermarkPatch(patch)) {
				try {
					this.persistSync();
				} catch (error) {
					this.data.watermarks = prevWatermarks;
					throw error;
				}
			}
		}, { notifyOnExternalReload: true });
	}

	/** Wait for any pending serialized disk writes to settle. */
	flush(): Promise<void> {
		return this.writeChain;
	}
}
