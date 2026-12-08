import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { GlossaryStore } from "../src/store.ts";
import {
	GLOSSARY_AGENT_KINDS,
	createGlossaryTools,
} from "../src/tools.ts";
import * as toolsModule from "../src/tools.ts";
import { LOOKUP_COOLDOWN_MS, MAX_QUICK_SUMMARY_LEN } from "../src/types.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-tools-test-"));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
}

test("glossary tools expose plain JSON Schema, required label, and zero prompt instructions (Rev 3)", async () => {
	assert.deepEqual(GLOSSARY_AGENT_KINDS, ["teacher", "prober", "practice"]);
	assert.equal(
		"GLOSSARY_AGENT_INSTRUCTIONS" in toolsModule,
		false,
		"Rev 3 mandates 0 registerInstructions (no GLOSSARY_AGENT_INSTRUCTIONS export)",
	);

	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		const tools = createGlossaryTools({ store, onMutate: () => undefined }, { chatId: "c1", agent: "teacher" });
		assert.deepEqual(
			tools.map((t) => t.name),
			["glossary_upsert", "glossary_search", "glossary_mute"],
		);
		for (const tool of tools) {
			assert.equal(typeof tool.label, "string");
			assert.ok(tool.label.trim().length > 0);
			assert.equal(tool.parameters.type, "object");
			assert.equal(Object.getOwnPropertySymbols(tool.parameters).length, 0, "must use plain JSON Schema (0 typebox)");
		}
	});
});

test("glossary_upsert, glossary_search (with lookupCount & lastLookedUpAt), and glossary_mute", async () => {
	await withTempDir(async (dir) => {
		let clock = Date.parse("2026-07-01T12:00:00.000Z");
		const store = new GlossaryStore(dir, { now: () => clock });
		store.load();
		let mutations = 0;

		const tools = createGlossaryTools(
			{ store, onMutate: () => { mutations++; } },
			{ chatId: "chat-bio", agent: "teacher" },
		);
		const upsert = tools.find((t) => t.name === "glossary_upsert")!;
		const search = tools.find((t) => t.name === "glossary_search")!;
		const mute = tools.find((t) => t.name === "glossary_mute")!;

		// Upsert concept & process
		const up1 = await upsert.execute("tc-1", {
			term: "Glycolysis",
			kind: "process",
			quickSummary: "Cytosolic pathway splitting glucose into two pyruvate molecules.",
			processSteps: ["Glucose -> G6P", "Cleavage to G3P", "Payoff to pyruvate"],
			courseTag: "Biochemistry",
			detail: "Produces net 2 ATP and 2 NADH.",
		});
		assert.equal((up1.details as { ok: boolean }).ok, true);
		assert.equal(mutations, 1);

		await upsert.execute("tc-2", {
			term: "COPI",
			kind: "concept",
			quickSummary: "Coat complex mediating retrograde Golgi-to-ER transport.",
			courseTag: "Cell Biology",
		});
		assert.equal(mutations, 2);

		// Record 3 lookups across 30-min windows
		for (let i = 0; i < 3; i++) {
			await store.recordLookup("copi");
			clock += LOOKUP_COOLDOWN_MS + 1000;
		}
		await store.recordLookup("glycolysis");

		// Search sorted by most_looked_up exposes lookupCount & lastLookedUpAt
		const searchRes = await search.execute("tc-3", {
			sortBy: "most_looked_up",
			minLookupCount: 1,
		});
		const details = searchRes.details as {
			totalMatching: number;
			results: Array<{ slug: string; lookupCount: number; lastLookedUpAt?: string }>;
		};
		assert.equal(details.totalMatching, 2);
		assert.equal(details.results[0]!.slug, "copi");
		assert.equal(details.results[0]!.lookupCount, 3);
		assert.ok(details.results[0]!.lastLookedUpAt);
		assert.equal(details.results[1]!.slug, "glycolysis");
		assert.equal(details.results[1]!.lookupCount, 1);

		// Mute COPI -> excluded from default search, included when includeMuted: true
		await mute.execute("tc-4", { term: "COPI", muted: true });
		assert.equal(mutations, 3);
		const activeOnly = (await search.execute("tc-5", { query: "COPI" })).details as { results: unknown[] };
		assert.equal(activeOnly.results.length, 0);
		const withMuted = (await search.execute("tc-6", { query: "COPI", includeMuted: true })).details as {
			results: Array<{ slug: string; muted: boolean }>;
		};
		assert.equal(withMuted.results.length, 1);
		assert.equal(withMuted.results[0]!.muted, true);
	});
});

test("tools reject invalid inputs, prototype keys, unknown slugs, and aborted signals", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		const tools = createGlossaryTools(
			{ store, onMutate: () => undefined },
			{ chatId: "chat-1", agent: "prober" },
		);
		const upsert = tools.find((t) => t.name === "glossary_upsert")!;
		const mute = tools.find((t) => t.name === "glossary_mute")!;

		await assert.rejects(() => upsert.execute("t1", { term: "", quickSummary: "x" }), /non-empty/);
		await assert.rejects(() => upsert.execute("t2", { term: "ATP", quickSummary: "" }), /non-empty/);
		await assert.rejects(
			() => upsert.execute("t3", { term: "ATP", quickSummary: "Energy", kind: "invalid" }),
			/concept/,
		);
		await assert.rejects(
			() => upsert.execute("t4", { term: "A".repeat(125), quickSummary: "Too long" }),
			/<= 120/,
		);
		await assert.rejects(() => mute.execute("t5", {}), /Provide either slug or term/);
		await assert.rejects(() => mute.execute("t6", { slug: "__proto__", muted: true }), /Forbidden slug/);
		await assert.rejects(() => mute.execute("t7", { slug: "missing-term", muted: true }), /not found/);

		const abortCtrl = new AbortController();
		abortCtrl.abort();
		await assert.rejects(
			() => upsert.execute("t8", { term: "ATP", quickSummary: "Energy" }, abortCtrl.signal),
			/aborted/i,
		);
	});
});

