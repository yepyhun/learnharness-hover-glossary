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
	PluginSelectionAction,
	PluginSurfaceProps,
	PluginTools,
	PluginView,
	ServerEvent,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { LOOKUP_COOLDOWN_MS, MAX_QUICK_SUMMARY_LEN, type GlossaryEntry } from "../src/types.ts";

/** Exact LearnHarness host notification topic regex (`src/server/plugin-host.ts:109, 401`). */
const HOST_NOTIFICATION_TOPIC_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function assertValidHostNotificationTopic(topic: string): void {
	if (!HOST_NOTIFICATION_TOPIC_RE.test(topic)) {
		throw new Error("Invalid plugin notification topic");
	}
}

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
					name: "Hover Glossary",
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
						assertValidHostNotificationTopic(topic);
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
					name: "Hover Glossary",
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

			// 6. Silent recordLookup + cooldown: emits 0 glossary.updated & 0 refreshInlineDecorators
			const topicsBeforeLookup = emittedTopics.length;
			const refreshBeforeLookup = refreshInlineCount;

			const getBefore = (await frontendCtx.call<{ entry: GlossaryEntry | null }>("glossary.get", { slug: "copi" })).entry!;
			assert.equal(getBefore.lookupCount, 0, "glossary.get must be strictly read-only");

			const lk1 = await frontendCtx.call<{ recorded: boolean; lookupCount: number }>("glossary.recordLookup", { slug: "copi" });
			assert.equal(lk1.recorded, true);
			assert.equal(lk1.lookupCount, 1);
			assert.equal(emittedTopics.length, topicsBeforeLookup, "recordLookup must emit 0 glossary.updated events");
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

