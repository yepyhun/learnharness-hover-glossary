import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { GlossaryStore, loadLocaleOverrides, renameWithRetrySync } from "../src/store.ts";
import {
	LOOKUP_COOLDOWN_MS,
	MAX_DETAIL_MARKDOWN_LEN,
	MAX_LOCALE_LABEL_LEN,
	MAX_QUICK_SUMMARY_LEN,
	MAX_SENSE_LABEL_LEN,
	MAX_SLUG_LEN,
	MAX_SOURCES,
	clampMarkdown,
	disambiguateSlug,
	entryEditFingerprint,
	slugifyTerm,
} from "../src/types.ts";

const nodeFsCjs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

function patchRenameSync(fn: typeof fs.renameSync): () => void {
	const orig = nodeFsCjs.renameSync;
	nodeFsCjs.renameSync = fn;
	syncBuiltinESMExports();
	return () => {
		nodeFsCjs.renameSync = orig;
		syncBuiltinESMExports();
	};
}

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-store-test-"));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
}

test("cold start, atomic write + .bak, reload round-trip, quickSummary <= 180 clamp", async () => {
	assert.equal(MAX_QUICK_SUMMARY_LEN, 180);
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		assert.equal(store.count, 0);
		assert.equal(store.loadError, undefined);

		const longSummary = "A ".repeat(200) + "detailed definition exceeding limit.";
		const first = await store.upsert({
			term: "Lysosome",
			kind: "concept",
			quickSummary: longSummary,
			aliases: ["Lysosomal compartment"],
			courseTag: "Cell Biology",
			detail: "## Membrane\nAcidic hydrolase lumen with **pH ~4.8**.",
			source: { chatId: "chat-1", messageId: "m-1", chatTitle: "Organelles" },
		});

		assert.equal(first.created, true);
		assert.ok(first.entry.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(fs.existsSync(store.filePath), true);

		// Second write creates .bak of previous state
		const second = await store.upsert({
			term: "Glycolysis",
			kind: "process",
			quickSummary: "Cytosolic 10-step conversion of glucose to pyruvate.",
			processSteps: ["Phosphorylation to G6P", "Cleavage to triose phosphates", "ATP payoff to pyruvate"],
			courseTag: "Biochemistry",
			detail: "Net yield: 2 ATP + 2 NADH.",
		});
		assert.equal(second.created, true);
		assert.equal(fs.existsSync(store.backupPath), true);

		// Reload from disk in fresh instance
		const reloaded = new GlossaryStore(dir);
		reloaded.load();
		assert.equal(reloaded.count, 2);
		const lyso = reloaded.get("lysosome");
		assert.ok(lyso);
		assert.equal(lyso.detailsByCourse.length, 1);
		assert.equal(lyso.detailsByCourse[0]!.courseTag, "Cell Biology");
		const glyco = reloaded.get("glycolysis");
		assert.ok(glyco);
		assert.equal(glyco.kind, "process");
		assert.equal(glyco.processSteps?.length, 3);
	});
});

test("concurrent writes serialize via write mutex without losing entries", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		const writes = Array.from({ length: 25 }, (_, i) =>
			store.upsert({
				term: `Concept ${i}`,
				quickSummary: `Concise summary for concept ${i}.`,
			}),
		);
		await Promise.all(writes);

		const reloaded = new GlossaryStore(dir);
		reloaded.load();
		assert.equal(reloaded.count, 25);
		for (let i = 0; i < 25; i++) {
			assert.ok(reloaded.get(`concept-${i}`), `missing concept-${i}`);
		}
	});
});

test("corrupt JSON quarantines to glossary.corrupt.<ts>.json and recovers from .bak", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		await store.upsert({ term: "COPI", quickSummary: "Retrograde vesicle coat." });
		await store.upsert({ term: "COPII", quickSummary: "Anterograde vesicle coat." });

		// Corrupt primary glossary.json with truncated JSON
		fs.writeFileSync(store.filePath, '{"version": 1, "entries": {"copi": ', "utf8");

		const recovered = new GlossaryStore(dir);
		recovered.load();
		assert.ok(recovered.loadError?.includes("corrupted"));
		assert.ok(recovered.get("copi"), "should recover COPI from .bak");

		const files = fs.readdirSync(dir);
		assert.ok(
			files.some((f) => /^glossary\.corrupt\..+\.json$/.test(f)),
			`expected quarantined corrupt file in ${files.join(", ")}`,
		);
	});
});

test("malformed single entry is dropped on load while valid siblings survive", async () => {
	await withTempDir(async (dir) => {
		const raw = JSON.stringify({
			version: 1,
			entries: {
				good: {
					slug: "good",
					term: "Mitosis",
					kind: "process",
					aliases: [],
					quickSummary: "Nuclear division.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
				broken: {
					slug: "broken",
					term: "",
					quickSummary: 12345,
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		});
		fs.writeFileSync(path.join(dir, "glossary.json"), raw, "utf8");

		const store = new GlossaryStore(dir);
		store.load();
		assert.equal(store.count, 1);
		assert.ok(store.get("good"));
		assert.equal(store.get("broken"), null);
	});
});

test("symlink rejection (fail-closed) on dataDirectory and glossary.json", async () => {
	await withTempDir(async (dir) => {
		const realData = path.join(dir, "real-data");
		fs.mkdirSync(realData);
		const linkData = path.join(dir, "linked-data");
		// Junction works unprivileged on Windows; "dir" symlink works on POSIX
		fs.symlinkSync(realData, linkData, process.platform === "win32" ? "junction" : "dir");

		const linkedStore = new GlossaryStore(linkData);
		assert.throws(() => linkedStore.load(), /Refusing symlink path/i);

		// Also verify file-level symlink rejection when platform permits file symlinks
		const fileDir = path.join(dir, "file-link-dir");
		fs.mkdirSync(fileDir);
		const outside = path.join(dir, "outside.json");
		fs.writeFileSync(outside, '{"version":1,"entries":{},"watermarks":{}}', "utf8");
		let createdFileLink = false;
		try {
			fs.symlinkSync(outside, path.join(fileDir, "glossary.json"), "file");
			createdFileLink = true;
		} catch {
			// Unprivileged Windows without Developer Mode blocks file symlinks; directory junction already proved lstatSync guard
		}
		if (createdFileLink) {
			const fileStore = new GlossaryStore(fileDir);
			assert.throws(() => fileStore.load(), /Refusing symlink path/i);
		}
	});
});

test("prototype-pollution keys rejected and Object.create(null) maps isolated", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		for (const bad of ["__proto__", "constructor", "prototype"]) {
			await assert.rejects(
				() => store.upsert({ slug: bad, term: "Test", quickSummary: "Summary." }),
				/Forbidden slug/i,
			);
			await assert.rejects(() => store.setMuted(bad, true), /Forbidden slug/i);
			await assert.rejects(() => store.delete(bad), /Forbidden slug/i);
			assert.equal(store.get(bad), null);
		}

		// Poisoned JSON on disk with literal "__proto__" key
		const poisoned =
			'{"version":1,"entries":{"__proto__":{"polluted":true,"term":"Bad","quickSummary":"x"},"ok":{"slug":"ok","term":"SNARE","quickSummary":"Fusion protein."}},"watermarks":{"chatMessages":{"__proto__":9},"sideChatMessages":{},"seededChats":{}}}';
		fs.writeFileSync(store.filePath, poisoned, "utf8");

		const reloaded = new GlossaryStore(dir);
		reloaded.load();
		assert.equal(({} as Record<string, unknown>).polluted, undefined);
		assert.equal(reloaded.count, 1);
		assert.ok(reloaded.get("ok"));
	});
});

test("UTF-8/Greek/CJK slugs are collision-free and diacritic variants merge", async () => {
	const alphaSlug = slugifyTerm("\u03b1-helix");
	const betaSlug = slugifyTerm("\u03b2-helix");
	const cjkSlug = slugifyTerm("\u30df\u30c8\u30b3\u30f3\u30c9\u30ea\u30a2");
	assert.notEqual(alphaSlug, betaSlug);
	assert.match(alphaSlug, /^helix-[0-9a-f]{8}$/);
	assert.match(cjkSlug, /^term-[0-9a-f]{8}$/);
	assert.equal(slugifyTerm("Lizosz\u00f3ma"), slugifyTerm("lizoszoma"));

	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		await store.upsert({ term: "Lizosz\u00f3ma", quickSummary: "Acidic degradation organelle." });
		const merged = await store.upsert({
			term: "lizoszoma",
			quickSummary: "Updated summary.",
			courseTag: "Cell Biology 2",
			detail: "Receives M6P-tagged hydrolases.",
		});
		assert.equal(merged.created, false);
		assert.equal(store.count, 1);
		assert.equal(store.get("lizoszoma")?.detailsByCourse.length, 1);
	});
});

test("recordLookup enforces 30-min cooldown across reloads, keeps revision silent, no-ops missing slug", async () => {
	await withTempDir(async (dir) => {
		let clock = Date.parse("2026-06-01T10:00:00.000Z");
		const store = new GlossaryStore(dir, { now: () => clock });
		store.load();

		await store.upsert({ term: "SNARE", quickSummary: "Vesicle fusion complex." });
		const revBefore = store.revision;

		// Missing slug -> clean no-op
		const missing = await store.recordLookup("does-not-exist");
		assert.deepEqual(missing, { recorded: false, reason: "not_found" });
		assert.equal(store.revision, revBefore);

		// get() is strictly read-only
		const readOnly = store.get("snare");
		assert.equal(readOnly?.lookupCount, 0);

		// First lookup increments silently (revision unchanged!)
		const r1 = await store.recordLookup("snare");
		assert.equal(r1.recorded, true);
		assert.equal(r1.lookupCount, 1);
		assert.equal(store.revision, revBefore, "recordLookup must NOT bump structural revision");

		// Within 30-min cooldown -> ignored
		clock += 10 * 60 * 1000;
		const r2 = await store.recordLookup("snare");
		assert.equal(r2.recorded, false);
		assert.equal(r2.reason, "cooldown");
		assert.equal(store.get("snare")?.lookupCount, 1);

		// Reload from disk during cooldown -> server-side lastLookedUpAt still enforces cooldown
		const reloaded = new GlossaryStore(dir, { now: () => clock });
		reloaded.load();
		const r3 = await reloaded.recordLookup("snare");
		assert.equal(r3.recorded, false);
		assert.equal(r3.reason, "cooldown");

		// After >= 30 minutes -> increments again
		clock += LOOKUP_COOLDOWN_MS;
		const r4 = await reloaded.recordLookup("snare");
		assert.equal(r4.recorded, true);
		assert.equal(r4.lookupCount, 2);
	});
});

test("mute/unmute, delete, and course detail accumulation", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		await store.upsert({
			term: "ATP",
			quickSummary: "Cellular energy currency.",
			courseTag: "Sem 1: Cell Biology",
			detail: "Generated in mitochondria.",
		});
		await store.upsert({
			term: "ATP",
			quickSummary: "Cellular energy currency.",
			courseTag: "Sem 2: Biochemistry",
			detail: "Hydrolysis delta G0 = -30.5 kJ/mol.",
		});

		const entry = store.get("atp");
		assert.equal(entry?.detailsByCourse.length, 2);

		const muted = await store.setMuted("atp", true);
		assert.equal(muted.entry.muted, true);
		const unmuted = await store.setMuted("atp", false);
		assert.equal(unmuted.entry.muted, false);

		const deleted = await store.delete("atp");
		assert.equal(deleted.deleted, true);
		assert.equal(store.get("atp"), null);
	});
});

test("BLOCKER #3 regression: failed persistSync rolls back in-memory state, cooldowns, watermarks, and revision", async () => {
	await withTempDir(async (dir) => {
		let clock = Date.parse("2026-06-01T10:00:00.000Z");
		const store = new GlossaryStore(dir, { now: () => clock });
		store.load();

		await store.upsert({ term: "COPI", quickSummary: "Initial retrograde coat." });
		const baselineRev = store.revision;
		const baselineEntry = store.get("copi")!;

		// Sabotage backupPath with a directory so persistSync deterministically throws across OSes
		fs.rmSync(store.backupPath, { force: true });
		fs.mkdirSync(store.backupPath);

		// 1. Failed upsert (new entry + update existing) must rollback entry and revision
		await assert.rejects(
			() => store.upsert({ term: "Ghost", quickSummary: "Should never remain in memory." }),
			/Expected regular file path/,
		);
		assert.equal(store.get("ghost"), null, "failed new upsert must not remain in memory");
		assert.equal(store.revision, baselineRev, "failed new upsert must not bump revision");

		await assert.rejects(
			() => store.upsert({ term: "COPI", quickSummary: "Corrupted partial update." }),
			/Expected regular file path/,
		);
		assert.equal(store.get("copi")?.quickSummary, baselineEntry.quickSummary, "failed update must restore previous entry");
		assert.equal(store.revision, baselineRev);

		// 2. Failed setMuted must rollback muted flag and revision
		await assert.rejects(() => store.setMuted("copi", true), /Expected regular file path/);
		assert.equal(store.get("copi")?.muted, false, "failed setMuted must rollback muted flag");
		assert.equal(store.revision, baselineRev);

		// 3. Failed delete must rollback deleted entry and revision
		await assert.rejects(() => store.delete("copi"), /Expected regular file path/);
		assert.ok(store.get("copi"), "failed delete must keep entry in memory");
		assert.equal(store.revision, baselineRev);

		// 4. Failed recordLookup must rollback lookupCount, lastLookedUpAt, AND in-memory cooldown!
		await assert.rejects(() => store.recordLookup("copi"), /Expected regular file path/);
		assert.equal(store.get("copi")?.lookupCount, 0, "failed recordLookup must rollback lookupCount");
		assert.equal(store.get("copi")?.lastLookedUpAt, undefined, "failed recordLookup must rollback lastLookedUpAt");

		// 5. Failed updateWatermarks must rollback all watermarks
		await assert.rejects(
			() =>
				store.updateWatermarks({
					chatId: "chat-fail",
					chatMessageCount: 5,
					seededAt: "2026-06-01T10:00:00.000Z",
					sideChatCounts: { "chat-fail:s1": 3 },
				}),
			/Expected regular file path/,
		);
		assert.equal(store.getChatMessageWatermark("chat-fail"), 0, "failed updateWatermarks must rollback chatMessages");
		assert.equal(store.isChatSeeded("chat-fail"), false, "failed updateWatermarks must rollback seededChats");
		assert.equal(store.getSideChatWatermark("chat-fail", "s1"), 0, "failed updateWatermarks must rollback sideChatMessages");

		// Remove sabotage -> subsequent recordLookup MUST succeed immediately (proving cooldown was rolled back!)
		fs.rmdirSync(store.backupPath);
		const afterRecover = await store.recordLookup("copi");
		assert.equal(afterRecover.recorded, true, "cooldown must not stay poisoned after failed recordLookup");
		assert.equal(afterRecover.lookupCount, 1);
	});
});

