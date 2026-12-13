/**
 * Hover Glossary backend entrypoint (Node CommonJS bundle).
 * Registers RPC handlers, server-event listeners, agent tools, and Stage 1/2/3 extraction.
 */
import type { PluginBackendContext } from "learnharness-plugin-api";
import { GlossaryExtractor, seedFromGraph } from "./extractor.ts";
import { GlossaryStore, loadLocaleOverrides } from "./store.ts";
import {
	GLOSSARY_AGENT_KINDS,
	createGlossaryTools,
} from "./tools.ts";
import {
	GLOSSARY_UPDATED_TOPIC,
	isForbiddenKey,
	type GlossaryCaptureSelectionInput,
	type GlossaryIndexResponse,
	type GlossaryUpdatedEvent,
	type GlossaryUpsertInput,
} from "./types.ts";

function asObject(input: unknown, label: string): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`${label} input must be an object`);
	}
	return input as Record<string, unknown>;
}

function requireSafeSlug(input: unknown, label: string): string {
	const obj = asObject(input, label);
	if (typeof obj.slug !== "string" || !obj.slug.trim()) {
		throw new Error(`${label} requires a non-empty slug`);
	}
	const slug = obj.slug.trim();
	if (isForbiddenKey(slug)) {
		throw new Error(`Forbidden slug: ${slug}`);
	}
	return slug;
}

export interface ActivateBackendOptions {
	debounceMs?: number;
	now?: () => number;
}

export async function activate(
	ctx: PluginBackendContext,
	options: ActivateBackendOptions = {},
): Promise<() => void> {
	let store!: GlossaryStore;
	let syncingForEmit = false;
	const emitUpdated = () => {
		if (ctx.signal.aborted || syncingForEmit) return;
		let count: number;
		let revision: number;
		try {
			syncingForEmit = true;
			count = store.count;
			revision = store.revision;
		} finally {
			syncingForEmit = false;
		}
		const payload: GlossaryUpdatedEvent = {
			revision,
			count,
		};
		ctx.events.emit(GLOSSARY_UPDATED_TOPIC, payload);
	};

	store = new GlossaryStore(ctx.dataDirectory, {
		now: options.now,
		onExternalReload: emitUpdated,
	});
	store.load();

	// Stage 1: zero-LLM idempotent seed from graph nodes
	const seeded = await seedFromGraph(store, ctx.learning, ctx.signal);
	if (ctx.signal.aborted) {
		return () => undefined;
	}
	if (seeded.added > 0) {
		emitUpdated();
	}

	let extractor: GlossaryExtractor | null = null;
	const unregisters: Array<() => void> = [];
	let cleaned = false;
	const dispose = () => {
		if (cleaned) return;
		cleaned = true;
		extractor?.dispose();
		extractor = null;
		for (let i = unregisters.length - 1; i >= 0; i--) {
			try {
				unregisters[i]!();
			} catch {
				// Best-effort cleanup
			}
		}
		unregisters.length = 0;
	};

	try {
		extractor = new GlossaryExtractor({
			store,
			learning: ctx.learning,
			inference: ctx.inference,
			signal: ctx.signal,
			onUpdated: emitUpdated,
			debounceMs: options.debounceMs,
			now: options.now,
		});

		// Read-only index RPC
		unregisters.push(
			ctx.handle("glossary.index", (): GlossaryIndexResponse => {
				const entries = store.listIndex({ notify: false });
				const labels = loadLocaleOverrides(ctx.dataDirectory);
				return {
					revision: store.revision,
					entries,
					...(labels ? { labels } : {}),
					...(store.loadError ? { loadError: store.loadError } : {}),
				};
			}),
		);

		// Strictly read-only single entry fetch (NEVER mutates lookupCount)
		unregisters.push(
			ctx.handle("glossary.get", (input) => {
				const slug = requireSafeSlug(input, "glossary.get");
				return { entry: store.get(slug) };
			}),
		);

		// Create or update glossary entry
		unregisters.push(
			ctx.handle("glossary.upsert", async (input) => {
				const obj = asObject(input, "glossary.upsert");
				const res = await store.upsert(obj as unknown as GlossaryUpsertInput);
				emitUpdated();
				return res;
			}),
		);

		// Mute or unmute entry
		unregisters.push(
			ctx.handle("glossary.mute", async (input) => {
				const obj = asObject(input, "glossary.mute");
				const slug = requireSafeSlug(obj, "glossary.mute");
				if (typeof obj.muted !== "boolean") {
					throw new Error("glossary.mute requires a boolean muted field");
				}
				const res = await store.setMuted(slug, obj.muted);
				emitUpdated();
				return res;
			}),
		);

		// Delete entry
		unregisters.push(
			ctx.handle("glossary.delete", async (input) => {
				const slug = requireSafeSlug(input, "glossary.delete");
				const res = await store.delete(slug);
				if (res.deleted) emitUpdated();
				return res;
			}),
		);

		// SelectionToolbar "+ Glossary" capture
		unregisters.push(
			ctx.handle("glossary.captureSelection", async (input) => {
				const obj = asObject(input, "glossary.captureSelection");
				if (typeof obj.text !== "string" || !obj.text.trim()) {
					throw new Error("glossary.captureSelection requires non-empty text");
				}
				if (!extractor) {
					throw new Error("Plugin backend is no longer active");
				}
				return extractor.captureSelection(obj as unknown as GlossaryCaptureSelectionInput);
			}),
		);

		// Silent lookup tracking (W-R2-1): NEVER emits glossary.updated!
		unregisters.push(
			ctx.handle("glossary.recordLookup", async (input) => {
				if (!input || typeof input !== "object" || Array.isArray(input)) {
					return { recorded: false, reason: "not_found" };
				}
				const slug = (input as { slug?: unknown }).slug;
				if (typeof slug !== "string") {
					return { recorded: false, reason: "not_found" };
				}
				return store.recordLookup(slug);
			}),
		);

		// Native agent tools (Rev 3: 0 registerInstructions — zero prompt bloat)
		unregisters.push(
			ctx.registerTools({
				agents: GLOSSARY_AGENT_KINDS,
				create: (toolCtx) => createGlossaryTools({ store, onMutate: emitUpdated }, toolCtx),
			}),
		);

		// Observe settled turns & side-chats for Stage 2 + Stage 3 background extraction
		unregisters.push(
			ctx.events.on((event) => {
				if (event.type === "turn-settled" || event.type === "side-chats-changed") {
					extractor?.scheduleChat(event.chatId);
				}
			}),
		);

		ctx.cleanup(dispose);
		return dispose;
	} catch (err) {
		dispose();
		throw err;
	}
}