test("E2E Canary: Stage-1 atomic gate + clean lead -> LLM seed upgrade -> user protection -> zero alias hijacking across restart", async () => {
	await withTempDir(async (dataDir) => {
		await withDom(async () => {
			let clock = Date.parse("2026-09-01T10:00:00.000Z");
			const rpcHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
			const serverEventListeners = new Set<(e: ServerEvent) => void>();
			const pluginNotifListeners = new Set<(e: PluginNotification) => void>();
			const registeredTools: PluginTools[] = [];
			let offlineMode = false;

			const lysoStatement =
				"Acidic organelle at pH 4.8 digesting waste, e.g. \u00e1b\u00e9c\u00e9 cargo. Contains over 50 hydrolytic enzymes delivered via mannose-6-phosphate receptors from the trans-Golgi network across cellular recycling pathways.";
			const anaphaseAStatement =
				"Sister chromatids pull apart toward opposite spindle poles. Kinetochore microtubules shorten by depolymerization at both ends during early chromosomal separation in eukaryotic mitosis.";
			const anaphaseBStatement =
				"Spindle poles move farther apart to elongate the dividing cell. Polar microtubules slide past each other via kinesin-5 motors while astral microtubules pull toward the cell cortex.";
			const vSnareStatement =
				"Vesicle-side docking protein that zippers with partner t-SNARE. Drives membrane bilayer fusion once Rab tethering factors bring transport vesicles into close contact with target organelles.";
			const runOnStatement =
				"A long continuous academic proposition describing multiple coupled transport pathways without any complete sentence or semicolon boundary inside the first one hundred twenty characters so Stage 1 skips it cleanly";

			assert.ok(lysoStatement.length > 200);
			assert.ok(anaphaseAStatement.length > 160);
			assert.ok(anaphaseBStatement.length > 160);
			assert.ok(vSnareStatement.length > 160);

			const session: ChatRecord = {
				id: "chat-canary",
				title: "Cell Division & Sorting",
				createdAt: "2026-09-01T09:50:00.000Z",
				updatedAt: "2026-09-01T10:00:00.000Z",
				tree: {
					version: 1,
					nodes: [{ id: "p1", title: "Anaphase & Sorting", summary: "Anaphase A/B, Rb/E2F, Lysosome, v-SNARE" }],
					edges: [],
				},
				messages: [
					{ id: "m0", role: "user", content: "Explain Anaphase A, Anaphase B, Rb, E2F, and Lysosome." },
					{
						id: "m1",
						role: "assistant",
						content: [{ type: "text", text: "Anaphase splits into Anaphase A and Anaphase B; E2F is freed from Rb." }],
					},
				],
				sideChats: [],
			};

			const onlineCatalog: ModelCatalogResponse = {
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
				slots: { cheap: { model: { provider: "openai", id: "mini-reason" }, thinkingLevel: "medium" } },
				providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true }],
			};
			const offlineCatalog: ModelCatalogResponse = {
				...onlineCatalog,
				providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: false }],
			};

			let llmCall = 0;
			const makeBackendCtx = (signal: AbortSignal): PluginBackendContext => ({
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Hover Glossary",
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
							// Bundled / dirty nodes that MUST be rejected by Stage-1 atomic gate
							{
								id: "bad-1",
								name: "Anaphase A and Anaphase B",
								statement: "Comparison of sister chromatid pulling and pole elongation.",
								aliases: ["Anaphase A", "Anaphase B"],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							{
								id: "bad-2",
								name: "v-SNARE and t-SNARE",
								statement: "Complementary fusion proteins on vesicles and target membranes.",
								aliases: ["v-SNARE", "t-SNARE"],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							{
								id: "bad-3",
								name: "Securin\u2013separase\u2013cohesin pathway",
								statement: "Pathway triggering sister chromatid separation.",
								aliases: ["securin", "separase", "cohesin"],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							{
								id: "bad-4",
								name: "- COPI",
								statement: "Dangling hyphen should never seed.",
								aliases: [],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							{
								id: "bad-5",
								name: "COPI\nCOPII",
								statement: "Multiline name should never seed.",
								aliases: [],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							{
								id: "bad-6",
								name: "RunOnConcept",
								statement: runOnStatement,
								aliases: [],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							// Atomic clean-lead nodes that MUST be seeded cleanly with full detail offload
							{
								id: "ok-1",
								name: "Lysosome",
								statement: lysoStatement,
								aliases: ["Long non-atomic phrase", "alpha", "beta"],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [{ chatId: "chat-canary", messageId: "m0" }],
							},
							{
								id: "ok-2",
								name: "Anaphase A",
								statement: anaphaseAStatement,
								aliases: [],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							{
								id: "ok-3",
								name: "Anaphase B",
								statement: anaphaseBStatement,
								aliases: [],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
							{
								id: "ok-4",
								name: "v-SNARE",
								statement: vSnareStatement,
								aliases: [],
								createdAt: "2026-09-01T09:00:00.000Z",
								provenance: [],
							},
						],
					}),
				},
				inference: {
					catalog: async () => (offlineMode ? offlineCatalog : onlineCatalog),
					complete: async (): Promise<AssistantMessage> => {
						llmCall++;
						if (llmCall === 1) {
							return {
								role: "assistant",
								stopReason: "stop",
								content: [
									{
										type: "text",
										text: JSON.stringify({
											entries: [
												{
													term: "Lysosome",
													kind: "concept",
													quickSummary: "Cell recycling bag filled with acid enzymes that break down waste.",
												},
												{
													term: "Anaphase",
													kind: "process",
													aliases: ["Anaphase A", "Anaphase B"],
													quickSummary: "Mitosis step where sister chromatids separate to opposite poles.",
												},
												{
													term: "Rb",
													kind: "concept",
													aliases: ["E2F"],
													strictCase: true,
													quickSummary: "Brake protein that holds E2F off until the cell commits to divide.",
												},
												{
													term: "E2F",
													kind: "concept",
													strictCase: false,
													quickSummary: "Switch protein that turns on DNA-copying genes for S phase.",
												},
											],
										}),
									},
								],
							};
						}
						// Subsequent delta calls try to overwrite Lysosome
						return {
							role: "assistant",
							stopReason: "stop",
							content: [
								{
									type: "text",
									text: JSON.stringify({
										entries: [
											{
												term: "Lysosome",
												kind: "concept",
												quickSummary: "Background LLM attempt that must never overwrite user cue.",
											},
										],
									}),
								},
							],
						};
					},
				},
				registerInstructions: () => () => undefined,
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
						assertValidHostNotificationTopic(topic);
						for (const l of pluginNotifListeners) {
							l({ pluginId: "concept-glossary", topic, data });
						}
					},
				},
			});

			const callRpc = async <T = unknown>(op: string, input?: unknown): Promise<T> => {
				const h = rpcHandlers.get(op);
				if (!h) throw new Error(`Missing RPC handler: ${op}`);
				return (await h(input)) as T;
			};

			// 1. Activate backend -> verify Stage-1 atomic seeding & zero truncation gore
			const backendCtrl1 = new AbortController();
			const disposeBackend1 = await activateBackend(makeBackendCtx(backendCtrl1.signal), {
				debounceMs: 15,
				now: () => clock,
			});

			const seededIndex = await callRpc<{ entries: Array<{ slug: string; quickSummary: string }> }>("glossary.index");
			assert.deepEqual(
				seededIndex.entries.map((e) => e.slug).sort(),
				["anaphase-a", "anaphase-b", "lysosome", "v-snare"],
				"bundled, dangling-hyphen, multiline, and run-on graph nodes must be rejected",
			);

			for (const slug of ["anaphase-a", "anaphase-b", "lysosome", "v-snare"]) {
				const entry = (await callRpc<{ entry: GlossaryEntry }>("glossary.get", { slug })).entry;
				assert.ok(entry.quickSummary.length <= MAX_QUICK_SUMMARY_LEN);
				assert.equal(entry.quickSummary.includes("\u2026"), false, `${slug} lead must not have ellipsis chop`);
				assert.equal(entry.summaryOrigin, "seed");
				assert.equal(entry.detailsByCourse.length, 1);
				assert.equal(entry.detailsByCourse[0]!.courseTag, "Knowledge Graph");
			}
			const seededLyso = (await callRpc<{ entry: GlossaryEntry }>("glossary.get", { slug: "lysosome" })).entry;
			assert.equal(seededLyso.quickSummary, "Acidic organelle at pH 4.8 digesting waste, e.g. \u00e1b\u00e9c\u00e9 cargo.");
			assert.deepEqual(seededLyso.aliases, [], "W-3 raw >2 alias keyword bag must be dropped");
			assert.equal(seededLyso.detailsByCourse[0]!.markdown, lysoStatement);

			// 2. Stage 2/3 LLM upgrades Stage-1 "seed" Lysosome -> "llm"
			for (const l of serverEventListeners) l({ type: "turn-settled", chatId: "chat-canary" });
			await new Promise((r) => setTimeout(r, 80));

			const llmLyso = (await callRpc<{ entry: GlossaryEntry }>("glossary.get", { slug: "lysosome" })).entry;
			assert.equal(llmLyso.quickSummary, "Cell recycling bag filled with acid enzymes that break down waste.");
			assert.equal(llmLyso.summaryOrigin, "llm");

			// 3. Invalid summaryOrigin rejected fail-closed at RPC boundary; valid user edit locks summary
			await assert.rejects(
				() =>
					callRpc("glossary.upsert", {
						term: "Lysosome",
						quickSummary: "Bad origin.",
						summaryOrigin: "admin",
					}),
				/summaryOrigin must be "seed", "llm", or "user"/,
			);

			await callRpc("glossary.upsert", {
				slug: "lysosome",
				term: "Lysosome",
				quickSummary: "My personal recycling-bin cue for cellular waste.",
				summaryOrigin: "user",
			});

			// 4. Subsequent Stage-3 delta LLM + glossary_upsert tool + offline captureSelection ALL preserve user summary!
			session.sideChats!.push({
				id: "side-lyso",
				anchor: { messageId: "m1", partId: "m1-t0", blockIndex: 0, blockText: "Anaphase" },
				open: true,
				createdAt: "2026-09-01T10:02:00.000Z",
				messages: [
					{ id: "sq1", role: "user", text: "Remind me what Lysosome does?", at: "2026-09-01T10:02:00.000Z" },
					{ id: "sq2", role: "assistant", text: "Lysosome degrades macromolecules.", at: "2026-09-01T10:02:05.000Z" },
				],
			});
			for (const l of serverEventListeners) l({ type: "side-chats-changed", chatId: "chat-canary" });
			await new Promise((r) => setTimeout(r, 80));

			const turnTools = registeredTools[0]!.create({ chatId: "chat-canary", agent: "teacher" });
			const upsertTool = turnTools.find((t) => t.name === "glossary_upsert")!;
			await upsertTool.execute("tc-canary", {
				term: "Lysosome",
				quickSummary: "Tool LLM attempt that must never overwrite user summary.",
				courseTag: "Cell Biology",
				detail: "Activated by V-ATPase proton pumps.",
			});

			offlineMode = true;
			await callRpc("glossary.captureSelection", {
				text: "Lysosome",
				chatId: "chat-canary",
			});

			const protectedLyso = (await callRpc<{ entry: GlossaryEntry }>("glossary.get", { slug: "lysosome" })).entry;
			assert.equal(protectedLyso.quickSummary, "My personal recycling-bin cue for cellular waste.");
			assert.equal(protectedLyso.summaryOrigin, "user");
			assert.ok(
				protectedLyso.detailsByCourse.some((d) => d.courseTag === "Cell Biology"),
				"non-summary details from tool must still merge while user quickSummary stays protected",
			);

			// 5. Full restart from disk + live frontend inline decorator -> zero alias hijacking!
			disposeBackend1();
			rpcHandlers.clear();
			serverEventListeners.clear();
			registeredTools.length = 0;

			const backendCtrl2 = new AbortController();
			const disposeBackend2 = await activateBackend(makeBackendCtx(backendCtrl2.signal), {
				debounceMs: 15,
				now: () => clock,
			});

			const reloadedLyso = (await callRpc<{ entry: GlossaryEntry }>("glossary.get", { slug: "lysosome" })).entry;
			assert.equal(reloadedLyso.quickSummary, "My personal recycling-bin cue for cellular waste.");
			assert.equal(reloadedLyso.summaryOrigin, "user");

			const frontendCtrl = new AbortController();
			const decorators: PluginInlineDecorator[] = [];
			const frontendCtx: PluginFrontendContext = {
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Hover Glossary",
					version: "1.0.0",
					minAppVersion: "0.8.0",
				},
				signal: frontendCtrl.signal,
				cleanup: () => undefined,
				registerView: () => () => undefined,
				registerAction: () => () => undefined,
				placeAction: () => () => undefined,
				refreshActions: () => undefined,
				registerInlineDecorator: (d) => {
					decorators.push(d);
					return () => undefined;
				},
				refreshInlineDecorators: () => undefined,
				registerSelectionAction: () => () => undefined,
				ui: {
					mountMarkdown: () => ({ update: () => undefined, dispose: () => undefined }),
					openSurface: () => ({ update: () => undefined, dispose: () => undefined }),
				},
				call: callRpc,
				onNotification: (listener) => {
					pluginNotifListeners.add(listener);
					return () => pluginNotifListeners.delete(listener);
				},
				onAppEvent: () => () => undefined,
				onResync: () => () => undefined,
				app: {
					pathname: () => "/chat/chat-canary",
					openSession: () => undefined,
					openHome: () => undefined,
					openView: () => undefined,
					openSettings: () => undefined,
					openSideChat: () => true,
				},
			};

			const disposeFrontend = await activateFrontend(frontendCtx, { now: () => clock });
			const dec = decorators[0]!;
			const prose =
				"Anaphase splits into Anaphase A and Anaphase B as E2F leaves Rb while v-SNARE fuses near Lysosome.";
			const spans = dec.match(prose, { scope: "teaching:settled" }).map((r) => ({
				key: r.key,
				text: prose.slice(r.start, r.end),
			}));
			assert.deepEqual(spans, [
				{ key: "anaphase", text: "Anaphase" },
				{ key: "anaphase-a", text: "Anaphase A" },
				{ key: "anaphase-b", text: "Anaphase B" },
				{ key: "e2f", text: "E2F" },
				{ key: "rb", text: "Rb" },
				{ key: "v-snare", text: "v-SNARE" },
				{ key: "lysosome", text: "Lysosome" },
			]);

			disposeFrontend();
			disposeBackend2();
		});
	});
});

