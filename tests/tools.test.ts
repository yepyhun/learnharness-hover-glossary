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
import { LOOKUP_COOLDOWN_MS, MAX_QUICK_SUMMARY_LEN, MAX_SENSE_LABEL_LEN } from "../src/types.ts";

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

test("B-1 & B-2: glossary_upsert schema uses <= 180, expands acronyms, expects detail, offloads overflow quickSummary to detail, tags llm, protects user", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		const tools = createGlossaryTools(
			{ store, onMutate: () => undefined },
			{ chatId: "chat-parity", agent: "teacher" },
		);
		const upsert = tools.find((t) => t.name === "glossary_upsert")!;

		// Schema reflects <= 180, keeps essential domain terms, expands acronyms, expects non-optional detail, and never mentions 220
		const props = upsert.parameters.properties as Record<string, { description?: string }>;
		assert.ok(props.quickSummary?.description?.includes(`${MAX_QUICK_SUMMARY_LEN}`));
		assert.equal(props.quickSummary?.description?.includes("220"), false);
		assert.match(props.quickSummary?.description ?? "", /essential domain terms/i);
		assert.match(props.quickSummary?.description ?? "", /standalone canonical/i);
		assert.match(props.quickSummary?.description ?? "", /tautolog/i);
		assert.match(props.quickSummary?.description ?? "", /single-turn incidental/i);
		assert.match(props.quickSummary?.description ?? "", /acronyms or abbreviations/i);
		assert.match(props.quickSummary?.description ?? "", /expanding what the letters stand for/i);
		assert.match(props.quickSummary?.description ?? "", /aim for <= 140 chars on regular terms/i);
		assert.equal(/\boptional\b/i.test(props.detail?.description ?? ""), false, "detail description must not mark detail as optional");
		assert.match(props.detail?.description ?? "", /always provide/i);
		assert.match(props.detail?.description ?? "", /broader domain identity/i);
		assert.match(props.detail?.description ?? "", /expand on quickSummary/i);

		// Overflow quickSummary > 180 with absent or blank detail offloads full text to detail
		const longSummary =
			"Detailed tool summary exceeding one hundred eighty characters so the full scientific explanation is preserved safely inside detailed notes while quickSummary clamps down cleanly to the hover cap.";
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

test("Boundaries (179/180/181 + whitespace collapse) in glossary_upsert overflow offload", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		const tools = createGlossaryTools(
			{ store, onMutate: () => undefined },
			{ chatId: "chat-bounds", agent: "teacher" },
		);
		const upsert = tools.find((t) => t.name === "glossary_upsert")!;

		assert.equal(MAX_QUICK_SUMMARY_LEN, 180);
		const s179 = "a".repeat(MAX_QUICK_SUMMARY_LEN - 1);
		const s180 = "b".repeat(MAX_QUICK_SUMMARY_LEN);
		const s181 = "c".repeat(MAX_QUICK_SUMMARY_LEN + 1);
		const ws180Raw = `${"d".repeat(MAX_QUICK_SUMMARY_LEN - 2)}   x`; // raw 182, normalized 180 -> NO offload
		const ws181Raw = `${"e".repeat(MAX_QUICK_SUMMARY_LEN - 1)}   x`; // raw 183, normalized 181 -> OFFLOAD normalized 181

		await upsert.execute("b-179", { term: "Bound179", quickSummary: s179 });
		await upsert.execute("b-180", { term: "Bound180", quickSummary: s180 });
		await upsert.execute("b-181", { term: "Bound181", quickSummary: s181 });
		await upsert.execute("b-ws180", { term: "BoundWs180", quickSummary: ws180Raw });
		await upsert.execute("b-ws181", { term: "BoundWs181", quickSummary: ws181Raw });

		assert.equal(store.get("bound179")!.quickSummary, s179);
		assert.equal(store.get("bound179")!.detailsByCourse.length, 0);

		assert.equal(store.get("bound180")!.quickSummary, s180);
		assert.equal(store.get("bound180")!.detailsByCourse.length, 0);

		assert.ok(store.get("bound181")!.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(store.get("bound181")!.detailsByCourse.length, 1);
		assert.equal(store.get("bound181")!.detailsByCourse[0]!.markdown, s181);

		assert.equal(store.get("boundws180")!.quickSummary, `${"d".repeat(MAX_QUICK_SUMMARY_LEN - 2)} x`);
		assert.equal(store.get("boundws180")!.detailsByCourse.length, 0);

		assert.ok(store.get("boundws181")!.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
		assert.equal(store.get("boundws181")!.detailsByCourse.length, 1);
		assert.equal(store.get("boundws181")!.detailsByCourse[0]!.markdown, `${"e".repeat(MAX_QUICK_SUMMARY_LEN - 1)} x`);
	});
});

