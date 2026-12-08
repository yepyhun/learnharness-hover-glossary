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
import {
	DEFAULT_GLOSSARY_LABELS,
	GLOSSARY_STORE_VERSION,
	LOOKUP_COOLDOWN_MS,
	MAX_ALIASES,
	MAX_CHAT_TITLE_LEN,
	MAX_COURSE_DETAILS,
	MAX_COURSE_TAG_LEN,
	MAX_DETAIL_MARKDOWN_LEN,
	MAX_EXCERPT_LEN,
	MAX_LOCALE_LABEL_LEN,
	MAX_PROCESS_STEPS,
	MAX_QUICK_SUMMARY_LEN,
	MAX_SLUG_LEN,
	MAX_SOURCES,
	MAX_STEP_LEN,
	MAX_TERM_LEN,
	clampMarkdown,
	clampText,
	foldText,
	isForbiddenKey,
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

export function renameWithRetrySync(src: string, dest: string): void {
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

function assertNotSymlinkSync(targetPath: string, requireDirectory = false): fs.Stats | null {
	const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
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
		seen.set(dedupeKey, {
			chatId,
			...(messageId ? { messageId } : {}),
			...(chatTitle ? { chatTitle } : {}),
			...(courseTag ? { courseTag } : {}),
			...(excerpt ? { excerpt } : {}),
			addedAt,
		});
	}
	return Array.from(seen.values())
		.sort((a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt))
		.slice(0, MAX_SOURCES);
}

function normalizePersistedEntry(rawSlug: string, raw: unknown): GlossaryEntry | null {
	if (isForbiddenKey(rawSlug) || !rawSlug.trim() || rawSlug.length > MAX_SLUG_LEN) return null;
	if (!isPlainRecord(raw)) return null;
	if (hasForbiddenKeyDeep(raw)) return null;
	if (typeof raw.term !== "string" || !raw.term.trim()) return null;
	if (typeof raw.quickSummary !== "string") return null;

	const term = clampText(raw.term, MAX_TERM_LEN);
	if (!term) return null;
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

export interface GlossaryStoreOptions {
	now?: () => number;
}

export class GlossaryStore {
	readonly dataDirectory: string;
	readonly filePath: string;
	readonly backupPath: string;

	private data: GlossaryStoreData = createEmptyData();
	private _revision = 0;
	private _loadError?: string;
	private writeChain: Promise<void> = Promise.resolve();
	private readonly lookupCooldownUntil = new Map<string, number>();
	private readonly now: () => number;

	constructor(dataDirectory: string, options: GlossaryStoreOptions = {}) {
		if (typeof dataDirectory !== "string" || !dataDirectory.trim()) {
			throw new Error("GlossaryStore requires a non-empty dataDirectory");
		}
		this.dataDirectory = path.resolve(dataDirectory);
		this.filePath = path.join(this.dataDirectory, STORE_FILENAME);
		this.backupPath = path.join(this.dataDirectory, BACKUP_FILENAME);
		this.now = options.now ?? (() => Date.now());
	}

	get revision(): number {
		return this._revision;
	}

	get loadError(): string | undefined {
		return this._loadError;
	}

	get count(): number {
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
			return;
		}

		try {
			const raw = fs.readFileSync(this.filePath, "utf8");
			this.data = parseStoreJson(raw);
			return;
		} catch (primaryError) {
			const ts = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
			const quarantinePath = path.join(this.dataDirectory, `glossary.corrupt.${ts}.json`);
			try {
				renameWithRetrySync(this.filePath, quarantinePath);
			} catch {
				// Best effort quarantine
			}

			// Attempt .bak recovery
			const bakStat = assertNotSymlinkSync(this.backupPath, false);
			if (bakStat) {
				try {
					const bakRaw = fs.readFileSync(this.backupPath, "utf8");
					this.data = parseStoreJson(bakRaw);
					this._loadError = `Glossary data file was corrupted (${(primaryError as Error).message}); quarantined to ${path.basename(quarantinePath)} and recovered from backup.`;
					this.persistSync();
					return;
				} catch {
					// Backup also unusable
				}
			}

			this.data = createEmptyData();
			this._loadError = `Glossary data file was corrupted (${(primaryError as Error).message}); quarantined to ${path.basename(quarantinePath)} and started fresh.`;
		}
	}

	/** Strictly read-only entry lookup by slug. Never mutates lookupCount. */
	get(slug: string): GlossaryEntry | null {
		if (typeof slug !== "string" || !slug || isForbiddenKey(slug)) return null;
		const entry = this.data.entries[slug];
		return entry ? cloneEntry(entry) : null;
	}

	listEntries(): GlossaryEntry[] {
		return Object.keys(this.data.entries).map((slug) => cloneEntry(this.data.entries[slug]!));
	}

	listIndex(): GlossaryIndexItem[] {
		return Object.keys(this.data.entries).map((slug) => toIndexItem(this.data.entries[slug]!));
	}

	getWatermarks(): GlossaryWatermarks {
		const wm = createEmptyWatermarks();
		for (const [k, v] of Object.entries(this.data.watermarks.chatMessages)) wm.chatMessages[k] = v;
		for (const [k, v] of Object.entries(this.data.watermarks.sideChatMessages)) wm.sideChatMessages[k] = v;
		for (const [k, v] of Object.entries(this.data.watermarks.seededChats)) wm.seededChats[k] = v;
		return wm;
	}

	isChatSeeded(chatId: string): boolean {
		if (!chatId || isForbiddenKey(chatId)) return false;
		return typeof this.data.watermarks.seededChats[chatId] === "string";
	}

	getChatMessageWatermark(chatId: string): number {
		if (!chatId || isForbiddenKey(chatId)) return 0;
		return this.data.watermarks.chatMessages[chatId] ?? 0;
	}

	getSideChatWatermark(chatId: string, threadId: string): number {
		const key = `${chatId}:${threadId}`;
		if (isForbiddenKey(chatId) || isForbiddenKey(threadId) || isForbiddenKey(key)) return 0;
		return this.data.watermarks.sideChatMessages[key] ?? 0;
	}

	/** Serialize mutations through a single FIFO promise chain. */
	private enqueueWrite<T>(work: () => T): Promise<T> {
		const next = this.writeChain.then(work, work);
		this.writeChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Atomic persistence: symlink guard -> .bak -> 0o600 tmp -> 3x retry rename. */
	private persistSync(): void {
		fs.mkdirSync(this.dataDirectory, { recursive: true });
		assertNotSymlinkSync(this.dataDirectory, true);
		const existingStat = assertNotSymlinkSync(this.filePath, false);
		assertNotSymlinkSync(this.backupPath, false);

		if (existingStat) {
			fs.copyFileSync(this.filePath, this.backupPath);
		}

		const tmpPath = path.join(this.dataDirectory, `.glossary.${process.pid}.${randomUUID()}.tmp`);
		const serialized = JSON.stringify(this.data, null, 2);
		try {
			fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
			renameWithRetrySync(tmpPath, this.filePath);
		} catch (error) {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Best-effort cleanup of temp file
			}
			throw error;
		}
	}

	upsert(input: GlossaryUpsertInput): Promise<{ entry: GlossaryEntry; created: boolean; revision: number }> {
		return this.enqueueWrite(() => {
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

			const nowIso = new Date(this.now()).toISOString();
			const existing = this.data.entries[slug];
			const created = !existing;
			const quickSummary = clampText(input.quickSummary, MAX_QUICK_SUMMARY_LEN);

			const incomingAliases = input.aliases ?? [];
			const mergedAliases = existing && !input.replaceCollections
				? normalizeAliases([...existing.aliases, ...incomingAliases], rawTermTrimmed)
				: normalizeAliases(incomingAliases, rawTermTrimmed);

			const rawSteps = input.processSteps ?? input.steps;
			let processSteps: string[] | undefined;
			if (rawSteps !== undefined) {
				processSteps = normalizeProcessSteps(rawSteps);
			} else if (existing && !input.replaceCollections) {
				processSteps = existing.processSteps ? [...existing.processSteps] : undefined;
			}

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
			const detailsMap = new Map<string, GlossaryCourseDetail>();
			if (existing && !input.replaceCollections) {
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
				if (prevDetail && !input.replaceCollections && !prevDetail.markdown.includes(incomingMd)) {
					const combined = clampMarkdown(`${prevDetail.markdown}\n\n${incomingMd}`, MAX_DETAIL_MARKDOWN_LEN);
					detailsMap.set(key, { courseTag: prevDetail.courseTag, markdown: combined, updatedAt: nowIso });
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

			const entry: GlossaryEntry = {
				slug,
				term: existing && keepExistingSummary ? existing.term : rawTermTrimmed,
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

			const prevEntry = existing;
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
		return this.enqueueWrite(() => {
			assertSafeKey(slug, "slug");
			const prevEntry = this.data.entries[slug];
			if (!prevEntry) {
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
		});
	}

	/** Atomically update extraction watermarks (no structural revision bump unless entries changed). */
	updateWatermarks(patch: {
		chatId?: string;
		chatMessageCount?: number;
		seededAt?: string;
		sideChatCounts?: Record<string, number>;
	}): Promise<void> {
		return this.enqueueWrite(() => {
			const prevWatermarks = this.getWatermarks();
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
					this.data.watermarks.seededChats[patch.chatId] = patch.seededAt;
					changed = true;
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
			if (changed) {
				try {
					this.persistSync();
				} catch (error) {
					this.data.watermarks = prevWatermarks;
					throw error;
				}
			}
		});
	}

	/** Wait for any pending serialized disk writes to settle. */
	flush(): Promise<void> {
		return this.writeChain;
	}
}
