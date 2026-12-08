import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type {
	AssistantMessage,
	ChatRecord,
	GraphSnapshot,
	ModelCatalogResponse,
	PluginInference,
	PluginInferenceRequest,
	PluginLearningData,
} from "learnharness-plugin-api";
import {
	GlossaryExtractor,
	resolveExtractionModel,
	seedFromGraph,
} from "../src/extractor.ts";
import { GlossaryStore } from "../src/store.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-extractor-test-"));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
}

function makeCatalog(overrides?: Partial<ModelCatalogResponse>): ModelCatalogResponse {
	return {
		models: [
			{
				id: "cheap-reasoning",
				name: "Cheap Reasoning",
				provider: "openai",
				reasoning: true,
				input: ["text"],
				supportedLevels: ["off", "minimal", "low", "medium", "high"],
				cost: null,
				contextWindow: 128000,
				maxTokens: 4096,
			},
			{
				id: "non-reasoning-fast",
				name: "Non Reasoning",
				provider: "openai",
				reasoning: false,
				input: ["text"],
				supportedLevels: ["off"],
				cost: null,
				contextWindow: 128000,
				maxTokens: 4096,
			},
			{
				id: "claude-cli",
				name: "Claude CLI",
				provider: "claude-code",
				reasoning: true,
				input: ["text"],
				supportedLevels: ["medium", "high"],
				cost: null,
				contextWindow: null,
				maxTokens: null,
			},
		],
		defaults: {
			model: { provider: "openai", id: "cheap-reasoning" },
			thinkingLevel: "high",
		},
		slots: {
			cheap: {
				model: { provider: "openai", id: "cheap-reasoning" },
				thinkingLevel: "low",
			},
			strong: {
				model: { provider: "openai", id: "cheap-reasoning" },
				thinkingLevel: "high",
			},
		},
		providers: [
			{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true },
			{ id: "claude-code", envVar: "", keyPresent: true },
		],
		...overrides,
	};
}

function okJsonResponse(payload: unknown): AssistantMessage {
	return {
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: JSON.stringify(payload) }],
	};
}

test("LH-03 model resolver: clamps low->medium, preserves high, omits for non-reasoning, avoids claude-code", () => {
	// 1. slots.cheap configured with "low" -> clamped up to "medium"
	const r1 = resolveExtractionModel(makeCatalog());
	assert.deepEqual(r1?.model, {
		provider: "openai",
		id: "cheap-reasoning",
		thinkingLevel: "medium",
	});

	// 2. slots.cheap configured with "high" -> preserved (never downgraded)
	const r2 = resolveExtractionModel(
		makeCatalog({
			slots: {
				cheap: { model: { provider: "openai", id: "cheap-reasoning" }, thinkingLevel: "high" },
			},
		}),
	);
	assert.equal(r2?.model.thinkingLevel, "high");

	// 3. Non-reasoning model (supportedLevels: ["off"]) -> thinkingLevel OMITTED
	const r3 = resolveExtractionModel(
		makeCatalog({
			slots: {
				cheap: { model: { provider: "openai", id: "non-reasoning-fast" }, thinkingLevel: "off" },
			},
		}),
	);
	assert.deepEqual(r3?.model, { provider: "openai", id: "non-reasoning-fast" });
	assert.equal("thinkingLevel" in (r3?.model ?? {}), false);

	// 4. Skips claude-code in slots.cheap when a non-claude-code model is available
	const r4 = resolveExtractionModel(
		makeCatalog({
			slots: {
				cheap: { model: { provider: "claude-code", id: "claude-cli" }, thinkingLevel: "medium" },
				strong: { model: { provider: "openai", id: "cheap-reasoning" }, thinkingLevel: "medium" },
			},
		}),
	);
	assert.equal(r4?.model.provider, "openai");

	// 5. Offline / no keyPresent -> null (graceful no-op)
	const r5 = resolveExtractionModel(
		makeCatalog({
			providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: false }],
		}),
	);
	assert.equal(r5, null);

	// 6. Model supporting ONLY ["off", "low"] -> NEVER passes "low", omits thinkingLevel
	const r6 = resolveExtractionModel(
		makeCatalog({
			models: [
				{
					id: "low-only",
					name: "Low Only",
					provider: "openai",
					reasoning: true,
					input: ["text"],
					supportedLevels: ["off", "low"],
					cost: null,
					contextWindow: 128000,
					maxTokens: 4096,
				},
			],
			slots: { cheap: { model: { provider: "openai", id: "low-only" }, thinkingLevel: "low" } },
		}),
	);
	assert.equal(r6?.model.thinkingLevel, undefined);
});