test("ESCAPED-to-trap: host topic validation rejects colon topics, + Glossary capture & Stage-3 auto-refresh succeed across all emit paths", async () => {
	// 1. Host regex strictly rejects colon-delimited topics and allows dot-delimited topics
	assert.throws(
		() => assertValidHostNotificationTopic("glossary:updated"),
		/Invalid plugin notification topic/,
		"LearnHarness host rejects colon topics",
	);
	assert.doesNotThrow(() => assertValidHostNotificationTopic("glossary.updated"));

	await withTempDir(async (dataDir) => {
		await withDom(async () => {
			let clock = Date.parse("2026-10-01T10:00:00.000Z");
			const rpcHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
			const serverEventListeners = new Set<(e: ServerEvent) => void>();
			const pluginNotifListeners = new Set<(e: PluginNotification) => void>();
			const registeredTools: PluginTools[] = [];
			const emittedTopics: string[] = [];

			const session: ChatRecord = {
				id: "chat-topic-e2e",
				title: "Endocytosis",
				createdAt: "2026-10-01T09:50:00.000Z",
				updatedAt: "2026-10-01T10:00:00.000Z",
				tree: {
					version: 1,
					nodes: [{ id: "n1", title: "Vesicle Scission", summary: "Dynamin-driven vesicle fission" }],
					edges: [],
				},
				messages: [
					{ id: "m0", role: "user", content: "How does Dynamin sever endocytic vesicles?" },
					{
						id: "m1",
						role: "assistant",
						content: [{ type: "text", text: "Dynamin forms a helical collar and hydrolyzes GTP to pinch off vesicles." }],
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
				slots: { cheap: { model: { provider: "openai", id: "mini-reason" }, thinkingLevel: "medium" } },
				providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true }],
			};

			let bgCall = 0;
			const backendCtrl = new AbortController();
			const backendCtx: PluginBackendContext = {
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Hover Glossary",
					version: "1.0.0",
					minAppVersion: "0.8.0",
				},
				directory: path.resolve("dist"),
				dataDirectory: dataDir,
				signal: backendCtrl.signal,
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
								id: "gn-topic-1",
								name: "Lysosome",
								statement: "Acidic organelle digesting cellular cargo.",
								aliases: [],
								createdAt: "2026-10-01T09:00:00.000Z",
								provenance: [{ chatId: session.id, messageId: "m0" }],
							},
						],
					}),
				},
				inference: {
					catalog: async () => catalog,
					complete: async (req): Promise<AssistantMessage> => {
						if (req.purpose === "user") {
							return {
								role: "assistant",
								stopReason: "stop",
								content: [
									{
										type: "text",
										text: JSON.stringify({
											entries: [
												{
													term: "Rab5",
													kind: "concept",
													quickSummary: "Small GTPase directing early endosome tethering and fusion.",
												},
											],
										}),
									},
								],
							};
						}
						bgCall++;
						if (bgCall === 1) {
							// Stage 2 pre-seed
							return {
								role: "assistant",
								stopReason: "stop",
								content: [
									{
										type: "text",
										text: JSON.stringify({
											entries: [
												{
													term: "Endosome",
													kind: "concept",
													quickSummary: "Sorting compartment receiving internalized membrane cargo.",
												},
											],
										}),
									},
								],
							};
						}
						// Stage 3 delta extraction
						return {
							role: "assistant",
							stopReason: "stop",
							content: [
								{
									type: "text",
									text: JSON.stringify({
										entries: [
											{
												term: "Dynamin",
												kind: "concept",
												quickSummary: "GTPase spiral that constricts and severs clathrin-coated vesicle necks.",
											},
										],
									}),
								},
							],
						};
					},
				},
				registerInstructions: () => () => undefined,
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
						assertValidHostNotificationTopic(topic);
						emittedTopics.push(topic);
						for (const l of pluginNotifListeners) {
							l({ pluginId: "concept-glossary", topic, data });
						}
					},
				},
			};

			// Path 1: seedFromGraph emits valid "glossary.updated"
			const disposeBackend = await activateBackend(backendCtx, {
				debounceMs: 15,
				now: () => clock,
			});
			assert.deepEqual(emittedTopics, ["glossary.updated"], "seedFromGraph must emit glossary.updated");

			const frontendCtrl = new AbortController();
			const decorators: PluginInlineDecorator[] = [];
			const selectionActions: PluginSelectionAction[] = [];
			const surfaceOpens: PluginSurfaceProps[] = [];
			let surfaceContainer: HTMLElement | null = null;
			let refreshInlineCount = 0;

			const frontendCtx: PluginFrontendContext = {
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Hover Glossary",
					version: "1.0.0",
					minAppVersion: "0.8.0",
				},
				signal: frontendCtrl.signal,
				cleanup: () => undefined,
				registerView: () => () => undefined,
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
				registerSelectionAction: (action) => {
					selectionActions.push(action);
					return () => undefined;
				},
				ui: {
					mountMarkdown: (c, p) => {
						c.textContent = p.text;
						return { update: () => undefined, dispose: () => undefined };
					},
					openSurface: (props) => {
						surfaceOpens.push(props);
						const div = document.createElement("div");
						document.body.appendChild(div);
						surfaceContainer = div;
						const mountCtrl = new AbortController();
						let cleanupFn: (() => void) | undefined;
						if (typeof props.content === "function") {
							const ret = props.content(div, mountCtrl.signal);
							if (typeof ret === "function") cleanupFn = ret;
						} else {
							div.appendChild(props.content);
						}
						return {
							update: () => undefined,
							dispose: () => {
								mountCtrl.abort();
								cleanupFn?.();
								div.remove();
								if (surfaceContainer === div) surfaceContainer = null;
							},
						};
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
					pathname: () => `/chat/${session.id}`,
					openSession: () => undefined,
					openHome: () => undefined,
					openView: () => undefined,
					openSettings: () => undefined,
					openSideChat: () => true,
				},
			};

			const disposeFrontend = await activateFrontend(frontendCtx, { now: () => clock });
			const dec = decorators[0]!;
			const addAction = selectionActions.find((a) => a.id === "add-to-glossary")!;
			assert.ok(addAction, "+ Glossary selection action must be registered");

			// Path 2: Clicking "+ Glossary" (glossary.captureSelection) -> valid emit, resolves cleanly,
			// refreshes index + inline decorators, opens Detail Surface, records lookupCount === 1, decorates immediately!
			assert.equal(dec.match("Rab5 drives early endosome fusion.", { scope: "teaching:settled" }).length, 0);
			const emittedBeforeCapture = emittedTopics.length;
			const refreshBeforeCapture = refreshInlineCount;
			const surfacesBeforeCapture = surfaceOpens.length;

			const handled = await addAction.run({
				text: "Rab5",
				sessionId: session.id,
				sourceMessageId: "m1",
				sessionKind: "teaching",
				selector: { text: "Rab5", start: 0, end: 4, prefix: "", suffix: "" },
			});
			assert.equal(handled, true, "+ Glossary selection action must resolve true without host topic error");
			await new Promise((r) => setTimeout(r, 30));

			assert.equal(emittedTopics.length, emittedBeforeCapture + 1, "captureSelection must emit 1 notification");
			assert.equal(emittedTopics.at(-1), "glossary.updated");
			assert.ok(refreshInlineCount > refreshBeforeCapture, "captureSelection must trigger refreshInlineDecorators()");
			assert.equal(surfaceOpens.length, surfacesBeforeCapture + 1, "captureSelection must open Detail Surface");
			assert.equal(
				(surfaceContainer as HTMLElement | null)?.querySelector(".cg-surface-title")?.textContent,
				"Rab5",
				"Detail Surface must render captured term",
			);
			const rab5Entry = (await frontendCtx.call<{ entry: GlossaryEntry | null }>("glossary.get", { slug: "rab5" })).entry;
			assert.ok(rab5Entry);
			assert.equal(rab5Entry.lookupCount, 1, "Opening Detail Surface after captureSelection must record lookupCount === 1");
			assert.equal(
				dec.match("Rab5 drives early endosome fusion.", { scope: "teaching:settled" }).length,
				1,
				"Newly captured term must decorate immediately in current chat",
			);

			// Path 3: Stage-3 background extraction (drainQueue) -> emits valid "glossary.updated"
			// -> triggers frontend onNotification -> refreshes matcher & calls refreshInlineDecorators() automatically!
			assert.equal(dec.match("Dynamin severs coated pits.", { scope: "teaching:settled" }).length, 0);
			const emittedBeforeStage3 = emittedTopics.length;
			const refreshBeforeStage3 = refreshInlineCount;

			for (const l of serverEventListeners) l({ type: "turn-settled", chatId: session.id });
			await new Promise((r) => setTimeout(r, 80));

			assert.ok(emittedTopics.length > emittedBeforeStage3, "Stage-3 drainQueue must emit notification");
			assert.equal(emittedTopics.at(-1), "glossary.updated");
			assert.ok(refreshInlineCount > refreshBeforeStage3, "Stage-3 notification must auto-trigger refreshInlineDecorators()");
			assert.equal(
				dec.match("Dynamin severs coated pits.", { scope: "teaching:settled" }).length,
				1,
				"Stage-3 extracted term must auto-decorate via onNotification",
			);

			// Path 4: glossary.upsert RPC
			const emittedBeforeUpsert = emittedTopics.length;
			const refreshBeforeUpsert = refreshInlineCount;
			await frontendCtx.call("glossary.upsert", {
				term: "KDEL",
				kind: "concept",
				quickSummary: "C-terminal ER retention peptide signal.",
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(emittedTopics.length, emittedBeforeUpsert + 1, "glossary.upsert must emit 1 notification");
			assert.equal(emittedTopics.at(-1), "glossary.updated");
			assert.ok(refreshInlineCount > refreshBeforeUpsert);
			assert.equal(dec.match("KDEL retains ER proteins.", { scope: "teaching:settled" }).length, 1);

			// Path 5: glossary.mute RPC
			const emittedBeforeMute = emittedTopics.length;
			const refreshBeforeMute = refreshInlineCount;
			await frontendCtx.call("glossary.mute", { slug: "kdel", muted: true });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(emittedTopics.length, emittedBeforeMute + 1, "glossary.mute must emit 1 notification");
			assert.equal(emittedTopics.at(-1), "glossary.updated");
			assert.ok(refreshInlineCount > refreshBeforeMute);
			assert.equal(dec.match("KDEL retains ER proteins.", { scope: "teaching:settled" }).length, 0);

			// Path 6: glossary.delete RPC
			const emittedBeforeDelete = emittedTopics.length;
			const refreshBeforeDelete = refreshInlineCount;
			await frontendCtx.call("glossary.delete", { slug: "kdel" });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(emittedTopics.length, emittedBeforeDelete + 1, "glossary.delete must emit 1 notification");
			assert.equal(emittedTopics.at(-1), "glossary.updated");
			assert.ok(refreshInlineCount > refreshBeforeDelete);

			// Path 7: glossary_upsert agent tool
			const emittedBeforeTool = emittedTopics.length;
			const refreshBeforeTool = refreshInlineCount;
			const turnTools = registeredTools[0]!.create({ chatId: session.id, agent: "teacher" });
			const upsertTool = turnTools.find((t) => t.name === "glossary_upsert")!;
			await upsertTool.execute("tc-topic-1", {
				term: "Arf1",
				kind: "concept",
				quickSummary: "Small GTPase recruiting COPI coat complexes to Golgi membranes.",
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(emittedTopics.length, emittedBeforeTool + 1, "glossary_upsert tool must emit 1 notification");
			assert.equal(emittedTopics.at(-1), "glossary.updated");
			assert.ok(refreshInlineCount > refreshBeforeTool);
			assert.equal(dec.match("Arf1 recruits coats.", { scope: "teaching:settled" }).length, 1);

			// Every single emitted topic across all 7 paths must satisfy host regex and equal "glossary.updated"
			assert.ok(emittedTopics.length >= 7, `Expected >= 7 emissions across all paths, got ${emittedTopics.length}`);
			for (const topic of emittedTopics) {
				assert.equal(topic, "glossary.updated");
				assert.equal(HOST_NOTIFICATION_TOPIC_RE.test(topic), true);
			}

			disposeFrontend();
			disposeBackend();
		});
	});
});