test("B-1 & B-2: glossary_upsert schema uses <= 120, offloads overflow quickSummary to detail, tags llm, protects user", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		const tools = createGlossaryTools(
			{ store, onMutate: () => undefined },
			{ chatId: "chat-parity", agent: "teacher" },
		);
		const upsert = tools.find((t) => t.name === "glossary_upsert")!;

		// Schema reflects <= 120 and never mentions 220
		const props = upsert.parameters.properties as Record<string, { description?: string }>;
		assert.ok(props.quickSummary?.description?.includes(`${MAX_QUICK_SUMMARY_LEN}`));
		assert.equal(props.quickSummary?.description?.includes("220"), false);

		// Overflow quickSummary > 120 with absent or blank detail offloads full text to detail
		const longSummary =
			"Detailed tool summary exceeding one hundred twenty characters so the full explanation is preserved inside course notes while quickSummary clamps cleanly.";
		assert.ok(longSummary.length > MAX_QUICK_SUMMARY_LEN);

		await upsert.execute("ov-1", {
			term: "Sec61",
			quickSummary: longSummary,
			courseTag: "Cell Biology",
		});
		const sec61 = store.get("sec61")!;
		assert.ok(sec61.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(sec61.summaryOrigin, "llm");
		assert.equal(sec61.detailsByCourse.length, 1);
		assert.equal(sec61.detailsByCourse[0]!.markdown, longSummary);

		await upsert.execute("ov-2", {
			term: "Sec62",
			quickSummary: longSummary,
			detail: "   ",
		});
		const sec62 = store.get("sec62")!;
		assert.equal(sec62.detailsByCourse.length, 1);
		assert.equal(sec62.detailsByCourse[0]!.markdown, longSummary);

		// Explicit detail is NOT overwritten by overflow quickSummary
		await upsert.execute("ov-3", {
			term: "Sec63",
			quickSummary: longSummary,
			detail: "Explicit structured detail.",
		});
		const sec63 = store.get("sec63")!;
		assert.ok(sec63.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(sec63.detailsByCourse.length, 1);
		assert.equal(sec63.detailsByCourse[0]!.markdown, "Explicit structured detail.");

		// B-1: glossary_upsert ("llm", no preserveExistingSummary) MUST NEVER overwrite an existing "user" summary
		await store.upsert({
			term: "KDEL",
			quickSummary: "User flash cue for ER return tag.",
			summaryOrigin: "user",
		});
		await upsert.execute("ov-4", {
			term: "KDEL",
			quickSummary: "LLM replacement attempt.",
			detail: "Recognized by KDEL receptor in cis-Golgi.",
			courseTag: "Cell Biology",
		});
		const kdel = store.get("kdel")!;
		assert.equal(kdel.quickSummary, "User flash cue for ER return tag.");
		assert.equal(kdel.summaryOrigin, "user");
		assert.equal(kdel.detailsByCourse.length, 1);

		// Seeded entry IS upgraded by glossary_upsert
		await store.upsert({
			term: "SRP",
			quickSummary: "Seeded SRP text.",
			summaryOrigin: "seed",
		});
		await upsert.execute("ov-5", {
			term: "SRP",
			quickSummary: "Escort complex that pauses translation and docks ribosomes on the ER.",
		});
		const srp = store.get("srp")!;
		assert.equal(srp.quickSummary, "Escort complex that pauses translation and docks ribosomes on the ER.");
		assert.equal(srp.summaryOrigin, "llm");
	});
});

test("Boundaries (119/120/121 + whitespace collapse) in glossary_upsert overflow offload", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		const tools = createGlossaryTools(
			{ store, onMutate: () => undefined },
			{ chatId: "chat-bounds", agent: "teacher" },
		);
		const upsert = tools.find((t) => t.name === "glossary_upsert")!;

		const s119 = "a".repeat(119);
		const s120 = "b".repeat(120);
		const s121 = "c".repeat(121);
		const ws120Raw = `${"d".repeat(118)}   x`; // raw 122, normalized 120 -> NO offload
		const ws121Raw = `${"e".repeat(119)}   x`; // raw 123, normalized 121 -> OFFLOAD normalized 121

		await upsert.execute("b-119", { term: "Bound119", quickSummary: s119 });
		await upsert.execute("b-120", { term: "Bound120", quickSummary: s120 });
		await upsert.execute("b-121", { term: "Bound121", quickSummary: s121 });
		await upsert.execute("b-ws120", { term: "BoundWs120", quickSummary: ws120Raw });
		await upsert.execute("b-ws121", { term: "BoundWs121", quickSummary: ws121Raw });

		assert.equal(store.get("bound119")!.quickSummary, s119);
		assert.equal(store.get("bound119")!.detailsByCourse.length, 0);

		assert.equal(store.get("bound120")!.quickSummary, s120);
		assert.equal(store.get("bound120")!.detailsByCourse.length, 0);

		assert.ok(store.get("bound121")!.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(store.get("bound121")!.detailsByCourse.length, 1);
		assert.equal(store.get("bound121")!.detailsByCourse[0]!.markdown, s121);

		assert.equal(store.get("boundws120")!.quickSummary, `${"d".repeat(118)} x`);
		assert.equal(store.get("boundws120")!.detailsByCourse.length, 0);

		assert.ok(store.get("boundws121")!.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(store.get("boundws121")!.detailsByCourse.length, 1);
		assert.equal(store.get("boundws121")!.detailsByCourse[0]!.markdown, `${"e".repeat(119)} x`);
	});
});
