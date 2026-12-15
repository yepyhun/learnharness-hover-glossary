import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import type {
	AssistantMessage,
	ModelCatalogResponse,
	PluginBackendContext,
	PluginFrontendContext,
	PluginInferenceRequest,
	PluginSurfaceProps,
} from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import { openDetailSurface } from "../src/detail-surface.ts";
import { DOM_DECORATED_ATTR } from "../src/flashcards-decorator.ts";
import { activate as activateFrontend } from "../src/main.ts";
import {
	QUICK_ASK_MAX_CARD_CONTEXT_LEN,
	QUICK_ASK_MAX_COURSE_TAG_LEN,
	QUICK_ASK_MAX_HISTORY_TURNS,
	QUICK_ASK_MAX_QUESTION_LEN,
	QUICK_ASK_MAX_TURN_LEN,
	QUICK_ASK_TIMEOUT_MS,
	buildQuickAskMessages,
	resolveQuickAskModel,
	resolveQuickAskThinking,
	validateQuickAskInput,
	type QuickAskResponse,
} from "../src/quick-ask.ts";
import { GlossaryStore } from "../src/store.ts";
import {
	DEFAULT_GLOSSARY_LABELS,
	mergeGlossaryLabels,
	toIndexItem,
	type GlossaryEntry,
	type GlossaryUpsertInput,
} from "../src/types.ts";

async function withDom(
	fn: (dom: ReturnType<typeof parseHTML>) => void | Promise<void>,
): Promise<void> {
	const dom = parseHTML("<!doctype html><html><head><title>LearnHarness</title></head><body></body></html>");
	const g = globalThis as Record<string, unknown>;
	const saved: Record<string, unknown> = {
		window: g.window,
		document: g.document,
		HTMLElement: g.HTMLElement,
		Node: g.Node,
		Event: g.Event,
		CustomEvent: g.CustomEvent,
		MutationObserver: g.MutationObserver,
	};
	g.window = dom.window;
	g.document = dom.document;
	g.HTMLElement = dom.HTMLElement;
	g.Node = dom.Node;
	g.Event = dom.Event;
	g.CustomEvent = dom.CustomEvent;
	g.MutationObserver = dom.window.MutationObserver;
	Object.defineProperty(dom.window, "innerWidth", { value: 1024, configurable: true });
	Object.defineProperty(dom.window, "innerHeight", { value: 768, configurable: true });
	try {
		await fn(dom);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete g[k];
			else g[k] = v;
		}
	}
}

function flush(ms = 25): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCatalog(overrides?: Partial<ModelCatalogResponse>): ModelCatalogResponse {
	return {
		providers: [
			{ id: "openai", envVar: "OPENAI_API_KEY", keyPresent: true },
		],
		defaults: {
			model: { provider: "openai", id: "gpt-default" },
			thinkingLevel: "high",
		},
		slots: {
			cheap: {
				model: { provider: "openai", id: "gpt-cheap" },
				thinkingLevel: "low",
			},
			strong: {
				model: { provider: "openai", id: "gpt-strong" },
				thinkingLevel: "high",
			},
		},
		models: [
			{
				id: "gpt-cheap",
				name: "GPT Cheap",
				provider: "openai",
				reasoning: true,
				input: ["text"],
				supportedLevels: ["off", "minimal", "low", "medium", "high"],
				cost: null,
				contextWindow: 128_000,
				maxTokens: 16_384,
			},
			{
				id: "gpt-default",
				name: "GPT Default",
				provider: "openai",
				reasoning: true,
				input: ["text"],
				supportedLevels: ["high", "xhigh", "max"],
				cost: null,
				contextWindow: 128_000,
				maxTokens: 16_384,
			},
			{
				id: "gpt-strong",
				name: "GPT Strong",
				provider: "openai",
				reasoning: false,
				input: ["text"],
				supportedLevels: ["off"],
				cost: null,
				contextWindow: 128_000,
				maxTokens: 16_384,
			},
		],
		...overrides,
	};
}

function makeEntry(overrides: Partial<GlossaryEntry> & { slug: string; term: string }): GlossaryEntry {
	const now = "2026-04-01T10:00:00.000Z";
	return {
		slug: overrides.slug,
		term: overrides.term,
		senseLabel: overrides.senseLabel,
		kind: overrides.kind ?? "concept",
		aliases: overrides.aliases ?? [],
		strictCase: overrides.strictCase,
		quickSummary: overrides.quickSummary ?? `Summary for ${overrides.term}`,
		summaryOrigin: overrides.summaryOrigin ?? "llm",
		processSteps: overrides.processSteps,
		detailsByCourse: overrides.detailsByCourse ?? [],
		sources: overrides.sources ?? [],
		muted: overrides.muted ?? false,
		lookupCount: overrides.lookupCount ?? 0,
		createdAt: overrides.createdAt ?? now,
		updatedAt: overrides.updatedAt ?? now,
	};
}