test("v1.3.0 MK-10 & BLOCKER-5: senseLabel in upsert/search and polysemy-safe chat-aware glossary_mute", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		let mutCount = 0;

		const toolsChat1 = createGlossaryTools({ store, onMutate: () => { mutCount++; } }, { chatId: "chat-la", agent: "teacher" });
		const toolsChat2 = createGlossaryTools({ store, onMutate: () => { mutCount++; } }, { chatId: "chat-eco", agent: "teacher" });
		const toolsChat3 = createGlossaryTools({ store, onMutate: () => { mutCount++; } }, { chatId: "chat-neutral", agent: "teacher" });

		const upsert1 = toolsChat1.find((t) => t.name === "glossary_upsert")!;
		const upsert2 = toolsChat2.find((t) => t.name === "glossary_upsert")!;
		const search3 = toolsChat3.find((t) => t.name === "glossary_search")!;
		const mute2 = toolsChat2.find((t) => t.name === "glossary_mute")!;
		const mute3 = toolsChat3.find((t) => t.name === "glossary_mute")!;

		// Upsert two distinct senses via glossary_upsert with senseLabel
		const r1 = await upsert1.execute("u1", {
			term: "Vector",
			senseLabel: "Linear algebra",
			quickSummary: "Ordered tuple with magnitude and direction.",
		});
		const r2 = await upsert2.execute("u2", {
			term: "Vector",
			senseLabel: "Ecology",
			kind: "process",
			quickSummary: "Organism transmitting a pathogen between hosts.",
		});
		const slugLa = (r1.details as { entry: { slug: string } }).entry.slug;
		const slugEco = (r2.details as { entry: { slug: string } }).entry.slug;
		assert.notEqual(slugLa, slugEco);

		// Search matches senseLabel and renders [senseLabel]
		const searchRes = await search3.execute("s1", { query: "ecology" });
		const searchDetails = searchRes.details as { results: Array<{ slug: string; senseLabel?: string }> };
		assert.equal(searchDetails.results.length, 1);
		assert.equal(searchDetails.results[0]!.slug, slugEco);
		assert.equal(searchDetails.results[0]!.senseLabel, "Ecology");
		assert.ok(searchRes.content[0]!.text.includes("[Ecology]"));

		// MK-10: Neutral chat glossary_mute({ term: "Vector" }) returns ambiguous: true and mutates NEITHER
		const prevMut = mutCount;
		const ambig = await mute3.execute("m-ambig", { term: "Vector" });
		const ambigDetails = ambig.details as {
			ok: boolean;
			ambiguous: boolean;
			candidates: Array<{ slug: string; senseLabel?: string; muted: boolean }>;
		};
		assert.equal(ambigDetails.ok, false);
		assert.equal(ambigDetails.ambiguous, true);
		assert.equal(ambigDetails.candidates.length, 2);
		assert.ok(ambigDetails.candidates.every((c) => typeof c.muted === "boolean"));
		assert.equal(mutCount, prevMut, "MK-10: ambiguous mute must not mutate store");
		assert.equal(store.get(slugLa)!.muted, false);
		assert.equal(store.get(slugEco)!.muted, false);

		// Matching chat disambiguates automatically
		await mute2.execute("m-chat2", { term: "Vector", muted: true });
		assert.equal(store.get(slugEco)!.muted, true);
		assert.equal(store.get(slugLa)!.muted, false);

		// Explicit senseLabel disambiguates in neutral chat
		await mute3.execute("m-sense", { term: "Vector", senseLabel: "Linear algebra", muted: true });
		assert.equal(store.get(slugLa)!.muted, true);

		// Validation: non-string or over-length senseLabel rejected; non-matching senseLabel throws not found without muting sibling
		await assert.rejects(() => mute3.execute("m-bad1", { term: "Vector", senseLabel: 123 }), /senseLabel must be a string/);
		await assert.rejects(
			() => mute3.execute("m-bad2", { term: "Vector", senseLabel: "x".repeat(MAX_SENSE_LABEL_LEN + 1) }),
			new RegExp(`<= ${MAX_SENSE_LABEL_LEN}`),
		);
		await assert.rejects(
			() => mute3.execute("m-bad3", { term: "Vector", senseLabel: "Nonexistent", muted: false }),
			/not found/i,
		);
		assert.equal(store.get(slugLa)!.muted, true, "failed senseLabel lookup must never mutate sibling");

		// BLOCKER-5: "CO" never collides with "Co" in glossary_mute({ term })
		await upsert1.execute("u-co", { term: "Co", strictCase: true, quickSummary: "Cobalt element." });
		await assert.rejects(() => mute3.execute("m-co-upper", { term: "CO", muted: true }), /not found/i);
		assert.equal(store.get("co")!.muted, false, "CO must never mute Co");
	});
});