test("E2E backend: glossary.index RPC returns valid <dataDir>/locale.json overrides and ignores unknown keys", async () => {
	await withTempDir(async (dir) => {
		const dataDir = path.join(dir, "plugin-data");
		fs.mkdirSync(dataDir, { recursive: true });
		const localePath = path.join(dataDir, "locale.json");
		fs.writeFileSync(
			localePath,
			JSON.stringify({
				askAboutIt: "Ask tutor",
				addToGlossary: "+ Save term",
				detailedNotesHeading: "Full Notes",
				unknownExtraKey: "must-be-dropped",
			}),
			"utf8",
		);

		const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
		const controller = new AbortController();
		const backendCtx: PluginBackendContext = {
			manifest: {
				apiVersion: 1,
				id: "concept-glossary",
				name: "Hover Glossary",
				version: "1.0.0",
				minAppVersion: "0.8.0",
			},
			directory: dir,
			dataDirectory: dataDir,
			signal: controller.signal,
			cleanup: () => undefined,
			handle: (op, handler) => {
				handlers.set(op, handler);
				return () => handlers.delete(op);
			},
			registerTools: () => () => undefined,
			registerInstructions: () => () => undefined,
			learning: {
				directory: dir,
				listSessions: () => [],
				getSession: () => null,
				graph: () => ({ nodes: [] }),
			},
			inference: {
				catalog: async () => ({
					models: [],
					defaults: { model: { provider: "openai", id: "mini-reason" }, thinkingLevel: "low" },
					slots: {},
					providers: [],
				}),
				complete: async () => {
					throw new Error("not used");
				},
			},
			events: {
				on: () => () => undefined,
				emit: () => undefined,
			},
		};

		const disposeBackend = await activateBackend(backendCtx);
		const indexHandler = handlers.get("glossary.index")!;
		const res = (await indexHandler(undefined)) as {
			labels?: Record<string, string>;
		};
		assert.deepEqual(res.labels, {
			askAboutIt: "Ask tutor",
			addToGlossary: "+ Save term",
			detailedNotesHeading: "Full Notes",
		});
		assert.equal("unknownExtraKey" in (res.labels ?? {}), false);

		// Corrupt locale.json fails closed (omits labels cleanly)
		fs.writeFileSync(localePath, "{not-valid-json", "utf8");
		const fallbackRes = (await indexHandler(undefined)) as {
			labels?: Record<string, string>;
		};
		assert.equal(fallbackRes.labels, undefined);

		disposeBackend();
	});
});