function createBackendHarness(opts: {
	dataDir: string;
	catalog?: ModelCatalogResponse;
	completeImpl?: (req: PluginInferenceRequest) => Promise<AssistantMessage>;
}) {
	const controller = new AbortController();
	const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
	const inferenceRequests: PluginInferenceRequest[] = [];
	const catalog = opts.catalog ?? makeCatalog();

	const ctx: PluginBackendContext = {
		manifest: {
			apiVersion: 1,
			id: "concept-glossary",
			name: "Hover Glossary",
			version: "1.5.0",
			minAppVersion: "0.8.0",
		},
		directory: opts.dataDir,
		dataDirectory: opts.dataDir,
		signal: controller.signal,
		cleanup: () => undefined,
		learning: {
			directory: opts.dataDir,
			listSessions: () => [],
			getSession: () => null,
			graph: () => ({ nodes: [] }),
		},
		inference: {
			catalog: async () => catalog,
			complete: async (req) => {
				inferenceRequests.push(req);
				if (opts.completeImpl) {
					return opts.completeImpl(req);
				}
				return {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: "Direct concise explanation with an example." }],
				};
			},
		},
		registerInstructions: () => () => undefined,
		registerTools: () => () => undefined,
		handle: (name, handler) => {
			handlers.set(name, handler);
			return () => {
				handlers.delete(name);
			};
		},
		events: {
			on: () => () => undefined,
			emit: () => undefined,
		},
	};

	return {
		ctx,
		controller,
		inferenceRequests,
		call: async <T = unknown>(name: string, input?: unknown): Promise<T> => {
			const h = handlers.get(name);
			assert.ok(h, `Expected RPC handler ${name}`);
			return (await h(input)) as T;
		},
	};
}

