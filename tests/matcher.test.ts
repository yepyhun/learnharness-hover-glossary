import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
	createGlossaryMatcher,
	isStrictCodeTerm,
	type MatchableEntry,
} from "../src/matcher.ts";
import { MAX_SLUG_LEN } from "../src/types.ts";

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
const HU_ANAFAZIS = "Anaf\u00e1zis";
const HU_ANAFAZIS_A = "Anaf\u00e1zis A";
const HU_ANAFAZIS_B = "Anaf\u00e1zis B";
const HU_SZEPARAZ = "szepar\u00e1z";
const HU_SZEKURIN_PATHWAY = "Szekurin\u2013szepar\u00e1z\u2013kohezin \u00fatvonal";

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

	// Upward-only strictCase: true forces strict; false/undefined auto-classify
	assert.equal(isStrictCodeTerm("Cell", true), true);
	assert.equal(isStrictCodeTerm("COPI", false), true);
	assert.equal(isStrictCodeTerm("Ly", false), true);
	assert.equal(isStrictCodeTerm("Rb"), true);
	assert.equal(isStrictCodeTerm("H\u207a-pump", false), false);
	assert.equal(isStrictCodeTerm("G\u2080\u2013phase", false), false);
	assert.equal(isStrictCodeTerm("SA-\u03b2-gal", false), false);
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

test("D-1 & D-3: 2-pass canonical term > alias priority prevents cross-entry hijacking regardless of order", () => {
	// D-1: Parent entry with dirty legacy sub-phase aliases must NEVER hijack canonical sub-phase entries
	const anaphaseForward: MatchableEntry[] = [
		{
			slug: "anafazis",
			term: HU_ANAFAZIS,
			aliases: [HU_ANAFAZIS_A.toLowerCase(), HU_ANAFAZIS_B.toLowerCase()],
		},
		{ slug: "anafazis-a", term: HU_ANAFAZIS_A },
		{ slug: "anafazis-b", term: HU_ANAFAZIS_B },
	];
	const anaphaseText = `${HU_ANAFAZIS} splits into ${HU_ANAFAZIS_A} and ${HU_ANAFAZIS_B}.`;
	const expectedAnaphase = [
		{ key: "anafazis", text: HU_ANAFAZIS },
		{ key: "anafazis-a", text: HU_ANAFAZIS_A },
		{ key: "anafazis-b", text: HU_ANAFAZIS_B },
	];
	assert.deepEqual(matchedSlices(anaphaseText, anaphaseForward), expectedAnaphase);
	assert.deepEqual(matchedSlices(anaphaseText, [...anaphaseForward].reverse()), expectedAnaphase);

	// D-3: Bundled pathway entry (listed first with alphabetically earlier slug) must NEVER hijack canonical terms
	const pathwayEntries: MatchableEntry[] = [
		{
			slug: "a-bundled-pathway",
			term: HU_SZEKURIN_PATHWAY,
			aliases: ["szekurin", HU_SZEPARAZ, "kohezin"],
		},
		{ slug: "szekurin", term: "Szekurin" },
		{ slug: "szeparaz", term: `Szepar\u00e1z` },
		{ slug: "kohezin", term: "Kohezin" },
	];
	const pathwayText = `Szekurin inhibits ${HU_SZEPARAZ}, protecting kohezin rings.`;
	const expectedPathway = [
		{ key: "szekurin", text: "Szekurin" },
		{ key: "szeparaz", text: HU_SZEPARAZ },
		{ key: "kohezin", text: "kohezin" },
	];
	assert.deepEqual(matchedSlices(pathwayText, pathwayEntries), expectedPathway);
	assert.deepEqual(matchedSlices(pathwayText, [...pathwayEntries].reverse()), expectedPathway);
});

test("D-4 & W-2: canonical term beats strict/auto-strict alias and duplicate-canonical ties are deterministic", () => {
	// Upward-only strictCase: canonical E2F auto-classifies as strict even with strictCase: false,
	// and Rb's alias "E2F" does not inherit strictCase: true or hijack canonical E2F.
	const crossBucketA: MatchableEntry[] = [
		{ slug: "rb", term: "Rb", aliases: ["E2F"], strictCase: true },
		{ slug: "e2f", term: "E2F", strictCase: false },
	];
	const crossBucketB = [...crossBucketA].reverse();
	const text = "E2F activates S-phase when released by Rb.";
	const expected = [
		{ key: "e2f", text: "E2F" },
		{ key: "rb", text: "Rb" },
	];
	assert.deepEqual(matchedSlices(text, crossBucketA), expected);
	assert.deepEqual(matchedSlices(text, crossBucketB), expected);

	// W-2: Duplicate canonical terms resolve deterministically by slug.localeCompare regardless of input order
	const dupForward: MatchableEntry[] = [
		{ slug: "alpha-entry", term: "Cytosol" },
		{ slug: "zeta-entry", term: "Cytosol" },
	];
	const dupReverse = [...dupForward].reverse();
	assert.deepEqual(matchedSlices("Cytosol is aqueous.", dupForward), [
		{ key: "alpha-entry", text: "Cytosol" },
	]);
	assert.deepEqual(matchedSlices("Cytosol is aqueous.", dupReverse), [
		{ key: "alpha-entry", text: "Cytosol" },
	]);
});

