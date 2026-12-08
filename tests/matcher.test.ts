import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
	createGlossaryMatcher,
	isStrictCodeTerm,
	type MatchableEntry,
} from "../src/matcher.ts";

// Note: Hungarian/Greek/German diacritics use \uXXXX escapes so runtime UTF-16
// strings are exact multilingual STEM fixtures while source remains strict ASCII.
const HU_LIZOSZOMA = "Lizosz\u00f3ma";
const HU_LIZOSZOMABA = "lizosz\u00f3m\u00e1ba";
const HU_LIZOSZOMALIS = "lizosz\u00f3m\u00e1lis";
const HU_KONST_SZEK = "konstitut\u00edv szekr\u00e9ci\u00f3";
const HU_KONST_SZEK_VAL = "konstitut\u00edv szekr\u00e9ci\u00f3val";
const HU_SZEKRECIO = "szekr\u00e9ci\u00f3";
const HU_KONST_DOT_SZEK = "konstitut\u00edv. Szekr\u00e9ci\u00f3";
const HU_KONST_COMMA_SZEK = "konstitut\u00edv, szekr\u00e9ci\u00f3";
const HU_KLATRIN_TERM = "klatrin-medi\u00e1lt endocit\u00f3zis";
const HU_KLATRIN_INFLECT = "klatrin-medi\u00e1lt endocit\u00f3zissal";
const HU_ATPAZ = "ATP\u00e1z";
const HU_ERO = "er\u0151";
const HU_SZEMELY = "szem\u00e9ly";
const HU_MITOKONDRIALIS = "mitokondri\u00e1lis";
const HU_MITOKONDRIALISAN = "mitokondri\u00e1lisan";
const ALPHA_HELIX = "\u03b1-helix";
const ALPHA_HELIXEK = "\u03b1-helixek";
const DE_STRASSE = "Stra\u00dfe";

function matchedSlices(text: string, entries: MatchableEntry[]): Array<{ key: string; text: string }> {
	const matcher = createGlossaryMatcher(entries);
	return matcher.matchText(text).map((r) => ({
		key: r.key,
		text: text.slice(r.start, r.end),
	}));
}

test("auto-strict classifier routes acronyms, mixed-case, and formulas accurately", () => {
	for (const strict of [
		"ER", "COPI", "COPII", "SNARE", "NADPH", "FADH2", "M6P", "TGN", "ATP",
		"dER", "mRNA", "cAMP", "pH", "v-SNARE", "NaCl",
		"p53", "G1/S", "Ca2+", "H2O", "IL-6",
	]) {
		assert.equal(isStrictCodeTerm(strict), true, `expected strict: ${strict}`);
	}

	for (const folded of [
		"Cell", "Sejt", "Szem", "Vitamin B12", "Ca2+ channels", "p53 pathways",
		ALPHA_HELIX, "cis-Golgi", HU_LIZOSZOMA, HU_KONST_SZEK, HU_KLATRIN_TERM,
	]) {
		assert.equal(isStrictCodeTerm(folded), false, `expected folded: ${folded}`);
	}

	// Explicit strictCase override
	assert.equal(isStrictCodeTerm("Cell", true), true);
	assert.equal(isStrictCodeTerm("COPI", false), false);
});

test("dirty case 1: bounded prefix inflection and short-word guard", () => {
	const entries: MatchableEntry[] = [
		{ slug: "lizoszoma", term: HU_LIZOSZOMA },
		{ slug: "szem", term: "Szem" },
		{ slug: "cell", term: "Cell" },
		{ slug: "sejt", term: "Sejt" },
	];

	assert.deepEqual(
		matchedSlices(`Enzymes travel to ${HU_LIZOSZOMABA} via ${HU_LIZOSZOMALIS} sorting.`, entries),
		[
			{ key: "lizoszoma", text: HU_LIZOSZOMABA },
			{ key: "lizoszoma", text: HU_LIZOSZOMALIS },
		],
	);

	// L=4 < 5: exact case-insensitive match, never inflected prefix
	assert.deepEqual(
		matchedSlices(`A szem and Szem differ from ${HU_SZEMELY}; every cell and sejt divides.`, entries),
		[
			{ key: "szem", text: "szem" },
			{ key: "szem", text: "Szem" },
			{ key: "cell", text: "cell" },
			{ key: "sejt", text: "sejt" },
		],
	);
});

