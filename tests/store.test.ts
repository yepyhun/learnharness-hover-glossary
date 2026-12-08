import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { GlossaryStore, loadLocaleOverrides } from "../src/store.ts";
import {
	LOOKUP_COOLDOWN_MS,
	MAX_LOCALE_LABEL_LEN,
	MAX_QUICK_SUMMARY_LEN,
	slugifyTerm,
} from "../src/types.ts";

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