test("D-5 (B-1): summaryOrigin monotonic guard, seed upgrades, fail-closed validation, and reload round-trip", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		// 1. Seeded entry can be upgraded by "llm" even when preserveExistingSummary is true
		await store.upsert({
			term: "SNARE",
			quickSummary: "Seeded graph lead for SNARE.",
			summaryOrigin: "seed",
			preserveExistingSummary: true,
		});
		assert.equal(store.get("snare")?.summaryOrigin, "seed");

		const upgradedByLlm = await store.upsert({
			term: "SNARE",
			quickSummary: "Zipper proteins that fuse vesicles with target membranes.",
			summaryOrigin: "llm",
			preserveExistingSummary: true,
		});
		assert.equal(upgradedByLlm.entry.quickSummary, "Zipper proteins that fuse vesicles with target membranes.");
		assert.equal(upgradedByLlm.entry.summaryOrigin, "llm");

		// 2. "seed" NEVER downgrades an existing "llm" entry (even without preserveExistingSummary)
		const blockedSeedOnLlm = await store.upsert({
			term: "SNARE",
			quickSummary: "Saved from study session: SNARE",
			summaryOrigin: "seed",
		});
		assert.equal(blockedSeedOnLlm.entry.quickSummary, "Zipper proteins that fuse vesicles with target membranes.");
		assert.equal(blockedSeedOnLlm.entry.summaryOrigin, "llm");

		// 3. Seeded entry can also be upgraded by "user" even with preserveExistingSummary
		await store.upsert({
			term: "COPII",
			quickSummary: "Seeded COPII text.",
			summaryOrigin: "seed",
		});
		const upgradedByUser = await store.upsert({
			term: "COPII",
			quickSummary: "ER-exit vesicle coat heading toward Golgi.",
			summaryOrigin: "user",
			preserveExistingSummary: true,
		});
		assert.equal(upgradedByUser.entry.quickSummary, "ER-exit vesicle coat heading toward Golgi.");
		assert.equal(upgradedByUser.entry.summaryOrigin, "user");

		// 4. "user" summary is NEVER overwritten by "llm" or "seed" even WITHOUT preserveExistingSummary
		const blockedLlmOnUser = await store.upsert({
			term: "COPII",
			quickSummary: "LLM attempted overwrite of user cue.",
			summaryOrigin: "llm",
			detail: "Extra course note still merges.",
			courseTag: "Cell Biology",
		});
		assert.equal(blockedLlmOnUser.entry.quickSummary, "ER-exit vesicle coat heading toward Golgi.");
		assert.equal(blockedLlmOnUser.entry.summaryOrigin, "user");
		assert.equal(blockedLlmOnUser.entry.detailsByCourse.length, 1);

		const blockedSeedOnUser = await store.upsert({
			term: "COPII",
			quickSummary: "Offline seed overwrite attempt.",
			summaryOrigin: "seed",
		});
		assert.equal(blockedSeedOnUser.entry.quickSummary, "ER-exit vesicle coat heading toward Golgi.");
		assert.equal(blockedSeedOnUser.entry.summaryOrigin, "user");

		// 5. Fail-closed invalid summaryOrigin rejection in upsert() (RPC protection)
		for (const invalid of ["admin", "", 42, null]) {
			await assert.rejects(
				() =>
					store.upsert({
						term: "InvalidOrigin",
						quickSummary: "Valid text.",
						summaryOrigin: invalid as unknown as "user",
					}),
				/summaryOrigin must be "seed", "llm", or "user"/,
			);
		}
		assert.equal(store.get("invalidorigin"), null);

		// 6. Legacy entry (no summaryOrigin) + bogus persisted summaryOrigin sanitization on load
		const rawOnDisk = JSON.parse(fs.readFileSync(store.filePath, "utf8")) as {
			version: number;
			entries: Record<string, Record<string, unknown>>;
			watermarks: Record<string, unknown>;
		};
		rawOnDisk.entries["legacy-item"] = {
			slug: "legacy-item",
			term: "LegacyItem",
			kind: "concept",
			aliases: [],
			quickSummary: "Pre-existing legacy summary.",
			detailsByCourse: [],
			sources: [],
			muted: false,
			lookupCount: 0,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		rawOnDisk.entries["bogus-origin"] = {
			slug: "bogus-origin",
			term: "BogusOrigin",
			kind: "concept",
			aliases: [],
			quickSummary: "Sanitized on load.",
			summaryOrigin: "not-a-valid-origin",
			detailsByCourse: [],
			sources: [],
			muted: false,
			lookupCount: 0,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		fs.writeFileSync(store.filePath, JSON.stringify(rawOnDisk, null, 2), "utf8");

		const reloaded = new GlossaryStore(dir);
		reloaded.load();
		assert.equal(reloaded.get("snare")?.summaryOrigin, "llm");
		assert.equal(reloaded.get("copii")?.summaryOrigin, "user");
		assert.equal(reloaded.get("bogus-origin")?.summaryOrigin, undefined);
		assert.equal("summaryOrigin" in (reloaded.get("bogus-origin") ?? {}), false);

		// "seed" NEVER downgrades legacy (undefined) summary, and keeps summaryOrigin omitted
		const seedOnLegacy = await reloaded.upsert({
			slug: "legacy-item",
			term: "LegacyItem",
			quickSummary: "Seeded text should not replace legacy.",
			summaryOrigin: "seed",
		});
		assert.equal(seedOnLegacy.entry.quickSummary, "Pre-existing legacy summary.");
		assert.equal(seedOnLegacy.entry.summaryOrigin, undefined);
		assert.equal("summaryOrigin" in seedOnLegacy.entry, false);

		// "llm" with preserveExistingSummary keeps legacy summary and keeps summaryOrigin omitted
		const llmPreserveOnLegacy = await reloaded.upsert({
			slug: "legacy-item",
			term: "LegacyItem",
			quickSummary: "Background LLM text should respect preserveExistingSummary on legacy.",
			summaryOrigin: "llm",
			preserveExistingSummary: true,
		});
		assert.equal(llmPreserveOnLegacy.entry.quickSummary, "Pre-existing legacy summary.");
		assert.equal(llmPreserveOnLegacy.entry.summaryOrigin, undefined);
	});
});