test("W-R2-1 E2E: real activateBackend external atomic swap across glossary.index, glossary.get, recordLookup, and mutating RPCs", async () => {
	await withTempDir(async (dir) => {
		const dataDir = path.join(dir, "plugin-data");
		fs.mkdirSync(dataDir, { recursive: true });
		let clock = Date.parse("2026-11-01T10:00:00.000Z");

		const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
		const emittedEvents: Array<{ topic: string; data: unknown }> = [];
		const controller = new AbortController();
		const backendCtx: PluginBackendContext = {
			manifest: {
				apiVersion: 1,
				id: "concept-glossary",
				name: "Hover Glossary",
				version: "1.0.0",
				minAppVersion: "0.8.0",
			},
			directory: dir,
			dataDirectory: dataDir,
			signal: controller.signal,
			cleanup: () => undefined,
			handle: (op, handler) => {
				handlers.set(op, handler);
				return () => handlers.delete(op);
			},
			registerTools: () => () => undefined,
			registerInstructions: () => () => undefined,
			learning: {
				directory: dir,
				listSessions: () => [],
				getSession: () => null,
				graph: () => ({ nodes: [] }),
			},
			inference: {
				catalog: async () => ({
					models: [],
					defaults: { model: { provider: "openai", id: "mini" }, thinkingLevel: "medium" },
					slots: {},
					providers: [],
				}),
				complete: async () => {
					throw new Error("not used");
				},
			},
			events: {
				on: () => () => undefined,
				emit: (topic, data) => {
					assertValidHostNotificationTopic(topic);
					emittedEvents.push({ topic, data });
				},
			},
		};

		const callRpc = async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			const h = handlers.get(op);
			if (!h) throw new Error(`Missing RPC handler: ${op}`);
			return (await h(input)) as T;
		};

		const glossaryPath = path.join(dataDir, "glossary.json");
		const externalSwap = (mutator: (doc: {
			version: number;
			entries: Record<string, Record<string, unknown>>;
			watermarks: Record<string, unknown>;
		}) => void) => {
			const doc = JSON.parse(fs.readFileSync(glossaryPath, "utf8")) as {
				version: number;
				entries: Record<string, Record<string, unknown>>;
				watermarks: Record<string, unknown>;
			};
			mutator(doc);
			const tmp = path.join(dataDir, `.ext-swap.${Math.random().toString(16).slice(2)}.tmp`);
			fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
			fs.renameSync(tmp, glossaryPath);
		};

		const disposeBackend = await activateBackend(backendCtx, { now: () => clock });
		await callRpc("glossary.upsert", { term: "COPI", quickSummary: "Retrograde coat." });
		await callRpc("glossary.upsert", { slug: "tnf-alfa", term: "TNF-alfa", quickSummary: "Cytokine." });
		await callRpc("glossary.upsert", { slug: "tnf-eb1fbdc1", term: "TNF", quickSummary: "Duplicate entry." });

		const initialIndex = await callRpc<{ revision: number; entries: Array<{ slug: string }> }>("glossary.index");
		const revBeforeSwap = initialIndex.revision;
		const emitsBeforeIndex = emittedEvents.length;

		// 1. glossary.index adopts external swap with fresh revision and 0 self-re-entrant emits
		externalSwap((doc) => {
			delete doc.entries["tnf-eb1fbdc1"];
			doc.entries["tnf-alfa"]!.aliases = ["TNF"];
		});
		const afterSwapIndex = await callRpc<{ revision: number; entries: Array<{ slug: string; aliases: string[] }> }>(
			"glossary.index",
		);
		assert.ok(afterSwapIndex.revision > revBeforeSwap, "glossary.index must return freshly bumped revision");
		assert.equal(afterSwapIndex.entries.some((e) => e.slug === "tnf-eb1fbdc1"), false);
		assert.deepEqual(afterSwapIndex.entries.find((e) => e.slug === "tnf-alfa")?.aliases, ["TNF"]);
		assert.equal(emittedEvents.length, emitsBeforeIndex, "glossary.index must emit 0 self-re-entrant glossary.updated events");

		// 2. glossary.recordLookup after external swap emits 1 external-reload update and preserves swap + lookupCount+1
		externalSwap((doc) => {
			doc.entries["dynamin"] = {
				slug: "dynamin",
				term: "Dynamin",
				kind: "concept",
				aliases: [],
				quickSummary: "Vesicle scission GTPase.",
				detailsByCourse: [],
				sources: [],
				muted: false,
				lookupCount: 0,
				createdAt: "2026-11-01T10:00:00.000Z",
				updatedAt: "2026-11-01T10:00:00.000Z",
			};
		});
		const emitsBeforeLookupSwap = emittedEvents.length;
		const lk1 = await callRpc<{ recorded: boolean; lookupCount: number }>("glossary.recordLookup", { slug: "copi" });
		assert.equal(lk1.recorded, true);
		assert.equal(lk1.lookupCount, 1);
		assert.equal(emittedEvents.length, emitsBeforeLookupSwap + 1, "recordLookup after external swap must emit 1 update");
		const diskAfterLookup = JSON.parse(fs.readFileSync(glossaryPath, "utf8")) as {
			entries: Record<string, { lookupCount?: number }>;
		};
		assert.ok(diskAfterLookup.entries["dynamin"], "recordLookup must preserve externally added entry");
		assert.equal(diskAfterLookup.entries["copi"]?.lookupCount, 1);

		// Unchanged recordLookup remains silent (0 emits)
		clock += LOOKUP_COOLDOWN_MS + 1000;
		const emitsBeforeSilentLookup = emittedEvents.length;
		const lk2 = await callRpc<{ recorded: boolean; lookupCount: number }>("glossary.recordLookup", { slug: "copi" });
		assert.equal(lk2.recorded, true);
		assert.equal(lk2.lookupCount, 2);
		assert.equal(emittedEvents.length, emitsBeforeSilentLookup, "unchanged recordLookup must stay silent");

		// 3. glossary.get after external swap adopts fresh entry and emits 1 update (second call emits 0)
		externalSwap((doc) => {
			doc.entries["dynamin"]!.quickSummary = "Updated Dynamin summary.";
		});
		const emitsBeforeGet = emittedEvents.length;
		const got = await callRpc<{ entry: GlossaryEntry | null }>("glossary.get", { slug: "dynamin" });
		assert.equal(got.entry?.quickSummary, "Updated Dynamin summary.");
		assert.equal(emittedEvents.length, emitsBeforeGet + 1, "glossary.get after external swap must emit 1 update");
		await callRpc("glossary.get", { slug: "dynamin" });
		assert.equal(emittedEvents.length, emitsBeforeGet + 1, "unchanged glossary.get must emit 0");

		// 4. Mutating RPCs after external swap emit <= 1 update (0 duplicate 2x emit)
		// 4a. glossary.upsert
		externalSwap((doc) => {
			doc.entries["clathrin"] = {
				slug: "clathrin",
				term: "Clathrin",
				kind: "concept",
				aliases: [],
				quickSummary: "Endocytic coat.",
				detailsByCourse: [],
				sources: [],
				muted: false,
				lookupCount: 0,
				createdAt: "2026-11-01T10:00:00.000Z",
				updatedAt: "2026-11-01T10:00:00.000Z",
			};
		});
		const emitsBeforeUpsert = emittedEvents.length;
		await callRpc("glossary.upsert", { term: "KDEL", quickSummary: "ER retrieval tag." });
		assert.equal(emittedEvents.length, emitsBeforeUpsert + 1, "glossary.upsert after external swap must emit once (no 2x)");
		const diskAfterUpsert = JSON.parse(fs.readFileSync(glossaryPath, "utf8")) as {
			entries: Record<string, unknown>;
		};
		assert.ok(diskAfterUpsert.entries["clathrin"]);
		assert.ok(diskAfterUpsert.entries["kdel"]);

		// 4b. glossary.mute succeeds -> 1 emit
		externalSwap((doc) => {
			doc.entries["kdel"]!.quickSummary = "Externally refined KDEL summary.";
		});
		const emitsBeforeMute = emittedEvents.length;
		await callRpc("glossary.mute", { slug: "copi", muted: true });
		assert.equal(emittedEvents.length, emitsBeforeMute + 1, "glossary.mute after external swap must emit once (no 2x)");

		// 4c. glossary.delete on externally already-deleted slug -> deleted:false + 1 external reload emit
		externalSwap((doc) => {
			delete doc.entries["kdel"];
		});
		const emitsBeforeNoopDelete = emittedEvents.length;
		const delRes = await callRpc<{ deleted: boolean }>("glossary.delete", { slug: "kdel" });
		assert.equal(delRes.deleted, false);
		assert.equal(emittedEvents.length, emitsBeforeNoopDelete + 1, "no-op delete after external swap must still emit once");

		// 4d. glossary.mute throwing after external deletion of target slug -> rejects + still emits 1 reload update
		externalSwap((doc) => {
			delete doc.entries["clathrin"];
		});
		const emitsBeforeThrowingMute = emittedEvents.length;
		await assert.rejects(() => callRpc("glossary.mute", { slug: "clathrin", muted: true }), /not found/i);
		assert.equal(
			emittedEvents.length,
			emitsBeforeThrowingMute + 1,
			"throwing mutator after external swap must still emit 1 reload update",
		);

		// 5. External deletion causes mutating RPC to fail closed without recreating glossary.json
		fs.unlinkSync(glossaryPath);
		await assert.rejects(() => callRpc("glossary.upsert", { term: "Ghost", quickSummary: "Must fail." }));
		assert.equal(fs.existsSync(glossaryPath), false);

		disposeBackend();
	});
});