function createFrontendHarness(options: {
	pathname: string;
	store?: GlossaryStore;
	entries?: GlossaryEntry[];
	quickAskImpl?: (input: unknown) => Promise<QuickAskResponse>;
}) {
	const controller = new AbortController();
	let pathname = options.pathname;
	const localMap = new Map<string, GlossaryEntry>(
		(options.entries ?? []).map((e) => [e.slug, structuredClone(e)]),
	);
	const sideChatCalls: unknown[] = [];
	const quickAskCalls: unknown[] = [];
	const upsertCalls: GlossaryUpsertInput[] = [];
	let surfaceContainer: HTMLElement | null = null;
	let markdownMountCalls = 0;

	const ctx: PluginFrontendContext = {
		manifest: {
			apiVersion: 1,
			id: "concept-glossary",
			name: "Hover Glossary",
			version: "1.5.0",
			minAppVersion: "0.8.0",
		},
		signal: controller.signal,
		cleanup: () => undefined,
		registerView: () => () => undefined,
		registerAction: () => () => undefined,
		placeAction: () => () => undefined,
		refreshActions: () => undefined,
		registerInlineDecorator: () => () => undefined,
		refreshInlineDecorators: () => undefined,
		registerSelectionAction: () => () => undefined,
		ui: {
			mountMarkdown: (container, props) => {
				markdownMountCalls++;
				container.textContent = props.text;
				return {
					update: (next) => {
						if (next.text !== undefined) container.textContent = next.text;
					},
					dispose: () => {
						container.textContent = "";
					},
				};
			},
			openSurface: (props: PluginSurfaceProps, opts?: { signal?: AbortSignal }) => {
				const mountCtrl = new AbortController();
				const onOuterAbort = () => mountCtrl.abort();
				opts?.signal?.addEventListener("abort", onOuterAbort, { once: true });
				const hostDiv = document.createElement("div");
				hostDiv.setAttribute("data-surface-title", props.title);
				document.body.appendChild(hostDiv);
				surfaceContainer = hostDiv;
				let cleanupFn: (() => void) | undefined;
				if (typeof props.content === "function") {
					const ret = props.content(hostDiv, mountCtrl.signal);
					if (typeof ret === "function") cleanupFn = ret;
				} else {
					hostDiv.appendChild(props.content);
				}
				let disposed = false;
				return {
					update: (next) => {
						if (next.title) hostDiv.setAttribute("data-surface-title", next.title);
					},
					dispose: () => {
						if (disposed) return;
						disposed = true;
						opts?.signal?.removeEventListener("abort", onOuterAbort);
						mountCtrl.abort();
						cleanupFn?.();
						hostDiv.remove();
						if (surfaceContainer === hostDiv) surfaceContainer = null;
					},
				};
			},
		},
		call: async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			if (op === "glossary.index") {
				const items = options.store
					? options.store.listIndex({ notify: false })
					: Array.from(localMap.values()).map(toIndexItem);
				return { revision: 1, entries: items } as T;
			}
			if (op === "glossary.get") {
				const slug = (input as { slug: string }).slug;
				const entry = options.store ? options.store.get(slug) : (localMap.get(slug) ?? null);
				return { entry } as T;
			}
			if (op === "glossary.recordLookup") {
				return { recorded: true, lookupCount: 1 } as T;
			}
			if (op === "glossary.quickAsk") {
				quickAskCalls.push(input);
				if (options.quickAskImpl) {
					return (await options.quickAskImpl(input)) as T;
				}
				return {
					answer: "Catalysts lower activation energy without being consumed.",
					modelLabel: "GPT Cheap (openai/gpt-cheap)",
				} as T;
			}
			if (op === "glossary.upsert") {
				const payload = input as GlossaryUpsertInput;
				upsertCalls.push(payload);
				if (options.store) {
					return (await options.store.upsert(payload)) as T;
				}
				const existing = payload.slug ? localMap.get(payload.slug) : undefined;
				const updated: GlossaryEntry = existing
					? {
							...existing,
							detailsByCourse: payload.detail
								? [
										...existing.detailsByCourse.filter(
											(d) => d.courseTag.toLowerCase() !== (payload.courseTag ?? "General").toLowerCase(),
										),
										{
											courseTag: payload.courseTag ?? "General",
											markdown: [
												existing.detailsByCourse.find(
													(d) =>
														d.courseTag.toLowerCase() ===
														(payload.courseTag ?? "General").toLowerCase(),
												)?.markdown,
												payload.detail,
											]
												.filter(Boolean)
												.join("\n\n"),
											updatedAt: "2026-04-02T10:00:00.000Z",
										},
									]
								: existing.detailsByCourse,
						}
					: makeEntry({ slug: payload.slug ?? "new", term: payload.term });
				localMap.set(updated.slug, updated);
				return { entry: updated, created: !existing, revision: 2 } as T;
			}
			throw new Error(`Unexpected RPC op: ${op}`);
		},
		onNotification: () => () => undefined,
		onAppEvent: () => () => undefined,
		onResync: () => () => undefined,
		app: {
			pathname: () => pathname,
			openSession: () => undefined,
			openHome: () => undefined,
			openView: () => undefined,
			openSettings: () => undefined,
			openSideChat: (opts) => {
				sideChatCalls.push(opts);
				return true;
			},
		},
	};

	return {
		ctx,
		controller,
		sideChatCalls,
		quickAskCalls,
		upsertCalls,
		getSurface: () => surfaceContainer,
		getMarkdownMountCalls: () => markdownMountCalls,
		setPathname: (next: string) => {
			pathname = next;
		},
	};
}

// ─── (a) Pure helpers: LH-03 thinking, validation/bounds, prompt grounding ───

test("resolveQuickAskThinking enforces LH-03: picks medium or lowest >= medium, never low/minimal/off", () => {
	assert.equal(resolveQuickAskThinking(["off", "minimal", "low", "medium", "high"]), "medium");
	assert.equal(resolveQuickAskThinking(["high", "xhigh", "max"]), "high");
	assert.equal(resolveQuickAskThinking(["xhigh", "max"]), "xhigh");
	assert.equal(resolveQuickAskThinking(["max"]), "max");
	assert.equal(resolveQuickAskThinking(["off", "minimal", "low"]), undefined);
	assert.equal(resolveQuickAskThinking(["off"]), undefined);
	assert.equal(resolveQuickAskThinking([]), undefined);
	assert.equal(resolveQuickAskThinking(undefined), undefined);

	// Model resolver clamps cheap slot thinkingLevel "low" up to "medium"
	const resolved = resolveQuickAskModel(makeCatalog());
	assert.ok(resolved);
	assert.equal(resolved.model.id, "gpt-cheap");
	assert.equal(resolved.model.thinkingLevel, "medium");

	// Non-reasoning model omits thinkingLevel
	const nonReasoning = resolveQuickAskModel(
		makeCatalog({
			slots: {
				cheap: { model: { provider: "openai", id: "gpt-strong" }, thinkingLevel: "low" },
			},
		}),
	);
	assert.ok(nonReasoning);
	assert.equal(nonReasoning.model.id, "gpt-strong");
	assert.equal(nonReasoning.model.thinkingLevel, undefined);
});