test("Property: permutation invariance across 16 deterministic shuffles and prototype-key text safety", () => {
	const corpus: MatchableEntry[] = [
		{ slug: "anaphase", term: "Anaphase", aliases: ["anaphase A", "anaphase B"] },
		{ slug: "anaphase-a", term: "Anaphase A" },
		{ slug: "anaphase-b", term: "Anaphase B" },
		{ slug: "rb", term: "Rb", aliases: ["E2F"], strictCase: true },
		{ slug: "e2f", term: "E2F", strictCase: false },
		{
			slug: "a-bundled-pathway",
			term: "Securin\u2013separase\u2013cohesin pathway",
			aliases: ["securin", "separase", "cohesin"],
		},
		{ slug: "securin", term: "Securin" },
		{ slug: "separase", term: "Separase" },
		{ slug: "cohesin", term: "Cohesin" },
		{ slug: "snare", term: "SNARE", aliases: ["v-SNARE"] },
		{ slug: "v-snare", term: "v-SNARE" },
		{ slug: "dup-alpha", term: "Cytosol" },
		{ slug: "dup-zeta", term: "Cytosol" },
	];

	const sampleText =
		"During Anaphase, Anaphase A and Anaphase B separate chromatids as securin releases separase to cleave cohesin; " +
		"E2F frees from Rb in Cytosol while v-SNARE pairs with SNARE (ignoring __proto__, constructor, and toString).";

	const expected = [
		{ key: "anaphase", text: "Anaphase" },
		{ key: "anaphase-a", text: "Anaphase A" },
		{ key: "anaphase-b", text: "Anaphase B" },
		{ key: "securin", text: "securin" },
		{ key: "separase", text: "separase" },
		{ key: "cohesin", text: "cohesin" },
		{ key: "e2f", text: "E2F" },
		{ key: "rb", text: "Rb" },
		{ key: "dup-alpha", text: "Cytosol" },
		{ key: "v-snare", text: "v-SNARE" },
		{ key: "snare", text: "SNARE" },
	];

	// Deterministic seeded Fisher-Yates (LCG) across 16 permutations (forward, reverse, + 14 seeded shuffles)
	const makePerm = (seed: number): MatchableEntry[] => {
		const arr = [...corpus];
		let state = seed >>> 0;
		for (let i = arr.length - 1; i > 0; i--) {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			const j = state % (i + 1);
			const tmp = arr[i]!;
			arr[i] = arr[j]!;
			arr[j] = tmp;
		}
		return arr;
	};

	const permutations: MatchableEntry[][] = [
		corpus,
		[...corpus].reverse(),
		...Array.from({ length: 14 }, (_, idx) => makePerm(1337 + idx * 7919)),
	];
	assert.equal(permutations.length, 16);

	const baselineRanges = createGlossaryMatcher(corpus).matchText(sampleText);
	assert.deepEqual(
		baselineRanges.map((r) => ({ key: r.key, text: sampleText.slice(r.start, r.end) })),
		expected,
	);

	for (let p = 0; p < permutations.length; p++) {
		const ranges = createGlossaryMatcher(permutations[p]!).matchText(sampleText);
		assert.deepEqual(ranges, baselineRanges, `permutation #${p} produced divergent spans/slugs`);
		for (let i = 1; i < ranges.length; i++) {
			assert.ok(ranges[i - 1]!.end <= ranges[i]!.start, `permutation #${p} produced overlapping spans`);
		}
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

test("leading/trailing stripped symbols in aliases never collapse into unrelated bare words", () => {
	const entries: MatchableEntry[] = [
		{
			slug: "plus-end",
			term: "+ end",
			aliases: ["+ side", "+ border", "+-end", "$+$ end", "border-"],
		},
		{
			slug: "minus-end",
			term: "\u2212 end",
			aliases: ["- end", "-side", "\u2212 border"],
		},
		{
			slug: "ca2-ion",
			term: "Ca2+",
		},
		{
			slug: "ca2-channels",
			term: "Ca2+ channels",
		},
		{
			slug: "g1-s",
			term: "G1/S",
		},
		{
			slug: "v-snare",
			term: "v-SNARE",
		},
		{
			slug: "beta-tubulin",
			term: "\u03b2-tubulin",
		},
		{
			slug: "phagocytosis",
			term: "Phagocytosis",
		},
	];

	const matcher = createGlossaryMatcher(entries);

	// Bare words and >=5-char inflected/suffixed forms MUST NOT match symbol-prefixed/suffixed aliases
	assert.deepEqual(matcher.matchText("located on the inner side and outer sides of the membrane"), []);
	assert.deepEqual(matcher.matchText("located on the inner border and outer borders of the membrane"), []);
	assert.deepEqual(matcher.matchText("near the plain end and ending of the filament"), []);

	// Legitimate symbol/formula/hyphen/Greek/folded terms continue matching identically
	const validText = "Ca2+ flows via Ca2+ channels at G1/S while v-SNARE, \u03b2-tubulin, and phagocytosis act.";
	const hits = matcher.matchText(validText).map((r) => ({ key: r.key, text: validText.slice(r.start, r.end) }));
	assert.deepEqual(hits, [
		{ key: "ca2-ion", text: "Ca2+" },
		{ key: "ca2-channels", text: "Ca2+ channels" },
		{ key: "g1-s", text: "G1/S" },
		{ key: "v-snare", text: "v-SNARE" },
		{ key: "beta-tubulin", text: "\u03b2-tubulin" },
		{ key: "phagocytosis", text: "phagocytosis" },
	]);
});

test("Unicode sub/superscripts, ionic charges, digit formulas (strictCase false), and Greek hyphenated terms match bidirectionally", () => {
	// 1. Bidirectional Unicode subscript/superscript <-> ASCII KaTeX matching with exact UTF-16 offsets
	const subSuperEntries: MatchableEntry[] = [
		{ slug: "co2-incubator", term: "CO\u2082 incubator", strictCase: false },
		{ slug: "g0-phase", term: "G\u2080 phase", strictCase: false },
		{ slug: "h2o", term: "H\u2082O" },
		{ slug: "ca2-strict", term: "Ca\u00b2\u207a" },
		{ slug: "h-pump", term: "H\u207a-pump", strictCase: false },
		{ slug: "ca2-folded", term: "Mg\u00b2\u207a", strictCase: false },
	];

	const asciiText = "Set CO2 incubator during G0 phase with H2O, Ca2+, Mg2+, and H+-pump activity (not H2O2).";
	assert.deepEqual(matchedSlices(asciiText, subSuperEntries), [
		{ key: "co2-incubator", text: "CO2 incubator" },
		{ key: "g0-phase", text: "G0 phase" },
		{ key: "h2o", text: "H2O" },
		{ key: "ca2-strict", text: "Ca2+" },
		{ key: "ca2-folded", text: "Mg2+" },
		{ key: "h-pump", text: "H+-pump" },
	]);

	const unicodeText =
		"Set CO\u2082 incubator during G\u2080 phase with H\u2082O, Ca\u00b2\u207a, Mg\u00b2\u207a, and H\u207a-pump activity (not H\u2082O\u2082).";
	assert.deepEqual(matchedSlices(unicodeText, subSuperEntries), [
		{ key: "co2-incubator", text: "CO\u2082 incubator" },
		{ key: "g0-phase", text: "G\u2080 phase" },
		{ key: "h2o", text: "H\u2082O" },
		{ key: "ca2-strict", text: "Ca\u00b2\u207a" },
		{ key: "ca2-folded", text: "Mg\u00b2\u207a" },
		{ key: "h-pump", text: "H\u207a-pump" },
	]);

	// Reverse direction: ASCII glossary entries match Unicode text
	const asciiEntries: MatchableEntry[] = [
		{ slug: "co2-inc-asc", term: "CO2 incubator", strictCase: false },
		{ slug: "g0-asc", term: "G0-phase", strictCase: false },
		{ slug: "h2o-asc", term: "H2O" },
		{ slug: "ca2-asc", term: "Ca2+", strictCase: false },
		{ slug: "h-pump-asc", term: "H+-pump", strictCase: false },
	];
	const reverseText = "CO\u2082 incubator in G\u2080-phase needs H\u2082O, Ca\u00b2\u207a, and H\u207a-pump.";
	assert.deepEqual(matchedSlices(reverseText, asciiEntries), [
		{ key: "co2-inc-asc", text: "CO\u2082 incubator" },
		{ key: "g0-asc", text: "G\u2080-phase" },
		{ key: "h2o-asc", text: "H\u2082O" },
		{ key: "ca2-asc", text: "Ca\u00b2\u207a" },
		{ key: "h-pump-asc", text: "H\u207a-pump" },
	]);

	// 2. Digit-formula terms (9x2+2, 9x3+0) with strictCase: false & Greek hyphenated terms
	const formulaAndGreekEntries: MatchableEntry[] = [
		{ slug: "axoneme-9x2p2", term: "9\u00d72+2", strictCase: false },
		{ slug: "centriole-9x3p0", term: "9\u00d73+0", strictCase: false },
		{ slug: "tnf-alpha", term: "TNF-\u03b1" },
		{ slug: "sa-beta-gal", term: "SA-\u03b2-gal" },
		{ slug: "beta-oxidation", term: "\u03b2-oxidation", strictCase: false },
		{ slug: "gamma-tubulin", term: "\u03b3-tubulin", strictCase: false },
		{ slug: "bad-dotted", term: "foo. bar", strictCase: false },
		{ slug: "bad-spaced-plus", term: "a + b", strictCase: false },
	];

	const mixedText =
		"The 9\u00d72+2 structure and 9\u00d73+0 triplet work with TNF-\u03b1, TNF-\u03b1-s, SA-\u03b2-gal, \u03b2-oxidation, and \u03b3-tubulin (ignore 9\u00d72+2abc, foo. bar, a + b).";
	assert.deepEqual(matchedSlices(mixedText, formulaAndGreekEntries), [
		{ key: "axoneme-9x2p2", text: "9\u00d72+2" },
		{ key: "centriole-9x3p0", text: "9\u00d73+0" },
		{ key: "tnf-alpha", text: "TNF-\u03b1" },
		{ key: "tnf-alpha", text: "TNF-\u03b1" },
		{ key: "sa-beta-gal", text: "SA-\u03b2-gal" },
		{ key: "beta-oxidation", text: "\u03b2-oxidation" },
		{ key: "gamma-tubulin", text: "\u03b3-tubulin" },
	]);
});

test("P0-2 Alt C: upward-only strictCase blocks short-code FP, rescues prose aliases, and preserves formulas & inflected compounds", () => {
	const entries: MatchableEntry[] = [
		{ slug: "er", term: "Endoplasmic reticulum", aliases: ["ER"], strictCase: false },
		{ slug: "sem", term: "Scanning electron microscopy", aliases: ["SEM"], strictCase: false },
		{ slug: "der", term: "Rough ER", aliases: ["dER"], strictCase: false },
		{ slug: "if", term: "Intermediate filament", aliases: ["IF"], strictCase: false },
		{ slug: "etc", term: "Electron transport chain", aliases: ["ETC"], strictCase: false },
		{ slug: "pm", term: "Plasma membrane", aliases: ["PM"], strictCase: false },
		{ slug: "em", term: "Electron microscopy", aliases: ["EM"], strictCase: false },
		{ slug: "tom", term: "TOM complex", aliases: ["TOM"], strictCase: false },
		{ slug: "tim", term: "TIM complex", aliases: ["TIM"], strictCase: false },
		{ slug: "pas", term: "PAS stain", aliases: ["PAS"], strictCase: false },
		{ slug: "mf", term: "Microfilament", aliases: ["MF"], strictCase: false },
		{ slug: "mt", term: "Microtubule", aliases: ["MT"], strictCase: false },
		{ slug: "ly", term: "Lymphocyte", aliases: ["Ly"], strictCase: false },
		{ slug: "cos", term: "COS cell", aliases: ["COS"], strictCase: false },
		// strictCase: true on canonical only -> prose aliases still route to folded Trie!
		{
			slug: "atp",
			term: "ATP",
			aliases: ["adenosine triphosphate", "hematoxylin\u2013eosin"],
			strictCase: true,
		},
		// Formulas & inflectable hyphen/en-dash compounds with legacy strictCase: false
		{ slug: "axoneme-mul", term: "9\u00d72+2", strictCase: false },
		{ slug: "axoneme-x", term: "9x2+2", strictCase: false },
		{ slug: "h2o", term: "H\u2082O", strictCase: false },
		{ slug: "ca2", term: "Ca\u00b2\u207a", strictCase: false },
		{ slug: "co2", term: "CO\u2082", strictCase: false },
		{ slug: "tnf-a", term: "TNF-\u03b1", strictCase: false },
		{ slug: "g0-fazis", term: "G\u2080-f\u00e1zis", strictCase: false },
		{ slug: "h-pumpa", term: "H\u207a-pumpa", strictCase: false },
		{ slug: "water-hu", term: "v\u00edz", strictCase: false },
		{ slug: "lipid-hu", term: "zs\u00edr", strictCase: false },
	];

	// Dirty case 1: lowercase/accented prose produces 0 FP; exact codes match
	assert.deepEqual(matchedSlices("c\u00e9lba \u00e9r, sem a d\u00e9r", entries), []);
	assert.deepEqual(matchedSlices("ER-ben, SEM, dER-en", entries), [
		{ key: "er", text: "ER" },
		{ key: "sem", text: "SEM" },
		{ key: "der", text: "dER" },
	]);

	// Dirty case 2: 11 short-code prose false positives -> 0; exact uppercase/TitleCase -> 11
	assert.deepEqual(matchedSlices("if etc. 5 pm 2 em Tom Tim pas mf mt ly cos", entries), []);
	assert.deepEqual(matchedSlices("IF ETC PM EM TOM TIM PAS MF MT Ly COS", entries), [
		{ key: "if", text: "IF" },
		{ key: "etc", text: "ETC" },
		{ key: "pm", text: "PM" },
		{ key: "em", text: "EM" },
		{ key: "tom", text: "TOM" },
		{ key: "tim", text: "TIM" },
		{ key: "pas", text: "PAS" },
		{ key: "mf", text: "MF" },
		{ key: "mt", text: "MT" },
		{ key: "ly", text: "Ly" },
		{ key: "cos", text: "COS" },
	]);

	// Rescued prose aliases on strictCase: true entry still match case-insensitively and inflected
	assert.deepEqual(
		matchedSlices("Adenosine triphosphates and Hematoxylin\u2013eosins alongside ATP (not atp).", entries),
		[
			{ key: "atp", text: "Adenosine triphosphates" },
			{ key: "atp", text: "Hematoxylin\u2013eosins" },
			{ key: "atp", text: "ATP" },
		],
	);

	// Dirty case 3: all 10 formula + inflected hyphen/en-dash + short folded words match; 9x2+2abc rejected
	const formulaText =
		"9\u00d72+2, 9x2+2, H\u2082O, Ca\u00b2\u207a, CO\u2082, TNF-\u03b1-s, G\u2080-f\u00e1zisban, G\u2080\u2013f\u00e1zisban, H\u207a-pump\u00e1k, v\u00edz, zs\u00edr; ignore 9\u00d72+2abc.";
	assert.deepEqual(matchedSlices(formulaText, entries), [
		{ key: "axoneme-mul", text: "9\u00d72+2" },
		{ key: "axoneme-x", text: "9x2+2" },
		{ key: "h2o", text: "H\u2082O" },
		{ key: "ca2", text: "Ca\u00b2\u207a" },
		{ key: "co2", text: "CO\u2082" },
		{ key: "tnf-a", text: "TNF-\u03b1" },
		{ key: "g0-fazis", text: "G\u2080-f\u00e1zisban" },
		{ key: "g0-fazis", text: "G\u2080\u2013f\u00e1zisban" },
		{ key: "h-pumpa", text: "H\u207a-pump\u00e1k" },
		{ key: "water-hu", text: "v\u00edz" },
		{ key: "lipid-hu", text: "zs\u00edr" },
	]);
});

test("P1-G3a: bidirectional en-dash (U+2013) <-> hyphen matching with 1:1 UTF-16 offsets and negative guards", () => {
	const entries: MatchableEntry[] = [
		{ slug: "actin-myosin", term: "Actin\u2013myosin" },
		{ slug: "alpha-beta-tubulin", term: "\u03b1\u2013\u03b2-tubulin" },
		{ slug: "head-tail", term: "head\u2013tail" },
		{ slug: "cdk1-cyclin-b", term: "Cdk1\u2013cyclin B" },
		{ slug: "he-stain", term: "H&E", aliases: ["hematoxylin\u2013eosin"], strictCase: true },
		{ slug: "cell-which", term: "cell-which" },
		{ slug: "er", term: "ER" },
		{ slug: "golgi", term: "Golgi" },
		{ slug: "neg-hyphen", term: "- end", aliases: ["\u2013 end", "+ side"] },
	];

	// En-dash in text matches en-dash terms, hyphen in text matches en-dash terms, and vice versa
	const text =
		"Actin\u2013myosin and Actin-myosin; \u03b1\u2013\u03b2-tubulin and \u03b1-\u03b2-tubulin; head\u2013tail and head-tail; " +
		"Cdk1-cyclin B and Cdk1\u2013cyclin B; hematoxylin\u2013eosins; ER\u2013Golgi.";
	const matcher = createGlossaryMatcher(entries);
	const ranges = matcher.matchText(text);
	assert.deepEqual(
		ranges.map((r) => ({ key: r.key, text: text.slice(r.start, r.end) })),
		[
			{ key: "actin-myosin", text: "Actin\u2013myosin" },
			{ key: "actin-myosin", text: "Actin-myosin" },
			{ key: "alpha-beta-tubulin", text: "\u03b1\u2013\u03b2-tubulin" },
			{ key: "alpha-beta-tubulin", text: "\u03b1-\u03b2-tubulin" },
			{ key: "head-tail", text: "head\u2013tail" },
			{ key: "head-tail", text: "head-tail" },
			{ key: "cdk1-cyclin-b", text: "Cdk1-cyclin B" },
			{ key: "cdk1-cyclin-b", text: "Cdk1\u2013cyclin B" },
			{ key: "he-stain", text: "hematoxylin\u2013eosins" },
			{ key: "er", text: "ER" },
			{ key: "golgi", text: "Golgi" },
		],
	);

	// Negatives: leading hyphen/en-dash/plus symbols never collapse to bare words, spaced en-dash never bridges tokens
	assert.deepEqual(matchedSlices("- end, \u2013 end, + side, a cell \u2013 which stays separate", entries), []);
});

test("v1.2.0 D10 (W1 + W5): Unicode self-match (Cl\u207b, \u03b2\u2011blocker, risk\u2011factor), bare minus guard, and dense O(K log K) matcher benchmark", () => {
	// W1: bare 1-char superscript/minus signs MUST NOT classify as strict code
	assert.equal(isStrictCodeTerm("\u207b"), false, "bare superscript minus must not be strict code");
	assert.equal(isStrictCodeTerm("\u2212"), false, "bare Unicode minus must not be strict code");
	assert.equal(isStrictCodeTerm("-"), false, "bare ASCII hyphen must not be strict code");

	// Trailing charge-minus ions classify as strict code
	for (const ion of ["Cl\u207b", "Br\u207b", "F\u207b", "I\u207b", "e\u207b", "Cl-", "Cl\u2212"]) {
		assert.equal(isStrictCodeTerm(ion), true, `expected strict code for anion/charge: ${ion}`);
	}
	// Non-breaking hyphen compounds ending in >=3 lowercase letters stay folded
	assert.equal(isStrictCodeTerm("\u03b2\u2011blocker"), false);
	assert.equal(isStrictCodeTerm("risk\u2011factor"), false);

	const entries: MatchableEntry[] = [
		{ slug: "cl-ion", term: "Cl\u207b" },
		{ slug: "br-ion", term: "Br\u207b" },
		{ slug: "electron", term: "e\u207b" },
		{ slug: "beta-blocker", term: "\u03b2\u2011blocker" },
		{ slug: "risk-factor", term: "risk\u2011factor" },
		{ slug: "er", term: "ER" },
		{ slug: "golgi", term: "Golgi" },
	];

	// Self-match and bidirectional ASCII <-> Unicode match with exact 1:1 UTF-16 offsets
	const text =
		"Cl\u207b and Cl- influx with Br\u207b, e\u207b, \u03b2\u2011blocker, \u03b2-blocker, risk\u2011factor, risk-factor, and ER\u2013Golgi (ignore Cl-dependent and cl-).";
	assert.deepEqual(matchedSlices(text, entries), [
		{ key: "cl-ion", text: "Cl\u207b" },
		{ key: "cl-ion", text: "Cl-" },
		{ key: "br-ion", text: "Br\u207b" },
		{ key: "electron", text: "e\u207b" },
		{ key: "beta-blocker", text: "\u03b2\u2011blocker" },
		{ key: "beta-blocker", text: "\u03b2-blocker" },
		{ key: "risk-factor", text: "risk\u2011factor" },
		{ key: "risk-factor", text: "risk-factor" },
		{ key: "er", text: "ER" },
		{ key: "golgi", text: "Golgi" },
	]);

	// W5: Adversarial quadratic workload: 8,000 short matches preceding 8,000 longer matches
	// In O(k^2) splice insertion, inserting 8k long spans at the end followed by 8k short spans at index 0..7999
	// shifts ~64M array elements (~150-500ms+). With O(k log k) segment tree, it stays fast and exact!
	const denseEntries: MatchableEntry[] = [
		{ slug: "short-aa", term: "ATP" },
		{ slug: "long-bb", term: "Mitokondrium" },
		{ slug: "combo-ab", term: "Mitokondrium ATP" },
	];
	const denseMatcher = createGlossaryMatcher(denseEntries);
	const denseText = `${"ATP ".repeat(8000)}${"Mitokondrium ".repeat(8000)}`;

	// Warmup once
	const denseWarm = denseMatcher.matchText(denseText);
	assert.equal(denseWarm.length, 16_000, "must accept all 16,000 non-overlapping dense matches");
	for (let i = 1; i < denseWarm.length; i++) {
		assert.ok(denseWarm[i - 1]!.end <= denseWarm[i]!.start, "dense matches must remain strictly sorted and non-overlapping");
	}
	assert.equal(denseWarm[0]!.key, "short-aa");
	assert.equal(denseWarm[7999]!.key, "short-aa");
	assert.equal(denseWarm[8000]!.key, "long-bb");
	assert.equal(denseWarm[15999]!.key, "long-bb");

	const runs = 3;
	const t0 = performance.now();
	for (let r = 0; r < runs; r++) {
		denseMatcher.matchText(denseText);
	}
	const denseAvgMs = (performance.now() - t0) / runs;
	console.log(`[bench] dense 16k-span adversarial matcher avg: ${denseAvgMs.toFixed(2)} ms/run (${denseText.length} chars)`);
	assert.ok(denseAvgMs < 80, `Expected dense 16k-span matcher < 80ms/run (O(k log k)), got ${denseAvgMs.toFixed(2)}ms/run`);

	// Also verify overlap resolution parity on > 64 overlapping candidates (combo beats short+long)
	const overlapDense = "Mitokondrium ATP ".repeat(100);
	const overlapHits = denseMatcher.matchText(overlapDense);
	assert.equal(overlapHits.length, 100);
	assert.ok(overlapHits.every((h) => h.key === "combo-ab" && overlapDense.slice(h.start, h.end) === "Mitokondrium ATP"));
});

test("v1.3.0 P-1 (MK-6): zero lost senses & constructor order-independence across N=2..5 colliding senses", () => {
	const baseEntries: MatchableEntry[] = [
		{ slug: "vec-la", term: "Vector", courseTags: ["Linear Algebra"], chatIds: ["chat-la"], updatedAt: "2026-07-01T10:00:00.000Z" },
		{ slug: "vec-eco", term: "Vector", courseTags: ["Ecology"], chatIds: ["chat-eco"], updatedAt: "2026-07-02T10:00:00.000Z" },
		{ slug: "vec-cs", term: "Dynamic Array", aliases: ["Vector"], courseTags: ["Data Structures"], chatIds: ["chat-cs"], updatedAt: "2026-07-03T10:00:00.000Z" },
		{ slug: "vec-phys", term: "Vector", courseTags: ["Physics"], chatIds: ["chat-phys"], updatedAt: "2026-07-04T10:00:00.000Z" },
		{ slug: "vec-bio", term: "Cloning Vector", aliases: ["Vector"], courseTags: ["Genetics"], chatIds: ["chat-bio"], updatedAt: "2026-07-05T10:00:00.000Z" },
	];

	const contexts = [
		undefined,
		{ chatId: "chat-la" },
		{ chatId: "chat-cs" },
		{ courseTags: ["Physics"] },
		{ chatId: "chat-unseen", courseTags: ["Ecology"] },
	];

	for (let n = 2; n <= 5; n++) {
		const slice = baseEntries.slice(0, n);
		const permutations = [
			slice,
			[...slice].reverse(),
			[...slice.slice(1), slice[0]!],
		];
		for (const ctx of contexts) {
			const expected = createGlossaryMatcher(permutations[0]!).matchTextDetailed("Inspect the Vector carefully.", ctx)[0]!;
			assert.equal(expected.candidateSlugs.length, n, `MK-6: N=${n} must retain all ${n} colliding senses`);
			for (const perm of permutations.slice(1)) {
				const actual = createGlossaryMatcher(perm).matchTextDetailed("Inspect the Vector carefully.", ctx)[0]!;
				assert.deepEqual(actual.candidateSlugs, expected.candidateSlugs, "ranking must be strictly order-independent");
			}
		}
	}

	// Mixed strict + folded collision on exact same span ("ATP" strict vs "atp" folded)
	const mixed = createGlossaryMatcher([
		{ slug: "atp-strict", term: "ATP", strictCase: true, chatIds: ["chat-1"] },
		{ slug: "atp-alias", term: "Adenosine triphosphate", aliases: ["ATP"], chatIds: ["chat-2"] },
	]);
	const mixedHit = mixed.matchTextDetailed("Cells spend ATP rapidly.", { chatId: "chat-2" })[0]!;
	assert.deepEqual(mixedHit.candidateSlugs, ["atp-alias", "atp-strict"]);
});

test("v1.3.0 P-2 (MK-7) & P-3: 6-level ranking totality, generic tag exclusion, muted-fallback guard & inflected span resolution", () => {
	// Level 1: chatId beats courseTags & isCanonical (when competing entry is scoped to another chat)
	const m1 = createGlossaryMatcher([
		{ slug: "echo-canon", term: "Echo", courseTags: ["Acoustics"], chatIds: ["chat-1"], updatedAt: "2026-07-10T00:00:00.000Z" },
		{ slug: "reflection-alias", term: "Reflection", aliases: ["Echo"], courseTags: ["Optics"], chatIds: ["chat-2"], updatedAt: "2026-07-01T00:00:00.000Z" },
	]);
	assert.deepEqual(
		m1.matchTextDetailed("Observe the Echo.", { chatId: "chat-2", courseTags: ["Acoustics"] })[0]!.candidateSlugs,
		["reflection-alias", "echo-canon"],
		"MK-7: active chatId must beat other-chat canonical & courseTag",
	);
	assert.deepEqual(
		m1.matchTextDetailed("Observe the Echo.", { chatId: "chat-3" })[0]!.candidateSlugs,
		["echo-canon", "reflection-alias"],
		"in unseen chat, canonical beats alias",
	);

	// Regression (BLOCKER-1): when activeChatId has 0 hits, unscoped global canonical (chatIds: []) MUST NOT hijack courseTags/recency!
	const mUnseenChat = createGlossaryMatcher([
		{
			slug: "vector-la",
			term: "Vector",
			courseTags: ["Linear Algebra"],
			chatIds: [],
			updatedAt: "2026-07-01T00:00:00.000Z",
		},
		{
			slug: "vector-eco",
			term: "Vector",
			courseTags: ["Ecology"],
			chatIds: ["chat-eco-1"],
			updatedAt: "2026-07-10T00:00:00.000Z",
		},
	]);
	assert.deepEqual(
		mUnseenChat.matchTextDetailed("Track the Vector.", { chatId: "chat-eco-2", courseTags: ["Ecology"] })[0]!.candidateSlugs,
		["vector-eco", "vector-la"],
		"unscoped entry must not outrank matching courseTag/newer sense when activeChatId has 0 hits",
	);
	assert.deepEqual(
		mUnseenChat.matchTextDetailed("Track the Vector.", { chatId: "chat-eco-2" })[0]!.candidateSlugs,
		["vector-eco", "vector-la"],
		"unscoped older entry must not outrank newer entry via Tier 1 when activeChatId has 0 hits",
	);
	// Meanwhile, when activeChatId DOES have a hit, global-canonical anti-hijack still protects unscoped canonical from active-chat alias
	const mGlobalProtect = createGlossaryMatcher([
		{ slug: "anaphase-a", term: "Anaphase A", chatIds: [] },
		{ slug: "anaphase", term: "Anaphase", aliases: ["Anaphase A"], chatIds: ["chat-bio"] },
	]);
	assert.deepEqual(
		mGlobalProtect.matchTextDetailed("Enter Anaphase A.", { chatId: "chat-bio" })[0]!.candidateSlugs,
		["anaphase-a", "anaphase"],
		"global-canonical anti-hijack still holds when activeChatId has an alias hit",
	);

	// Level 2: non-generic courseTags beats canonical/updatedAt; generic "General"/"Knowledge Graph" NEVER trigger Tier 2
	const m2 = createGlossaryMatcher([
		{ slug: "a-generic", term: "Kernel", courseTags: ["General", "Knowledge Graph"], updatedAt: "2026-07-10T00:00:00.000Z" },
		{ slug: "b-os", term: "OS Core", aliases: ["Kernel"], courseTags: ["Operating Systems"], updatedAt: "2026-07-01T00:00:00.000Z" },
	]);
	assert.equal(
		m2.matchText("The Kernel runs.", { courseTags: ["Operating Systems"] })[0]!.key,
		"b-os",
		"non-generic courseTag beats canonical",
	);
	assert.equal(
		m2.matchText("The Kernel runs.", { courseTags: ["General", "Knowledge Graph"] })[0]!.key,
		"a-generic",
		"generic courseTags must never boost Tier 2",
	);

	// Level 4/5/6: isStrict > updatedAt DESC > slug ASC
	const m3 = createGlossaryMatcher([
		{ slug: "a-folded", term: "Matrix", updatedAt: "2026-07-10T00:00:00.000Z" },
		{ slug: "z-strict", term: "Matrix", strictCase: true, updatedAt: "2026-07-01T00:00:00.000Z" },
	]);
	assert.deepEqual(m3.matchTextDetailed("Invert Matrix now.")[0]!.candidateSlugs, ["z-strict", "a-folded"]);

	const m4 = createGlossaryMatcher([
		{ slug: "b-newer", term: "Vector", updatedAt: "2026-07-05T00:00:00.000Z" },
		{ slug: "a-older", term: "Vector", updatedAt: "2026-07-01T00:00:00.000Z" },
	]);
	assert.deepEqual(m4.matchTextDetailed("Scale Vector.")[0]!.candidateSlugs, ["b-newer", "a-older"]);

	const m5 = createGlossaryMatcher([
		{ slug: "b-tie", term: "Vector" },
		{ slug: "a-tie", term: "Vector" },
	]);
	assert.deepEqual(m5.matchTextDetailed("Scale Vector.")[0]!.candidateSlugs, ["a-tie", "b-tie"]);

	// P-3: Inflected span resolution + muted-fallback guard in BOTH branches of resolveCandidatesForSpan
	const mInflect = createGlossaryMatcher([
		{ slug: "vec-la", term: "Vector", chatIds: ["chat-la"] },
		{ slug: "vec-eco", term: "Vector", chatIds: ["chat-eco"] },
		{ slug: "vec-muted", term: "Vector", chatIds: ["chat-eco"], muted: true },
	]);
	assert.deepEqual(
		mInflect.resolveCandidatesForSpan("vectors", "vec-la", { chatId: "chat-eco" }),
		["vec-eco", "vec-la"],
		"P-3: inflected span must rank all active senses for live chatId",
	);
	assert.deepEqual(
		mInflect.resolveCandidatesForSpan("vectors", "vec-muted", { chatId: "chat-eco" }),
		["vec-eco", "vec-la"],
		"muted fallbackKey must never leak on full-span hit branch",
	);
	assert.deepEqual(
		mInflect.resolveCandidatesForSpan("unmatched-text", "vec-muted", { chatId: "chat-eco" }),
		[],
		"muted fallbackKey must never leak on fallback branch",
	);
});

test("v1.3.0 P-4: O(N) perf budget (< 5ms on 8,000+ chars with 100 colliding terms) & host key invariants", () => {
	const entries: MatchableEntry[] = [];
	for (let i = 0; i < 50; i++) {
		const word = `Concept${String(i).padStart(2, "0")}`;
		entries.push({ slug: `c-${i}-a`, term: word, chatIds: ["chat-1"], courseTags: ["Course A"] });
		entries.push({ slug: `c-${i}-b`, term: word, chatIds: ["chat-2"], courseTags: ["Course B"] });
	}
	const matcher = createGlossaryMatcher(entries);
	const sentence = entries
		.filter((_, idx) => idx % 2 === 0)
		.map((e) => `${e.term} interacts cleanly with standard academic prose.`)
		.join(" ");
	const longText = sentence.repeat(3);
	assert.ok(longText.length >= 8000);

	// Warmup
	const detailed = matcher.matchTextDetailed(longText, { chatId: "chat-2" });
	assert.equal(detailed.length, 150);
	for (let i = 0; i < detailed.length; i++) {
		const d = detailed[i]!;
		assert.ok(d.key.length > 0 && d.key.length <= MAX_SLUG_LEN && d.key.length <= 256);
		assert.equal(d.key.includes("\0"), false);
		assert.equal(d.candidateSlugs.length, 2);
		assert.equal(d.key.endsWith("-b"), true);
		if (i > 0) assert.ok(detailed[i - 1]!.end <= d.start);
	}

	const runs = 5;
	const t0 = performance.now();
	for (let r = 0; r < runs; r++) {
		matcher.matchTextDetailed(longText, { chatId: "chat-2" });
	}
	const avgMs = (performance.now() - t0) / runs;
	assert.ok(avgMs < 5, `P-4: expected < 5ms/run on 8,000+ chars, got ${avgMs.toFixed(2)}ms`);
});