test("Track A T-T1: UPSERT_SCHEMA enforces alias/detail hygiene and glossary_upsert strips canonical-colliding aliases end-to-end", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		const tools = createGlossaryTools(
			{ store, onMutate: () => undefined },
			{ chatId: "chat-guard", agent: "teacher" },
		);
		const upsert = tools.find((t) => t.name === "glossary_upsert")!;
		const props = upsert.parameters.properties as Record<string, { description?: string }>;

		// Schema descriptions enforce alias exclusion, headword focus, and inline jargon explanation (without "optional" on detail)
		const aliasDesc = props.aliases?.description ?? "";
		assert.match(aliasDesc, /distinct co-concepts/i);
		assert.match(aliasDesc, /sibling items/i);
		assert.match(aliasDesc, /contrasted partners/i);

		const detailDesc = props.detail?.description ?? "";
		assert.equal(/\boptional\b/i.test(detailDesc), false, "detail description must not include optional");
		assert.match(detailDesc, /headword-focused/i);
		assert.match(detailDesc, /checklists/i);
		assert.match(detailDesc, /jargon inline/i);

		// End-to-end tool execution strips alias colliding with an existing canonical term
		await upsert.execute("t-rep-1", {
			term: "Repetition",
			senseLabel: "Active listening",
			quickSummary: "Repeating a speaker's exact words to confirm attention.",
			detail: "Headword-focused explanation of verbatim repetition during clinical interviews.",
			courseTag: "Clinical Communication",
		});
		await upsert.execute("t-echo-1", {
			term: "Echoing technique",
			senseLabel: "Active listening",
			quickSummary: "Mirroring the speaker's final words to prompt further detail.",
			detail: "Headword-focused explanation of echoing the final phrase.",
			courseTag: "Clinical Communication",
		});
		const res = await upsert.execute("t-echo-2", {
			term: "Echoing technique",
			senseLabel: "Active listening",
			aliases: ["echoing", "Repetition"],
			quickSummary: "Mirroring the speaker's final words to prompt further detail.",
			detail: "Headword-focused explanation of echoing the final phrase.",
			courseTag: "Clinical Communication",
		});
		const saved = (res.details as { entry: { slug: string; aliases: string[] } }).entry;
		assert.deepEqual(saved.aliases, ["echoing"]);
		assert.deepEqual(store.get(saved.slug)?.aliases, ["echoing"]);
	});
});
