import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import type {
	AssistantMessage,
	ChatRecord,
	ModelCatalogResponse,
	PluginBackendContext,
	PluginFrontendContext,
	PluginInlineDecorator,
	PluginNotification,
	PluginTools,
	PluginView,
	ServerEvent,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { LOOKUP_COOLDOWN_MS, type GlossaryEntry } from "../src/types.ts";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-e2e-test-"));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
}

async function withDom(fn: () => void | Promise<void>): Promise<void> {
	const dom = parseHTML("<!doctype html><html><body></body></html>");
	const g = globalThis as Record<string, unknown>;
	const saved: Record<string, unknown> = {
		window: g.window,
		document: g.document,
		HTMLElement: g.HTMLElement,
		Node: g.Node,
		Event: g.Event,
	};
	g.window = dom.window;
	g.document = dom.document;
	g.HTMLElement = dom.HTMLElement;
	g.Node = dom.Node;
	g.Event = dom.Event;
	Object.defineProperty(dom.window, "innerWidth", { value: 1024, configurable: true });
	Object.defineProperty(dom.window, "innerHeight", { value: 768, configurable: true });
	try {
		await fn();
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete g[k];
			else g[k] = v;
		}
	}
}

test("Full E2E: real backend + disk + event bus + RPC + frontend decorator + silent lookup + mute + reload", async () => {
	await withTempDir(async (dataDir) => {
		await withDom(async () => {
			let clock = Date.parse("2026-08-01T10:00:00.000Z");

			// Shared live event bus & RPC router bridging backend and frontend
			const rpcHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
			const serverEventListeners = new Set<(e: ServerEvent) => void>();
			const pluginNotifListeners = new Set<(e: PluginNotification) => void>();
			const registeredTools: PluginTools[] = [];
			const emittedTopics: string[] = [];
			let registerInstructionsCalls = 0;

			const session: ChatRecord = {
				id: "chat-e2e",
				title: "Protein Sorting",
				createdAt: "2026-08-01T09:50:00.000Z",
				updatedAt: "2026-08-01T10:00:00.000Z",
				tree: {
					version: 1,
					nodes: [{ id: "n1", title: "COPI & COPII", summary: "Vesicular coat complexes" }],
					edges: [],
				},
				messages: [
					{ id: "m0", role: "user", content: "Explain COPI and COPII sorting." },
					{
						id: "m1",
						role: "assistant",
						content: [{ type: "text", text: "COPI carries cargo retrograde while COPII exits the ER." }],
					},
				],
				sideChats: [],
			};

			const catalog: ModelCatalogResponse = {
				models: [
					{
						id: "mini-reason",
						name: "Mini Reason",
						provider: "openai",
						reasoning: true,
						input: ["text"],
						supportedLevels: ["off", "low", "medium", "high"],
						cost: null,
						contextWindow: 128000,
						maxTokens: 4096,
					},
				],
				defaults: { model: { provider: "openai", id: "mini-reason" }, thinkingLevel: "medium" },
				slots: { cheap: { model: { provider: "openai", id: "mini-reason" }, thinkingLevel: "low" } },
				providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true }],
			};

			let llmCallIndex = 0;
			const makeBackendCtx = (signal: AbortSignal): PluginBackendContext => ({
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Concept Glossary",
					version: "1.0.0",
					minAppVersion: "0.8.0",
				},
				directory: path.resolve("dist"),
				dataDirectory: dataDir,
				signal,
				cleanup: () => undefined,
				learning: {
					directory: dataDir,
					listSessions: () => [
						{ id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt },
					],
					getSession: (id) => (id === session.id ? session : null),
					graph: () => ({
						nodes: [
							{
								id: "gn1",
								name: "Lysosome",
								statement: "Lysosome: Acidic organelle digesting macromolecules.",
								aliases: [],
								createdAt: "2026-08-01T09:00:00.000Z",
								provenance: [{ chatId: "chat-e2e", messageId: "m0" }],
							},
						],
					}),
				},
				inference: {
					catalog: async () => catalog,
					complete: async (req): Promise<AssistantMessage> => {
						llmCallIndex++;
						assert.equal(req.model.thinkingLevel, "medium");
						if (llmCallIndex === 1) {
							return {
								role: "assistant",
								stopReason: "stop",
								content: [
									{
										type: "text",
										text: JSON.stringify({
											entries: [{ term: "COPI", kind: "concept", quickSummary: "Retrograde Golgi-to-ER coat." }],
										}),
									},
								],
							};
						}
						if (llmCallIndex === 2) {
							return {
								role: "assistant",
								stopReason: "stop",
								content: [
									{
										type: "text",
										text: JSON.stringify({
											entries: [{ term: "COPII", kind: "concept", quickSummary: "Anterograde ER-to-Golgi coat." }],
										}),
									},
								],
							};
						}
						return {
							role: "assistant",
							stopReason: "stop",
							content: [
								{
									type: "text",
									text: JSON.stringify({
										entries: [
											{
												term: "Clathrin",
												kind: "process",
												quickSummary: "Triskelion coat driving receptor-mediated endocytosis.",
												processSteps: ["Adapter binding", "Cage assembly", "Dynamin scission"],
											},
										],
									}),
								},
							],
						};
					},
				},
				registerInstructions: () => {
					registerInstructionsCalls++;
					return () => undefined;
				},
				registerTools: (contrib) => {
					registeredTools.push(contrib);
					return () => undefined;
				},
				handle: (name, handler) => {
					rpcHandlers.set(name, handler);
					return () => rpcHandlers.delete(name);
				},
				events: {
					on: (listener) => {
						serverEventListeners.add(listener);
						return () => serverEventListeners.delete(listener);
					},
					emit: (topic, data) => {
						emittedTopics.push(topic);
						for (const l of pluginNotifListeners) {
							l({ pluginId: "concept-glossary", topic, data });
						}
					},
				},
			});

			// 1. Activate real Backend -> Stage 1 seeds Lysosome from graph
			const backendCtrl1 = new AbortController();
			const disposeBackend1 = await activateBackend(makeBackendCtx(backendCtrl1.signal), {
				debounceMs: 15,
				now: () => clock,
			});
			assert.equal(registerInstructionsCalls, 0, "Rev 3 mandates 0 registerInstructions calls");
			assert.equal(fs.existsSync(path.join(dataDir, "glossary.json")), true);

			// 2. Activate real Frontend wired to real Backend RPCs
			const frontendCtrl = new AbortController();
			const decorators: PluginInlineDecorator[] = [];
			const views = new Map<string, PluginView>();
			let refreshInlineCount = 0;

			const frontendCtx: PluginFrontendContext = {
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Concept Glossary",
					version: "1.0.0",
					minAppVersion: "0.8.0",
				},
				signal: frontendCtrl.signal,
				cleanup: () => undefined,
				registerView: (v) => {
					views.set(v.id, v);
					return () => views.delete(v.id);
				},
				registerAction: () => () => undefined,
				placeAction: () => () => undefined,
				refreshActions: () => undefined,
				registerInlineDecorator: (d) => {
					decorators.push(d);
					return () => undefined;
				},
				refreshInlineDecorators: () => {
					refreshInlineCount++;
				},
				registerSelectionAction: () => () => undefined,
				ui: {
					mountMarkdown: (c, p) => {
						c.textContent = p.text;
						return { update: () => undefined, dispose: () => undefined };
					},
					openSurface: (props) => {
						const div = document.createElement("div");
						document.body.appendChild(div);
						if (typeof props.content === "function") props.content(div, new AbortController().signal);
						return { update: () => undefined, dispose: () => div.remove() };
					},
				},
				call: async <T = unknown>(op: string, input?: unknown): Promise<T> => {
					const handler = rpcHandlers.get(op);
					if (!handler) throw new Error(`Missing RPC handler: ${op}`);
					return (await handler(input)) as T;
				},
				onNotification: (listener) => {
					pluginNotifListeners.add(listener);
					return () => pluginNotifListeners.delete(listener);
				},
				onAppEvent: () => () => undefined,
				onResync: () => () => undefined,
				app: {
					pathname: () => "/chat/chat-e2e",
					openSession: () => undefined,
					openHome: () => undefined,
					openView: () => undefined,
					openSettings: () => undefined,
					openSideChat: () => true,
				},
			};

			const disposeFrontend = await activateFrontend(frontendCtx, { now: () => clock });
			const dec = decorators[0]!;

			// Stage 1 seeded Lysosome is immediately highlighted
			assert.equal(dec.match("Lysosome digests cargo.", { scope: "teaching:settled" }).length, 1);
			assert.equal(dec.match("Lysosome digests cargo.", { scope: "practice:prompt" }).length, 0);

			// 3. Emit turn-settled -> Stage 2 pre-seed (COPI) + Stage 3 delta (COPII)
			for (const l of serverEventListeners) l({ type: "turn-settled", chatId: "chat-e2e" });
			await new Promise((r) => setTimeout(r, 80));

			assert.equal(dec.match("COPI and COPII sort vesicles.", { scope: "teaching:settled" }).length, 2);

			// 4. Add side-chat Q&A and emit side-chats-changed -> Stage 3 captures Clathrin
			session.sideChats!.push({
				id: "side-clathrin",
				anchor: { messageId: "m1", partId: "m1-t0", blockIndex: 0, blockText: "COPI carries cargo" },
				open: true,
				createdAt: "2026-08-01T10:01:00.000Z",
				messages: [
					{ id: "s1", role: "user", text: "How does Clathrin work?", at: "2026-08-01T10:01:00.000Z" },
					{ id: "s2", role: "assistant", text: "Clathrin forms a triskelion cage.", at: "2026-08-01T10:01:05.000Z" },
				],
			});
			for (const l of serverEventListeners) l({ type: "side-chats-changed", chatId: "chat-e2e" });
			await new Promise((r) => setTimeout(r, 80));
			assert.equal(dec.match("Clathrin coats endocytic pits.", { scope: "teaching:settled" }).length, 1);

			// 5. Native agent calls glossary_upsert for SNARE
			const turnTools = registeredTools[0]!.create({ chatId: "chat-e2e", agent: "teacher" });
			const upsertTool = turnTools.find((t) => t.name === "glossary_upsert")!;
			await upsertTool.execute("tc-e2e", {
				term: "SNARE",
				kind: "concept",
				quickSummary: "Catalyzes membrane fusion.",
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(dec.match("SNARE drives fusion.", { scope: "teaching:settled" }).length, 1);

			// 6. Silent recordLookup + cooldown: emits 0 glossary:updated & 0 refreshInlineDecorators
			const topicsBeforeLookup = emittedTopics.length;
			const refreshBeforeLookup = refreshInlineCount;

			const getBefore = (await frontendCtx.call<{ entry: GlossaryEntry | null }>("glossary.get", { slug: "copi" })).entry!;
			assert.equal(getBefore.lookupCount, 0, "glossary.get must be strictly read-only");

			const lk1 = await frontendCtx.call<{ recorded: boolean; lookupCount: number }>("glossary.recordLookup", { slug: "copi" });
			assert.equal(lk1.recorded, true);
			assert.equal(lk1.lookupCount, 1);
			assert.equal(emittedTopics.length, topicsBeforeLookup, "recordLookup must emit 0 glossary:updated events");
			assert.equal(refreshInlineCount, refreshBeforeLookup, "recordLookup must trigger 0 refreshInlineDecorators");

			const lk2 = await frontendCtx.call<{ recorded: boolean; reason: string }>("glossary.recordLookup", { slug: "copi" });
			assert.equal(lk2.recorded, false);
			assert.equal(lk2.reason, "cooldown");

			// Advance past 30 min cooldown -> second lookup records
			clock += LOOKUP_COOLDOWN_MS + 1000;
			const lk3 = await frontendCtx.call<{ recorded: boolean; lookupCount: number }>("glossary.recordLookup", { slug: "copi" });
			assert.equal(lk3.recorded, true);
			assert.equal(lk3.lookupCount, 2);

			// 7. Mute COPI -> disappears from inline decorator; unmute -> returns
			await frontendCtx.call("glossary.mute", { slug: "copi", muted: true });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(dec.match("COPI vesicles.", { scope: "teaching:settled" }).length, 0);

			await frontendCtx.call("glossary.mute", { slug: "copi", muted: false });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(dec.match("COPI vesicles.", { scope: "teaching:settled" }).length, 1);

			// 8. Restart backend from same dataDirectory on disk -> verifies full persistence round-trip
			disposeFrontend();
			disposeBackend1();
			rpcHandlers.clear();
			serverEventListeners.clear();

			const backendCtrl2 = new AbortController();
			const disposeBackend2 = await activateBackend(makeBackendCtx(backendCtrl2.signal), {
				debounceMs: 15,
				now: () => clock,
			});
			const reloadedIndex = (await rpcHandlers.get("glossary.index")!(undefined)) as {
				entries: Array<{ slug: string; lookupCount: number }>;
			};
			const reloadedCopi = reloadedIndex.entries.find((e) => e.slug === "copi");
			assert.ok(reloadedCopi);
			assert.equal(reloadedCopi.lookupCount, 2);
			assert.ok(reloadedIndex.entries.some((e) => e.slug === "clathrin"));
			assert.ok(reloadedIndex.entries.some((e) => e.slug === "snare"));
			assert.ok(reloadedIndex.entries.some((e) => e.slug === "lysosome"));

			disposeBackend2();
		});
	});
});