test("validateQuickAskInput enforces strict bounds and rejects malformed/prototype payloads", () => {
	const ok = validateQuickAskInput({
		slug: "  enzyme ",
		question: "  Why does pH affect rate?  ",
		courseTag: " Biochemistry ",
		cardContext: " An enzyme lowers activation energy. ",
		history: [
			{ role: "user", text: "What is it?" },
			{ role: "assistant", text: "A biological catalyst." },
		],
	});
	assert.equal(ok.slug, "enzyme");
	assert.equal(ok.question, "Why does pH affect rate?");
	assert.equal(ok.courseTag, "Biochemistry");
	assert.equal(ok.cardContext, "An enzyme lowers activation energy.");
	assert.equal(ok.history.length, 2);

	assert.throws(() => validateQuickAskInput(null), /must be an object/);
	assert.throws(() => validateQuickAskInput({ slug: "", question: "hi" }), /non-empty slug/);
	assert.throws(() => validateQuickAskInput({ slug: "__proto__", question: "hi" }), /Forbidden slug/);
	assert.throws(() => validateQuickAskInput({ slug: "enzyme", question: "   " }), /non-empty/);
	assert.throws(
		() => validateQuickAskInput({ slug: "enzyme", question: "a".repeat(QUICK_ASK_MAX_QUESTION_LEN + 1) }),
		/exceeds 1000/,
	);
	assert.throws(
		() =>
			validateQuickAskInput({
				slug: "enzyme",
				question: "ok",
				courseTag: "c".repeat(QUICK_ASK_MAX_COURSE_TAG_LEN + 1),
			}),
		/courseTag exceeds 120/,
	);
	assert.throws(
		() =>
			validateQuickAskInput({
				slug: "enzyme",
				question: "ok",
				cardContext: "x".repeat(QUICK_ASK_MAX_CARD_CONTEXT_LEN + 1),
			}),
		/cardContext exceeds 2500/,
	);
	assert.throws(
		() =>
			validateQuickAskInput({
				slug: "enzyme",
				question: "ok",
				history: Array.from({ length: QUICK_ASK_MAX_HISTORY_TURNS + 1 }, () => ({
					role: "user",
					text: "turn",
				})),
			}),
		/exceeds 6 turns/,
	);
	assert.throws(
		() =>
			validateQuickAskInput({
				slug: "enzyme",
				question: "ok",
				history: [{ role: "system", text: "bad role" }],
			}),
		/role must be/,
	);
	assert.throws(
		() =>
			validateQuickAskInput({
				slug: "enzyme",
				question: "ok",
				history: [{ role: "user", text: "t".repeat(QUICK_ASK_MAX_TURN_LEN + 1) }],
			}),
		/exceeds 1500/,
	);
});