test("dirty case 2: multi-word space/hyphen edges and punctuation breaks", () => {
	const entries: MatchableEntry[] = [
		{ slug: "konstitutiv-szekrecio", term: HU_KONST_SZEK },
		{ slug: "szekrecio", term: HU_SZEKRECIO },
		{ slug: "klatrin-endocitozis", term: HU_KLATRIN_TERM },
		{ slug: "alpha-helix", term: ALPHA_HELIX },
		{ slug: "cis-golgi", term: "cis-Golgi" },
	];

	// Longest multi-word beats shorter tail word
	assert.deepEqual(
		matchedSlices(`Transport proceeds via ${HU_KONST_SZEK_VAL} continuously.`, entries),
		[{ key: "konstitutiv-szekrecio", text: HU_KONST_SZEK_VAL }],
	);

	// Punctuation breaks inter-token edge (. and ,)
	assert.deepEqual(
		matchedSlices(`${HU_KONST_DOT_SZEK} and ${HU_KONST_COMMA_SZEK}.`, entries),
		[
			{ key: "szekrecio", text: `Szekr\u00e9ci\u00f3` },
			{ key: "szekrecio", text: HU_SZEKRECIO },
		],
	);

	// Hyphen-joined multi-word phrases with final inflection
	assert.deepEqual(
		matchedSlices(
			`Uptake uses ${HU_KLATRIN_INFLECT}; ${ALPHA_HELIXEK} fold in cis-Golgiban.`,
			entries,
		),
		[
			{ key: "klatrin-endocitozis", text: HU_KLATRIN_INFLECT },
			{ key: "alpha-helix", text: ALPHA_HELIXEK },
			{ key: "cis-golgi", text: "cis-Golgiban" },
		],
	);

	// Space does not satisfy hyphen edge
	assert.deepEqual(matchedSlices("\u03b1 helix without hyphen", entries), []);
});

test("dirty case 3: strict-code collisions and Unicode alphanumeric boundaries", () => {
	const entries: MatchableEntry[] = [
		{ slug: "er", term: "ER" },
		{ slug: "der", term: "dER" },
		{ slug: "copi", term: "COPI" },
		{ slug: "copii", term: "COPII" },
		{ slug: "snare", term: "SNARE" },
		{ slug: "v-snare", term: "v-SNARE" },
		{ slug: "atp", term: "ATP" },
		{ slug: "m6p", term: "M6P" },
		{ slug: "nadph", term: "NADPH" },
		{ slug: "fadh2", term: "FADH2" },
		{ slug: "mrna", term: "mRNA" },
		{ slug: "camp", term: "cAMP" },
		{ slug: "ph", term: "pH" },
		{ slug: "nacl", term: "NaCl" },
		{ slug: "il-6", term: "IL-6" },
		{ slug: "g1-s", term: "G1/S" },
	];

	// COPI-val vs COPII, SNARE vs snare vs v-SNARE
	assert.deepEqual(
		matchedSlices("COPI-val returns to ER-be while COPII buds; SNARE and v-SNARE beat snare.", entries),
		[
			{ key: "copi", text: "COPI" },
			{ key: "er", text: "ER" },
			{ key: "copii", text: "COPII" },
			{ key: "snare", text: "SNARE" },
			{ key: "v-snare", text: "v-SNARE" },
		],
	);

	// ATP NEVER matches inside ATPaz (Unicode \p{L} right boundary), matches ATP-t
	assert.deepEqual(
		matchedSlices(`${HU_ATPAZ} hydrolyzes ATP and ATP-t.`, entries),
		[
			{ key: "atp", text: "ATP" },
			{ key: "atp", text: "ATP" },
		],
	);

	// ER rejects ero, per, foo-ER, and does NOT hijack dER
	assert.deepEqual(
		matchedSlices(`No ${HU_ERO} per foo-ER, only dER and ER-be.`, entries),
		[
			{ key: "der", text: "dER" },
			{ key: "er", text: "ER" },
		],
	);

	// M6P-t and M6P-receptor (lowercase after hyphen allows strict code match)
	assert.deepEqual(
		matchedSlices("M6P-t binds M6P-receptor with NADPH, FADH2, mRNA, cAMP, pH, NaCl, IL-6, G1/S.", entries),
		[
			{ key: "m6p", text: "M6P" },
			{ key: "m6p", text: "M6P" },
			{ key: "nadph", text: "NADPH" },
			{ key: "fadh2", text: "FADH2" },
			{ key: "mrna", text: "mRNA" },
			{ key: "camp", text: "cAMP" },
			{ key: "ph", text: "pH" },
			{ key: "nacl", text: "NaCl" },
			{ key: "il-6", text: "IL-6" },
			{ key: "g1-s", text: "G1/S" },
		],
	);

	// When M6P-receptor is also a term, longest-match-first picks M6P-receptor over M6P
	const withReceptor: MatchableEntry[] = [
		...entries,
		{ slug: "m6p-receptor", term: "M6P-receptor" },
	];
	assert.deepEqual(
		matchedSlices("M6P-t binds M6P-receptorok.", withReceptor),
		[
			{ key: "m6p", text: "M6P" },
			{ key: "m6p-receptor", text: "M6P-receptorok" },
		],
	);
});