test("Stage 1 (0 LLM): seeds short graph handles, rejects raw sentences, stays idempotent", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();
		await store.upsert({ term: "COPI", quickSummary: "Manual user summary." });

		const graphSnapshot: GraphSnapshot = {
			nodes: [
				{
					id: "n_1",
					name: "COPI",
					statement: "COPI coats retrograde vesicles.",
					aliases: [],
					createdAt: "2026-01-01T00:00:00.000Z",
					provenance: [{ chatId: "c1", messageId: "m1" }],
				},
				{
					id: "n_2",
					name: "SNARE",
					statement: "SNARE: Transmembrane proteins driving vesicle fusion.",
					aliases: ["v-SNARE"],
					createdAt: "2026-01-01T00:00:00.000Z",
					provenance: [{ chatId: "c1", messageId: "m2" }],
				},
				{
					id: "n_3",
					name: "Because vesicular fusion requires calcium influx across the presynaptic membrane, synaptotagmin acts as the sensor.",
					statement: "Full long proposition sentence that should never pollute the inline Trie.",
					aliases: [],
					createdAt: "2026-01-01T00:00:00.000Z",
					provenance: [],
				},
			],
		};

		const learning: PluginLearningData = {
			directory: dir,
			listSessions: () => [],
			getSession: () => null,
			graph: () => graphSnapshot,
		};

		const seeded = await seedFromGraph(store, learning);
		assert.equal(seeded.added, 1);
		assert.equal(store.get("copi")?.quickSummary, "Manual user summary.", "must not overwrite existing entry");
		assert.ok(store.get("snare"));
		assert.equal(store.count, 2, "raw sentence node must NOT enter glossary");

		// Second pass is idempotent
		const second = await seedFromGraph(store, learning);
		assert.equal(second.added, 0);
	});
});

test("Stage 2 + Stage 3 seeding, side-chat capture, watermark idempotency, and coalescing", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		const session: ChatRecord = {
			id: "chat-1",
			title: "Vesicular Transport",
			createdAt: "2026-05-01T09:00:00.000Z",
			updatedAt: "2026-05-01T09:05:00.000Z",
			tree: {
				version: 1,
				nodes: [{ id: "p1", title: "ER to Golgi", summary: "COPII anterograde transport" }],
				edges: [],
			},
			messages: [
				{ id: "m0", role: "user", content: "Teach me ER-to-Golgi vesicular sorting." },
				{
					id: "m1",
					role: "assistant",
					content: [{ type: "text", text: "COPII buds vesicles from the ER toward cis-Golgi." }],
				},
			],
			sideChats: [
				{
					id: "side-1",
					anchor: { messageId: "m1", partId: "m1-t0", blockIndex: 0, blockText: "COPII buds vesicles" },
					open: true,
					createdAt: "2026-05-01T09:03:00.000Z",
					messages: [
						{ id: "sm1", role: "user", text: "What is Sar1 GTPase?", at: "2026-05-01T09:03:00.000Z" },
						{ id: "sm2", role: "assistant", text: "Sar1 is a small GTPase initiating COPII assembly.", at: "2026-05-01T09:03:05.000Z" },
					],
				},
			],
		};

		const requests: PluginInferenceRequest[] = [];
		const inference: PluginInference = {
			catalog: async () => makeCatalog(),
			complete: async (req) => {
				requests.push(req);
				assert.equal(req.purpose, "background");
				assert.equal(req.model.thinkingLevel, "medium");
				assert.equal("reasoning" in (req.options ?? {}), false, "must NEVER pass options.reasoning");

				if (requests.length === 1) {
					return okJsonResponse({
						entries: [{ term: "COPII", kind: "concept", quickSummary: "Anterograde ER-to-Golgi coat complex." }],
					});
				}
				return okJsonResponse({
					entries: [
						{
							term: "Sar1",
							kind: "concept",
							quickSummary: "Small GTPase initiating COPII coat recruitment.",
							detail: "Activated by Sec12 GEF on ER membrane.",
						},
					],
				});
			},
		};

		const learning: PluginLearningData = {
			directory: dir,
			listSessions: () => [],
			getSession: (id) => (id === "chat-1" ? session : null),
			graph: () => ({ nodes: [] }),
		};

		let updates = 0;
		const controller = new AbortController();
		const extractor = new GlossaryExtractor({
			store,
			learning,
			inference,
			signal: controller.signal,
			onUpdated: () => {
				updates++;
			},
			debounceMs: 25,
		});

		// Fire rapid turn-settled + side-chats-changed -> coalesced into one run
		extractor.scheduleChat("chat-1");
		extractor.scheduleChat("chat-1");
		await new Promise((r) => setTimeout(r, 70));
		await extractor.waitForIdle();

		assert.equal(requests.length, 2, "1 pre-seed + 1 delta call (coalesced)");
		assert.ok(store.get("copii"));
		assert.ok(store.get("sar1"));
		assert.equal(updates, 1);

		// Repeat identical events with unchanged watermarks -> 0 duplicate LLM calls!
		await extractor.runChatNow("chat-1");
		await extractor.runChatNow("chat-1");
		assert.equal(requests.length, 2, "unchanged watermarks must cause 0 duplicate LLM calls");

		extractor.dispose();
	});
});