test("BLOCKER #1 E2E: emitUpdated guards re-entrant external swap (1 event, monotonic revision, fresh count)", async () => {
	await withTempDir(async (dir) => {
		const dataDir = path.join(dir, "plugin-data");
		fs.mkdirSync(dataDir, { recursive: true });
		const glossaryPath = path.join(dataDir, "glossary.json");

		const session: ChatRecord = {
			id: "chat-reentrant",
			title: "Vesicular Traffic",
			createdAt: "2026-11-01T10:00:00.000Z",
			updatedAt: "2026-11-01T10:05:00.000Z",
			messages: [
				{ id: "m0", role: "user", content: "Explain COPI." },
				{ id: "m1", role: "assistant", content: [{ type: "text", text: "COPI drives retrograde sorting." }] },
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
					supportedLevels: ["off", "medium"],
					cost: null,
					contextWindow: 128000,
					maxTokens: 4096,
				},
			],
			defaults: { model: { provider: "openai", id: "mini-reason" }, thinkingLevel: "medium" },
			slots: { cheap: { model: { provider: "openai", id: "mini-reason" }, thinkingLevel: "medium" } },
			providers: [{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true }],
		};

		const serverEventListeners = new Set<(e: ServerEvent) => void>();
		const emittedEvents: Array<{ revision: number; count: number }> = [];
		let llmCalls = 0;

		const backendCtx: PluginBackendContext = {
			manifest: {
				apiVersion: 1,
				id: "concept-glossary",
				name: "Hover Glossary",
				version: "1.0.0",
				minAppVersion: "0.8.0",
			},
			directory: dir,
			dataDirectory: dataDir,
			signal: new AbortController().signal,
			cleanup: () => undefined,
			handle: () => () => undefined,
			registerTools: () => () => undefined,
			registerInstructions: () => () => undefined,
			learning: {
				directory: dir,
				listSessions: () => [
					{ id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt },
				],
				getSession: (id) => (id === session.id ? session : null),
				graph: () => ({ nodes: [] }),
			},
			inference: {
				catalog: async () => catalog,
				complete: async (): Promise<AssistantMessage> => {
					llmCalls++;
					if (llmCalls === 1) {
						// Stage 2 preseed commits COPI (revision -> 1, count -> 1)
						return {
							role: "assistant",
							stopReason: "stop",
							content: [
								{
									type: "text",
									text: JSON.stringify({
										entries: [{ term: "COPI", kind: "concept", quickSummary: "Retrograde coat." }],
									}),
								},
							],
						};
					}
					// Between Stage 2 commit and Stage 3 error-return emitUpdated(), external process swaps glossary.json
					const doc = JSON.parse(fs.readFileSync(glossaryPath, "utf8")) as {
						version: number;
						entries: Record<string, Record<string, unknown>>;
						watermarks: Record<string, unknown>;
					};
					doc.entries["external-peer"] = {
						slug: "external-peer",
						term: "ExternalPeer",
						kind: "concept",
						aliases: [],
						quickSummary: "Added externally between preseed and delta error exit.",
						detailsByCourse: [],
						sources: [],
						muted: false,
						lookupCount: 0,
						createdAt: "2026-11-01T10:00:00.000Z",
						updatedAt: "2026-11-01T10:00:00.000Z",
					};
					const tmp = path.join(dataDir, `.ext-reentrant.${Math.random().toString(16).slice(2)}.tmp`);
					fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
					fs.renameSync(tmp, glossaryPath);

					// Stage 3 delta returns error -> processChat exits via `if (mutatedEntries) this.onUpdated()`
					return { role: "assistant", stopReason: "error", content: [] };
				},
			},
			events: {
				on: (listener) => {
					serverEventListeners.add(listener);
					return () => serverEventListeners.delete(listener);
				},
				emit: (topic, data) => {
					assertValidHostNotificationTopic(topic);
					emittedEvents.push(data as { revision: number; count: number });
				},
			},
		};

		const disposeBackend = await activateBackend(backendCtx, { debounceMs: 5 });
		for (const listener of serverEventListeners) {
			listener({ type: "turn-settled", chatId: session.id });
		}
		await new Promise((r) => setTimeout(r, 80));

		assert.equal(llmCalls, 2, "expected Stage 2 preseed + Stage 3 delta call");
		assert.equal(emittedEvents.length, 1, "emitUpdated must emit strictly 1 event (no re-entrant double emit)");
		assert.deepEqual(
			emittedEvents[0],
			{ revision: 2, count: 2 },
			"single emitted event must carry fresh monotonic revision (2) and fresh count (2)",
		);

		disposeBackend();
	});
});