test("dirty case 4: multi-word STEM phrases (+ and / inside tokens), aliases, sharp-S offsets, muted", () => {
	const entries: MatchableEntry[] = [
		{ slug: "vitamin-b12", term: "Vitamin B12" },
		{ slug: "ca2-channels", term: "Ca2+ channels" },
		{ slug: "ca2", term: "Ca2+" },
		{ slug: "p53-pathways", term: "p53 pathways" },
		{ slug: "mitokondrium", term: "Mitokondrium", aliases: [HU_MITOKONDRIALIS] },
		{ slug: "strasse", term: "Strasse" },
		{ slug: "muted-term", term: "Glycolysis", muted: true },
	];

	assert.deepEqual(
		matchedSlices(
			`Check vitamin b12, Ca2+ channels, p53 pathways, ${HU_MITOKONDRIALISAN}, and Glycolysis.`,
			entries,
		),
		[
			{ key: "vitamin-b12", text: "vitamin b12" },
			{ key: "ca2-channels", text: "Ca2+ channels" },
			{ key: "p53-pathways", text: "p53 pathways" },
			{ key: "mitokondrium", text: HU_MITOKONDRIALISAN },
		],
	);

	// Exact UTF-16 offset preservation across sharp-S length expansion (1 char -> 2 chars)
	const deText = `Die ${DE_STRASSE} hat Ca2+ channels.`;
	const deMatches = matchedSlices(deText, entries);
	assert.deepEqual(deMatches, [
		{ key: "strasse", text: DE_STRASSE },
		{ key: "ca2-channels", text: "Ca2+ channels" },
	]);
});