test("graceful offline no-op leaves watermarks unchanged; mid-flight abort commits zero writes", async () => {
	await withTempDir(async (dir) => {
		const store = new GlossaryStore(dir);
		store.load();

		const session: ChatRecord = {
			id: "chat-offline",
			title: "Biochemistry",
			createdAt: "2026-05-01T09:00:00.000Z",
			updatedAt: "2026-05-01T09:00:00.000Z",
			messages: [{ id: "m0", role: "user", content: "Explain oxidative phosphorylation." }],
		};

		const learning: PluginLearningData = {
			directory: dir,
			listSessions: () => [],
			getSession: (id) => (id === "chat-offline" ? session : null),
			graph: () => ({ nodes: [] }),
		};

		// 1. Offline / unconfigured catalog -> 0 writes, watermarks unchanged
		const offlineCtrl = new AbortController();
		let completeCalled = 0;
		const offlineExtractor = new GlossaryExtractor({
			store,
			learning,
			inference: {
				catalog: async () =>
					makeCatalog({
						providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: false }],
					}),
				complete: async () => {
					completeCalled++;
					return okJsonResponse({ entries: [] });
				},
			},
			signal: offlineCtrl.signal,
			onUpdated: () => undefined,
			debounceMs: 5,
		});
		await offlineExtractor.runChatNow("chat-offline");
		assert.equal(completeCalled, 0);
		assert.equal(store.isChatSeeded("chat-offline"), false);
		assert.equal(store.getChatMessageWatermark("chat-offline"), 0);
		offlineExtractor.dispose();

		// 2. Mid-flight abort during complete() -> 0 writes & unchanged watermarks
		const abortCtrl = new AbortController();
		let updatedCount = 0;
		const abortExtractor = new GlossaryExtractor({
			store,
			learning,
			inference: {
				catalog: async () => makeCatalog(),
				complete: async () => {
					// Abort right before resolving response
					abortCtrl.abort();
					return okJsonResponse({
						entries: [{ term: "ATP Synthase", quickSummary: "Should never be persisted after abort." }],
					});
				},
			},
			signal: abortCtrl.signal,
			onUpdated: () => {
				updatedCount++;
			},
			debounceMs: 5,
		});
		await abortExtractor.runChatNow("chat-offline");
		assert.equal(store.count, 0, "aborted mid-flight run must write 0 entries");
		assert.equal(store.isChatSeeded("chat-offline"), false, "aborted run must not advance watermark");
		assert.equal(updatedCount, 0);
		abortExtractor.dispose();
	});
});
