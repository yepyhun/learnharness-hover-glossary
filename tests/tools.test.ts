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
import { LOOKUP_COOLDOWN_MS } from "../src/types.ts";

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