test("BLOCKER #4 regression: slash separator, word+word split, G1/S checkpoint, and pure-letter inflection tails", () => {
	const entries: MatchableEntry[] = [
		{ slug: "golgi", term: "Golgi" },
		{ slug: "mitochondria", term: "Mitochondria" },
		{ slug: "er", term: "ER" },
		{ slug: "atp", term: "ATP" },
		{ slug: "g1-s-checkpoint", term: "G1/S checkpoint" },
		{ slug: "ca2-channels", term: "Ca2+ channels" },
		{ slug: "na-k-atpase", term: "Na+/K+ ATPase" },
	];

	// 1. Slash-separated terms match BOTH sides cleanly
	assert.deepEqual(matchedSlices("Golgi/ER exchange", entries), [
		{ key: "golgi", text: "Golgi" },
		{ key: "er", text: "ER" },
	]);
	assert.deepEqual(matchedSlices("mitochondria/ER contact sites", entries), [
		{ key: "mitochondria", text: "mitochondria" },
		{ key: "er", text: "ER" },
	]);

	// 2. Plus-joined terms match BOTH sides cleanly while Ca2+ channels & Na+/K+ ATPase remain intact
	assert.deepEqual(matchedSlices("mitochondria+ATP coupling", entries), [
		{ key: "mitochondria", text: "mitochondria" },
		{ key: "atp", text: "ATP" },
	]);
	assert.deepEqual(matchedSlices("G1/S checkpoint and Ca2+ channels and Na+/K+ ATPase", entries), [
		{ key: "g1-s-checkpoint", text: "G1/S checkpoint" },
		{ key: "ca2-channels", text: "Ca2+ channels" },
		{ key: "na-k-atpase", text: "Na+/K+ ATPase" },
	]);

	// 3. Prefix inflection tails MUST be pure letters (/^\p{L}+$/u): reject digit/symbol tails
	assert.deepEqual(matchedSlices("mitochondria2 and Golgi_1 and mitochondria+", entries), []);
});

test("zero overlapping or nested spans and global longest-match-first ordering", () => {
	const entries: MatchableEntry[] = [
		{ slug: "golgi", term: "Golgi" },
		{ slug: "golgi-apparatus", term: "Golgi apparatus" },
		{ slug: "apparatus", term: "apparatus" },
	];
	const text = "Proteins exit the Golgi apparatus after sorting in Golgi.";
	const ranges = createGlossaryMatcher(entries).matchText(text);

	assert.deepEqual(
		ranges.map((r) => ({ key: r.key, text: text.slice(r.start, r.end) })),
		[
			{ key: "golgi-apparatus", text: "Golgi apparatus" },
			{ key: "golgi", text: "Golgi" },
		],
	);

	// Verify strict non-overlap invariant
	for (let i = 1; i < ranges.length; i++) {
		assert.ok(ranges[i - 1]!.end <= ranges[i]!.start);
	}
});

test("benchmark: 1,000-entry Trie matches 2,000-char messages in < 2ms/msg", () => {
	const entries: MatchableEntry[] = [];
	for (let i = 0; i < 1000; i++) {
		if (i % 5 === 0) {
			entries.push({
				slug: `code-${i}`,
				term: `C${i}P`,
				aliases: [`X${i}R`],
			});
		} else {
			entries.push({
				slug: `concept-${i}`,
				term: `Biochemical Pathway${i}`,
				aliases: [`Metabolite${i}ase`],
			});
		}
	}
	entries.push(
		{ slug: "copi", term: "COPI" },
		{ slug: "lizoszoma", term: HU_LIZOSZOMA },
		{ slug: "ca2-channels", term: "Ca2+ channels" },
	);

	const matcher = createGlossaryMatcher(entries);
	const paragraph =
		`During vesicular sorting, COPI-val returns resident proteins while Ca2+ channels open near ${HU_LIZOSZOMABA} ` +
		"and Biochemical Pathway42 interacts with Metabolite87ase and C25P complexes across membranes. ";
	const message = paragraph.repeat(12); // ~2,100 chars
	assert.ok(message.length >= 2000);

	// Warmup JIT
	for (let w = 0; w < 5; w++) {
		matcher.matchText(message);
	}

	const iterations = 30;
	const start = performance.now();
	let totalSpans = 0;
	for (let k = 0; k < iterations; k++) {
		totalSpans += matcher.matchText(message).length;
	}
	const avgMs = (performance.now() - start) / iterations;
	assert.ok(totalSpans > 0);
	assert.ok(
		avgMs < 2.0,
		`Expected 1,000-entry matcher < 2.0ms/msg, got ${avgMs.toFixed(3)}ms/msg`,
	);
	console.log(`[bench] 1000-entry matcher avg: ${avgMs.toFixed(3)} ms/msg (${message.length} chars, ${totalSpans / iterations} spans/msg)`);
});