test("Built dist/ artifacts: 0 external runtime deps, runnable backend.cjs, and install-plugin-local.mjs", async () => {
	const distDir = path.resolve("dist");
	for (const file of ["manifest.json", "main.js", "backend.cjs", "styles.css", "LICENSE"]) {
		assert.equal(fs.existsSync(path.join(distDir, file)), true, `missing built dist/${file}`);
	}

	// Verify frontend bundle has zero external runtime imports
	const mainJs = fs.readFileSync(path.join(distDir, "main.js"), "utf8");
	assert.equal(/\bfrom\s+["'][^"']+["']/.test(mainJs), false, "dist/main.js must have 0 external imports");

	// Verify built backend.cjs loads and exports activate()
	const req = createRequire(import.meta.url);
	const builtBackend = req(path.join(distDir, "backend.cjs")) as { activate?: unknown };
	assert.equal(typeof builtBackend.activate, "function");

	// Verify scripts/install-plugin-local.mjs installs cleanly into an isolated plugins directory
	await withTempDir(async (pluginsDir) => {
		const out = execFileSync(
			process.execPath,
			[path.resolve("scripts/install-plugin-local.mjs"), pluginsDir],
			{ cwd: path.resolve("."), encoding: "utf8" },
		);
		assert.match(out, /\[plugin-install\] Installed:/);
		assert.equal(fs.existsSync(path.join(pluginsDir, "concept-glossary", "dist", "manifest.json")), true);
		assert.equal(fs.existsSync(path.join(pluginsDir, "concept-glossary", "dist", "main.js")), true);
		assert.equal(fs.existsSync(path.join(pluginsDir, "concept-glossary", "dist", "backend.cjs")), true);
		assert.equal(fs.existsSync(path.join(pluginsDir, "concept-glossary", "dist", "styles.css")), true);
	});
});
