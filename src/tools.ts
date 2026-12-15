/**
 * Agent-facing plugin tools (plain JSON Schema, 0 external runtime dependencies).
 * Exposed to teacher, prober, and practice native agents via ctx.registerTools.
 */
import type {
	AgentTool,
	PluginAgentKind,
	PluginToolContext,
} from "learnharness-plugin-api";
import { foldSenseLabel, type GlossaryStore } from "./store.ts";
import {
	MAX_ALIASES,
	MAX_DETAIL_MARKDOWN_LEN,
	MAX_PROCESS_STEPS,
	MAX_QUICK_SUMMARY_LEN,
	MAX_SENSE_LABEL_LEN,
	MAX_TERM_LEN,
	clampMarkdown,
	extractCourseTags,
	foldText,
	isForbiddenKey,
	slugifyTerm,
	type GlossaryKind,
} from "./types.ts";

export const GLOSSARY_AGENT_KINDS: PluginAgentKind[] = ["teacher", "prober", "practice"];

const UPSERT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		term: {
			type: "string",
			description: `Single atomic canonical term or process name (one entry per distinct concept, sub-phase, or variant; max ${MAX_TERM_LEN} chars).`,
		},
		senseLabel: {
			type: "string",
			description: `Optional concise 2-4 word context/framework label to disambiguate polysemous terms (max ${MAX_SENSE_LABEL_LEN} chars). Always pass when a term has multiple meanings.`,
		},
		kind: {
			type: "string",
			enum: ["concept", "process"],
			description: "Whether the entry is a concept or a multi-step process.",
		},
		quickSummary: {
			type: "string",
			description: `Standalone canonical hover essence stating what the concept physically or functionally IS (structure, mechanism, or defining criterion) and its core role in clear language with essential domain terms (aim for <= 140 chars on regular terms; <= ${MAX_QUICK_SUMMARY_LEN} chars max). For acronyms or abbreviations, start by expanding what the letters stand for (plus the learner's language equivalent if different) before the concise essence. Never write circular tautologies or single-turn incidental framing; put turn-specific analogies or parallels in detail.`,
		},
		aliases: {
			type: "array",
			items: { type: "string" },
			description: `Optional true synonyms, abbreviations, or alternate spellings of this exact headword only — never include distinct co-concepts, sibling items from a list, or contrasted partners (max ${MAX_ALIASES}).`,
		},
		strictCase: {
			type: "boolean",
			description: "Force case-sensitive matching for ambiguous short codes.",
		},
		processSteps: {
			type: "array",
			items: { type: "string" },
			description: `Ordered steps when kind is process (max ${MAX_PROCESS_STEPS}).`,
		},
		detail: {
			type: "string",
			description: `Always provide for every substantive entry: fuller, headword-focused Markdown explanation for the clicked full view. Ground detail first in the headword's broader domain identity (its own structure, main roles, mechanisms, and concise contrasts — never narrow solely to the current turn's angle, and never dump broader sibling or flashcard checklists when the headword is only one item in a list), then briefly connect lesson-specific context; briefly explain any referenced technical jargon inline rather than leaving unexplained bare keyword bullets; expand on quickSummary rather than repeating it (<= ${MAX_DETAIL_MARKDOWN_LEN} chars).`,
		},
		courseTag: {
			type: "string",
			description: "Optional course or semester label for detail history.",
		},
		excerpt: {
			type: "string",
			description: "Optional brief excerpt from the current conversation.",
		},
	},
	required: ["term", "quickSummary"],
};

const SEARCH_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		query: {
			type: "string",
			description: "Optional search string matching term, aliases, summary, or course details.",
		},
		courseTag: {
			type: "string",
			description: "Optional course/semester filter.",
		},
		includeMuted: {
			type: "boolean",
			description: "Include muted terms (default false).",
		},
		sortBy: {
			type: "string",
			enum: ["relevance", "most_looked_up", "updated"],
			description: "Sort order (default relevance).",
		},
		minLookupCount: {
			type: "integer",
			minimum: 0,
			description: "Minimum lookupCount threshold (e.g. 3 for frequently looked up terms).",
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: 50,
			description: "Maximum results to return (default 20).",
		},
	},
};