test("W-1: legacy persisted quickSummary > 180 preserves full text in detailsByCourse General on load", async () => {
	await withTempDir(async (dir) => {
		const longLegacyText =
			"Legacy persisted summary exceeding the 180-character hover cap so upgrading learners never silently lose the tail of their older explanatory notes when loading the persisted glossary store from disk.";
		assert.ok(longLegacyText.length > MAX_QUICK_SUMMARY_LEN);

		const raw = JSON.stringify({
			version: 1,
			entries: {
				"legacy-empty-details": {
					slug: "legacy-empty-details",
					term: "LegacyEmpty",
					kind: "concept",
					aliases: [],
					quickSummary: longLegacyText,
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-02-01T00:00:00.000Z",
				},
				"legacy-with-details": {
					slug: "legacy-with-details",
					term: "LegacyWithDetails",
					kind: "concept",
					aliases: [],
					quickSummary: longLegacyText,
					detailsByCourse: [
						{
							courseTag: "Cell Biology",
							markdown: "Existing structured note.",
							updatedAt: "2026-02-01T00:00:00.000Z",
						},
					],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-02-01T00:00:00.000Z",
				},
				"legacy-padded-short": {
					slug: "legacy-padded-short",
					term: "LegacyPadded",
					kind: "concept",
					aliases: [],
					quickSummary: `${" ".repeat(100)}Short after whitespace normalization.${" ".repeat(50)}`,
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-02-01T00:00:00.000Z",
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		});
		fs.writeFileSync(path.join(dir, "glossary.json"), raw, "utf8");

		const store = new GlossaryStore(dir);
		store.load();

		const emptyDetails = store.get("legacy-empty-details")!;
		assert.ok(emptyDetails.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(emptyDetails.detailsByCourse.length, 1);
		assert.equal(emptyDetails.detailsByCourse[0]!.courseTag, "General");
		assert.equal(emptyDetails.detailsByCourse[0]!.markdown, longLegacyText);

		const withDetails = store.get("legacy-with-details")!;
		assert.ok(withDetails.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(withDetails.detailsByCourse.length, 1);
		assert.equal(withDetails.detailsByCourse[0]!.courseTag, "Cell Biology");

		const paddedShort = store.get("legacy-padded-short")!;
		assert.equal(paddedShort.quickSummary, "Short after whitespace normalization.");
		assert.equal(paddedShort.detailsByCourse.length, 0);
	});
});

test("Property: full 24-cell monotonic summaryOrigin truth table (existing x incoming x preserveExistingSummary)", async () => {
	await withTempDir(async (dir) => {
		const existingOrigins: Array<undefined | "seed" | "llm" | "user"> = [undefined, "seed", "llm", "user"];
		const incomingOrigins: Array<"seed" | "llm" | "user"> = ["seed", "llm", "user"];
		const preserveFlags = [false, true];

		let cellCount = 0;
		for (const existingOrigin of existingOrigins) {
			for (const incomingOrigin of incomingOrigins) {
				for (const preserveExistingSummary of preserveFlags) {
					cellCount++;
					const slug = `cell-${existingOrigin ?? "legacy"}-${incomingOrigin}-${preserveExistingSummary ? "p1" : "p0"}`;
					const cellDir = path.join(dir, slug);
					fs.mkdirSync(cellDir, { recursive: true });

					// Seed initial state on disk so legacy (undefined) is exact without default "user"
					const initialSummary = `Initial (${existingOrigin ?? "legacy"}) summary.`;
					const incomingSummary = `Incoming (${incomingOrigin}) summary.`;
					const rawInitial = {
						version: 1,
						entries: {
							[slug]: {
								slug,
								term: `Term ${cellCount}`,
								kind: "concept",
								aliases: [],
								quickSummary: initialSummary,
								...(existingOrigin !== undefined ? { summaryOrigin: existingOrigin } : {}),
								detailsByCourse: [],
								sources: [],
								muted: false,
								lookupCount: 0,
								createdAt: "2026-01-01T00:00:00.000Z",
								updatedAt: "2026-01-01T00:00:00.000Z",
							},
						},
						watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
					};
					fs.writeFileSync(path.join(cellDir, "glossary.json"), JSON.stringify(rawInitial), "utf8");

					const store = new GlossaryStore(cellDir);
					store.load();

					const res = await store.upsert({
						slug,
						term: `Term ${cellCount}`,
						quickSummary: incomingSummary,
						summaryOrigin: incomingOrigin,
						preserveExistingSummary,
					});

					const expectedProtected =
						(existingOrigin === "user" && incomingOrigin !== "user") ||
						(incomingOrigin === "seed" && existingOrigin !== "seed");
					const expectedCanUpgradeSeed = existingOrigin === "seed" && incomingOrigin !== "seed";
					const expectedKeep = expectedProtected || (preserveExistingSummary && !expectedCanUpgradeSeed);

					const expectedSummary = expectedKeep ? initialSummary : incomingSummary;
					const expectedOrigin = expectedKeep ? existingOrigin : incomingOrigin;
					const label = `cell(${String(existingOrigin)} -> ${incomingOrigin}, preserve=${preserveExistingSummary})`;

					assert.equal(res.entry.quickSummary, expectedSummary, `${label}: quickSummary mismatch`);
					assert.equal(res.entry.summaryOrigin, expectedOrigin, `${label}: summaryOrigin mismatch`);
					if (expectedOrigin === undefined) {
						assert.equal("summaryOrigin" in res.entry, false, `${label}: undefined summaryOrigin must be omitted`);
					}

					// Reload from disk to verify persistence parity
					const reloaded = new GlossaryStore(cellDir);
					reloaded.load();
					const persisted = reloaded.get(slug)!;
					assert.equal(persisted.quickSummary, expectedSummary, `${label}: persisted quickSummary mismatch`);
					assert.equal(persisted.summaryOrigin, expectedOrigin, `${label}: persisted summaryOrigin mismatch`);
				}
			}
		}
		assert.equal(cellCount, 24);
	});
});

test("Boundaries (179/180/181 + whitespace collapse) and prototype-pollution strings in summaryOrigin/load", async () => {
	await withTempDir(async (dir) => {
		assert.equal(MAX_QUICK_SUMMARY_LEN, 180);
		const s179 = "a".repeat(MAX_QUICK_SUMMARY_LEN - 1);
		const s180 = "b".repeat(MAX_QUICK_SUMMARY_LEN);
		const s181 = "c".repeat(MAX_QUICK_SUMMARY_LEN + 1);
		const wsCollapsesTo180 = `${"d".repeat(MAX_QUICK_SUMMARY_LEN - 2)}   x`; // raw 182, normalized 180
		const wsCollapsesTo181 = `${"e".repeat(MAX_QUICK_SUMMARY_LEN - 1)}   x`; // raw 183, normalized 181

		const makeEntry = (slug: string, quickSummary: string, summaryOrigin?: unknown) => ({
			slug,
			term: slug,
			kind: "concept",
			aliases: [],
			quickSummary,
			...(summaryOrigin !== undefined ? { summaryOrigin } : {}),
			detailsByCourse: [],
			sources: [],
			muted: false,
			lookupCount: 0,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});

		const raw = JSON.stringify({
			version: 1,
			entries: {
				b179: makeEntry("b179", s179),
				b180: makeEntry("b180", s180),
				b181: makeEntry("b181", s181),
				ws180: makeEntry("ws180", wsCollapsesTo180),
				ws181: makeEntry("ws181", wsCollapsesTo181),
				"proto-origin": makeEntry("proto-origin", "Valid summary.", "__proto__"),
				"ctor-origin": makeEntry("ctor-origin", "Valid summary.", "constructor"),
				"tostr-origin": makeEntry("tostr-origin", "Valid summary.", "toString"),
				toString: makeEntry("toString", "Safe object-null entry."),
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		});
		fs.writeFileSync(path.join(dir, "glossary.json"), raw, "utf8");

		const store = new GlossaryStore(dir);
		store.load();

		// 179 and 180: NO offload
		assert.equal(store.get("b179")!.quickSummary, s179);
		assert.equal(store.get("b179")!.detailsByCourse.length, 0);
		assert.equal(store.get("b180")!.quickSummary, s180);
		assert.equal(store.get("b180")!.detailsByCourse.length, 0);

		// 181: offloads full 181 chars to General and clamps quickSummary <= 180
		assert.ok(store.get("b181")!.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(store.get("b181")!.detailsByCourse.length, 1);
		assert.equal(store.get("b181")!.detailsByCourse[0]!.courseTag, "General");
		assert.equal(store.get("b181")!.detailsByCourse[0]!.markdown, s181);

		// Whitespace-collapsing boundary: 180 -> no offload, 181 -> offload normalized 181
		assert.equal(store.get("ws180")!.quickSummary, `${"d".repeat(MAX_QUICK_SUMMARY_LEN - 2)} x`);
		assert.equal(store.get("ws180")!.detailsByCourse.length, 0);
		assert.ok(store.get("ws181")!.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(store.get("ws181")!.detailsByCourse.length, 1);
		assert.equal(store.get("ws181")!.detailsByCourse[0]!.markdown, `${"e".repeat(MAX_QUICK_SUMMARY_LEN - 1)} x`);

		// Prototype-pollution summaryOrigin values sanitize to undefined on load and reject in upsert()
		for (const slug of ["proto-origin", "ctor-origin", "tostr-origin"]) {
			assert.equal(store.get(slug)!.summaryOrigin, undefined);
		}
		assert.equal(store.get("toString")!.quickSummary, "Safe object-null entry.");

		for (const badOrigin of ["__proto__", "constructor", "toString", "admin"]) {
			await assert.rejects(
				() =>
					store.upsert({
						term: "RejectBadOrigin",
						quickSummary: "Summary.",
						summaryOrigin: badOrigin as unknown as "user",
					}),
				/summaryOrigin must be "seed", "llm", or "user"/,
			);
		}
	});
});

test("loadLocaleOverrides loads known keys, clamps to MAX_LOCALE_LABEL_LEN, and fails closed on invalid/proto/symlink files", async () => {
	await withTempDir(async (dir) => {
		// 1. Absent locale.json -> undefined
		assert.equal(loadLocaleOverrides(dir), undefined);

		// 2. Valid locale.json with known keys, unknown key, blank value, and >120 char value
		const localePath = path.join(dir, "locale.json");
		fs.writeFileSync(
			localePath,
			JSON.stringify({
				askAboutIt: "Ask tutor",
				detailedNotesHeading: "Full Notes",
				summaryHeading: "x".repeat(200),
				mute: "   ",
				unknownExtraKey: "must-be-ignored",
				concept: 42,
			}),
			"utf8",
		);
		const loaded = loadLocaleOverrides(dir);
		assert.ok(loaded);
		assert.equal(loaded.askAboutIt, "Ask tutor");
		assert.equal(loaded.detailedNotesHeading, "Full Notes");
		assert.ok(loaded.summaryHeading && loaded.summaryHeading.length <= MAX_LOCALE_LABEL_LEN);
		assert.equal(loaded.mute, undefined);
		assert.equal(loaded.concept, undefined);
		assert.equal("unknownExtraKey" in loaded, false);

		// 3. Invalid JSON and non-object JSON -> undefined
		fs.writeFileSync(localePath, "{broken-json", "utf8");
		assert.equal(loadLocaleOverrides(dir), undefined);
		fs.writeFileSync(localePath, JSON.stringify(["not", "an", "object"]), "utf8");
		assert.equal(loadLocaleOverrides(dir), undefined);

		// 4. Prototype-pollution key -> fail-closed undefined
		fs.writeFileSync(
			localePath,
			'{"__proto__":{"polluted":true},"askAboutIt":"Ignored"}',
			"utf8",
		);
		assert.equal(loadLocaleOverrides(dir), undefined);
		assert.equal(({} as Record<string, unknown>).polluted, undefined);

		// 5. Symlinked directory (junction on Windows) -> fail-closed undefined
		const realSub = path.join(dir, "real-sub");
		const linkSub = path.join(dir, "link-sub");
		fs.mkdirSync(realSub, { recursive: true });
		fs.writeFileSync(path.join(realSub, "locale.json"), JSON.stringify({ askAboutIt: "Symlinked" }), "utf8");
		fs.symlinkSync(realSub, linkSub, process.platform === "win32" ? "junction" : "dir");
		assert.equal(loadLocaleOverrides(linkSub), undefined);

		// 6. File-level symlink (when platform permits) -> fail-closed undefined
		const fileDir = path.join(dir, "file-link-dir");
		fs.mkdirSync(fileDir, { recursive: true });
		let createdFileLink = false;
		try {
			fs.symlinkSync(path.join(realSub, "locale.json"), path.join(fileDir, "locale.json"), "file");
			createdFileLink = true;
		} catch {
			// Unprivileged Windows without Developer Mode blocks file symlinks; directory junction already verified lstatSync guard
		}
		if (createdFileLink) {
			assert.equal(loadLocaleOverrides(fileDir), undefined);
		}
	});
});

function atomicWriteJson(targetPath: string, data: unknown): void {
	const tmp = `${targetPath}.ext.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
	fs.renameSync(tmp, targetPath);
}

test("P1-G2: external atomic swap guard across cold-start, steady-state, .bak recovery, corrupt+no-.bak, and fail-closed deletion/corruption", async () => {
	await withTempDir(async (dir) => {
		// 1. Cold-start empty dir (MISSING_FINGERPRINT): externally created glossary.json is adopted, never clobbered
		const coldDir = path.join(dir, "cold");
		const coldStore = new GlossaryStore(coldDir);
		coldStore.load();
		assert.equal(coldStore.count, 0);

		atomicWriteJson(coldStore.filePath, {
			version: 1,
			entries: {
				"external-cold": {
					slug: "external-cold",
					term: "ExternalCold",
					kind: "concept",
					aliases: [],
					quickSummary: "Written externally after cold start.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-06-01T00:00:00.000Z",
					updatedAt: "2026-06-01T00:00:00.000Z",
				},
			},
			watermarks: {
				chatMessages: { "chat-ext": 4 },
				sideChatMessages: { "chat-ext:s1": 2 },
				seededChats: { "chat-ext": "2026-06-01T00:00:00.000Z" },
			},
		});

		assert.equal(coldStore.count, 1, "count getter must detect externally created glossary.json after cold start");
		assert.equal(coldStore.get("external-cold")?.term, "ExternalCold");
		assert.equal(coldStore.isChatSeeded("chat-ext"), true);
		assert.equal(coldStore.getChatMessageWatermark("chat-ext"), 4);
		assert.equal(coldStore.getSideChatWatermark("chat-ext", "s1"), 2);
		assert.equal(coldStore.getWatermarks().chatMessages["chat-ext"], 4);

		// Writing a local entry after cold-start external creation must preserve external-cold
		const coldDir2 = path.join(dir, "cold-write");
		const coldStore2 = new GlossaryStore(coldDir2);
		coldStore2.load();
		atomicWriteJson(coldStore2.filePath, {
			version: 1,
			entries: {
				"external-only": {
					slug: "external-only",
					term: "ExternalOnly",
					kind: "concept",
					aliases: [],
					quickSummary: "Must survive subsequent local upsert.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-06-01T00:00:00.000Z",
					updatedAt: "2026-06-01T00:00:00.000Z",
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		});
		await coldStore2.upsert({ term: "LocalTerm", quickSummary: "Local addition." });
		const diskAfterColdWrite = JSON.parse(fs.readFileSync(coldStore2.filePath, "utf8")) as {
			entries: Record<string, unknown>;
		};
		assert.ok(diskAfterColdWrite.entries["external-only"], "local write after cold start must NOT clobber external file");
		assert.ok(diskAfterColdWrite.entries["localterm"]);

		// 2. Steady-state external atomic swap followed by recordLookup preserves swap AND persists lookupCount+1
		const swapDir = path.join(dir, "swap");
		let clock = Date.parse("2026-06-01T10:00:00.000Z");
		const swapStore = new GlossaryStore(swapDir, { now: () => clock });
		swapStore.load();
		await swapStore.upsert({ term: "COPI", quickSummary: "Retrograde coat." });
		await swapStore.upsert({ slug: "tnf-alfa", term: "TNF-alfa", quickSummary: "Pro-inflammatory cytokine." });
		await swapStore.upsert({ slug: "tnf-dup", term: "TNF", quickSummary: "Duplicate TNF entry." });

		const rawSwap = JSON.parse(fs.readFileSync(swapStore.filePath, "utf8")) as {
			version: number;
			entries: Record<string, { aliases: string[] }>;
			watermarks: Record<string, unknown>;
		};
		delete rawSwap.entries["tnf-dup"];
		rawSwap.entries["tnf-alfa"]!.aliases = ["TNF"];
		atomicWriteJson(swapStore.filePath, rawSwap);

		const lk = await swapStore.recordLookup("copi");
		assert.equal(lk.recorded, true);
		assert.equal(lk.lookupCount, 1);
		const persistedSwap = JSON.parse(fs.readFileSync(swapStore.filePath, "utf8")) as {
			entries: Record<string, { aliases?: string[]; lookupCount?: number }>;
		};
		assert.equal(persistedSwap.entries["tnf-dup"], undefined, "recordLookup must NOT revert external deletion");
		assert.deepEqual(persistedSwap.entries["tnf-alfa"]?.aliases, ["TNF"]);
		assert.equal(persistedSwap.entries["copi"]?.lookupCount, 1);

		// 3. Corrupt + .bak recovery on ALREADY-loaded instance (lastDiskStat !== null, kills MUT-537)
		//    refreshes post-quarantine fingerprint before persistSync(), and later valid swap clears loadError
		const bakDir = path.join(dir, "bak-recover");
		const bakSeed = new GlossaryStore(bakDir);
		bakSeed.load();
		await bakSeed.upsert({ term: "COPI", quickSummary: "Coat 1." });
		await bakSeed.upsert({ term: "COPII", quickSummary: "Coat 2." });
		fs.writeFileSync(bakSeed.filePath, "{corrupt-primary", "utf8");

		bakSeed.load();
		assert.ok(bakSeed.loadError?.includes("recovered from backup"), "re-loading already-loaded store must recover from .bak");
		assert.equal(bakSeed.count, 1, "recovered backup must restore COPI entry (count === 1, not 0)");
		assert.ok(bakSeed.get("copi"));

		atomicWriteJson(bakSeed.filePath, {
			version: 1,
			entries: {
				clean: {
					slug: "clean",
					term: "Clean",
					kind: "concept",
					aliases: [],
					quickSummary: "Replaced cleanly externally.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-06-01T00:00:00.000Z",
					updatedAt: "2026-06-01T00:00:00.000Z",
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		});
		assert.equal(bakSeed.get("clean")?.term, "Clean");
		assert.equal(bakSeed.loadError, undefined, "valid external reload must clear stale loadError");

		// 4. Corrupt + no .bak sets MISSING_FINGERPRINT so later external file is adopted instead of overwritten
		const noBakDir = path.join(dir, "corrupt-no-bak");
		fs.mkdirSync(noBakDir, { recursive: true });
		fs.writeFileSync(path.join(noBakDir, "glossary.json"), "{broken-without-bak", "utf8");
		const noBakStore = new GlossaryStore(noBakDir);
		noBakStore.load();
		assert.ok(noBakStore.loadError?.includes("started fresh"));
		atomicWriteJson(noBakStore.filePath, {
			version: 1,
			entries: {
				rescued: {
					slug: "rescued",
					term: "Rescued",
					kind: "concept",
					aliases: [],
					quickSummary: "Restored externally.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-06-01T00:00:00.000Z",
					updatedAt: "2026-06-01T00:00:00.000Z",
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		});
		await noBakStore.upsert({ term: "Second", quickSummary: "Second entry." });
		assert.ok(noBakStore.get("rescued"), "corrupt+no-.bak store must adopt externally created file on write");
		assert.ok(noBakStore.get("second"));
		assert.equal(noBakStore.loadError, undefined);

		// 5. External deletion & corruption: reads keep RAM, writes throw fail-closed without resurrecting/clobbering disk
		const fcDir = path.join(dir, "fail-closed");
		const fcStore = new GlossaryStore(fcDir, { now: () => clock });
		fcStore.load();
		await fcStore.upsert({ term: "SNARE", quickSummary: "Fusion complex." });
		const validSnapshot = fs.readFileSync(fcStore.filePath, "utf8");

		// 5a. External deletion
		fs.unlinkSync(fcStore.filePath);
		assert.equal(fcStore.get("snare")?.term, "SNARE", "read keeps RAM when file deleted externally");
		assert.equal(fcStore.count, 1);
		await assert.rejects(() => fcStore.upsert({ term: "Ghost", quickSummary: "Must fail closed." }));
		await assert.rejects(() => fcStore.recordLookup("snare"));
		await assert.rejects(() => fcStore.setMuted("snare", true));
		await assert.rejects(() => fcStore.delete("snare"));
		await assert.rejects(() => fcStore.updateWatermarks({ chatId: "c1", chatMessageCount: 3 }));
		assert.equal(fs.existsSync(fcStore.filePath), false, "fail-closed writes must not recreate deleted file");

		// 5b. External corruption
		fs.writeFileSync(fcStore.filePath, "{externally-corrupted", "utf8");
		assert.equal(fcStore.get("snare")?.term, "SNARE", "read keeps RAM on external corruption");
		await assert.rejects(() => fcStore.upsert({ term: "Ghost2", quickSummary: "Must fail closed." }));
		assert.equal(fs.readFileSync(fcStore.filePath, "utf8"), "{externally-corrupted", "must not overwrite corrupt file");

		// 5c. Restoring valid JSON recovers cleanly
		atomicWriteJson(fcStore.filePath, JSON.parse(validSnapshot));
		const resumed = await fcStore.upsert({ term: "Dynamin", quickSummary: "Vesicle scission GTPase." });
		assert.equal(resumed.created, true);
		assert.ok(fcStore.get("snare"));
		assert.ok(fcStore.get("dynamin"));
	});
});

test("P1-G2 & W-R2-2: upsertBatch empty no-op, watermark-only 0-rev commit, duplicate-slug first-write-wins rollback, onExternalReload non-reentrancy, and post-load symlink guard", async () => {
	await withTempDir(async (dir) => {
		// 1. Empty no-op -> 0 writes, 0 rev bump; W-R2-2 watermark-only -> 1 write, 0 rev bump
		const batchDir = path.join(dir, "batch");
		let externalReloads = 0;
		const store = new GlossaryStore(batchDir, {
			onExternalReload: () => {
				externalReloads++;
				// Re-entrant reads inside onExternalReload MUST NOT recurse (lastDiskStat updated before callback)
				void store.count;
				void store.listIndex({ notify: false });
			},
		});
		store.load();

		const noopRes = await store.upsertBatch([]);
		assert.equal(noopRes.createdCount, 0);
		assert.equal(noopRes.entries.length, 0);
		assert.equal(store.revision, 0);
		assert.equal(fs.existsSync(store.filePath), false, "empty upsertBatch must perform 0 disk writes");

		// W-R2-2: inputs.length === 0 && watermarksChanged === true -> 1x persistSync without bumping revision!
		const wmRes = await store.upsertBatch([], {
			chatId: "chat-wm",
			chatMessageCount: 3,
			seededAt: "2026-06-01T00:00:00.000Z",
		});
		assert.equal(wmRes.createdCount, 0);
		assert.equal(wmRes.revision, 0, "W-R2-2: watermark-only upsertBatch must NOT bump revision");
		assert.equal(store.revision, 0);
		assert.equal(fs.existsSync(store.filePath), true, "W-R2-2: watermark-only upsertBatch must persist to disk");
		assert.equal(fs.existsSync(store.backupPath), false, "strictly 1 write occurred");
		assert.equal(store.getChatMessageWatermark("chat-wm"), 3);
		assert.equal(store.isChatSeeded("chat-wm"), true);

		// Repeating identical watermark patch -> 0 writes (no .bak created)
		await store.upsertBatch([], {
			chatId: "chat-wm",
			chatMessageCount: 3,
			seededAt: "2026-06-01T00:00:00.000Z",
		});
		assert.equal(fs.existsSync(store.backupPath), false, "idempotent watermark patch must perform 0 disk writes");

		// 2. N items with duplicate slug + existing update -> exact createdCount, 1 rev bump, 1 write
		await store.upsert({ term: "Existing", quickSummary: "Original summary." });
		const revBeforeBatch = store.revision;
		const snapBeforeBatch = fs.readFileSync(store.filePath, "utf8");

		const multiRes = await store.upsertBatch(
			[
				{ term: "Alpha", quickSummary: "First alpha.", aliases: ["A1"] },
				{ term: "alpha", quickSummary: "Second alpha.", aliases: ["A2"] },
				{ term: "Existing", quickSummary: "Updated existing.", aliases: ["EX"] },
			],
			{ chatId: "chat-wm", chatMessageCount: 5 },
		);
		assert.equal(multiRes.createdCount, 1, "duplicate slug in one batch must count as 1 creation, not 2");
		assert.equal(multiRes.entries.length, 2);
		assert.equal(store.revision, revBeforeBatch + 1);
		assert.deepEqual(store.get("alpha")?.aliases, ["A1", "A2"]);
		assert.equal(fs.readFileSync(store.backupPath, "utf8"), snapBeforeBatch, "batch must do strictly 1 persistSync");

		// 3. First-write-wins rollback for duplicate slug on BOTH validation error AND persistSync failure
		const revBeforeRollback = store.revision;
		const existingSummaryBefore = store.get("existing")!.quickSummary;

		// 3a. Validation error on 3rd item rolls back duplicate new slug completely (never leaves 1st copy in RAM!)
		await assert.rejects(
			() =>
				store.upsertBatch(
					[
						{ term: "DupGhost", quickSummary: "First ghost." },
						{ term: "dupghost", quickSummary: "Second ghost." },
						{ term: "Existing", quickSummary: "Should rollback." },
						{ term: "", quickSummary: "Invalid empty term." },
					],
					{ chatId: "chat-wm", chatMessageCount: 99 },
				),
			/Term must be a non-empty string/,
		);
		assert.equal(store.get("dupghost"), null, "first-write-wins rollback must remove duplicate new slug completely");
		assert.equal(store.get("existing")?.quickSummary, existingSummaryBefore);
		assert.equal(store.getChatMessageWatermark("chat-wm"), 5);
		assert.equal(store.revision, revBeforeRollback);

		// 3b. persistSync failure (sabotaged .bak dir) rolls back duplicate new slug, existing entry, watermarks, and revision
		fs.rmSync(store.backupPath, { force: true });
		fs.mkdirSync(store.backupPath);
		await assert.rejects(
			() =>
				store.upsertBatch(
					[
						{ term: "DiskGhost", quickSummary: "First disk ghost." },
						{ term: "diskghost", quickSummary: "Second disk ghost." },
						{ term: "Existing", quickSummary: "Should rollback on disk failure." },
					],
					{ chatId: "chat-wm", chatMessageCount: 77 },
				),
			/Expected regular file path/,
		);
		assert.equal(store.get("diskghost"), null, "first-write-wins rollback must remove duplicate new slug on persist failure");
		assert.equal(store.get("existing")?.quickSummary, existingSummaryBefore);
		assert.equal(store.getChatMessageWatermark("chat-wm"), 5);
		assert.equal(store.revision, revBeforeRollback);
		fs.rmdirSync(store.backupPath);

		// 4. onExternalReload non-reentrancy, listIndex({ notify: false }) silence, and empty-batch reload notification
		const doc = JSON.parse(fs.readFileSync(store.filePath, "utf8")) as {
			version: number;
			entries: Record<string, Record<string, unknown>>;
			watermarks: Record<string, unknown>;
		};
		doc.entries["existing"]!.quickSummary = "Externally changed 1.";
		atomicWriteJson(store.filePath, doc);
		assert.equal(store.listIndex({ notify: false }).find((e) => e.slug === "existing")?.quickSummary, "Externally changed 1.");
		assert.equal(externalReloads, 0, "listIndex({ notify: false }) must not fire onExternalReload");

		doc.entries["existing"]!.quickSummary = "Externally changed 2.";
		atomicWriteJson(store.filePath, doc);
		assert.equal(store.listIndex().find((e) => e.slug === "existing")?.quickSummary, "Externally changed 2.");
		assert.equal(externalReloads, 1, "listIndex() fires onExternalReload strictly once without re-entrant loop");

		// Empty upsertBatch after external swap still fires onExternalReload once
		doc.entries["existing"]!.quickSummary = "Externally changed 3.";
		atomicWriteJson(store.filePath, doc);
		await store.upsertBatch([]);
		assert.equal(externalReloads, 2, "empty upsertBatch after external swap must still fire onExternalReload once");

		// 5. Post-load symlink replacement of dataDirectory fails closed on write without clobbering
		const symBase = path.join(dir, "sym-swap");
		const targetDir = path.join(symBase, "data");
		const movedReal = path.join(symBase, "real-moved");
		const symStore = new GlossaryStore(targetDir);
		symStore.load();
		await symStore.upsert({ term: "COPI", quickSummary: "Coat." });
		fs.renameSync(targetDir, movedReal);
		fs.symlinkSync(movedReal, targetDir, process.platform === "win32" ? "junction" : "dir");
		assert.equal(symStore.get("copi")?.term, "COPI", "read keeps RAM if dataDirectory replaced by symlink");
		await assert.rejects(
			() => symStore.upsert({ term: "Blocked", quickSummary: "Must reject symlink." }),
			/Refusing symlink path/i,
		);

		// 6. Mid-write external swap between syncFromDisk and persistSync (kills M2c via public now() option)
		const raceDir = path.join(dir, "mid-write-race");
		let swapOnNextNow = false;
		const raceClock = Date.parse("2026-06-01T12:00:00.000Z");
		const externalMidWriteDoc = {
			version: 1,
			entries: {
				"ext-midwrite": {
					slug: "ext-midwrite",
					term: "ExtMidWrite",
					kind: "concept",
					aliases: [],
					quickSummary: "Swapped externally between syncFromDisk and persistSync.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-06-01T12:00:00.000Z",
					updatedAt: "2026-06-01T12:00:00.000Z",
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		};
		const raceStore = new GlossaryStore(raceDir, {
			now: () => {
				if (swapOnNextNow) {
					swapOnNextNow = false;
					atomicWriteJson(raceStore.filePath, externalMidWriteDoc);
				}
				return raceClock;
			},
		});
		raceStore.load();
		await raceStore.upsert({ term: "Base1", quickSummary: "First base entry." });
		await raceStore.upsert({ term: "Base2", quickSummary: "Second base entry (creates .bak)." });
		const bakBeforeRace = fs.readFileSync(raceStore.backupPath, "utf8");
		const revBeforeRace = raceStore.revision;

		swapOnNextNow = true;
		await assert.rejects(
			() => raceStore.upsert({ term: "LocalBlocked", quickSummary: "Must abort before clobbering disk or .bak." }),
			/changed externally during write/i,
		);
		assert.equal(raceStore.revision, revBeforeRace, "failed persistSync must roll back revision");
		assert.equal(
			fs.readFileSync(raceStore.backupPath, "utf8"),
			bakBeforeRace,
			"persistSync pre-.bak check must leave existing .bak untouched",
		);
		const diskAfterRace = JSON.parse(fs.readFileSync(raceStore.filePath, "utf8")) as {
			entries: Record<string, unknown>;
		};
		assert.ok(diskAfterRace.entries["ext-midwrite"], "external mid-write swap must remain intact on disk");
		assert.equal(diskAfterRace.entries["localblocked"], undefined, "aborted write must never reach disk");
		// Next read adopts the external swap cleanly and confirms RAM rollback (no localblocked)
		assert.equal(raceStore.get("ext-midwrite")?.term, "ExtMidWrite");
		assert.equal(raceStore.get("localblocked"), null, "aborted write must be rolled back from RAM");
	});
});

test("D1: typographical slug normalization, legacy hash-slug merge, and Greek/minus-sign negative guards", async () => {
	assert.equal(slugifyTerm("Calgary\u2013Cambridge Guide"), "calgary-cambridge-guide");
	assert.equal(slugifyTerm("Calgary\u2014Cambridge Guide"), "calgary-cambridge-guide");
	assert.equal(slugifyTerm("Calgary-Cambridge Guide"), "calgary-cambridge-guide");
	assert.equal(
		slugifyTerm("Understand the patient\u2019s perspective"),
		slugifyTerm("Understand the patient's perspective"),
	);
	assert.equal(
		slugifyTerm("Understand the patient\u2019s perspective"),
		"understand-the-patient-s-perspective",
	);
	assert.equal(slugifyTerm("\u2018Signposting\u2019\u00a0"), slugifyTerm("'Signposting'"));

	// Negative guards: Greek letters and U+2212 MINUS SIGN must retain collision-free hashes
	assert.notEqual(slugifyTerm("\u03b1-helix"), slugifyTerm("\u03b2-helix"));
	assert.match(slugifyTerm("\u03b1-helix"), /^helix-[0-9a-f]{8}$/);
	assert.notEqual(slugifyTerm("+ end"), slugifyTerm("\u2212 end"));

	// Legacy disk entry with hash-suffixed slug merges cleanly when incoming ASCII variant arrives
	await withTempDir(async (dir) => {
		const legacyDoc = {
			version: 1,
			entries: {
				"calgary-cambridge-guide-deadbeef": {
					slug: "calgary-cambridge-guide-deadbeef",
					term: "Calgary\u2013Cambridge Guide",
					kind: "concept",
					aliases: [],
					quickSummary: "Structured medical consultation framework.",
					summaryOrigin: "llm",
					detailsByCourse: [],
					sources: [{ chatId: "chat-1", addedAt: "2026-06-01T10:00:00.000Z" }],
					muted: false,
					lookupCount: 2,
					createdAt: "2026-06-01T10:00:00.000Z",
					updatedAt: "2026-06-01T10:00:00.000Z",
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		};
		fs.writeFileSync(path.join(dir, "glossary.json"), JSON.stringify(legacyDoc, null, 2), "utf8");

		const store = new GlossaryStore(dir);
		store.load();
		const res = await store.upsert({
			term: "Calgary-Cambridge Guide",
			quickSummary: "Updated summary.",
			summaryOrigin: "llm",
			detail: "New structured note.",
			courseTag: "Clinical Communication",
			preserveExistingSummary: true,
		});
		assert.equal(res.created, false, "ASCII variant must merge into legacy hash-slug entry");
		assert.equal(store.count, 1);
		assert.equal(res.entry.slug, "calgary-cambridge-guide-deadbeef");
		assert.equal(res.entry.lookupCount, 2);
		assert.equal(res.entry.detailsByCourse.length, 1);
		assert.equal(res.entry.detailsByCourse[0]!.markdown, "New structured note.");
	});
});

test("D2: safe bidirectional canonical<->alias cross-dedup, intra-batch dedup, monotonicity, and atomic rollback", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		// Direction 2a: existing aliases contain incoming canonical term
		await store.upsert({
			term: "Jelz\u0151kar\u00f3k",
			aliases: ["Jelz\u0151kar\u00f3", "Signposting"],
			quickSummary: "User-crafted summary for signposting.",
			summaryOrigin: "user",
			muted: true,
			courseTag: "Communication",
			detail: "Initial note.",
			source: { chatId: "chat-1", messageId: "m1" },
		});
		const merged2a = await store.upsert({
			term: "Jelz\u0151kar\u00f3",
			quickSummary: "LLM summary must not overwrite user.",
			summaryOrigin: "llm",
			courseTag: "Communication",
			detail: "Second chat note.",
			source: { chatId: "chat-2", messageId: "m2" },
		});
		assert.equal(merged2a.created, false);
		assert.equal(store.count, 1);
		assert.equal(merged2a.entry.slug, "jelzokarok");
		assert.equal(merged2a.entry.term, "Jelz\u0151kar\u00f3k");
		assert.equal(merged2a.entry.quickSummary, "User-crafted summary for signposting.");
		assert.equal(merged2a.entry.summaryOrigin, "user");
		assert.equal(merged2a.entry.muted, true, "muted flag must be preserved across cross-merge");
		assert.equal(merged2a.entry.sources.length, 2);
		assert.ok(merged2a.entry.detailsByCourse[0]!.markdown.includes("Second chat note."));

		// Direction 2b: incoming aliases contain existing canonical term (even with preserveExistingSummary: false)
		await store.upsert({
			term: "Calgary-Cambridge Guide",
			aliases: [],
			quickSummary: "Structured consultation guide.",
			summaryOrigin: "llm",
		});
		const merged2b = await store.upsert({
			term: "Calgary-Cambridge-modell",
			aliases: ["Calgary-Cambridge Guide"],
			quickSummary: "Updated consultation guide summary.",
			summaryOrigin: "llm",
			preserveExistingSummary: false,
		});
		assert.equal(merged2b.created, false);
		assert.equal(store.count, 2);
		assert.equal(merged2b.entry.slug, "calgary-cambridge-guide");
		assert.equal(merged2b.entry.term, "Calgary-Cambridge Guide");
		assert.ok(
			merged2b.entry.aliases.includes("Calgary-Cambridge-modell"),
			"incoming variant term must be added to aliases even when preserveExistingSummary is false",
		);

		// Atomic rollback when item 2 fails after item 1 cross-merges into existing entry
		const beforeRollback = store.get("calgary-cambridge-guide")!;
		await assert.rejects(
			() =>
				store.upsertBatch([
					{
						term: "Calgary-Cambridge-modell",
						aliases: ["Calgary-Cambridge Guide"],
						quickSummary: "Should be rolled back.",
						detail: "Transient detail.",
						courseTag: "Communication",
					},
					{
						term: "",
						quickSummary: "Invalid empty term forces rollback.",
					},
				]),
			/Term must be a non-empty string/,
		);
		const afterRollback = store.get("calgary-cambridge-guide")!;
		assert.deepEqual(afterRollback, beforeRollback, "failed upsertBatch must fully roll back cross-merged entry");

		// Intra-batch dedup: canonical<->alias and typographical en-dash variants inside a single upsertBatch
		const batchDir = path.join(dir, "intra-batch");
		const batchStore = new GlossaryStore(batchDir);
		batchStore.load();

		const batch1 = await batchStore.upsertBatch([
			{ term: "Jelz\u0151kar\u00f3k", aliases: ["Jelz\u0151kar\u00f3"], quickSummary: "S1." },
			{ term: "Jelz\u0151kar\u00f3", quickSummary: "S2." },
		]);
		assert.equal(batch1.createdCount, 1);
		assert.equal(batchStore.count, 1);
		assert.equal(batch1.entries.length, 1);

		const batchDir2 = path.join(dir, "intra-batch-typo");
		const batchStore2 = new GlossaryStore(batchDir2);
		batchStore2.load();
		const batch2 = await batchStore2.upsertBatch([
			{ term: "Calgary-Cambridge Guide", quickSummary: "S1." },
			{ term: "Calgary\u2013Cambridge Guide", quickSummary: "S2." },
		]);
		assert.equal(batch2.createdCount, 1);
		assert.equal(batchStore2.count, 1);
		assert.equal(batch2.entries.length, 1);
	});
});

test("D3: homonym, short-code, 3-surface, sub-phase, bundled-component, ambiguous, explicit-slug, and strictCase non-merge guards", async () => {
	await withTempDir(async (dir) => {
		// 1. Short code / homonym: Endoplasmic reticulum (alias ER) + incoming ER -> 2 entries
		const s1 = new GlossaryStore(path.join(dir, "g1"));
		s1.load();
		await s1.upsert({ term: "Endoplasmic reticulum", aliases: ["ER"], quickSummary: "Organelle." });
		await s1.upsert({ term: "ER", quickSummary: "Emergency room." });
		assert.equal(s1.count, 2);

		// 2. Reverse 3-surface guard (both directions): short code canonical or incoming must NOT merge
		const s2a = new GlossaryStore(path.join(dir, "g2a"));
		s2a.load();
		await s2a.upsert({ term: "Endoplasmic reticulum", aliases: [], quickSummary: "Organelle." });
		await s2a.upsert({ term: "ER", aliases: ["Endoplasmic reticulum"], quickSummary: "Short code." });
		assert.equal(s2a.count, 2, "incoming short code term must not cross-merge via long alias");

		const s2b = new GlossaryStore(path.join(dir, "g2b"));
		s2b.load();
		await s2b.upsert({ term: "ER", aliases: ["Endoplasmic reticulum"], quickSummary: "Short code." });
		await s2b.upsert({ term: "Endoplasmic reticulum", quickSummary: "Organelle." });
		assert.equal(s2b.count, 2, "existing short code canonical term must not cross-merge via long alias");

		// 3. Shared short-code alias (MI) between distinct concepts -> 2 entries
		const s3 = new GlossaryStore(path.join(dir, "g3"));
		s3.load();
		await s3.upsert({ term: "Myocardial Infarction", aliases: ["MI"], quickSummary: "Cardiac necrosis." });
		await s3.upsert({ term: "Motivational Interviewing", aliases: ["MI"], quickSummary: "Counseling method." });
		assert.equal(s3.count, 2);

		// 4. Sub-phase guard: Anafazis (legacy aliases anafazis A/B/III) + Anafazis A & Anafazis III -> 3 entries
		const s4 = new GlossaryStore(path.join(dir, "g4"));
		s4.load();
		await s4.upsert({
			term: "Anaf\u00e1zis",
			aliases: ["anaf\u00e1zis A", "anaf\u00e1zis B", "anaf\u00e1zis III"],
			quickSummary: "Sister chromatid separation stage.",
		});
		await s4.upsert({ term: "Anaf\u00e1zis A", quickSummary: "Kinetochore microtubule shortening." });
		await s4.upsert({ term: "Anaf\u00e1zis III", quickSummary: "Late sub-phase test variant." });
		assert.equal(s4.count, 3, "distinct sub-phases must never collapse into parent phase");

		// 5. Bundled-component guard: middle & trailing contiguous tokens protected too -> 4 entries
		const s5 = new GlossaryStore(path.join(dir, "g5"));
		s5.load();
		await s5.upsert({
			term: "Szekurin\u2013szepar\u00e1z\u2013kohezin \u00fatvonal",
			aliases: ["szekurin", "szepar\u00e1z", "kohezin"],
			quickSummary: "Anaphase onset regulatory cascade.",
		});
		await s5.upsert({ term: "Szekurin", quickSummary: "Separase inhibitor." });
		await s5.upsert({ term: "Szepar\u00e1z", quickSummary: "Protease cleaving cohesin." });
		await s5.upsert({ term: "Kohezin", quickSummary: "Ring complex holding sister chromatids." });
		assert.equal(s5.count, 4, "component terms must not collapse into bundled pathway entry");

		// 6. Ambiguous alias guard: 2 entries share same alias -> incoming does NOT pick blindly
		const s6 = new GlossaryStore(path.join(dir, "g6"));
		s6.load();
		await s6.upsert({ term: "Model Alpha", aliases: ["Common phenomenon"], quickSummary: "First model." });
		await s6.upsert({ term: "Model Beta", aliases: ["Common phenomenon"], quickSummary: "Second model." });
		await s6.upsert({ term: "Common phenomenon", quickSummary: "Standalone entry." });
		assert.equal(s6.count, 3, "ambiguous alias match across >=2 entries must fail safe");

		// 7. Explicit input.slug and strictCase: true never cross-merge
		const s7 = new GlossaryStore(path.join(dir, "g7"));
		s7.load();
		await s7.upsert({
			term: "Strict Concept",
			aliases: ["Alternate Label"],
			strictCase: true,
			quickSummary: "Case-sensitive entry.",
		});
		await s7.upsert({ term: "Alternate Label", quickSummary: "Should stay separate from strictCase entry." });
		assert.equal(s7.count, 2);

		await s7.upsert({
			term: "Flexible Concept",
			aliases: ["Explicit Slug Variant"],
			quickSummary: "Regular entry.",
		});
		await s7.upsert({
			slug: "explicit-slug-variant",
			term: "Explicit Slug Variant",
			quickSummary: "Explicit slug bypasses cross-dedup.",
		});
		assert.equal(s7.count, 4);

		await s7.upsert({
			term: "Incoming Strict",
			aliases: ["Flexible Concept"],
			strictCase: true,
			quickSummary: "Incoming strictCase bypasses cross-dedup.",
		});
		assert.equal(s7.count, 5);
	});
});

test("v1.1.1: polarity/charge edge signs (+, -, \u2212) never collide in slugifyTerm, Tier 1, or Tier 2 cross-dedup", async () => {
	// Direct slug collision guard: opposite polarity/charge edge signs mint distinct slugs
	assert.notEqual(slugifyTerm("+ v\u00e9g"), slugifyTerm("- v\u00e9g"));
	assert.notEqual(slugifyTerm("+ v\u00e9g"), slugifyTerm("\u2212 v\u00e9g"));
	assert.notEqual(slugifyTerm("- v\u00e9g"), slugifyTerm("\u2212 v\u00e9g"));
	assert.notEqual(slugifyTerm("Ca2+"), slugifyTerm("Ca2-"));
	assert.equal(slugifyTerm("Ca\u00b2\u207a"), slugifyTerm("Ca2+"));

	await withTempDir(async (dir) => {
		// 1. Fresh store: "+ vég" (alias "plusz vég") + "− vég" (aliases "- vég", "mínusz vég") -> 2 entries
		const s1 = new GlossaryStore(path.join(dir, "p1"));
		s1.load();
		await s1.upsert({
			term: "+ v\u00e9g",
			aliases: ["plusz v\u00e9g", "+-v\u00e9g"],
			quickSummary: "Fast-growing microtubule/actin plus end.",
		});
		await s1.upsert({
			term: "\u2212 v\u00e9g",
			aliases: ["- v\u00e9g", "m\u00ednusz v\u00e9g"],
			quickSummary: "Slow-growing microtubule/actin minus end.",
		});
		assert.equal(s1.count, 2, "'+ vég' and '− vég' must never merge");

		// 2. Fresh store: "+ vég" + "- vég" (direct ASCII polarity collision) -> 2 entries
		const s2 = new GlossaryStore(path.join(dir, "p2"));
		s2.load();
		await s2.upsert({
			term: "+ v\u00e9g",
			aliases: ["plusz v\u00e9g"],
			quickSummary: "Plus end.",
		});
		await s2.upsert({
			term: "- v\u00e9g",
			aliases: ["m\u00ednusz v\u00e9g"],
			quickSummary: "Minus end.",
		});
		assert.equal(s2.count, 2, "'+ vég' and '- vég' must never collide or merge");

		// 3. Fresh store: "+ vég" + "negatív (−) vég" (alias "- vég") -> 2 entries
		const s3 = new GlossaryStore(path.join(dir, "p3"));
		s3.load();
		await s3.upsert({
			term: "+ v\u00e9g",
			aliases: ["plusz v\u00e9g"],
			quickSummary: "Plus end.",
		});
		await s3.upsert({
			term: "negat\u00edv (\u2212) v\u00e9g",
			aliases: ["- v\u00e9g"],
			quickSummary: "Negative filament pole.",
		});
		assert.equal(s3.count, 2, "'negatív (−) vég' with alias '- vég' must never merge into '+ vég'");

		// 4. Real live legacy disk fixture: pre-v1.1.1 entry { slug: "veg", term: "+ vég" }
		const legacyDir = path.join(dir, "p4-legacy");
		fs.mkdirSync(legacyDir, { recursive: true });
		fs.writeFileSync(
			path.join(legacyDir, "glossary.json"),
			JSON.stringify({
				version: 1,
				entries: {
					veg: {
						slug: "veg",
						term: "+ v\u00e9g",
						kind: "concept",
						aliases: ["plusz v\u00e9g", "+-v\u00e9g"],
						quickSummary: "Plus end.",
						detailsByCourse: [],
						sources: [],
						muted: false,
						lookupCount: 1,
						createdAt: "2026-06-01T00:00:00.000Z",
						updatedAt: "2026-06-01T00:00:00.000Z",
					},
				},
				watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
			}),
			"utf8",
		);
		const s4 = new GlossaryStore(legacyDir);
		s4.load();
		// Same-polarity update still merges cleanly into legacy "veg" via Tier 1
		const samePolarity = await s4.upsert({
			term: "+ v\u00e9g",
			quickSummary: "Updated plus end.",
			courseTag: "Cell Biology",
			detail: "GTP-tubulin cap stabilizes plus end.",
		});
		assert.equal(samePolarity.created, false);
		assert.equal(samePolarity.entry.slug, "veg");
		assert.equal(s4.count, 1);

		// Opposite-polarity incoming entries NEVER merge into legacy "veg"
		await s4.upsert({
			term: "\u2212 v\u00e9g",
			aliases: ["- v\u00e9g", "m\u00ednusz v\u00e9g"],
			quickSummary: "Minus end anchored at MTOC.",
		});
		assert.equal(s4.count, 2, "legacy '+ vég' must not absorb '− vég'");

		await s4.upsert({
			term: "negat\u00edv (\u2212) v\u00e9g",
			aliases: ["- v\u00e9g"],
			quickSummary: "Negative pole.",
		});
		assert.equal(s4.count, 3, "legacy '+ vég' must not absorb 'negatív (−) vég'");

		// 5. Safe non-edge polarity term ("pozitív (+) vég" <-> "plusz vég") continues to cross-dedup
		const s5 = new GlossaryStore(path.join(dir, "p5-safe"));
		s5.load();
		await s5.upsert({
			term: "pozit\u00edv (+) v\u00e9g",
			aliases: ["plusz v\u00e9g"],
			quickSummary: "Fast-growing positive pole.",
		});
		const mergedSafe = await s5.upsert({
			term: "plusz v\u00e9g",
			quickSummary: "Duplicate positive pole.",
			courseTag: "Cell Biology",
			detail: "Extra note on plus end.",
		});
		assert.equal(mergedSafe.created, false);
		assert.equal(s5.count, 1, "'pozitív (+) vég' and 'plusz vég' must still safely cross-dedup");

		// 6. Direct isSafeCrossSurface polarity-edge guard proof (kills M2-isSafeCrossSurface in both directions)
		const s6a = new GlossaryStore(path.join(dir, "p6a-cross-guard"));
		s6a.load();
		await s6a.upsert({
			term: "+ v\u00e9g",
			aliases: ["plusz v\u00e9g"],
			quickSummary: "Plus end.",
		});
		await s6a.upsert({
			term: "plusz v\u00e9g",
			quickSummary: "Standalone plus end.",
		});
		assert.equal(s6a.count, 2, "polarity-edge canonical '+ vég' must not cross-merge with alias 'plusz vég'");

		const s6b = new GlossaryStore(path.join(dir, "p6b-cross-guard"));
		s6b.load();
		await s6b.upsert({
			term: "m\u00ednusz v\u00e9g",
			aliases: ["- v\u00e9g"],
			quickSummary: "Minus end.",
		});
		await s6b.upsert({
			term: "- v\u00e9g",
			quickSummary: "Standalone minus end.",
		});
		assert.equal(s6b.count, 2, "polarity-edge incoming '- vég' must not cross-merge into 'mínusz vég'");
	});
});

test("v1.2.0 D1 (B1 + W6): corrupt recovery preserves .bak when quarantine/persist fail, fresh start tracks disk stat, retry revalidates disk", async () => {
	await withTempDir(async (dir) => {
		// Case 1: Quarantine fails (non-empty dir at quarantinePath), primary rewrite succeeds -> .bak MUST stay valid!
		const case1Dir = path.join(dir, "b1-case1");
		const clock = Date.parse("2026-09-01T12:00:00.000Z");
		const store1 = new GlossaryStore(case1Dir, { now: () => clock });
		store1.load();
		await store1.upsert({ term: "COPI", quickSummary: "Retrograde vesicle coat." });
		await store1.upsert({ term: "COPII", quickSummary: "Anterograde vesicle coat." });

		const validBakBefore = fs.readFileSync(store1.backupPath, "utf8");
		assert.ok(validBakBefore.includes("COPI"));

		// Corrupt primary AND block quarantine rename deterministically with a non-empty directory
		const corruptPayload = '{"version": 1, "entries": {"broken": ';
		fs.writeFileSync(store1.filePath, corruptPayload, "utf8");
		const ts = new Date(clock).toISOString().replace(/[:.]/g, "-");
		const quarantineDir = path.join(case1Dir, `glossary.corrupt.${ts}.json`);
		fs.mkdirSync(quarantineDir);
		fs.writeFileSync(path.join(quarantineDir, "lock.txt"), "keep", "utf8");

		const rec1 = new GlossaryStore(case1Dir, { now: () => clock });
		rec1.load();
		assert.equal(fs.readFileSync(store1.backupPath, "utf8"), validBakBefore, ".bak must stay byte-for-byte valid when quarantine fails");
		assert.ok(rec1.get("copi"), "recovered entry must be present");
		assert.ok(rec1.loadError?.includes("recovered from backup"));

		// Case 2: Both quarantine rename AND primary replacement rename fail -> RAM preserves recovered entries, .bak stays untouched,
		// and subsequent upsert after lock clears replaces corrupt primary WITHOUT copying corrupt primary over .bak!
		const case2Dir = path.join(dir, "b1-case2");
		const store2 = new GlossaryStore(case2Dir, { now: () => clock });
		store2.load();
		await store2.upsert({ term: "SNARE", quickSummary: "Vesicle fusion complex." });
		await store2.upsert({ term: "Dynamin", quickSummary: "Scission GTPase." });
		const validBak2 = fs.readFileSync(store2.backupPath, "utf8");
		fs.writeFileSync(store2.filePath, corruptPayload, "utf8");

		const origRename = nodeFsCjs.renameSync;
		let failRenames = true;
		let interceptedRenames = 0;
		const restoreRename2 = patchRenameSync(((src: fs.PathLike, dest: fs.PathLike) => {
			if (failRenames && (String(src) === store2.filePath || String(dest) === store2.filePath)) {
				interceptedRenames++;
				const err = Object.assign(new Error("simulated EBUSY"), { code: "EBUSY" });
				throw err;
			}
			return origRename(src, dest);
		}) as typeof fs.renameSync);
		try {
			const rec2 = new GlossaryStore(case2Dir, { now: () => clock });
			rec2.load();
			assert.ok(interceptedRenames >= 2, `fault injection must intercept both quarantine and persist renames, got ${interceptedRenames}`);
			assert.equal(rec2.count, 1, "failed primary rewrite must preserve recovered .bak entries in RAM (never wipe to empty)");
			assert.ok(rec2.get("snare"), "SNARE from .bak must stay in RAM");
			assert.equal(fs.readFileSync(store2.backupPath, "utf8"), validBak2, ".bak must remain untouched on failed recovery rewrite");
			assert.ok(rec2.loadError?.includes("recovered from backup"));
			assert.ok(rec2.loadError?.includes("pending primary replacement"));

			// Lock clears -> subsequent upsert must NOT copy corrupt primary over .bak!
			failRenames = false;
			const afterWrite = await rec2.upsert({ term: "Clathrin", quickSummary: "Coat triskelion." });
			assert.equal(afterWrite.created, true);
			assert.equal(fs.readFileSync(store2.backupPath, "utf8"), validBak2, "first write after corrupt recovery must NOT overwrite .bak with corrupt primary");
			assert.equal(JSON.parse(fs.readFileSync(store2.filePath, "utf8")).entries.clathrin.term, "Clathrin");
		} finally {
			restoreRename2();
		}

		// Case 3: Corrupt primary + NO .bak + quarantine rename failure -> fresh start tracks real disk stat so next write does NOT brick!
		const case3Dir = path.join(dir, "b1-case3");
		fs.mkdirSync(case3Dir, { recursive: true });
		const primary3 = path.join(case3Dir, "glossary.json");
		fs.writeFileSync(primary3, corruptPayload, "utf8");
		const qDir3 = path.join(case3Dir, `glossary.corrupt.${ts}.json`);
		fs.mkdirSync(qDir3);
		fs.writeFileSync(path.join(qDir3, "lock.txt"), "keep", "utf8");

		const freshStore = new GlossaryStore(case3Dir, { now: () => clock });
		freshStore.load();
		assert.equal(freshStore.count, 0);
		assert.ok(freshStore.loadError?.includes("started fresh"));
		// Must succeed without bricking in syncFromDisk({ failClosed: true }) and must NOT copy corrupt primary to .bak!
		const savedFresh = await freshStore.upsert({ term: "ATP", quickSummary: "Cellular energy currency." });
		assert.equal(savedFresh.created, true);
		assert.equal(fs.existsSync(freshStore.backupPath), false, "fresh start over unquarantined corrupt primary must not copy corrupt file to .bak");
		assert.ok(freshStore.get("atp"));

		// Case 4 (W6): renameWithRetrySync invokes beforeRetry between retryable failures; persistSync aborts if disk changed during retry backoff
		const case4Dir = path.join(dir, "w6-case4");
		const store4 = new GlossaryStore(case4Dir, { now: () => clock });
		store4.load();
		await store4.upsert({ term: "Rab5", quickSummary: "Early endosome GTPase." });

		const origRename4 = nodeFsCjs.renameSync;
		let attempts = 0;
		const restoreRename4 = patchRenameSync(((src: fs.PathLike, dest: fs.PathLike) => {
			if (String(dest) === store4.filePath) {
				attempts++;
				if (attempts === 1) {
					// Simulate external concurrent write modifying glossary.json during retry backoff
					const externalDoc = JSON.parse(fs.readFileSync(store4.filePath, "utf8")) as {
						version: number;
						entries: Record<string, unknown>;
						watermarks: Record<string, unknown>;
					};
					externalDoc.entries["ext-peer"] = {
						slug: "ext-peer",
						term: "ExtPeer",
						kind: "concept",
						aliases: [],
						quickSummary: "Written externally during retry backoff.",
						detailsByCourse: [],
						sources: [],
						muted: false,
						lookupCount: 0,
						createdAt: "2026-09-01T12:00:00.000Z",
						updatedAt: "2026-09-01T12:00:00.000Z",
					};
					const extTmp = path.join(case4Dir, ".ext-swap.tmp");
					fs.writeFileSync(extTmp, JSON.stringify(externalDoc, null, 2), "utf8");
					origRename4(extTmp, store4.filePath);
					throw Object.assign(new Error("transient EBUSY"), { code: "EBUSY" });
				}
			}
			return origRename4(src, dest);
		}) as typeof fs.renameSync);
		try {
			await assert.rejects(
				() => store4.upsert({ term: "Rab7", quickSummary: "Late endosome GTPase." }),
				/changed externally during write/i,
			);
			const diskAfter = JSON.parse(fs.readFileSync(store4.filePath, "utf8")) as { entries: Record<string, unknown> };
			assert.ok(diskAfter.entries["ext-peer"], "external write during retry backoff must not be clobbered");
			assert.equal(diskAfter.entries["rab7"], undefined);
		} finally {
			restoreRename4();
		}

		// Direct unit proof of renameWithRetrySync beforeRetry callback
		let beforeRetryCalls = 0;
		const tmpSrc = path.join(case4Dir, "w6-src.txt");
		const tmpDst = path.join(case4Dir, "w6-dst.txt");
		fs.writeFileSync(tmpSrc, "hello", "utf8");
		let renameCalls = 0;
		const restoreRename5 = patchRenameSync(((src: fs.PathLike, dest: fs.PathLike) => {
			if (String(src) === tmpSrc) {
				renameCalls++;
				if (renameCalls === 1) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
			}
			return origRename4(src, dest);
		}) as typeof fs.renameSync);
		try {
			renameWithRetrySync(tmpSrc, tmpDst, () => {
				beforeRetryCalls++;
			});
			assert.equal(beforeRetryCalls, 1, "beforeRetry must run before retry attempt 2");
			assert.equal(fs.readFileSync(tmpDst, "utf8"), "hello");
		} finally {
			restoreRename5();
		}
	});
});

test("v1.2.0 D2 (B2): course detail A -> B -> A preserves accumulated history without truncation", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		await store.upsert({
			term: "Lysosome",
			quickSummary: "Acidic degradation organelle.",
			courseTag: "Cell Biology",
			detail: "Note A: pH 4.8 lumen.",
		});
		await store.upsert({
			term: "Lysosome",
			quickSummary: "Acidic degradation organelle.",
			courseTag: "Cell Biology",
			detail: "Note B: M6P receptor sorting.",
		});
		assert.equal(
			store.get("lysosome")?.detailsByCourse[0]?.markdown,
			"Note A: pH 4.8 lumen.\n\nNote B: M6P receptor sorting.",
		);

		// Re-submitting substring "Note A" must be a lossless no-op (MUST NOT delete Note B!)
		const reSubmitA = await store.upsert({
			term: "Lysosome",
			quickSummary: "Acidic degradation organelle.",
			courseTag: "cell biology",
			detail: "Note A: pH 4.8 lumen.",
		});
		assert.equal(
			reSubmitA.entry.detailsByCourse[0]?.markdown,
			"Note A: pH 4.8 lumen.\n\nNote B: M6P receptor sorting.",
			"re-submitting an already-contained detail substring must preserve accumulated history",
		);
		assert.equal(reSubmitA.entry.detailsByCourse[0]?.courseTag, "Cell Biology");

		// Strict superset incoming replaces cleanly without duplicating A\n\nB
		const superset = await store.upsert({
			term: "Lysosome",
			quickSummary: "Acidic degradation organelle.",
			courseTag: "Cell Biology",
			detail: "Note A: pH 4.8 lumen.\n\nNote B: M6P receptor sorting.\n\nNote C: Autophagy.",
		});
		assert.equal(
			superset.entry.detailsByCourse[0]?.markdown,
			"Note A: pH 4.8 lumen.\n\nNote B: M6P receptor sorting.\n\nNote C: Autophagy.",
		);

		// Explicit replaceCollections: true still replaces as requested
		const replaced = await store.upsert({
			term: "Lysosome",
			quickSummary: "Acidic degradation organelle.",
			courseTag: "Cell Biology",
			detail: "Fresh manual note.",
			replaceCollections: true,
		});
		assert.equal(replaced.entry.detailsByCourse[0]?.markdown, "Fresh manual note.");
	});
});

test("v1.2.0 D4 (B4): direct slug collision disambiguation (CO/Co, G1/S vs G1-S, cAMP/Camp), shared identity key, and <= MAX_SLUG_LEN fallback", async () => {
	await withTempDir(async (dir) => {
		// 1. Fresh store: CO vs Co, G1/S vs G1-S, cAMP vs Camp -> 2 distinct entries each, repeated updates merge cleanly
		const s1 = new GlossaryStore(path.join(dir, "s1"));
		s1.load();
		const co1 = await s1.upsert({ term: "CO", quickSummary: "Carbon monoxide." });
		const co2 = await s1.upsert({ term: "Co", quickSummary: "Cobalt element." });
		assert.equal(s1.count, 2, "CO and Co must not overwrite each other");
		assert.notEqual(co1.entry.slug, co2.entry.slug);
		assert.equal(s1.get(co1.entry.slug)?.term, "CO");
		assert.equal(s1.get(co2.entry.slug)?.term, "Co");

		// Repeated upsert merges into the matching disambiguated entry (count stays 2)
		const co2Again = await s1.upsert({
			term: "Co",
			quickSummary: "Cobalt element.",
			courseTag: "Chemistry",
			detail: "Transition metal Z=27.",
		});
		assert.equal(co2Again.created, false);
		assert.equal(co2Again.entry.slug, co2.entry.slug);
		assert.equal(s1.count, 2);

		const co1Again = await s1.upsert({
			term: "CO",
			quickSummary: "Carbon monoxide.",
			courseTag: "Physiology",
			detail: "Binds hemoglobin tightly.",
		});
		assert.equal(co1Again.created, false);
		assert.equal(co1Again.entry.slug, co1.entry.slug);
		assert.equal(s1.count, 2);

		// G1/S vs G1-S and cAMP vs Camp via intra-batch upsertBatch
		const batch = await s1.upsertBatch([
			{ term: "G1/S", quickSummary: "Cell cycle restriction transition." },
			{ term: "G1-S", quickSummary: "Hyphenated G1-S marker." },
			{ term: "cAMP", quickSummary: "Cyclic adenosine monophosphate." },
			{ term: "Camp", quickSummary: "Base camp prose term." },
		]);
		assert.equal(batch.createdCount, 4, "G1/S, G1-S, cAMP, Camp must all create distinct entries in one batch");
		assert.equal(s1.count, 6);

		// 2. Shared canonicalIdentityKey for prose space/hyphen collision against incompatible primary entry
		const s2 = new GlossaryStore(path.join(dir, "s2"));
		s2.load();
		await s2.upsert({ term: "A/B test", quickSummary: "Slash-separated A/B test." });
		const dashRes = await s2.upsert({ term: "A-B test", quickSummary: "Hyphenated A-B test." });
		const spaceRes = await s2.upsert({
			term: "A B test",
			quickSummary: "Spaced A B test.",
			courseTag: "Stats",
			detail: "Merged detail.",
		});
		assert.equal(s2.count, 2, "A/B test stays separate, while A-B test and A B test share canonicalIdentityKey and merge");
		assert.equal(dashRes.entry.slug, spaceRes.entry.slug);
		assert.equal(spaceRes.created, false);

		// 3. Long colliding term (>= 90 chars) + forced occupied disambiguated slot -> fallback -2 stays <= MAX_SLUG_LEN (96) and merges on retry!
		const s3 = new GlossaryStore(path.join(dir, "s3"));
		s3.load();
		const longPrefix = "LongScientificConceptName".repeat(3); // 75 chars
		const longTermSlash = `${longPrefix} A/B`;
		const longTermDash = `${longPrefix} A-B`;
		const rPrimary = await s3.upsert({ term: longTermSlash, quickSummary: "Slash version." });
		// Pre-occupy the first disambiguated slug with an unrelated entry to force fallback "-2" probe
		const expectedFirstDisambig = disambiguateSlug(rPrimary.entry.slug, longTermDash.toLowerCase().replace(/[\s-]+/g, " ").trim());
		await s3.upsert({
			slug: expectedFirstDisambig,
			term: "Unrelated Occupant",
			quickSummary: "Blocks primary disambiguated hash slot.",
		});
		const rFallback = await s3.upsert({ term: longTermDash, quickSummary: "Dash version." });
		assert.ok(rFallback.entry.slug.length <= MAX_SLUG_LEN, `fallback slug must stay <= ${MAX_SLUG_LEN}, got ${rFallback.entry.slug.length}`);
		assert.ok(rFallback.entry.slug.endsWith("-2"), `expected -2 fallback suffix, got ${rFallback.entry.slug}`);

		// Repeat upsert of longTermDash MUST merge into the compatible -2 slot (never mint -3!)
		const rFallbackAgain = await s3.upsert({
			term: longTermDash,
			quickSummary: "Dash version.",
			courseTag: "Lab",
			detail: "Second note.",
		});
		assert.equal(rFallbackAgain.created, false);
		assert.equal(rFallbackAgain.entry.slug, rFallback.entry.slug, "compatible -2 fallback slot must be reused");

		// Reload round-trip verifies <= MAX_SLUG_LEN entry is not dropped on load()
		const s3Reload = new GlossaryStore(path.join(dir, "s3"));
		s3Reload.load();
		assert.ok(s3Reload.get(rFallback.entry.slug), "long fallback slug must survive load() round-trip");

		// 4. Legitimate v1.1.0/v1.1.1 merges remain 1 entry
		const s4 = new GlossaryStore(path.join(dir, "s4"));
		s4.load();
		await s4.upsert({ term: "Lizosz\u00f3ma", quickSummary: "Organelle." });
		await s4.upsert({ term: "lizoszoma", quickSummary: "Organelle." });
		await s4.upsert({ term: "Calgary\u2013Cambridge Guide", quickSummary: "Framework." });
		await s4.upsert({ term: "Calgary-Cambridge Guide", quickSummary: "Framework." });
		await s4.upsert({ term: "Ca\u00b2\u207a", quickSummary: "Calcium ion." });
		await s4.upsert({ term: "Ca2+", quickSummary: "Calcium ion." });
		assert.equal(s4.count, 3, "legitimate diacritic/en-dash/superscript variants must still merge to 1 entry each");
	});
});

test("v1.2.0 D5 (W4): renaming Mitosis -> Meiosis keeps renamed entry intact when Mitosis or Meiosis is later extracted", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		const created = await store.upsert({
			term: "Mitosis",
			quickSummary: "Somatic nuclear division.",
			summaryOrigin: "user",
		});
		assert.equal(created.entry.slug, "mitosis");

		// Manual rename keeps slug "mitosis" but changes term to "Meiosis"
		await store.upsert({
			slug: "mitosis",
			term: "Meiosis",
			quickSummary: "Reductional gamete division.",
			summaryOrigin: "user",
			replaceCollections: true,
		});
		assert.equal(store.get("mitosis")?.term, "Meiosis");

		// Background extraction of "Mitosis" (slug: undefined) MUST NOT attach to renamed Meiosis!
		const mitosisExtracted = await store.upsert({
			term: "Mitosis",
			quickSummary: "Equational somatic division.",
			summaryOrigin: "llm",
			courseTag: "Cell Biology",
			detail: "Produces two diploid daughter cells.",
			preserveExistingSummary: true,
		});
		assert.equal(store.count, 2, "Mitosis must create a separate entry instead of attaching to renamed Meiosis");
		assert.notEqual(mitosisExtracted.entry.slug, "mitosis");
		assert.equal(store.get("mitosis")?.term, "Meiosis");
		assert.equal(store.get("mitosis")?.detailsByCourse.length, 0, "renamed Meiosis must remain untouched");

		// Subsequent Mitosis extraction merges into the new Mitosis entry
		const mitosisAgain = await store.upsert({
			term: "Mitosis",
			quickSummary: "Equational somatic division.",
			summaryOrigin: "llm",
			courseTag: "Genetics",
			detail: "Spindle checkpoint controls anaphase.",
			preserveExistingSummary: true,
		});
		assert.equal(mitosisAgain.created, false);
		assert.equal(mitosisAgain.entry.slug, mitosisExtracted.entry.slug);
		assert.equal(store.count, 2);

		// Background extraction of "Meiosis" (slug: undefined) resolves via Tier 1 into the renamed entry at slug "mitosis"!
		const meiosisExtracted = await store.upsert({
			term: "Meiosis",
			quickSummary: "LLM meiosis summary.",
			summaryOrigin: "llm",
			courseTag: "Genetics",
			detail: "Crossing over in prophase I.",
			preserveExistingSummary: true,
		});
		assert.equal(meiosisExtracted.created, false);
		assert.equal(meiosisExtracted.entry.slug, "mitosis");
		assert.equal(store.count, 2);
		assert.equal(store.get("mitosis")?.detailsByCourse.length, 1);
	});
});

test("v1.2.0 D6 (W3): bidirectional Tier 2 conflict guard rejects conflicting 2a + 2b targets while allowing reinforcing match", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		await store.upsert({
			term: "Alpha Process",
			aliases: ["Shared Variant"],
			quickSummary: "First biological process.",
		});
		await store.upsert({
			term: "Beta Process",
			aliases: [],
			quickSummary: "Second biological process.",
		});

		// Direction 2a hits Alpha Process (via alias "Shared Variant"), Direction 2b hits Beta Process (via incoming alias "Beta Process")
		// -> Conflicting evidence must fail safe and create a 3rd entry instead of silently merging into Alpha Process!
		const conflictRes = await store.upsert({
			term: "Shared Variant",
			aliases: ["Beta Process"],
			quickSummary: "Ambiguous incoming concept.",
		});
		assert.equal(conflictRes.created, true, "conflicting 2a + 2b targets must create distinct entry");
		assert.equal(store.count, 3);

		// Reinforcing 2a + 2b pointing to the EXACT SAME entry still merges cleanly
		await store.upsert({
			term: "Gamma Pathway",
			aliases: ["Gamma Cascade"],
			quickSummary: "Single target pathway.",
		});
		const reinforceRes = await store.upsert({
			term: "Gamma Cascade",
			aliases: ["Gamma Pathway"],
			quickSummary: "Duplicate reinforcing summary.",
			courseTag: "Signaling",
			detail: "Extra note.",
		});
		assert.equal(reinforceRes.created, false, "reinforcing 2a + 2b pointing to same entry must still merge");
		assert.equal(reinforceRes.entry.slug, "gamma-pathway");
		assert.equal(store.count, 4);
	});
});

test("v1.2.0 D7-store (B5): optimistic concurrency rejects stale edits (including frozen-clock same-ms), empty guards, and concurrent deletes while allowing silent lookup", async () => {
	await withTempDir(async (dir) => {
		let clock = Date.parse("2026-09-10T10:00:00.000Z");
		const store = new GlossaryStore(dir, { now: () => clock });
		store.load();

		const initial = await store.upsert({
			term: "Glycolysis",
			kind: "process",
			aliases: ["EMP pathway"],
			quickSummary: "Cytosolic breakdown of glucose to pyruvate.",
			processSteps: ["Hexokinase step"],
			courseTag: "Biochemistry",
			detail: "Yields 2 net ATP.",
		});
		const snap0 = initial.entry;
		const fp0 = entryEditFingerprint(snap0);

		// Silent lookup must NOT change edit fingerprint or cause false conflict
		await store.recordLookup(snap0.slug);
		const afterLookup = store.get(snap0.slug)!;
		assert.equal(afterLookup.lookupCount, 1);
		assert.equal(entryEditFingerprint(afterLookup), fp0, "lookupCount/lastLookedUpAt must not alter entryEditFingerprint");

		// Valid optimistic edit with matching expectedUpdatedAt + expectedFingerprint succeeds even after recordLookup
		const cleanEdit = await store.upsert({
			slug: snap0.slug,
			term: "Glycolysis",
			kind: "process",
			aliases: ["EMP pathway", "Embden-Meyerhof"],
			quickSummary: "Updated cytosolic breakdown of glucose to pyruvate.",
			replaceCollections: true,
			expectedUpdatedAt: snap0.updatedAt,
			expectedFingerprint: fp0,
		});
		const snap1 = cleanEdit.entry;
		const fp1 = entryEditFingerprint(snap1);

		// Frozen clock (same millisecond updatedAt!) concurrent background extraction adds alias + detail
		await store.upsert({
			term: "Glycolysis",
			quickSummary: "Background summary.",
			summaryOrigin: "llm",
			aliases: ["Background Alias"],
			courseTag: "Metabolism",
			detail: "Background extracted note.",
			preserveExistingSummary: true,
		});
		assert.equal(store.get(snap1.slug)?.updatedAt, snap1.updatedAt, "test must prove frozen-clock same-ms conflict");

		// Stale editor submit with snap1.updatedAt + fp1 MUST reject and preserve background data!
		await assert.rejects(
			() =>
				store.upsert({
					slug: snap1.slug,
					term: "Glycolysis",
					quickSummary: "Stale edit that would wipe background notes.",
					aliases: ["EMP pathway"],
					replaceCollections: true,
					expectedUpdatedAt: snap1.updatedAt,
					expectedFingerprint: fp1,
				}),
			/modified concurrently/i,
		);
		const preserved = store.get(snap1.slug)!;
		assert.ok(preserved.aliases.includes("Background Alias"), "background alias must survive rejected stale edit");
		assert.ok(
			preserved.detailsByCourse.some((d) => d.courseTag === "Metabolism"),
			"background course detail must survive rejected stale edit",
		);

		// Fail-closed validation on empty or non-string expectedUpdatedAt / expectedFingerprint
		for (const badVal of ["", "   ", 123, null]) {
			await assert.rejects(
				() =>
					store.upsert({
						slug: snap1.slug,
						term: "Glycolysis",
						quickSummary: "Invalid guard.",
						expectedUpdatedAt: badVal as unknown as string,
					}),
				/Invalid expectedUpdatedAt/i,
			);
			await assert.rejects(
				() =>
					store.upsert({
						slug: snap1.slug,
						term: "Glycolysis",
						quickSummary: "Invalid guard.",
						expectedFingerprint: badVal as unknown as string,
					}),
				/Invalid expectedFingerprint/i,
			);
		}

		// Concurrent delete rejects stale save with deleted-while-editing error
		const latest = store.get(snap1.slug)!;
		await store.delete(snap1.slug);
		await assert.rejects(
			() =>
				store.upsert({
					slug: snap1.slug,
					term: "Glycolysis",
					quickSummary: "Save after concurrent delete.",
					replaceCollections: true,
					expectedUpdatedAt: latest.updatedAt,
					expectedFingerprint: entryEditFingerprint(latest),
				}),
			/deleted while editing/i,
		);
	});
});

test("v1.3.0 MK-1/MK-2/MK-3 & P-6: polysemy sense separation, Tier-2 gate, legacy backfill, B4/W4 Case-0 guard, and Case-3 routing", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		// 1. MK-1: Distinct explicit senseLabel splits cleanly across chats AND intra-batch
		const batchRes = await store.upsertBatch([
			{
				term: "Vector",
				senseLabel: "Linear algebra",
				kind: "concept",
				quickSummary: "Ordered tuple of numbers with magnitude and direction in a vector space.",
				source: { chatId: "chat-la", messageId: "m1" },
				summaryOrigin: "llm",
			},
			{
				term: "Vector",
				senseLabel: "Ecology",
				kind: "process",
				aliases: ["Disease vector"],
				quickSummary: "Organism transmitting a pathogen between hosts across populations.",
				processSteps: ["Acquire pathogen", "Transmit to host"],
				source: { chatId: "chat-eco", messageId: "m1" },
				summaryOrigin: "llm",
			},
		]);
		assert.equal(batchRes.createdCount, 2, "MK-1: distinct senseLabels must mint 2 entries");
		assert.equal(store.count, 2);
		const vecFamily = store.findByCanonicalTerm("Vector");
		assert.equal(vecFamily.length, 2);
		const vecLa = vecFamily.find((e) => e.senseLabel === "Linear algebra")!;
		const vecEco = vecFamily.find((e) => e.senseLabel === "Ecology")!;
		assert.equal(vecLa.kind, "concept");
		assert.equal(vecLa.processSteps, undefined);
		assert.equal(vecEco.kind, "process");
		assert.deepEqual(vecEco.processSteps, ["Acquire pathogen", "Transmit to host"]);

		// Case 3: unlabeled update from chat-eco routes strictly to Ecology sense
		await store.upsert({
			term: "Vector",
			quickSummary: "Additional ecology note.",
			detail: "Mosquitoes transmit parasites between vertebrate hosts.",
			courseTag: "Ecology",
			source: { chatId: "chat-eco", messageId: "m2" },
			summaryOrigin: "llm",
			preserveExistingSummary: true,
		});
		assert.equal(store.count, 2);
		assert.equal(store.get(vecEco.slug)!.detailsByCourse.length, 1);
		assert.equal(store.get(vecLa.slug)!.detailsByCourse.length, 0);

		// 2. MK-1 & MK-2: Tier 2 canonical<->alias (>= 5-char safe cross-surface, both 2a & 2b) is gated by areSensesCompatible Rule 1
		await store.upsert({
			term: "Reflection",
			senseLabel: "Optics",
			aliases: ["Resonance"],
			quickSummary: "Bouncing of a wavefront at an optical boundary between two media.",
			source: { chatId: "chat-optics", messageId: "m1" },
			summaryOrigin: "llm",
		});
		const resonanceRes = await store.upsert({
			term: "Resonance",
			senseLabel: "Acoustics",
			quickSummary: "Amplified oscillation when driving frequency matches a cavity's natural mode.",
			source: { chatId: "chat-acoustics", messageId: "m1" },
			summaryOrigin: "llm",
		});
		assert.equal(
			resonanceRes.created,
			true,
			"MK-1/MK-2 (Dir 2a): distinct senseLabel on >=5-char surface must NOT cross-merge into Reflection via alias",
		);
		assert.notEqual(resonanceRes.entry.slug, "reflection");

		await store.upsert({
			term: "Harmonic",
			senseLabel: "Music theory",
			quickSummary: "Integer-multiple pitch component shaping instrumental timbre.",
			source: { chatId: "chat-music", messageId: "m1" },
			summaryOrigin: "llm",
		});
		const overtoneRes = await store.upsert({
			term: "Overtones",
			senseLabel: "Quantum mechanics",
			aliases: ["Harmonic"],
			quickSummary: "Higher vibrational energy transition levels in an anharmonic potential well.",
			source: { chatId: "chat-qm", messageId: "m1" },
			summaryOrigin: "llm",
		});
		assert.equal(
			overtoneRes.created,
			true,
			"MK-1/MK-2 (Dir 2b): incoming safe alias matching existing >=5-char canonical must NOT cross-merge across distinct senseLabels",
		);
		assert.notEqual(overtoneRes.entry.slug, "harmonic");

		// 3. MK-3 & P-6: Unlabeled structural conflict across chats splits cleanly
		await store.upsert({
			term: "Kernel",
			kind: "process",
			quickSummary: "Operating system core managing hardware scheduling, interrupts, and virtual memory.",
			processSteps: ["Trap system call", "Schedule processor thread"],
			source: { chatId: "chat-os", messageId: "m1" },
			summaryOrigin: "llm",
		});
		const kernelLa = await store.upsert({
			term: "Kernel",
			kind: "concept",
			quickSummary: "Subspace of domain elements mapped to the zero element by a linear transformation.",
			source: { chatId: "chat-la", messageId: "m2" },
			summaryOrigin: "llm",
		});
		assert.equal(kernelLa.created, true, "MK-3: unlabeled OS process vs LA concept across chats must split");
		assert.equal(store.findByCanonicalTerm("Kernel").length, 2);

		// 4. P-6: Zero false-positive split on multi-chat same-concept STEM + legacy backfill + Stage-1 seed upgrade
		const prot1 = await store.upsert({
			term: "Proteasome",
			kind: "concept",
			quickSummary: "Barrel-shaped protease complex degrading ubiquitin-tagged intracellular proteins into peptides.",
			source: { chatId: "chat-bio-1", messageId: "m1" },
			summaryOrigin: "llm",
		});
		const prot2 = await store.upsert({
			term: "Proteasome",
			kind: "concept",
			senseLabel: "Cell biology",
			quickSummary: "Protease complex breaking down ubiquitin-tagged proteins into short peptide fragments.",
			source: { chatId: "chat-bio-2", messageId: "m1" },
			summaryOrigin: "llm",
			preserveExistingSummary: true,
		});
		assert.equal(prot2.created, false, "P-6: multi-chat same STEM concept with >=2 shared stems must merge & backfill senseLabel");
		assert.equal(prot2.entry.slug, prot1.entry.slug);
		assert.equal(prot2.entry.senseLabel, "Cell biology");

		const seed1 = await store.upsert({
			term: "Ribosome",
			kind: "concept",
			quickSummary: "Molecular machine synthesizing polypeptides from messenger templates.",
			summaryOrigin: "seed",
		});
		const seedUpgraded = await store.upsert({
			term: "Ribosome",
			senseLabel: "Molecular biology",
			kind: "concept",
			quickSummary: "Ribonucleoprotein complex translating codon sequences into amino acid chains.",
			source: { chatId: "chat-mol", messageId: "m1" },
			summaryOrigin: "llm",
			preserveExistingSummary: true,
		});
		assert.equal(seedUpgraded.created, false, "P-6: unlabeled Stage-1 seed must upgrade cleanly with senseLabel");
		assert.equal(seedUpgraded.entry.slug, seed1.entry.slug);
		assert.equal(seedUpgraded.entry.senseLabel, "Molecular biology");

		// 5. P-6 Case 0 baseSlug collision guard: CO vs Co AND renamed Meiosis at mitosis + incoming Mitosis
		const co1 = await store.upsert({
			term: "CO",
			strictCase: true,
			quickSummary: "Carbon monoxide diatomic gas.",
		});
		const co2 = await store.upsert({
			term: "Co",
			strictCase: true,
			quickSummary: "Cobalt transition metal element.",
		});
		assert.equal(co1.created, true);
		assert.equal(co2.created, true);
		assert.notEqual(co1.entry.slug, co2.entry.slug);

		await store.upsert({ term: "Mitosis", quickSummary: "Initial nuclear division." });
		await store.upsert({
			slug: "mitosis",
			term: "Meiosis",
			quickSummary: "Reductional cell division producing haploid gametes.",
			replaceCollections: true,
		});
		const freshMitosis = await store.upsert({
			term: "Mitosis",
			quickSummary: "Equational nuclear division producing identical daughter nuclei.",
		});
		assert.equal(freshMitosis.created, true, "Case 0 must never overwrite renamed Meiosis occupying mitosis slug");
		assert.notEqual(freshMitosis.entry.slug, "mitosis");
		assert.equal(store.get("mitosis")!.term, "Meiosis");
	});
});

test("v1.3.0 P-5 (MK-4) & P-7 (MK-5): chat-diverse latest-timestamp sources, paraphrase bloat guard & word-boundary clampMarkdown", async () => {
	await withTempDir(async (dir) => {
		let clock = Date.parse("2026-08-01T10:00:00.000Z");
		const store = new GlossaryStore(dir, { now: () => clock });
		store.load();

		// P-5 / MK-4: 15 messages in chat-B after 1 message in chat-A preserves BOTH chatIds
		await store.upsert({
			term: "Diffusion",
			quickSummary: "Net passive movement of particles down a concentration gradient.",
			source: { chatId: "chat-A", messageId: "m1", addedAt: new Date(clock).toISOString() },
		});
		for (let i = 1; i <= 15; i++) {
			clock += 60_000;
			await store.upsert({
				term: "Diffusion",
				quickSummary: "Net passive movement of particles down a concentration gradient.",
				source: { chatId: "chat-B", messageId: `m${i}`, addedAt: new Date(clock).toISOString() },
				preserveExistingSummary: true,
			});
		}
		const diffEntry = store.get("diffusion")!;
		assert.equal(diffEntry.sources.length, MAX_SOURCES);
		const indexItem = store.listIndex().find((e) => e.slug === "diffusion")!;
		assert.ok(indexItem.chatIds?.includes("chat-A"), "MK-4: chat-A must NOT be evicted by 15 chat-B sources");
		assert.ok(indexItem.chatIds?.includes("chat-B"));

		// Latest-timestamp dedup for out-of-order duplicate (chatId, messageId)
		const newerTs = "2026-08-05T12:00:00.000Z";
		const olderTs = "2026-08-01T01:00:00.000Z";
		await store.upsert({
			term: "Osmosis",
			quickSummary: "Solvent movement across a semipermeable membrane.",
			sources: [
				{ chatId: "chat-dup", messageId: "m1", excerpt: "Newer excerpt", addedAt: newerTs },
				{ chatId: "chat-dup", messageId: "m1", excerpt: "Older excerpt", addedAt: olderTs },
			],
		});
		assert.equal(store.get("osmosis")!.sources[0]!.addedAt, newerTs);
		assert.equal(store.get("osmosis")!.sources[0]!.excerpt, "Newer excerpt");

		// P-7 / MK-5: 6 slightly rephrased LLM paragraphs do NOT bloat detailsByCourse
		const paraphrases = [
			"Thermal conductivity quantifies how rapidly heat energy transfers through solid materials under a temperature gradient.",
			"Thermal conductivity measures how rapidly heat energy transfers through solid materials across a temperature gradient.",
			"Thermal conductivity describes how rapidly heat energy transfers through solid materials along a temperature gradient.",
			"Thermal conductivity indicates how rapidly heat energy transfers through solid materials with a temperature gradient.",
			"Thermal conductivity expresses how rapidly heat energy transfers through solid materials given a temperature gradient.",
			"Thermal conductivity evaluates how rapidly heat energy transfers through solid materials under a temperature gradient.",
		];
		for (let i = 0; i < paraphrases.length; i++) {
			await store.upsert({
				term: "Thermal conductivity",
				quickSummary: "Material property governing steady-state heat conduction flux.",
				courseTag: "Thermodynamics",
				detail: paraphrases[i],
				summaryOrigin: "llm",
				preserveExistingSummary: true,
			});
		}
		const tc = store.get("thermal-conductivity")!;
		assert.equal(tc.detailsByCourse.length, 1);
		assert.equal(
			tc.detailsByCourse[0]!.markdown,
			paraphrases[0],
			"MK-5: redundant LLM paraphrases (>= 0.72 stem containment) must not append-bloat",
		);

		// Near-cap guard (>= 1880 chars prevents tiny mid-word chop)
		const longBase = `${"Fundamental thermodynamic equilibrium principle across closed systems. ".repeat(28)}End.`;
		assert.ok(longBase.length >= 1880 && longBase.length < MAX_DETAIL_MARKDOWN_LEN);
		await store.upsert({
			term: "Equilibrium",
			quickSummary: "Macroscopic state with zero net driving force.",
			courseTag: "Thermodynamics",
			detail: longBase,
			summaryOrigin: "llm",
		});
		await store.upsert({
			term: "Equilibrium",
			quickSummary: "Macroscopic state with zero net driving force.",
			courseTag: "Thermodynamics",
			detail: "Completely distinct secondary paragraph discussing chemical potential gradients and phase boundaries.",
			summaryOrigin: "llm",
			preserveExistingSummary: true,
		});
		const eq = store.get("equilibrium")!;
		assert.equal(eq.detailsByCourse[0]!.markdown, longBase, "near-cap guard must prevent mid-word chop");

		// clampMarkdown snaps cleanly at word/newline boundary within final 20%
		const clamped = clampMarkdown("First complete sentence about thermodynamics and statistical mechanics.", 50);
		assert.ok(clamped.length <= 50);
		assert.equal(clamped.endsWith("\u2026"), true);
		assert.equal(clamped.includes("statis\u2026"), false, "clampMarkdown must not chop mid-word");
	});
});

test("v1.3.0 M-1..M-4: lossless v1.2.0 load, .bak senseLabel recovery, senseLabel edit fingerprint & atomic batch rollback", async () => {
	await withTempDir(async (dir) => {
		// M-1: Lossless v1.2.0 glossary.json load (no senseLabel, version: 1)
		const v120Payload = {
			version: 1,
			entries: {
				eigenvalue: {
					slug: "eigenvalue",
					term: "Eigenvalue",
					kind: "concept",
					aliases: ["Characteristic value"],
					quickSummary: "Scalar scaling factor for an eigenvector under a linear transformation.",
					detailsByCourse: [
						{ courseTag: "Linear Algebra", markdown: "Solves Av = lambda v.", updatedAt: "2026-05-01T10:00:00.000Z" },
					],
					sources: [
						{ chatId: "chat-legacy-1", messageId: "m1", addedAt: "2026-05-01T10:00:00.000Z" },
					],
					muted: false,
					lookupCount: 4,
					lastLookedUpAt: "2026-05-02T10:00:00.000Z",
					createdAt: "2026-05-01T10:00:00.000Z",
					updatedAt: "2026-05-01T10:00:00.000Z",
				},
			},
			watermarks: { chatMessages: {}, sideChatMessages: {}, seededChats: {} },
		};
		fs.writeFileSync(path.join(dir, "glossary.json"), JSON.stringify(v120Payload, null, 2), "utf8");

		const store1 = new GlossaryStore(dir);
		store1.load();
		assert.equal(store1.loadError, undefined, "M-1: v1.2.0 file must load with zero loadError");
		assert.equal(store1.count, 1);
		const idx = store1.listIndex();
		assert.deepEqual(idx[0]!.chatIds, ["chat-legacy-1"], "M-1: listIndex must derive chatIds from legacy sources");
		assert.equal(idx[0]!.senseLabel, undefined);

		// M-2: .bak recovery preserves senseLabel across disambiguated senses
		await store1.upsertBatch([
			{
				term: "Matrix",
				senseLabel: "Mathematics",
				quickSummary: "Rectangular array of numbers representing a linear map.",
			},
			{
				term: "Matrix",
				senseLabel: "Materials science",
				quickSummary: "Continuous binding phase surrounding reinforcing fibers in a composite.",
			},
		]);
		// Trigger one more clean write so .bak contains both Matrix senses
		await store1.upsert({
			term: "Scalar",
			quickSummary: "Single numeric quantity without direction.",
		});
		fs.writeFileSync(path.join(dir, "glossary.json"), "{corrupt json!!!", "utf8");

		const store2 = new GlossaryStore(dir);
		store2.load();
		assert.ok(store2.loadError, "M-2: corrupt primary should report recovery warning");
		const recoveredMatrix = store2.findByCanonicalTerm("Matrix");
		assert.equal(recoveredMatrix.length, 2, "M-2: .bak recovery must preserve both polysemous senses");
		assert.deepEqual(
			recoveredMatrix.map((e) => e.senseLabel).sort(),
			["Materials science", "Mathematics"],
		);

		// M-3: Concurrent senseLabel edit caught by expectedFingerprint
		const mathMatrix = recoveredMatrix.find((e) => e.senseLabel === "Mathematics")!;
		const staleFp = entryEditFingerprint(mathMatrix);
		await store2.upsert({
			slug: mathMatrix.slug,
			term: mathMatrix.term,
			senseLabel: "Linear algebra",
			quickSummary: mathMatrix.quickSummary,
			replaceCollections: true,
		});
		await assert.rejects(
			() =>
				store2.upsert({
					slug: mathMatrix.slug,
					term: mathMatrix.term,
					senseLabel: "Pure math",
					quickSummary: mathMatrix.quickSummary,
					replaceCollections: true,
					expectedFingerprint: staleFp,
				}),
			/modified concurrently/i,
			"M-3: senseLabel change must invalidate stale edit fingerprint",
		);
		assert.ok(MAX_SENSE_LABEL_LEN === 48);
	});

	// M-4: Intra-batch polysemy full rollback on error
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		await assert.rejects(
			() =>
				store.upsertBatch([
					{ term: "Vector", senseLabel: "Linear algebra", quickSummary: "Directed magnitude tuple." },
					{ term: "Vector", senseLabel: "Ecology", quickSummary: "Pathogen-carrying organism." },
					{ term: "", quickSummary: "Invalid empty term triggers rollback." },
				]),
			/non-empty string/i,
		);
		assert.equal(store.count, 0, "M-4: failed batch must roll back BOTH disambiguated senses");
	});
});

test("Track A T-S1: write-time canonical-collision alias guard strips colliding aliases across single upserts and reverse-order batches", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		// 1. Same-sense canonical collision: Repetition [Active listening] vs Echoing technique [Active listening]
		await store.upsert({
			term: "Repetition",
			senseLabel: "Active listening",
			quickSummary: "Repeating a speaker's key phrase verbatim to signal attention.",
		});
		await store.upsert({
			term: "Echoing technique",
			senseLabel: "Active listening",
			quickSummary: "Mirroring the final words of a statement to invite elaboration.",
		});
		const echoed = await store.upsert({
			term: "Echoing technique",
			senseLabel: "Active listening",
			aliases: ["echoing", "Repetition"],
			quickSummary: "Mirroring the final words of a statement to invite elaboration.",
		});
		assert.deepEqual(echoed.entry.aliases, ["echoing"]);
		assert.equal(store.get("repetition")?.term, "Repetition");

		// 2. Unlabeled canonical collision: Misdiagnosis vs Diagnostic bias alias "misdiagnosis"
		await store.upsert({
			term: "Misdiagnosis",
			quickSummary: "Assigning an incorrect clinical diagnosis to a patient presentation.",
		});
		await store.upsert({
			term: "Diagnostic bias",
			quickSummary: "Systematic cognitive distortion affecting clinical judgment.",
		});
		const bias = await store.upsert({
			term: "Diagnostic bias",
			aliases: ["cognitive error", "misdiagnosis"],
			quickSummary: "Systematic cognitive distortion affecting clinical judgment.",
		});
		assert.deepEqual(bias.entry.aliases, ["cognitive error"]);

		// 3. Same-course distinct-sense collision: Summary [Closing model] vs Synthesis [Active listening] in Clinical Communication
		await store.upsert({
			term: "Summary",
			senseLabel: "Closing model",
			courseTag: "Clinical Communication",
			detail: "Structured closing summary confirming shared next steps.",
			quickSummary: "Structured closing recap at the end of a consultation.",
		});
		const synth = await store.upsert({
			term: "Synthesis",
			senseLabel: "Active listening",
			courseTag: "Clinical Communication",
			detail: "Integrating key patient themes during active listening.",
			aliases: ["Recap", "Summary"],
			quickSummary: "Integrating central themes from multiple patient statements.",
		});
		assert.equal(synth.created, true);
		assert.deepEqual(synth.entry.aliases, ["Recap"]);
		assert.equal(store.get("summary")?.term, "Summary");
	});

	// 4. Reverse-order upsertBatch strips intra-batch canonical collision without mutating untouched pre-existing entries
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		const preExisting = await store.upsert({
			term: "Archive note",
			aliases: ["Briefing"],
			quickSummary: "Pre-existing reference entry outside the upcoming batch.",
		});

		const batchRes = await store.upsertBatch([
			{
				term: "Debrief",
				senseLabel: "Active listening",
				courseTag: "Clinical Communication",
				detail: "Structured reflection following a consultation.",
				aliases: ["Recap", "Briefing"],
				quickSummary: "Post-session structured reflection on communication.",
			},
			{
				term: "Briefing",
				senseLabel: "Opening model",
				courseTag: "Clinical Communication",
				detail: "Structured orientation before starting a session.",
				quickSummary: "Pre-session orientation setting goals and roles.",
			},
		]);
		assert.equal(batchRes.createdCount, 2);
		const debriefBatch = batchRes.entries.find((e) => e.term === "Debrief")!;
		assert.deepEqual(debriefBatch.aliases, ["Recap"]);
		assert.deepEqual(store.get(debriefBatch.slug)?.aliases, ["Recap"]);
		assert.deepEqual(
			store.get(preExisting.entry.slug)?.aliases,
			["Briefing"],
			"upsertBatch 2nd pass must never mutate untouched pre-existing entries outside finalBySlug",
		);

		// Short unlabeled reverse-order batch (alias < 5 chars bypasses Tier-2 cross-merge)
		const shortBatch = await store.upsertBatch([
			{
				term: "Acoustic reflection",
				aliases: ["Reverb", "Echo"],
				quickSummary: "Bounce of a sound wavefront off a hard boundary.",
			},
			{
				term: "Echo",
				quickSummary: "Perceptually distinct delayed return of a reflected sound wave.",
			},
		]);
		assert.equal(shortBatch.createdCount, 2);
		const acousticEntry = shortBatch.entries.find((e) => e.term === "Acoustic reflection")!;
		assert.deepEqual(acousticEntry.aliases, ["Reverb"]);
		assert.deepEqual(store.get(acousticEntry.slug)?.aliases, ["Reverb"]);
	});
});

test("Track A T-S2: canonical-collision alias guard preserves cross-discipline homonyms, shared non-canonical aliases, and strict-case codes", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		// (a) Cross-discipline distinct senseLabel + zero shared non-generic courseTag (even if both also have generic "General")
		await store.upsert({
			term: "Echo",
			senseLabel: "Acoustics",
			detailsByCourse: [
				{ courseTag: "General", markdown: "Generic acoustic overview." },
				{ courseTag: "Acoustics 101", markdown: "Delayed reflection off a distant surface." },
			],
			quickSummary: "Delayed sound wave returning to the listener.",
		});
		const reflection = await store.upsert({
			term: "Reflection",
			senseLabel: "Optics",
			detailsByCourse: [
				{ courseTag: "General", markdown: "Generic optical overview." },
				{ courseTag: "Optics 201", markdown: "Wavefront bounce at a reflective boundary." },
			],
			aliases: ["Echo", "Specular return"],
			quickSummary: "Change in direction of a light wavefront at an interface.",
		});
		assert.deepEqual(reflection.entry.aliases, ["Echo", "Specular return"]);

		// (b) Shared non-canonical alias on true homonyms
		const mathMatrix = await store.upsert({
			term: "Matrix",
			senseLabel: "Mathematics",
			aliases: ["array"],
			quickSummary: "Rectangular table of numbers representing a linear transformation.",
		});
		const matMatrix = await store.upsert({
			term: "Matrix",
			senseLabel: "Materials science",
			aliases: ["array", "binder phase"],
			quickSummary: "Continuous phase binding reinforcing fibers in a composite.",
		});
		assert.deepEqual(mathMatrix.entry.aliases, ["array"]);
		assert.deepEqual(matMatrix.entry.aliases, ["array", "binder phase"]);

		// (c) Strict-case code CO vs Cobalt alias "Co"
		await store.upsert({
			term: "CO",
			strictCase: true,
			quickSummary: "Carbon monoxide diatomic gas.",
		});
		const cobalt = await store.upsert({
			term: "Cobalt",
			aliases: ["Co"],
			quickSummary: "Ferromagnetic transition metal with atomic number 27.",
		});
		assert.deepEqual(cobalt.entry.aliases, ["Co"]);
	});
});

test("Track A T-S3: replaceCollections: true preserves omitted collections, clears explicit empty arrays and omitted senseLabel, and replaces non-empty detail", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		const initial = await store.upsert({
			term: "Active listening",
			senseLabel: "Communication",
			kind: "process",
			aliases: ["Reflective listening", "AL"],
			processSteps: ["Attend", "Reflect", "Confirm"],
			courseTag: "Clinical Skills",
			detail: "Original structured listening note.",
			quickSummary: "Structured listening method confirming speaker meaning.",
		});
		const slug = initial.entry.slug;

		// 1. Omitted aliases, processSteps, detailsByCourse, and detail are preserved
		const omitted = await store.upsert({
			slug,
			term: "Active listening",
			senseLabel: "Communication",
			quickSummary: "Updated canonical hover summary.",
			replaceCollections: true,
		});
		assert.deepEqual(omitted.entry.aliases, ["Reflective listening", "AL"]);
		assert.deepEqual(omitted.entry.processSteps, ["Attend", "Reflect", "Confirm"]);
		assert.equal(omitted.entry.detailsByCourse.length, 1);
		assert.equal(omitted.entry.detailsByCourse[0]?.markdown, "Original structured listening note.");
		assert.equal(omitted.entry.senseLabel, "Communication");

		// 2. Empty or whitespace-only detail with omitted detailsByCourse still preserves existing detailsByCourse
		for (const blankDetail of ["", "   "]) {
			const blankRes = await store.upsert({
				slug,
				term: "Active listening",
				senseLabel: "Communication",
				quickSummary: "Updated canonical hover summary.",
				detail: blankDetail,
				replaceCollections: true,
			});
			assert.equal(blankRes.entry.detailsByCourse.length, 1);
			assert.equal(blankRes.entry.detailsByCourse[0]?.markdown, "Original structured listening note.");
		}

		// 3. Omitted senseLabel with replaceCollections: true MUST still clear senseLabel
		const clearedSense = await store.upsert({
			slug,
			term: "Active listening",
			quickSummary: "Updated canonical hover summary.",
			replaceCollections: true,
		});
		assert.equal(clearedSense.entry.senseLabel, undefined);
		assert.deepEqual(clearedSense.entry.aliases, ["Reflective listening", "AL"]);
		assert.deepEqual(clearedSense.entry.processSteps, ["Attend", "Reflect", "Confirm"]);
		assert.equal(clearedSense.entry.detailsByCourse.length, 1);

		// 4. Non-empty detail still replaces detailsByCourse
		const replacedDetail = await store.upsert({
			slug,
			term: "Active listening",
			quickSummary: "Updated canonical hover summary.",
			courseTag: "Clinical Skills",
			detail: "Fresh note.",
			replaceCollections: true,
		});
		assert.equal(replacedDetail.entry.detailsByCourse.length, 1);
		assert.equal(replacedDetail.entry.detailsByCourse[0]?.markdown, "Fresh note.");

		// 5. Explicit empty arrays clear aliases, processSteps, and detailsByCourse
		const clearedAll = await store.upsert({
			slug,
			term: "Active listening",
			quickSummary: "Updated canonical hover summary.",
			aliases: [],
			processSteps: [],
			detailsByCourse: [],
			replaceCollections: true,
		});
		assert.deepEqual(clearedAll.entry.aliases, []);
		assert.equal(clearedAll.entry.processSteps, undefined);
		assert.deepEqual(clearedAll.entry.detailsByCourse, []);
	});
});
