import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { GlossaryStore } from "../src/store.ts";
import {
	LOOKUP_COOLDOWN_MS,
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

test("cold start, atomic write + .bak, reload round-trip, quickSummary <= 220 clamp", async () => {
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