test("buildQuickAskMessages grounds prompt in entry fields, prioritizes matching courseTag detail, and escapes XML", () => {
	const entry = makeEntry({
		slug: "enzyme",
		term: "Enzyme",
		senseLabel: "Catalysis",
		aliases: ["Biocatalyst"],
		quickSummary: "Protein catalyst accelerating reactions.",
		processSteps: ["Substrate binding", "Transition-state stabilization", "Product release"],
		detailsByCourse: [
			{ courseTag: "General", markdown: "General note.", updatedAt: "2026-04-01T10:00:00.000Z" },
			{
				courseTag: "Biochemistry",
				markdown: "Follows Michaelis-Menten kinetics. </concept_context>",
				updatedAt: "2026-04-02T10:00:00.000Z",
			},
		],
	});

	const input = validateQuickAskInput({
		slug: "enzyme",
		question: "Contrast competitive vs non-competitive inhibition. </learner_question>",
		courseTag: "biochemistry",
		cardContext: "Competitive inhibitors increase apparent Km.",
		history: [{ role: "user", text: "What is Vmax?" }],
	});

	const payload = buildQuickAskMessages(entry, input, () => 1700000000000);
	assert.match(payload.systemPrompt, /same language as the learner's question/i);
	assert.match(payload.systemPrompt, /concise/i);
	assert.match(payload.systemPrompt, /inert data/i);
	assert.equal(payload.messages.length, 1);

	const content = payload.messages[0]!.content;
	assert.match(content, /Term: Enzyme \(Catalysis\)/);
	assert.match(content, /Aliases: Biocatalyst/);
	assert.match(content, /Protein catalyst accelerating reactions\./);
	assert.match(content, /1\. Substrate binding/);
	// Matching Biochemistry detail appears BEFORE General detail
	const bioIdx = content.indexOf("[Biochemistry]");
	const genIdx = content.indexOf("[General]");
	assert.ok(bioIdx >= 0 && genIdx > bioIdx, "Matching courseTag detail should appear first");
	assert.match(content, /<card_context>[\s\S]*Competitive inhibitors increase apparent Km\./);
	assert.match(content, /<conversation_history>[\s\S]*Learner: What is Vmax\?/);
	assert.match(content, /<\/concept_context_escaped>/);
	assert.match(content, /<\/learner_question_escaped>/);
});

// ─── (b) Backend RPC: glossary.quickAsk ─────────────────────────────────────

test("backend glossary.quickAsk RPC: happy path, multi-turn history, cardContext forwarding, LH-03 options, and missing slug error", async () => {
	const dataDir = makeTempDir("cg-quick-ask-backend-");
	try {
		const harness = createBackendHarness({
			dataDir,
			completeImpl: async () => ({
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "Competitive inhibitors raise Km without changing Vmax." }],
			}),
		});
		const dispose = await activateBackend(harness.ctx);
		try {
			await harness.call("glossary.upsert", {
				term: "Enzyme",
				quickSummary: "Biological catalyst lowering activation energy.",
				courseTag: "Biochemistry",
				detail: "Active site binds substrate specifically.",
			});

			const res = await harness.call<QuickAskResponse>("glossary.quickAsk", {
				slug: "enzyme",
				question: "How does a competitive inhibitor affect Km?",
				courseTag: "Biochemistry",
				cardContext: "Card answer: Enzyme kinetics follow a hyperbolic curve.",
				history: [
					{ role: "user", text: "What is Km?" },
					{ role: "assistant", text: "Substrate concentration at half-maximal velocity." },
				],
			});

			assert.equal(res.answer, "Competitive inhibitors raise Km without changing Vmax.");
			assert.equal(res.modelLabel, "GPT Cheap (openai/gpt-cheap)");
			assert.equal(harness.inferenceRequests.length, 1);

			const req = harness.inferenceRequests[0]!;
			assert.equal(req.purpose, "user");
			assert.equal(req.model.id, "gpt-cheap");
			assert.equal(req.model.thinkingLevel, "medium");
			assert.equal(req.options?.timeoutMs, QUICK_ASK_TIMEOUT_MS);
			assert.equal(req.options?.maxRetries, 0);
			assert.equal((req.options as Record<string, unknown> | undefined)?.reasoning, undefined);
			assert.equal(req.signal, harness.ctx.signal);

			const promptBody = req.context.messages[0]!.content;
			assert.match(promptBody, /Active site binds substrate specifically\./);
			assert.match(promptBody, /Card answer: Enzyme kinetics follow a hyperbolic curve\./);
			assert.match(promptBody, /Learner: What is Km\?/);
			assert.match(promptBody, /Tutor: Substrate concentration at half-maximal velocity\./);

			// Missing slug throws clean not-found error
			await assert.rejects(
				() =>
					harness.call("glossary.quickAsk", {
						slug: "does-not-exist",
						question: "Explain this?",
					}),
				/Glossary entry not found: does-not-exist/,
			);
		} finally {
			dispose();
		}
	} finally {
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

// ─── (c) Detail Surface on /plugins/flashcards: keyboard guard, multi-turn, append to notes ─

test("Detail Surface on /plugins/flashcards: hides side-chat, guards keyboard shortcuts, submits multi-turn Quick Ask, and appends notes losslessly", async () => {
	const dataDir = makeTempDir("cg-quick-ask-store-");
	try {
		const store = new GlossaryStore(dataDir);
		store.load();
		await store.upsert({
			term: "Enzyme",
			quickSummary: "Biological catalyst lowering activation energy.",
			courseTag: "Biochemistry",
			detail: "Existing note: active site stabilizes the transition state.",
		});

		await withDom(async (dom) => {
			let turnNum = 0;
			const harness = createFrontendHarness({
				pathname: "/plugins/flashcards",
				store,
				quickAskImpl: async () => {
					turnNum++;
					return {
						answer:
							turnNum === 1
								? "First answer: raises apparent Km, Vmax unchanged."
								: "Second answer: non-competitive lowers Vmax, Km unchanged.",
						modelLabel: "GPT Cheap (openai/gpt-cheap)",
					};
				},
			});

			const handle = openDetailSurface(harness.ctx, {
				slug: "enzyme",
				cardContext: "Flashcard answer explaining enzyme kinetics.",
				activeCourseTag: "Biochemistry",
				recordLookup: () => undefined,
			});

			try {
				await flush();
				const surface = harness.getSurface();
				assert.ok(surface);

				// Side-chat button must be absent; Quick Ask button must be visible
				assert.equal(surface.querySelector('[data-action="ask-side-chat"]'), null);
				const quickAskBtn = surface.querySelector<HTMLButtonElement>('[data-action="quick-ask"]');
				assert.ok(quickAskBtn, "Expected Quick Ask button on non-chat route");

				// Open Quick Ask panel
				quickAskBtn.click();
				const input = surface.querySelector<HTMLTextAreaElement>('[data-testid="quick-ask-input"]');
				assert.ok(input, "Expected Quick Ask textarea after clicking Quick Ask");

				// Critical keyboard guard: Space / '1' / 'a' must NOT propagate to document (Flashcards shortcuts)
				const leakedKeys: string[] = [];
				const docKeyListener = (ev: Event) => {
					leakedKeys.push((ev as KeyboardEvent).key);
				};
				dom.document.addEventListener("keydown", docKeyListener);
				dom.document.addEventListener("keyup", docKeyListener);
				dom.document.addEventListener("keypress", docKeyListener);

				try {
					for (const key of [" ", "1", "2", "3", "4", "a"]) {
						for (const type of ["keydown", "keypress", "keyup"]) {
							const ev = new dom.Event(type, { bubbles: true, cancelable: true }) as KeyboardEvent;
							Object.defineProperty(ev, "key", { value: key });
							input.dispatchEvent(ev);
						}
					}
					assert.deepEqual(
						leakedKeys,
						[],
						"Space and 1-4 inside Quick Ask textarea must NEVER leak to Flashcards review shortcuts",
					);

					// Escape MUST still bubble so host drawer closes on Escape
					const escEv = new dom.Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
					Object.defineProperty(escEv, "key", { value: "Escape" });
					input.dispatchEvent(escEv);
					assert.deepEqual(leakedKeys, ["Escape"]);
				} finally {
					dom.document.removeEventListener("keydown", docKeyListener);
					dom.document.removeEventListener("keyup", docKeyListener);
					dom.document.removeEventListener("keypress", docKeyListener);
				}

				// Submit Turn 1 via Enter key
				input.value = "How does competitive inhibition change Km?";
				input.dispatchEvent(new dom.Event("input", { bubbles: true }));
				const enterEv = new dom.Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
				Object.defineProperty(enterEv, "key", { value: "Enter" });
				Object.defineProperty(enterEv, "shiftKey", { value: false });
				input.dispatchEvent(enterEv);
				assert.equal(enterEv.defaultPrevented, true);

				await flush();

				assert.equal(harness.quickAskCalls.length, 1);
				assert.deepEqual(harness.quickAskCalls[0], {
					slug: "enzyme",
					question: "How does competitive inhibition change Km?",
					courseTag: "Biochemistry",
					cardContext: "Flashcard answer explaining enzyme kinetics.",
				});

				// Rendered answer appears via mountMarkdown
				assert.match(
					surface.querySelector('[data-testid="quick-ask-messages"]')?.textContent ?? "",
					/First answer: raises apparent Km, Vmax unchanged\./,
				);
				assert.ok(harness.getMarkdownMountCalls() >= 2);

				// Submit Turn 2 and verify multi-turn history is forwarded
				const input2 = surface.querySelector<HTMLTextAreaElement>('[data-testid="quick-ask-input"]')!;
				input2.value = "What about non-competitive?";
				input2.dispatchEvent(new dom.Event("input", { bubbles: true }));
				const sendBtn2 = surface.querySelector<HTMLButtonElement>('[data-action="quick-ask-send"]')!;
				sendBtn2.click();
				await flush();

				assert.equal(harness.quickAskCalls.length, 2);
				const secondCall = harness.quickAskCalls[1] as {
					history?: Array<{ role: string; text: string }>;
				};
				assert.deepEqual(secondCall.history, [
					{ role: "user", text: "How does competitive inhibition change Km?" },
					{ role: "assistant", text: "First answer: raises apparent Km, Vmax unchanged." },
				]);

				// Click "Append to notes" on first assistant answer -> merges into Biochemistry details without wiping existing notes
				const appendBtns = surface.querySelectorAll<HTMLButtonElement>(
					'[data-action="append-quick-ask-note"]',
				);
				assert.equal(appendBtns.length, 2);
				appendBtns[0]!.click();
				await flush();

				assert.equal(harness.upsertCalls.length, 1);
				const persisted = store.get("enzyme");
				assert.ok(persisted);
				const bioDetail = persisted.detailsByCourse.find((d) => d.courseTag === "Biochemistry");
				assert.ok(bioDetail);
				assert.match(bioDetail.markdown, /Existing note: active site stabilizes the transition state\./);
				assert.match(bioDetail.markdown, /First answer: raises apparent Km, Vmax unchanged\./);

				// Detail Surface updated live and button switched to disabled "Appended"
				const updatedAppendBtns = surface.querySelectorAll<HTMLButtonElement>(
					'[data-action="append-quick-ask-note"]',
				);
				assert.equal(updatedAppendBtns[0]!.textContent, DEFAULT_GLOSSARY_LABELS.quickAskAppended);
				assert.equal(updatedAppendBtns[0]!.disabled, true);
				assert.equal(updatedAppendBtns[1]!.disabled, false);
				assert.match(
					surface.querySelector('[data-section="details"]')?.textContent ?? "",
					/First answer: raises apparent Km, Vmax unchanged\./,
				);
			} finally {
				handle.dispose();
			}
		});
	} finally {
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

// ─── (d) Detail Surface on /chat/123 remains 100% unchanged ─────────────────

test("Detail Surface on /chat/123 keeps Ask in side-chat untouched and hides Quick Ask", async () => {
	await withDom(async () => {
		const entry = makeEntry({
			slug: "osmosis",
			term: "Osmosis",
			quickSummary: "Net movement of solvent across a semipermeable membrane.",
		});
		const harness = createFrontendHarness({
			pathname: "/chat/123",
			entries: [entry],
		});

		const handle = openDetailSurface(harness.ctx, {
			slug: "osmosis",
			focusQuickAsk: true,
			recordLookup: () => undefined,
		});

		try {
			await flush();
			const surface = harness.getSurface();
			assert.ok(surface);
			assert.equal(surface.querySelector('[data-action="quick-ask"]'), null);
			assert.equal(surface.querySelector('[data-section="quick-ask"]'), null);

			const sideChatBtn = surface.querySelector<HTMLButtonElement>('[data-action="ask-side-chat"]');
			assert.ok(sideChatBtn, "Expected Ask in side-chat on /chat/123");
			sideChatBtn.click();
			assert.equal(harness.sideChatCalls.length, 1);
			assert.deepEqual(harness.sideChatCalls[0], {
				quote: "Osmosis",
				anchor: null,
			});
		} finally {
			handle.dispose();
		}
	});
});

// ─── (e) Tooltip Quick Ask on /plugins/flashcards opens Surface with Quick Ask focused ─

test("Tooltip Quick Ask on /plugins/flashcards opens Detail Surface with Quick Ask expanded, focused, and cardContext forwarded", async () => {
	await withDom(async (dom) => {
		const entry = makeEntry({
			slug: "enzyme",
			term: "Enzyme",
			quickSummary: "Biological catalyst lowering activation energy.",
			detailsByCourse: [
				{
					courseTag: "Biochemistry",
					markdown: "Catalytic rate depends on active-site conformation.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
		});

		dom.document.body.innerHTML = `
			<div data-interaction-layer="fc-layer">
				<div class="fc-root fc-review-surface">
					<h2 class="fc-review-title">Biochemistry — Catalysis</h2>
					<div class="fc-review-card">
						<div class="fc-markdown"><p>Question text that must never leak into cardContext.</p></div>
						<div class="fc-answer">
							<div class="fc-markdown"><p>An Enzyme lowers activation energy in cells.</p></div>
						</div>
					</div>
				</div>
				<div data-interaction-popup-host="fc-layer"></div>
			</div>
		`;

		const harness = createFrontendHarness({
			pathname: "/plugins/flashcards",
			entries: [entry],
		});
		const dispose = await activateFrontend(harness.ctx, { isFinePointer: () => true });

		try {
			const span = dom.document.querySelector<HTMLElement>(
				`.fc-answer span[${DOM_DECORATED_ATTR}="1"]`,
			);
			assert.ok(span, "Expected decorated Enzyme span");

			// Open tooltip via keyboard focusin (0ms delay)
			span.dispatchEvent(new dom.Event("focusin", { bubbles: true }));
			const tip = dom.document.querySelector(".cg-tooltip");
			assert.ok(tip, "Tooltip should open");
			assert.equal(tip.querySelector('[data-action="ask-side-chat"]'), null);

			const tipQuickAskBtn = tip.querySelector<HTMLButtonElement>('[data-action="quick-ask"]');
			assert.ok(tipQuickAskBtn, "Tooltip should render Quick Ask button on non-chat route");

			// Spy on focus() (linkedom does not update document.activeElement on focus())
			const focusedEls: unknown[] = [];
			const proto = dom.HTMLElement.prototype as unknown as { focus?: () => void };
			const origFocus = proto.focus;
			proto.focus = function (this: unknown) {
				focusedEls.push(this);
				origFocus?.call(this);
			};
			try {
				tipQuickAskBtn.click();
				await flush();
			} finally {
				if (origFocus === undefined) delete proto.focus;
				else proto.focus = origFocus;
			}

			// Tooltip closed; Detail Surface opened with Quick Ask already expanded & focused
			assert.equal(dom.document.querySelector(".cg-tooltip"), null);
			const surface = harness.getSurface();
			assert.ok(surface, "Detail Surface should open");

			const qaInput = surface.querySelector<HTMLTextAreaElement>('[data-testid="quick-ask-input"]');
			assert.ok(qaInput, "Quick Ask panel should auto-expand when opened from tooltip Quick Ask");
			assert.equal(
				focusedEls.some((el) => el === qaInput),
				true,
				"Quick Ask textarea should receive focus()",
			);

			// Submitting forwards spoiler-safe .fc-answer cardContext (and NOT the question text!)
			qaInput.value = "Give a concrete example.";
			qaInput.dispatchEvent(new dom.Event("input", { bubbles: true }));
			surface.querySelector<HTMLButtonElement>('[data-action="quick-ask-send"]')!.click();
			await flush();

			assert.equal(harness.quickAskCalls.length, 1);
			const callArg = harness.quickAskCalls[0] as {
				slug: string;
				courseTag?: string;
				cardContext?: string;
			};
			assert.equal(callArg.slug, "enzyme");
			assert.equal(callArg.courseTag, "Biochemistry");
			assert.equal(callArg.cardContext, "An Enzyme lowers activation energy in cells.");
			assert.doesNotMatch(callArg.cardContext ?? "", /Question text/);
		} finally {
			dispose();
		}
	});
});

test("Quick Ask error restores draft cleanly and surface dispose ignores in-flight responses", async () => {
	await withDom(async (dom) => {
		const entry = makeEntry({
			slug: "enzyme",
			term: "Enzyme",
			quickSummary: "Biological catalyst lowering activation energy.",
		});

		const pendingBox: { resolve?: (res: QuickAskResponse) => void } = {};
		let attempt = 0;
		const harness = createFrontendHarness({
			pathname: "/plugins/flashcards",
			entries: [entry],
			quickAskImpl: async () => {
				attempt++;
				if (attempt === 1) {
					throw new Error("Upstream timeout");
				}
				return new Promise<QuickAskResponse>((resolve) => {
					pendingBox.resolve = resolve;
				});
			},
		});

		const handle = openDetailSurface(harness.ctx, {
			slug: "enzyme",
			focusQuickAsk: true,
			recordLookup: () => undefined,
		});

		try {
			await flush();
			const surface = harness.getSurface()!;
			const qaInput = surface.querySelector<HTMLTextAreaElement>('[data-testid="quick-ask-input"]')!;
			qaInput.value = "Will retry work?";
			qaInput.dispatchEvent(new dom.Event("input", { bubbles: true }));
			surface.querySelector<HTMLButtonElement>('[data-action="quick-ask-send"]')!.click();
			await flush();

			// Error shown and draft restored for clean retry
			assert.match(surface.querySelector('[data-testid="quick-ask-error"]')?.textContent ?? "", /Upstream timeout/);
			const retryInput = surface.querySelector<HTMLTextAreaElement>('[data-testid="quick-ask-input"]')!;
			assert.equal(retryInput.value, "Will retry work?");

			// Second submit stays in-flight; disposing surface must cancel cleanly without throwing
			surface.querySelector<HTMLButtonElement>('[data-action="quick-ask-send"]')!.click();
			assert.ok(surface.querySelector('[data-testid="quick-ask-loading"]'));
			handle.dispose();
			assert.equal(harness.getSurface(), null);

			// Resolving late after dispose must be a safe no-op
			pendingBox.resolve?.({ answer: "Late answer after dispose" });
			await flush();
			assert.equal(harness.getSurface(), null);
		} finally {
			handle.dispose();
		}
	});
});

test("mergeGlossaryLabels stays backward-compatible with pre-v1.5.0 locale overrides", () => {
	const merged = mergeGlossaryLabels({
		askAboutIt: "Ask tutor",
	});
	assert.equal(merged.askAboutIt, "Ask tutor");
	assert.equal(merged.quickAsk, DEFAULT_GLOSSARY_LABELS.quickAsk);
	assert.equal(merged.quickAskPlaceholder, DEFAULT_GLOSSARY_LABELS.quickAskPlaceholder);
	assert.equal(merged.quickAskSend, DEFAULT_GLOSSARY_LABELS.quickAskSend);
	assert.equal(merged.quickAskThinking, DEFAULT_GLOSSARY_LABELS.quickAskThinking);
	assert.equal(merged.quickAskAppendNote, DEFAULT_GLOSSARY_LABELS.quickAskAppendNote);
	assert.equal(merged.quickAskAppended, DEFAULT_GLOSSARY_LABELS.quickAskAppended);
	assert.equal(merged.quickAskError, DEFAULT_GLOSSARY_LABELS.quickAskError);
});