test("v1.2.0 D8-backend + B5 E2E: throwing registerTools rolls back handlers, and live backend+frontend optimistic conflict recovery works end-to-end", async () => {
	await withTempDir(async (dir) => {
		// Part 1 (D8-backend): throwing registerTools rolls back all earlier handle() registrations
		const activeHandlers = new Set<string>();
		const failBackendCtx: PluginBackendContext = {
			manifest: {
				apiVersion: 1,
				id: "concept-glossary",
				name: "Hover Glossary",
				version: "1.2.0",
				minAppVersion: "0.8.0",
			},
			directory: dir,
			dataDirectory: path.join(dir, "fail-data"),
			signal: new AbortController().signal,
			cleanup: () => undefined,
			learning: {
				directory: dir,
				listSessions: () => [],
				getSession: () => null,
				graph: () => ({ nodes: [] }),
			},
			inference: {
				catalog: async () => ({
					models: [],
					providers: [],
					defaults: { model: { provider: "openai", id: "none" }, thinkingLevel: "off" },
					slots: {},
				}),
				complete: async () => ({ role: "assistant", stopReason: "stop", content: [] }),
			},
			registerInstructions: () => () => undefined,
			handle: (name) => {
				activeHandlers.add(name);
				return () => activeHandlers.delete(name);
			},
			registerTools: () => {
				throw new Error("simulated registerTools crash");
			},
			events: {
				on: () => () => undefined,
				emit: () => undefined,
			},
		};

		await assert.rejects(() => activateBackend(failBackendCtx), /simulated registerTools crash/);
		assert.equal(activeHandlers.size, 0, "backend activation failure must roll back all earlier RPC handlers");

		// Part 2 (B5 E2E): real backend + real frontend edit conflict -> Reload latest -> Save succeeds without wiping background update
		await withDom(async () => {
			const dataDir = path.join(dir, "live-b5");
			const rpcHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
			const notifListeners = new Set<(e: PluginNotification) => void>();
			const backendCtrl = new AbortController();

			const backendCtx: PluginBackendContext = {
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Hover Glossary",
					version: "1.2.0",
					minAppVersion: "0.8.0",
				},
				directory: dir,
				dataDirectory: dataDir,
				signal: backendCtrl.signal,
				cleanup: () => undefined,
				learning: {
					directory: dir,
					listSessions: () => [],
					getSession: () => null,
					graph: () => ({ nodes: [] }),
				},
				inference: {
					catalog: async () => ({
					models: [],
					providers: [],
					defaults: { model: { provider: "openai", id: "none" }, thinkingLevel: "off" },
					slots: {},
				}),
					complete: async () => ({ role: "assistant", stopReason: "stop", content: [] }),
				},
				registerInstructions: () => () => undefined,
				registerTools: () => () => undefined,
				handle: (name, handler) => {
					rpcHandlers.set(name, handler);
					return () => rpcHandlers.delete(name);
				},
				events: {
					on: () => () => undefined,
					emit: (topic, data) => {
						assertValidHostNotificationTopic(topic);
						for (const l of notifListeners) {
							l({ pluginId: "concept-glossary", topic, data });
						}
					},
				},
			};

			const disposeBackend = await activateBackend(backendCtx, { debounceMs: 5 });

			// Seed initial concept via real backend RPC
			await rpcHandlers.get("glossary.upsert")!({
				term: "Lysosome",
				quickSummary: "Initial lysosome summary.",
				aliases: ["Acid vesicle"],
				courseTag: "Cell Biology",
				detail: "Initial note.",
			});

			const frontendCtrl = new AbortController();
			const decorators: PluginInlineDecorator[] = [];
			let surfaceContainer: HTMLElement | null = null;

			const frontendCtx: PluginFrontendContext = {
				manifest: {
					apiVersion: 1,
					id: "concept-glossary",
					name: "Hover Glossary",
					version: "1.2.0",
					minAppVersion: "0.8.0",
				},
				signal: frontendCtrl.signal,
				cleanup: () => undefined,
				registerView: () => () => undefined,
				registerAction: () => () => undefined,
				placeAction: () => () => undefined,
				refreshActions: () => undefined,
				registerInlineDecorator: (dec) => {
					decorators.push(dec);
					return () => {
						const idx = decorators.indexOf(dec);
						if (idx >= 0) decorators.splice(idx, 1);
					};
				},
				refreshInlineDecorators: () => undefined,
				registerSelectionAction: () => () => undefined,
				ui: {
					mountMarkdown: (c, p) => {
						c.textContent = p.text;
						return { update: () => undefined, dispose: () => undefined };
					},
					openSurface: (props: PluginSurfaceProps) => {
						const mountCtrl = new AbortController();
						const hostDiv = document.createElement("div");
						document.body.appendChild(hostDiv);
						surfaceContainer = hostDiv;
						const cleanupFn = typeof props.content === "function" ? props.content(hostDiv, mountCtrl.signal) : undefined;
						return {
							update: () => undefined,
							dispose: () => {
								mountCtrl.abort();
								if (typeof cleanupFn === "function") cleanupFn();
								hostDiv.remove();
								if (surfaceContainer === hostDiv) surfaceContainer = null;
							},
						};
					},
				},
				call: async <T = unknown>(op: string, input?: unknown): Promise<T> => {
					const handler = rpcHandlers.get(op);
					if (!handler) throw new Error(`Missing handler ${op}`);
					return (await handler(input)) as T;
				},
				onNotification: (listener) => {
					notifListeners.add(listener);
					return () => notifListeners.delete(listener);
				},
				onAppEvent: () => () => undefined,
				onResync: () => () => undefined,
				app: {
					pathname: () => "/chat/chat-1",
					openSession: () => undefined,
					openHome: () => undefined,
					openView: () => undefined,
					openSettings: () => undefined,
					openSideChat: () => true,
				},
			};

			const disposeFrontend = await activateFrontend(frontendCtx);
			const span = document.createElement("span");
			span.textContent = "Lysosome";
			document.body.appendChild(span);

			// Open Detail Surface & enter Edit mode
			decorators[0]!.onActivate?.({
				element: span,
				key: "lysosome",
				matchedText: "Lysosome",
				scope: "teaching:settled",
				inputType: "mouse",
			});
			await new Promise((r) => setTimeout(r, 20));
			(surfaceContainer!.querySelector('[data-action="edit"]') as HTMLButtonElement).click();

			// Background extraction concurrently adds a new alias + detail via real backend RPC
			await rpcHandlers.get("glossary.upsert")!({
				term: "Lysosome",
				quickSummary: "Background summary.",
				summaryOrigin: "llm",
				aliases: ["Hydrolase compartment"],
				courseTag: "Biochemistry",
				detail: "Contains acid hydrolases.",
				preserveExistingSummary: true,
			});

			// User clicks Save with stale snapshot -> backend rejects with conflict, preserving background data!
			(surfaceContainer!.querySelector("form.cg-form") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
			await new Promise((r) => setTimeout(r, 20));

			const afterReject = (await rpcHandlers.get("glossary.get")!({ slug: "lysosome" })) as { entry: GlossaryEntry };
			assert.ok(afterReject.entry.aliases.includes("Hydrolase compartment"), "background alias must survive stale Save rejection");
			assert.equal(afterReject.entry.detailsByCourse.length, 2, "background course detail must survive stale Save rejection");

			// User clicks Reload latest -> edit form refreshes with background alias -> Save now succeeds!
			const reloadBtn = surfaceContainer!.querySelector('[data-action="reload-latest"]') as HTMLButtonElement | null;
			assert.ok(reloadBtn, "E2E conflict must display Reload latest button");
			reloadBtn!.click();
			await new Promise((r) => setTimeout(r, 20));

			const summaryInput = surfaceContainer!.querySelector('textarea[name="quickSummary"]') as HTMLTextAreaElement;
			summaryInput.value = "User refined lysosome summary.";
			(surfaceContainer!.querySelector("form.cg-form") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
			await new Promise((r) => setTimeout(r, 20));

			const afterReloadSave = (await rpcHandlers.get("glossary.get")!({ slug: "lysosome" })) as { entry: GlossaryEntry };
			assert.equal(afterReloadSave.entry.quickSummary, "User refined lysosome summary.");
			assert.ok(afterReloadSave.entry.aliases.includes("Hydrolase compartment"), "reloaded edit must preserve background alias");
			assert.equal(afterReloadSave.entry.detailsByCourse.length, 2);

			disposeFrontend();
			disposeBackend();
		});
	});
});