const MUTE_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		slug: {
			type: "string",
			description: "Entry slug to mute or unmute.",
		},
		term: {
			type: "string",
			description: "Alternative to slug: term name to resolve to a slug.",
		},
		senseLabel: {
			type: "string",
			description: `Optional senseLabel to disambiguate when muting by term (max ${MAX_SENSE_LABEL_LEN} chars).`,
		},
		muted: {
			type: "boolean",
			description: "True to hide inline highlights (default true), false to unmute.",
		},
	},
};

export interface GlossaryToolDeps {
	store: GlossaryStore;
	onMutate: () => void;
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Tool arguments must be a JSON object");
	}
	return value as Record<string, unknown>;
}

export function createGlossaryTools(
	deps: GlossaryToolDeps,
	context: PluginToolContext,
): AgentTool[] {
	const upsertTool: AgentTool = {
		name: "glossary_upsert",
		label: "Save Glossary Entry",
		description: "Create or update a Hover Glossary entry (concept or multi-step process) for inline hover definitions. Pass senseLabel when a term has multiple meanings across frameworks or disciplines.",
		parameters: UPSERT_SCHEMA,
		async execute(_toolCallId, rawParams, signal) {
			if (signal?.aborted) throw new Error("Tool call aborted");
			const params = asRecord(rawParams);

			if (typeof params.term !== "string" || !params.term.trim()) {
				throw new Error("term must be a non-empty string");
			}
			const term = params.term.trim();
			if (term.length > MAX_TERM_LEN) {
				throw new Error(`term must be <= ${MAX_TERM_LEN} characters`);
			}
			let senseLabel: string | undefined;
			if (params.senseLabel !== undefined) {
				if (typeof params.senseLabel !== "string") {
					throw new Error("senseLabel must be a string");
				}
				const trimmedSense = params.senseLabel.replace(/\s+/g, " ").trim();
				if (trimmedSense.length > MAX_SENSE_LABEL_LEN) {
					throw new Error(`senseLabel must be <= ${MAX_SENSE_LABEL_LEN} characters`);
				}
				if (trimmedSense) senseLabel = trimmedSense;
			}
			if (typeof params.quickSummary !== "string" || !params.quickSummary.trim()) {
				throw new Error("quickSummary must be a non-empty string");
			}
			if (params.kind !== undefined && params.kind !== "concept" && params.kind !== "process") {
				throw new Error('kind must be "concept" or "process"');
			}
			if (params.aliases !== undefined && !Array.isArray(params.aliases)) {
				throw new Error("aliases must be an array of strings");
			}
			if (params.processSteps !== undefined && !Array.isArray(params.processSteps)) {
				throw new Error("processSteps must be an array of strings");
			}
			if (params.strictCase !== undefined && typeof params.strictCase !== "boolean") {
				throw new Error("strictCase must be a boolean");
			}
			if (params.detail !== undefined && typeof params.detail !== "string") {
				throw new Error("detail must be a string");
			}
			if (params.courseTag !== undefined && typeof params.courseTag !== "string") {
				throw new Error("courseTag must be a string");
			}

			const aliases = Array.isArray(params.aliases)
				? params.aliases
						.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
						.slice(0, MAX_ALIASES)
				: undefined;
			const processSteps = Array.isArray(params.processSteps)
				? params.processSteps
						.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
						.slice(0, MAX_PROCESS_STEPS)
				: undefined;

			const rawSummary = params.quickSummary.replace(/\s+/g, " ").trim();
			const explicitDetail =
				typeof params.detail === "string" && params.detail.trim()
					? clampMarkdown(params.detail, MAX_DETAIL_MARKDOWN_LEN)
					: undefined;
			const detail =
				explicitDetail ??
				(rawSummary.length > MAX_QUICK_SUMMARY_LEN
					? clampMarkdown(rawSummary, MAX_DETAIL_MARKDOWN_LEN)
					: undefined);

			const res = await deps.store.upsert({
				term,
				...(senseLabel ? { senseLabel } : {}),
				kind: params.kind as GlossaryKind | undefined,
				quickSummary: rawSummary,
				summaryOrigin: "llm",
				aliases,
				strictCase: params.strictCase as boolean | undefined,
				processSteps,
				detail,
				courseTag: typeof params.courseTag === "string" ? params.courseTag : undefined,
				source: {
					chatId: context.chatId,
					courseTag: typeof params.courseTag === "string" ? params.courseTag : undefined,
					excerpt: typeof params.excerpt === "string" ? params.excerpt : undefined,
				},
			});
			deps.onMutate();

			return {
				content: [
					{
						type: "text",
						text: `${res.created ? "Added" : "Updated"} glossary entry "${res.entry.term}" (slug: ${res.entry.slug}, kind: ${res.entry.kind}).`,
					},
				],
				details: {
					ok: true,
					created: res.created,
					entry: res.entry,
				},
			};
		},
	};

	const searchTool: AgentTool = {
		name: "glossary_search",
		label: "Search Glossary",
		description: "Search Hover Glossary entries, including learner lookupCount and lastLookedUpAt analytics.",
		parameters: SEARCH_SCHEMA,
		async execute(_toolCallId, rawParams, signal) {
			if (signal?.aborted) throw new Error("Tool call aborted");
			const params = rawParams === undefined || rawParams === null ? {} : asRecord(rawParams);

			const query = typeof params.query === "string" ? foldText(params.query.trim()) : "";
			const courseTagFilter = typeof params.courseTag === "string" ? foldText(params.courseTag.trim()) : "";
			const includeMuted = params.includeMuted === true;
			const sortBy = params.sortBy === "most_looked_up" || params.sortBy === "updated"
				? params.sortBy
				: "relevance";
			const minLookupCount =
				typeof params.minLookupCount === "number" && Number.isInteger(params.minLookupCount) && params.minLookupCount >= 0
					? params.minLookupCount
					: 0;
			const limit =
				typeof params.limit === "number" && Number.isInteger(params.limit)
					? Math.max(1, Math.min(50, params.limit))
					: 20;

			const allEntries = deps.store.listEntries();
			const scored = allEntries
				.filter((entry) => {
					if (!includeMuted && entry.muted) return false;
					if (entry.lookupCount < minLookupCount) return false;
					if (courseTagFilter) {
						const tags = extractCourseTags(entry).map((t) => foldText(t));
						if (!tags.some((t) => t.includes(courseTagFilter))) return false;
					}
					return true;
				})
				.map((entry) => {
					if (!query) return { entry, score: 1 };
					const termFolded = foldText(entry.term);
					const senseFolded = entry.senseLabel ? foldText(entry.senseLabel) : "";
					const aliasFolded = entry.aliases.map((a) => foldText(a));
					const summaryFolded = foldText(entry.quickSummary);
					const detailsFolded = entry.detailsByCourse.map((d) => foldText(`${d.courseTag} ${d.markdown}`)).join(" ");

					let score = 0;
					if (termFolded === query || entry.slug === query) score = 100;
					else if (aliasFolded.includes(query)) score = 90;
					else if (termFolded.startsWith(query)) score = 80;
					else if (senseFolded && senseFolded.includes(query)) score = 70;
					else if (termFolded.includes(query)) score = 60;
					else if (aliasFolded.some((a) => a.includes(query))) score = 50;
					else if (summaryFolded.includes(query)) score = 30;
					else if (detailsFolded.includes(query)) score = 20;
					return { entry, score };
				})
				.filter((item) => item.score > 0);

			scored.sort((a, b) => {
				if (sortBy === "most_looked_up") {
					if (b.entry.lookupCount !== a.entry.lookupCount) {
						return b.entry.lookupCount - a.entry.lookupCount;
					}
					const aTs = a.entry.lastLookedUpAt ? Date.parse(a.entry.lastLookedUpAt) : 0;
					const bTs = b.entry.lastLookedUpAt ? Date.parse(b.entry.lastLookedUpAt) : 0;
					if (bTs !== aTs) return bTs - aTs;
					return a.entry.term.localeCompare(b.entry.term);
				}
				if (sortBy === "updated") {
					return Date.parse(b.entry.updatedAt) - Date.parse(a.entry.updatedAt);
				}
				if (b.score !== a.score) return b.score - a.score;
				if (b.entry.lookupCount !== a.entry.lookupCount) return b.entry.lookupCount - a.entry.lookupCount;
				return a.entry.term.localeCompare(b.entry.term);
			});

			const results = scored.slice(0, limit).map(({ entry }) => ({
				slug: entry.slug,
				term: entry.term,
				...(entry.senseLabel ? { senseLabel: entry.senseLabel } : {}),
				kind: entry.kind,
				aliases: entry.aliases,
				quickSummary: entry.quickSummary,
				...(entry.processSteps ? { processSteps: entry.processSteps } : {}),
				courseTags: extractCourseTags(entry),
				muted: entry.muted,
				lookupCount: entry.lookupCount,
				...(entry.lastLookedUpAt ? { lastLookedUpAt: entry.lastLookedUpAt } : {}),
			}));

			const summaryLines = results.map(
				(r) =>
					`- ${r.term}${r.senseLabel ? ` [${r.senseLabel}]` : ""} (${r.slug}, ${r.kind}, lookups: ${r.lookupCount}${r.lastLookedUpAt ? `, last: ${r.lastLookedUpAt}` : ""}${r.muted ? ", muted" : ""}): ${r.quickSummary}`,
			);

			return {
				content: [
					{
						type: "text",
						text:
							results.length > 0
								? `Found ${results.length} glossary entr${results.length === 1 ? "y" : "ies"}:\n${summaryLines.join("\n")}`
								: "No matching glossary entries found.",
					},
				],
				details: {
					totalMatching: scored.length,
					results,
				},
			};
		},
	};

	const muteTool: AgentTool = {
		name: "glossary_mute",
		label: "Mute Glossary Entry",
		description: "Mute or unmute a Hover Glossary term so it is hidden from or restored to inline highlights.",
		parameters: MUTE_SCHEMA,
		async execute(_toolCallId, rawParams, signal) {
			if (signal?.aborted) throw new Error("Tool call aborted");
			const params = asRecord(rawParams);

			const muted = params.muted === undefined ? true : params.muted;
			if (typeof muted !== "boolean") {
				throw new Error("muted must be a boolean");
			}

			let senseLabelFilter: string | undefined;
			if (params.senseLabel !== undefined) {
				if (typeof params.senseLabel !== "string") {
					throw new Error("senseLabel must be a string");
				}
				const trimmedSense = params.senseLabel.replace(/\s+/g, " ").trim();
				if (trimmedSense.length > MAX_SENSE_LABEL_LEN) {
					throw new Error(`senseLabel must be <= ${MAX_SENSE_LABEL_LEN} characters`);
				}
				if (trimmedSense) senseLabelFilter = trimmedSense;
			}

			let targetSlug: string | undefined;
			if (typeof params.slug === "string" && params.slug.trim()) {
				const s = params.slug.trim();
				if (isForbiddenKey(s)) throw new Error(`Forbidden slug: ${s}`);
				targetSlug = s;
			} else if (typeof params.term === "string" && params.term.trim()) {
				const rawTerm = params.term.trim();
				let matches = deps.store.findByCanonicalTerm(rawTerm);
				if (senseLabelFilter) {
					const targetFolded = foldSenseLabel(senseLabelFilter);
					matches = matches.filter(
						(m) => Boolean(m.senseLabel && foldSenseLabel(m.senseLabel) === targetFolded),
					);
				}
				if (matches.length === 0) {
					const fallbackSlug = slugifyTerm(rawTerm);
					if (deps.store.get(fallbackSlug)) {
						throw new Error(
							`Glossary entry not found: ${rawTerm}${senseLabelFilter ? ` [${senseLabelFilter}]` : ""}`,
						);
					}
					targetSlug = fallbackSlug;
				} else if (matches.length === 1) {
					targetSlug = matches[0]!.slug;
				} else {
					const chatMatches = context.chatId
						? matches.filter((m) => m.sources.some((s) => s.chatId === context.chatId))
						: [];
					if (chatMatches.length === 1) {
						targetSlug = chatMatches[0]!.slug;
					} else {
						const candidates = matches.map((m) => ({
							slug: m.slug,
							term: m.term,
							...(m.senseLabel ? { senseLabel: m.senseLabel } : {}),
							quickSummary: m.quickSummary,
							muted: m.muted,
						}));
						return {
							content: [
								{
									type: "text",
									text: `Multiple glossary senses match "${rawTerm}". Call glossary_mute with a specific slug:\n${candidates.map((c) => `- ${c.slug}: ${c.term}${c.senseLabel ? ` [${c.senseLabel}]` : ""} \u2014 ${c.quickSummary}`).join("\n")}`,
								},
							],
							details: {
								ok: false,
								ambiguous: true,
								candidates,
							},
						};
					}
				}
			} else {
				throw new Error("Provide either slug or term");
			}

			const res = await deps.store.setMuted(targetSlug, muted);
			deps.onMutate();

			return {
				content: [
					{
						type: "text",
						text: `${res.entry.muted ? "Muted" : "Unmuted"} glossary entry "${res.entry.term}" (${res.entry.slug}).`,
					},
				],
				details: {
					ok: true,
					entry: res.entry,
				},
			};
		},
	};

	return [upsertTool, searchTool, muteTool];
}
