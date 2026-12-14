import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import type {
	PluginFrontendContext,
	PluginInlineDecorator,
	PluginNotification,
	PluginOpenSideChatOptions,
	PluginSelectionAction,
	PluginSurfaceProps,
	PluginView,
} from "learnharness-plugin-api";
import {
	GLOSSARY_ICON_SVG,
	activate as activateFrontend,
	extractChatIdFromPathname,
} from "../src/main.ts";
import { openDetailSurface } from "../src/detail-surface.ts";
import { OVERVIEW_PAGE_SIZE, filterAndSortOverviewEntries, mountOverviewView } from "../src/overview-view.ts";
import {
	GlossaryTooltipController,
	TOOLTIP_COLD_DELAY_MS,
	TOOLTIP_HOVER_BRIDGE_MS,
	TOOLTIP_LOOKUP_DWELL_MS,
} from "../src/tooltip.ts";
import {
	DEFAULT_GLOSSARY_LABELS,
	MAX_QUICK_SUMMARY_LEN,
	mergeGlossaryLabels,
	type GlossaryEntry,
	type GlossaryIndexItem,
	type GlossaryUiLabels,
} from "../src/types.ts";

/** Exact LearnHarness host notification topic regex (`src/server/plugin-host.ts:109, 401`). */
const HOST_NOTIFICATION_TOPIC_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

function assertValidHostNotificationTopic(topic: string): void {
	if (!HOST_NOTIFICATION_TOPIC_RE.test(topic)) {
		throw new Error("Invalid plugin notification topic");
	}
}

async function withDom(fn: (dom: ReturnType<typeof parseHTML>) => void | Promise<void>): Promise<void> {
	const dom = parseHTML("<!doctype html><html><body></body></html>");
	const g = globalThis as Record<string, unknown>;
	const saved: Record<string, unknown> = {
		window: g.window,
		document: g.document,
		HTMLElement: g.HTMLElement,
		Node: g.Node,
		Event: g.Event,
		CustomEvent: g.CustomEvent,
	};
	g.window = dom.window;
	g.document = dom.document;
	g.HTMLElement = dom.HTMLElement;
	g.Node = dom.Node;
	g.Event = dom.Event;
	g.CustomEvent = dom.CustomEvent;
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

interface MockHostHarness {
	ctx: PluginFrontendContext;
	controller: AbortController;
	decorators: PluginInlineDecorator[];
	selectionActions: PluginSelectionAction[];
	selectionActionRegisterCount: number;
	selectionActionDisposeCount: number;
	views: Map<string, PluginView>;
	refreshInlineCount: number;
	sideChatCalls: Array<{ order: number; opts?: PluginOpenSideChatOptions }>;
	surfaceDisposeCalls: number[];
	openSessionCalls: string[];
	rpcCalls: Array<{ op: string; input: unknown }>;
	surfaceContainer: HTMLElement | null;
	setPathname(p: string): void;
	setLabels(next?: Partial<GlossaryUiLabels>): void;
	addEntry(entry: GlossaryEntry): void;
	emitNotification(topic: string, data?: unknown): void;
}

function createMockFrontendHost(options: {
	pathname?: string;
	entries: GlossaryEntry[];
	loadError?: string;
	labels?: Partial<GlossaryUiLabels>;
	surfaceParent?: HTMLElement;
}): MockHostHarness {
	const controller = new AbortController();
	let pathname = options.pathname ?? "/chat/chat-bio-1";
	let activeLabels: Partial<GlossaryUiLabels> | undefined = options.labels;
	const decorators: PluginInlineDecorator[] = [];
	const selectionActions: PluginSelectionAction[] = [];
	const views = new Map<string, PluginView>();
	const notifListeners = new Set<(e: PluginNotification) => void>();
	const rpcCalls: Array<{ op: string; input: unknown }> = [];
	const sideChatCalls: Array<{ order: number; opts?: PluginOpenSideChatOptions }> = [];
	const surfaceDisposeCalls: number[] = [];
	const openSessionCalls: string[] = [];
	let seq = 0;

	const entryMap = new Map<string, GlossaryEntry>(options.entries.map((e) => [e.slug, structuredClone(e)]));

	const harness: MockHostHarness = {
		ctx: null as unknown as PluginFrontendContext,
		controller,
		decorators,
		selectionActions,
		selectionActionRegisterCount: 0,
		selectionActionDisposeCount: 0,
		views,
		refreshInlineCount: 0,
		sideChatCalls,
		surfaceDisposeCalls,
		openSessionCalls,
		rpcCalls,
		surfaceContainer: null,
		setPathname(p: string) {
			pathname = p;
		},
		setLabels(next?: Partial<GlossaryUiLabels>) {
			activeLabels = next;
		},
		addEntry(entry: GlossaryEntry) {
			entryMap.set(entry.slug, structuredClone(entry));
		},
		emitNotification(topic: string, data?: unknown) {
			assertValidHostNotificationTopic(topic);
			for (const l of notifListeners) {
				l({ pluginId: "concept-glossary", topic, data });
			}
		},
	};

	const toIndex = (e: GlossaryEntry): GlossaryIndexItem => ({
		slug: e.slug,
		term: e.term,
		kind: e.kind,
		aliases: [...e.aliases],
		...(e.strictCase !== undefined ? { strictCase: e.strictCase } : {}),
		quickSummary: e.quickSummary,
		courseTags: Array.from(new Set([...e.detailsByCourse.map((d) => d.courseTag), ...e.sources.map((s) => s.courseTag).filter((x): x is string => Boolean(x))])),
		muted: e.muted,
		lookupCount: e.lookupCount,
		...(e.lastLookedUpAt ? { lastLookedUpAt: e.lastLookedUpAt } : {}),
		updatedAt: e.updatedAt,
	});

	harness.ctx = {
		manifest: {
			apiVersion: 1,
			id: "concept-glossary",
			name: "Hover Glossary",
			version: "1.0.0",
			minAppVersion: "0.8.0",
		},
		signal: controller.signal,
		cleanup: () => undefined,
		registerView: (view) => {
			views.set(view.id, view);
			return () => views.delete(view.id);
		},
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
		refreshInlineDecorators: () => {
			harness.refreshInlineCount++;
		},
		registerSelectionAction: (action) => {
			harness.selectionActionRegisterCount++;
			selectionActions.push(action);
			let unregistered = false;
			return () => {
				if (unregistered) return;
				unregistered = true;
				harness.selectionActionDisposeCount++;
				const idx = selectionActions.indexOf(action);
				if (idx >= 0) selectionActions.splice(idx, 1);
			};
		},
		ui: {
			mountMarkdown: (container, props) => {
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
				(options.surfaceParent ?? document.body).appendChild(hostDiv);
				harness.surfaceContainer = hostDiv;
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
						harness.surfaceDisposeCalls.push(++seq);
						mountCtrl.abort();
						cleanupFn?.();
						hostDiv.remove();
						if (harness.surfaceContainer === hostDiv) harness.surfaceContainer = null;
					},
				};
			},
		},
		call: async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			rpcCalls.push({ op, input });
			if (op === "glossary.index") {
				return {
					revision: 1,
					entries: Array.from(entryMap.values()).map(toIndex),
					...(activeLabels ? { labels: activeLabels } : {}),
					...(options.loadError ? { loadError: options.loadError } : {}),
				} as T;
			}
			if (op === "glossary.get") {
				const slug = (input as { slug: string }).slug;
				return { entry: entryMap.get(slug) ?? null } as T;
			}
			if (op === "glossary.recordLookup") {
				const slug = (input as { slug: string }).slug;
				const e = entryMap.get(slug);
				if (!e) return { recorded: false, reason: "not_found" } as T;
				e.lookupCount += 1;
				e.lastLookedUpAt = "2026-07-01T12:00:00.000Z";
				return { recorded: true, lookupCount: e.lookupCount, lastLookedUpAt: e.lastLookedUpAt } as T;
			}
			if (op === "glossary.mute") {
				const { slug, muted } = input as { slug: string; muted: boolean };
				const e = entryMap.get(slug)!;
				e.muted = muted;
				return { entry: e, revision: 2 } as T;
			}
			if (op === "glossary.delete") {
				const { slug } = input as { slug: string };
				const existed = entryMap.delete(slug);
				return { deleted: existed, revision: 3 } as T;
			}
			if (op === "glossary.captureSelection") {
				const text = (input as { text: string }).text;
				const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
				const created: GlossaryEntry = {
					slug,
					term: text,
					kind: "concept",
					aliases: [],
					quickSummary: `Captured: ${text}`,
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-07-01T12:00:00.000Z",
					updatedAt: "2026-07-01T12:00:00.000Z",
				};
				entryMap.set(slug, created);
				return { entry: created, created: true, revision: 4 } as T;
			}
			throw new Error(`Unexpected RPC: ${op}`);
		},
		onNotification: (listener) => {
			notifListeners.add(listener);
			return () => notifListeners.delete(listener);
		},
		onAppEvent: () => () => undefined,
		onResync: () => () => undefined,
		app: {
			pathname: () => pathname,
			openSession: (id) => openSessionCalls.push(id),
			openHome: () => undefined,
			openView: () => undefined,
			openSettings: () => undefined,
			openSideChat: (opts) => {
				sideChatCalls.push({ order: ++seq, opts });
				return true;
			},
		},
	};

	return harness;
}

const SAMPLE_COPI: GlossaryEntry = {
	slug: "copi",
	term: "COPI",
	kind: "concept",
	aliases: [],
	quickSummary: "Retrograde vesicle coat complex returning proteins from Golgi to ER.",
	detailsByCourse: [
		{ courseTag: "Cell Biology", markdown: "Recruited by **Arf1-GTP**.", updatedAt: "2026-07-01T10:00:00.000Z" },
	],
	sources: [
		{ chatId: "chat-origin", messageId: "msg-orig-1", chatTitle: "Organelle Traffic", addedAt: "2026-07-01T10:00:00.000Z" },
	],
	muted: false,
	lookupCount: 4,
	lastLookedUpAt: "2026-07-01T11:00:00.000Z",
	createdAt: "2026-07-01T09:00:00.000Z",
	updatedAt: "2026-07-01T11:00:00.000Z",
};

test("spoiler guard returns [] on prompt scopes and highlights every occurrence in settled scopes", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		const dispose = await activateFrontend(host.ctx);

		const dec = host.decorators[0]!;
		assert.deepEqual(dec.scopes, ["teaching:settled", "practice:settled"]);

		// Q5B: highlights EVERY occurrence in settled scopes
		const settled = dec.match("COPI vesicles return via COPI coats.", { scope: "teaching:settled" });
		assert.equal(settled.length, 2);
		assert.equal(dec.match("COPI vesicles.", { scope: "practice:settled" }).length, 1);

		// Q2A: spoiler-safe defense-in-depth -> 0 spans in prompt scopes
		assert.deepEqual(dec.match("COPI vesicles.", { scope: "teaching:prompt" }), []);
		assert.deepEqual(dec.match("COPI vesicles.", { scope: "practice:prompt" }), []);

		dispose();
	});
});

test("sustained >= 800ms hover fires silent recordLookup with 0 refreshInlineDecorators; early leave cancels timer", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true });

		const dec = host.decorators[0]!;
		const span = document.createElement("span");
		document.body.appendChild(span);

		const refreshBeforeHover = host.refreshInlineCount;

		// 1. Short hover (< 800ms) -> cancelled on leave -> 0 recordLookup calls
		dec.onEnter?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, TOOLTIP_COLD_DELAY_MS + 60));
		assert.ok(document.body.querySelector(".cg-tooltip"), "tooltip should mount after 180ms");
		dec.onLeave?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, TOOLTIP_LOOKUP_DWELL_MS + 50));
		assert.equal(
			host.rpcCalls.filter((c) => c.op === "glossary.recordLookup").length,
			0,
			"leaving before 800ms must cancel lookup timer",
		);

		// 2. Sustained hover >= 800ms -> silent recordLookup, 0 refreshInlineDecorators, tooltip stays mounted!
		dec.onEnter?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, TOOLTIP_COLD_DELAY_MS + TOOLTIP_LOOKUP_DWELL_MS + 120));
		const lookupCalls = host.rpcCalls.filter((c) => c.op === "glossary.recordLookup");
		assert.equal(lookupCalls.length, 1);
		assert.deepEqual(lookupCalls[0]!.input, { slug: "copi" });
		assert.equal(
			host.refreshInlineCount,
			refreshBeforeHover,
			"recordLookup must be SILENT (0 refreshInlineDecorators calls mid-hover)",
		);
		assert.ok(document.body.querySelector(".cg-tooltip"), "tooltip must stay mounted after silent recordLookup");

		// Wait past hover bridge + close
		dec.onLeave?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, TOOLTIP_HOVER_BRIDGE_MS + 150));
		assert.equal(Boolean(document.body.querySelector(".cg-tooltip")), false, "tooltip should close after hover bridge + exit");

		// 3. Warm re-open within 400ms -> 0ms instant open with data-instant="true"
		dec.onEnter?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		const warmTip = document.body.querySelector(".cg-tooltip");
		assert.ok(warmTip, "warm re-open within 400ms must mount immediately (0ms)");
		assert.equal(warmTip.getAttribute("data-instant"), "true");
		assert.equal((warmTip as HTMLElement).style.zIndex, "80");

		// 4. Touch inputType suppresses hover tooltip while keyboard focus still opens
		dec.onLeave?.({ element: span, key: "copi", matchedText: "COPI", scope: "teaching:settled", inputType: "mouse" });
		dispose();

		const coarseHost = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		const disposeCoarse = await activateFrontend(coarseHost.ctx, { isFinePointer: () => false });
		const coarseDec = coarseHost.decorators[0]!;
		coarseDec.onEnter?.({ element: span, key: "copi", matchedText: "COPI", scope: "teaching:settled", inputType: "mouse" });
		assert.equal(Boolean(document.body.querySelector(".cg-tooltip")), false, "coarse pointer must suppress mouse hover tooltip");
		coarseDec.onEnter?.({ element: span, key: "copi", matchedText: "COPI", scope: "teaching:settled", inputType: "keyboard" });
		assert.ok(document.body.querySelector(".cg-tooltip"), "keyboard focusin must still open tooltip");
		disposeCoarse();
	});
});

test("Detail Surface calls surface.dispose() BEFORE openSideChat with live data-source-message-id, and hides on Overview", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({
			pathname: "/chat/chat-live-42",
			entries: [SAMPLE_COPI],
		});
		const dispose = await activateFrontend(host.ctx);
		const dec = host.decorators[0]!;

		// Live DOM message wrapper with data-source-message-id
		const msgWrapper = document.createElement("div");
		msgWrapper.setAttribute("data-source-message-id", "live-msg-99");
		const span = document.createElement("span");
		span.textContent = "COPI";
		msgWrapper.appendChild(span);
		document.body.appendChild(msgWrapper);

		dec.onActivate?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		// Allow async glossary.get to resolve & render
		await new Promise((r) => setTimeout(r, 20));

		const askBtn = host.surfaceContainer?.querySelector('[data-action="ask-side-chat"]') as HTMLButtonElement | null;
		assert.ok(askBtn, "Ask in side-chat button must be visible on /chat/*");
		askBtn.click();

		assert.equal(host.surfaceDisposeCalls.length, 1);
		assert.equal(host.sideChatCalls.length, 1);
		assert.ok(
			host.surfaceDisposeCalls[0]! < host.sideChatCalls[0]!.order,
			"surface.dispose() MUST run BEFORE ctx.app.openSideChat()",
		);
		assert.equal(host.sideChatCalls[0]!.opts?.sourceMessageId, "live-msg-99");
		assert.equal(host.sideChatCalls[0]!.opts?.quote, "COPI");
		assert.equal(host.sideChatCalls[0]!.opts?.draft, undefined, "openSideChat must omit draft so composer opens empty");

		// Context guard (W5): switch to Overview route -> hides Ask in side-chat, shows Open source chat
		host.setPathname("/plugins/concept-glossary/overview");
		dec.onActivate?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, 20));

		assert.equal(
			Boolean(host.surfaceContainer?.querySelector('[data-action="ask-side-chat"]')),
			false,
			"Ask in side-chat MUST be hidden outside /chat/*",
		);
		const openSourceBtn = host.surfaceContainer?.querySelector(
			'[data-action="open-source-session"]',
		) as HTMLButtonElement | null;
		assert.ok(openSourceBtn, "Open source chat button must appear outside /chat/*");
		openSourceBtn.click();
		assert.deepEqual(host.openSessionCalls, ["chat-origin"]);

		dispose();
	});
});

test("SelectionAction '+ Glossary' uses safe SVG and captures selection", async () => {
	// Verify SVG passes strict Core hardening checks
	assert.ok(GLOSSARY_ICON_SVG.trim().startsWith("<svg"));
	for (const forbidden of [/<script/i, /\bon\w+\s*=/i, /javascript:/i, /data:/i, /<foreignObject/i, /<iframe/i, /<object/i, /<embed/i]) {
		assert.equal(forbidden.test(GLOSSARY_ICON_SVG), false, `SVG failed security check: ${forbidden}`);
	}

	await withDom(async () => {
		const host = createMockFrontendHost({ entries: [] });
		const dispose = await activateFrontend(host.ctx);

		const action = host.selectionActions.find((a) => a.id === "add-to-glossary");
		assert.ok(action);
		assert.equal(action.label, "+ Glossary");

		const selBase = {
			sourceMessageId: "m-5",
			sessionId: "chat-bio-1",
			sessionKind: "teaching" as const,
			selector: { text: "Sar1 GTPase", start: 0, end: 11, prefix: "", suffix: "" },
		};
		assert.equal(action.when?.({ ...selBase, text: "x" }), false);
		assert.equal(action.when?.({ ...selBase, text: "Sar1 GTPase" }), true);

		const handled = await action.run({ ...selBase, text: "Sar1 GTPase" });
		assert.equal(handled, true);
		const capCall = host.rpcCalls.find((c) => c.op === "glossary.captureSelection");
		assert.ok(capCall);
		assert.equal((capCall.input as { text: string }).text, "Sar1 GTPase");
		assert.equal((capCall.input as { chatId: string }).chatId, "chat-bio-1");
		assert.equal((capCall.input as { sourceMessageId: string }).sourceMessageId, "m-5");

		dispose();
	});
});

test("Overview view: 0 / 1 / 500 entries pagination, Most looked up (>=3) sort, break-ui, and styles.css cascade", async () => {
	// Verify CSS cascade invariant: [data-instant="true"] appears AFTER @media (prefers-reduced-motion: reduce)
	const cssText = fs.readFileSync(path.resolve("src/styles.css"), "utf8");
	const reducedIdx = cssText.indexOf("@media (prefers-reduced-motion: reduce)");
	const instantIdx = cssText.indexOf('.cg-tooltip[data-instant="true"]');
	assert.ok(reducedIdx > 0 && instantIdx > reducedIdx, "data-instant rule MUST follow prefers-reduced-motion media query");
	assert.ok(cssText.includes("@media (hover: hover) and (pointer: fine)"), "hover rules MUST be gated inside fine-pointer media query");
	assert.equal(/transition\s*:\s*all\b/i.test(cssText), false, "must NEVER use transition: all");
	assert.equal(/scale\(0\)/i.test(cssText), false, "must NEVER animate from scale(0)");

	// Pure filter & sort verification for Most looked up (>= 3, lookupCount DESC, lastLookedUpAt DESC)
	const sortInput: GlossaryIndexItem[] = [
		{ slug: "a", term: "Low", kind: "concept", aliases: [], quickSummary: "s", courseTags: [], muted: false, lookupCount: 2, updatedAt: "2026-07-01T00:00:00.000Z" },
		{ slug: "b", term: "OldHigh", kind: "concept", aliases: [], quickSummary: "s", courseTags: [], muted: false, lookupCount: 5, lastLookedUpAt: "2026-07-01T08:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" },
		{ slug: "c", term: "NewHigh", kind: "concept", aliases: [], quickSummary: "s", courseTags: [], muted: false, lookupCount: 5, lastLookedUpAt: "2026-07-01T12:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" },
		{ slug: "d", term: "Top", kind: "concept", aliases: [], quickSummary: "s", courseTags: [], muted: false, lookupCount: 9, lastLookedUpAt: "2026-07-01T07:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" },
		{ slug: "e", term: "MutedTop", kind: "concept", aliases: [], quickSummary: "s", courseTags: [], muted: true, lookupCount: 12, lastLookedUpAt: "2026-07-01T13:00:00.000Z", updatedAt: "2026-07-01T00:00:00.000Z" },
	];
	const most = filterAndSortOverviewEntries(sortInput, { mode: "most_looked_up", search: "", courseTag: "all" });
	assert.deepEqual(
		most.map((x) => x.slug),
		["d", "c", "b"],
	);

	// DOM stress test: 0 entries -> empty CTA, 1 entry -> "1 concept", 500 entries -> paginated 50/page + Most looked up filter
	await withDom(async () => {
		// Case A: 0 entries
		const host0 = createMockFrontendHost({ pathname: "/plugins/concept-glossary/overview", entries: [], loadError: "Recovered from backup." });
		const dispose0 = await activateFrontend(host0.ctx, { searchDebounceMs: 0 });
		const container0 = document.createElement("div");
		document.body.appendChild(container0);
		const mountCtrl0 = new AbortController();
		host0.views.get("overview")!.mount(container0, mountCtrl0.signal);
		assert.equal(container0.querySelector('[data-testid="overview-count"]')?.textContent, "0 concepts");
		assert.ok(container0.querySelector('[data-testid="overview-empty"]'));
		assert.ok(container0.querySelector('[role="alert"]')?.textContent?.includes("Recovered"));
		mountCtrl0.abort();
		dispose0();

		// Case B: 1 entry -> singular "1 concept"
		const host1 = createMockFrontendHost({ pathname: "/plugins/concept-glossary/overview", entries: [SAMPLE_COPI] });
		const dispose1 = await activateFrontend(host1.ctx, { searchDebounceMs: 0 });
		const container1 = document.createElement("div");
		document.body.appendChild(container1);
		const mountCtrl1 = new AbortController();
		host1.views.get("overview")!.mount(container1, mountCtrl1.signal);
		assert.equal(container1.querySelector('[data-testid="overview-count"]')?.textContent, "1 concept");
		mountCtrl1.abort();
		dispose1();

		// Case C: 500 entries (including ultra-long IUPAC chemical name)
		const manyEntries: GlossaryEntry[] = Array.from({ length: 500 }, (_, i) => ({
			slug: `term-${i}`,
			term: i === 0 ? "2-amino-3-(4-hydroxyphenyl)propanoicacidlongunbreakablechemicalname".repeat(3) : `Term ${i}`,
			kind: i % 3 === 0 ? "process" : "concept",
			aliases: [],
			quickSummary: `Summary for term ${i}.`,
			detailsByCourse: i % 2 === 0 ? [{ courseTag: "Biochemistry", markdown: "Details", updatedAt: "2026-07-01T00:00:00.000Z" }] : [],
			sources: [],
			muted: false,
			lookupCount: i < 5 ? 3 + i : 0,
			lastLookedUpAt: i < 5 ? `2026-07-01T10:0${i}:00.000Z` : undefined,
			createdAt: "2026-07-01T00:00:00.000Z",
			updatedAt: `2026-07-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
		}));

		const host500 = createMockFrontendHost({ pathname: "/plugins/concept-glossary/overview", entries: manyEntries });
		const dispose500 = await activateFrontend(host500.ctx, { searchDebounceMs: 0 });
		const container500 = document.createElement("div");
		document.body.appendChild(container500);
		const mountCtrl500 = new AbortController();
		host500.views.get("overview")!.mount(container500, mountCtrl500.signal);

		assert.equal(container500.querySelector('[data-testid="overview-count"]')?.textContent, "500 concepts");
		assert.equal(container500.querySelectorAll(".cg-overview-row").length, OVERVIEW_PAGE_SIZE);
		assert.ok(container500.querySelector('[data-testid="overview-pagination"]')?.textContent?.includes("Page 1 of 10"));

		// Switch to "Most looked up" filter -> only the 5 entries with lookupCount >= 3, sorted DESC
		const mostBtn = container500.querySelector('[data-filter="most_looked_up"]') as HTMLButtonElement;
		mostBtn.click();
		const rows = Array.from(container500.querySelectorAll(".cg-overview-row"));
		assert.equal(rows.length, 5);
		assert.equal(rows[0]!.getAttribute("data-slug"), "term-4");
		assert.ok(rows[0]!.textContent?.includes("Looked up 7\u00d7"));

		mountCtrl500.abort();
		dispose500();
	});
});

test("BLOCKER #1 regression: createNew ('+ Add concept') transitions to detail view on Save and disposes on Cancel", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({
			pathname: "/plugins/concept-glossary/overview",
			entries: [],
		});
		// Extend mock RPC to handle glossary.upsert for createNew flow
		const origCall = host.ctx.call;
		const savedMap = new Map<string, GlossaryEntry>();
		host.ctx.call = async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			if (op === "glossary.upsert") {
				const payload = input as { term: string; quickSummary: string; kind?: "concept" | "process" };
				const slug = payload.term.toLowerCase().replace(/[^a-z0-9]+/g, "-");
				const entry: GlossaryEntry = {
					slug,
					term: payload.term,
					kind: payload.kind ?? "concept",
					aliases: [],
					quickSummary: payload.quickSummary,
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-07-01T12:00:00.000Z",
					updatedAt: "2026-07-01T12:00:00.000Z",
				};
				savedMap.set(slug, entry);
				return { entry, created: true, revision: 2 } as T;
			}
			if (op === "glossary.get") {
				const slug = (input as { slug: string }).slug;
				if (savedMap.has(slug)) return { entry: savedMap.get(slug)! } as T;
			}
			return origCall<T>(op, input);
		};

		const dispose = await activateFrontend(host.ctx, { searchDebounceMs: 0 });
		const container = document.createElement("div");
		document.body.appendChild(container);
		const mountCtrl = new AbortController();
		host.views.get("overview")!.mount(container, mountCtrl.signal);

		const getSurface = () => host.surfaceContainer;

		// 1. Click "+ Add concept" -> Cancel disposes surface cleanly
		const addBtn = container.querySelector('[data-action="add-concept"]') as HTMLButtonElement;
		addBtn.click();
		assert.ok(getSurface()?.querySelector("form.cg-form"), "createNew must open edit form");
		const cancelBtn = Array.from(getSurface()!.querySelectorAll("button")).find(
			(b) => b.textContent === "Cancel",
		)!;
		cancelBtn.click();
		assert.equal(Boolean(getSurface()), false, "Cancel on createNew must dispose surface");

		// 2. Click "+ Add concept" -> Fill & Submit Save -> MUST exit form into detail view!
		addBtn.click();
		const form = getSurface()!.querySelector("form.cg-form") as HTMLFormElement;
		(form.querySelector('input[name="term"]') as HTMLInputElement).value = "Rab GTPase";
		(form.querySelector('textarea[name="quickSummary"]') as HTMLTextAreaElement).value =
			"Small GTPase regulating vesicle tethering.";
		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await new Promise((r) => setTimeout(r, 20));

		assert.equal(
			Boolean(getSurface()?.querySelector("form.cg-form")),
			false,
			"Save on createNew MUST exit edit form into detail view",
		);
		assert.equal(
			getSurface()?.querySelector(".cg-surface-title")?.textContent,
			"Rab GTPase",
			"Detail view must show newly saved term",
		);

		mountCtrl.abort();
		dispose();
	});
});

test("D-8: tooltip 320px width + 6-line summary clamp, positionTooltip fallback, Detail Drawer two-tier separation, and edit form N/180 + summaryOrigin user", async () => {
	// 1. CSS rules for comfortable 320px tooltip, 6-line clamp, and distinct Summary vs Detailed Notes sections
	const cssText = fs.readFileSync(path.resolve("src/styles.css"), "utf8");
	const tooltipBlock = /\.cg-tooltip\s*\{([^}]*)\}/.exec(cssText)?.[1] ?? "";
	assert.ok(tooltipBlock.includes("min(320px, calc(100vw - 16px))"), ".cg-tooltip must clamp max-width to 320px");
	assert.ok(tooltipBlock.includes("padding: 9px 12px"), ".cg-tooltip must use 9px 12px padding");

	const summaryBlock = /\.cg-tooltip-summary\s*\{([^}]*)\}/.exec(cssText)?.[1] ?? "";
	assert.ok(summaryBlock.includes("-webkit-line-clamp: 6"), ".cg-tooltip-summary must set -webkit-line-clamp: 6");
	assert.ok(summaryBlock.includes("line-clamp: 6"), ".cg-tooltip-summary must set line-clamp: 6");
	assert.ok(summaryBlock.includes("overflow: hidden"), ".cg-tooltip-summary must set overflow: hidden");
	assert.ok(summaryBlock.includes("overflow-wrap: anywhere"), ".cg-tooltip-summary must keep overflow-wrap: anywhere");

	assert.ok(
		/\.cg-surface-section--summary\s*\{[^}]*\}/.test(cssText),
		"styles must visually distinguish .cg-surface-section--summary",
	);

	// 2. Runtime DOM test: positionTooltip uses 320px fallback width on narrow 400px viewport, Detail Drawer separates Summary vs Detailed Notes, & edit form submits N/180 + summaryOrigin: "user"
	await withDom(async (dom) => {
		Object.defineProperty(dom.window, "innerWidth", { value: 400, configurable: true });
		const host = createMockFrontendHost({
			pathname: "/plugins/concept-glossary/overview",
			entries: [SAMPLE_COPI],
		});
		const upsertPayloads: Array<Record<string, unknown>> = [];
		const origCall = host.ctx.call;
		host.ctx.call = async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			if (op === "glossary.upsert") {
				upsertPayloads.push(input as Record<string, unknown>);
				const p = input as { term: string; quickSummary: string; summaryOrigin?: "user" | "llm" | "seed" };
				return {
					entry: {
						...SAMPLE_COPI,
						term: p.term,
						quickSummary: p.quickSummary,
						summaryOrigin: p.summaryOrigin,
					},
					created: false,
					revision: 2,
				} as T;
			}
			return origCall<T>(op, input);
		};

		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true, searchDebounceMs: 0 });
		const dec = host.decorators[0]!;

		// Trigger near right edge of 400px viewport with unmeasured tooltip (width 0 -> fallback 320 -> left = 400 - 320 - 8 = 72px)
		const span = document.createElement("span");
		span.getBoundingClientRect = () =>
			({ left: 360, top: 100, right: 390, bottom: 120, width: 30, height: 20, x: 360, y: 100, toJSON: () => ({}) }) as DOMRect;
		document.body.appendChild(span);

		dec.onEnter?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "keyboard",
		});
		const tipEl = document.body.querySelector(".cg-tooltip") as HTMLElement | null;
		assert.ok(tipEl, "tooltip should open on keyboard focus");
		assert.equal(tipEl.style.left, "72px", "positionTooltip fallback width must be 320px (400 - 320 - 8 = 72px)");

		// Tooltip footer on non-chat route: NO Details button, Ask about it hidden outside /chat/*, Mute kept
		assert.equal(Boolean(tipEl.querySelector('[data-action="details"]')), false, "tooltip must not render redundant Details button");
		assert.equal(Boolean(tipEl.querySelector('[data-action="ask-side-chat"]')), false, "Ask about it must be hidden outside /chat/*");
		assert.ok(tipEl.querySelector('[data-action="mute"]'), "tooltip must retain Mute button");

		// Switch to /chat/* -> tooltip footer shows "Ask about it" (NO Details), closes immediately & opens side-chat + records lookup
		host.setPathname("/chat/chat-tip-7");
		const msgWrap = document.createElement("div");
		msgWrap.setAttribute("data-source-message-id", "msg-tip-77");
		const chatSpan = document.createElement("span");
		chatSpan.textContent = "COPI";
		chatSpan.getBoundingClientRect = () =>
			({ left: 100, top: 100, right: 140, bottom: 120, width: 40, height: 20, x: 100, y: 100, toJSON: () => ({}) }) as DOMRect;
		msgWrap.appendChild(chatSpan);
		document.body.appendChild(msgWrap);

		dec.onEnter?.({
			element: chatSpan,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "keyboard",
		});
		const chatTipEl = document.body.querySelector(".cg-tooltip") as HTMLElement | null;
		assert.ok(chatTipEl, "tooltip should open on /chat/*");
		assert.equal(Boolean(chatTipEl.querySelector('[data-action="details"]')), false, "tooltip must not render Details button on /chat/*");
		const askTipBtn = chatTipEl.querySelector('[data-action="ask-side-chat"]') as HTMLButtonElement | null;
		assert.ok(askTipBtn, "tooltip must render Ask about it on /chat/*");
		assert.equal(askTipBtn.textContent, "Ask about it");

		const lookupsBeforeAsk = host.rpcCalls.filter((c) => c.op === "glossary.recordLookup").length;
		askTipBtn.click();
		assert.equal(Boolean(document.body.querySelector(".cg-tooltip")), false, "clicking Ask about it must close tooltip immediately");
		assert.equal(host.sideChatCalls.length, 1);
		assert.equal(host.sideChatCalls[0]!.opts?.sourceMessageId, "msg-tip-77");
		assert.equal(host.sideChatCalls[0]!.opts?.quote, "COPI");
		assert.equal(host.sideChatCalls[0]!.opts?.draft, undefined, "tooltip Ask about it must omit draft");
		assert.equal(
			host.rpcCalls.filter((c) => c.op === "glossary.recordLookup").length,
			lookupsBeforeAsk + 1,
			"Ask about it must record lookup",
		);

		// Click underlined term span (onActivate) -> opens Detail Drawer separating top Summary from deeper Detailed Notes
		dec.onActivate?.({
			element: chatSpan,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, 20));
		const summarySec = host.surfaceContainer!.querySelector('section[data-section="summary"]') as HTMLElement | null;
		const detailsSec = host.surfaceContainer!.querySelector('section[data-section="details"]') as HTMLElement | null;
		assert.ok(summarySec, "detail drawer must render summary section");
		assert.ok(summarySec.classList.contains("cg-surface-section--summary"));
		assert.equal(summarySec.querySelector(".cg-surface-section-title")?.textContent, "Summary");
		assert.ok(detailsSec, "detail drawer must render detailed notes section");
		assert.ok(detailsSec.classList.contains("cg-surface-section--details"));
		assert.equal(detailsSec.querySelector(".cg-surface-section-title")?.textContent, "Detailed Notes");

		// Edit form: maxLength === 180, live N/180 counter, submits summaryOrigin: "user"
		const container = document.createElement("div");
		document.body.appendChild(container);
		const mountCtrl = new AbortController();
		host.views.get("overview")!.mount(container, mountCtrl.signal);
		const addBtn = container.querySelector('[data-action="add-concept"]') as HTMLButtonElement;
		addBtn.click();

		const form = host.surfaceContainer!.querySelector("form.cg-form") as HTMLFormElement;
		const summaryArea = form.querySelector('textarea[name="quickSummary"]') as HTMLTextAreaElement;
		const counter = form.querySelector(".cg-tabular") as HTMLElement;
		assert.equal(MAX_QUICK_SUMMARY_LEN, 180);
		assert.equal(summaryArea.maxLength, MAX_QUICK_SUMMARY_LEN);
		assert.equal(counter.textContent, `0/${MAX_QUICK_SUMMARY_LEN}`);

		(form.querySelector('input[name="term"]') as HTMLInputElement).value = "KDEL";
		summaryArea.value = "ER return tag.";
		summaryArea.dispatchEvent(new Event("input"));
		assert.equal(counter.textContent, `14/${MAX_QUICK_SUMMARY_LEN}`);

		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(upsertPayloads.length, 1);
		assert.equal(upsertPayloads[0]!.summaryOrigin, "user");

		// break-ui worst case: 200-char unbreakable IUPAC string in narrow 320px viewport tooltip
		Object.defineProperty(dom.window, "innerWidth", { value: 320, configurable: true });
		const iupac200 = "2-amino-3-(4-hydroxyphenyl)propanoicacidunbreakableiupacchain".repeat(4).slice(0, 200);
		const iupacEntry: GlossaryEntry = {
			...SAMPLE_COPI,
			slug: "iupac-worst",
			term: iupac200,
			quickSummary: iupac200.slice(0, MAX_QUICK_SUMMARY_LEN),
		};
		const narrowHost = createMockFrontendHost({ entries: [iupacEntry] });
		const disposeNarrow = await activateFrontend(narrowHost.ctx, { isFinePointer: () => true });
		const narrowDec = narrowHost.decorators[0]!;
		const narrowSpan = document.createElement("span");
		narrowSpan.getBoundingClientRect = () =>
			({ left: 260, top: 100, right: 310, bottom: 120, width: 50, height: 20, x: 260, y: 100, toJSON: () => ({}) }) as DOMRect;
		document.body.appendChild(narrowSpan);

		narrowDec.onEnter?.({
			element: narrowSpan,
			key: "iupac-worst",
			matchedText: iupac200,
			scope: "teaching:settled",
			inputType: "keyboard",
		});
		const narrowTip = document.body.querySelector('.cg-tooltip[data-slug="iupac-worst"]') as HTMLElement | null;
		assert.ok(narrowTip, "narrow 320px viewport must render unbreakable IUPAC tooltip");
		const parsedLeft = Number.parseInt(narrowTip.style.left, 10);
		const expectedMaxLeft = 320 - Math.min(320, 320 - 16) - 8;
		assert.ok(parsedLeft >= 8 && parsedLeft <= expectedMaxLeft, `tooltip left ${parsedLeft}px must stay within 320px viewport margins`);
		assert.equal(narrowTip.querySelector(".cg-tooltip-title")?.textContent, iupac200);
		assert.equal(narrowTip.querySelector(".cg-tooltip-summary")?.textContent, iupac200.slice(0, MAX_QUICK_SUMMARY_LEN));
		disposeNarrow();

		mountCtrl.abort();
		dispose();
	});
});

test("onNotification enforces host topic regex and refreshes inline decorators on glossary.updated", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		const dispose = await activateFrontend(host.ctx);
		const dec = host.decorators[0]!;

		// Host emitter rejects legacy colon topic
		assert.throws(
			() => host.emitNotification("glossary:updated", { revision: 2, count: 2 }),
			/Invalid plugin notification topic/,
		);

		// Add a backend entry and emit valid dot-delimited topic -> frontend refreshes index & decorators
		host.addEntry({
			...SAMPLE_COPI,
			slug: "dynamin",
			term: "Dynamin",
			quickSummary: "GTPase severing endocytic vesicle necks.",
		});
		assert.equal(dec.match("Dynamin severs vesicles.", { scope: "teaching:settled" }).length, 0);
		const refreshBefore = host.refreshInlineCount;

		host.emitNotification("glossary.updated", { revision: 2, count: 2 });
		await new Promise((r) => setTimeout(r, 20));

		assert.ok(
			host.refreshInlineCount > refreshBefore,
			"glossary.updated notification must trigger refreshInlineDecorators()",
		);
		assert.equal(
			dec.match("Dynamin severs vesicles.", { scope: "teaching:settled" }).length,
			1,
			"glossary.updated notification must refresh inline matcher with new terms",
		);

		dispose();
	});
});

test("locale.json overrides from glossary.index customize tooltip, detail surface, and overview labels while keeping side-chat draft empty", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({
			pathname: "/chat/chat-locale-1",
			entries: [SAMPLE_COPI],
			labels: {
				concept: "Term",
				askAboutIt: "Ask tutor",
				askInSideChat: "Ask tutor in chat",
				mute: "Hide term",
				summaryHeading: "Quick Summary",
				detailedNotesHeading: "Full Notes",
				addConcept: "+ New term",
			},
		});
		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true, searchDebounceMs: 0 });
		const dec = host.decorators[0]!;

		const msgWrap = document.createElement("div");
		msgWrap.setAttribute("data-source-message-id", "msg-loc-5");
		const span = document.createElement("span");
		span.textContent = "COPI";
		msgWrap.appendChild(span);
		document.body.appendChild(msgWrap);

		// Hover tooltip renders overridden labels and opens side-chat with quote only (no draft)
		dec.onEnter?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "keyboard",
		});
		const tipEl = document.body.querySelector(".cg-tooltip") as HTMLElement | null;
		assert.ok(tipEl);
		assert.equal(tipEl.querySelector(".cg-badge")?.textContent, "Term");
		assert.equal(Boolean(tipEl.querySelector('[data-action="details"]')), false, "locale tooltip must not render Details button");
		const askTipBtn = tipEl.querySelector('[data-action="ask-side-chat"]') as HTMLButtonElement | null;
		const muteTipBtn = tipEl.querySelector('[data-action="mute"]') as HTMLButtonElement | null;
		assert.equal(askTipBtn?.textContent, "Ask tutor");
		assert.equal(muteTipBtn?.textContent, "Hide term");

		askTipBtn!.click();
		assert.equal(host.sideChatCalls.length, 1);
		assert.equal(host.sideChatCalls[0]!.opts?.sourceMessageId, "msg-loc-5");
		assert.equal(host.sideChatCalls[0]!.opts?.quote, "COPI");
		assert.equal(host.sideChatCalls[0]!.opts?.draft, undefined);

		// Click underlined span -> Detail Drawer renders overridden headings & Ask button with quote only (no draft)
		dec.onActivate?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(
			host.surfaceContainer!.querySelector('section[data-section="summary"] .cg-surface-section-title')?.textContent,
			"Quick Summary",
		);
		assert.equal(
			host.surfaceContainer!.querySelector('section[data-section="details"] .cg-surface-section-title')?.textContent,
			"Full Notes",
		);
		const surfaceAskBtn = host.surfaceContainer!.querySelector('[data-action="ask-side-chat"]') as HTMLButtonElement | null;
		assert.equal(surfaceAskBtn?.textContent, "Ask tutor in chat");
		surfaceAskBtn!.click();
		assert.equal(host.sideChatCalls.length, 2);
		assert.equal(host.sideChatCalls[1]!.opts?.sourceMessageId, "msg-loc-5");
		assert.equal(host.sideChatCalls[1]!.opts?.quote, "COPI");
		assert.equal(host.sideChatCalls[1]!.opts?.draft, undefined);

		// Overview view picks up overridden addConcept label
		const container = document.createElement("div");
		document.body.appendChild(container);
		const mountCtrl = new AbortController();
		host.views.get("overview")!.mount(container, mountCtrl.signal);
		assert.equal(container.querySelector('[data-action="add-concept"]')?.textContent, "+ New term");

		mountCtrl.abort();
		dispose();
	});
});

test("registerSelectionAction tracks labels.addToGlossary across glossary.index updates without churning identical labels", async () => {
	await withDom(async () => {
		// 1. Default English label -> single registration, zero churn on identical resync
		const defaultHost = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		const disposeDefault = await activateFrontend(defaultHost.ctx);
		assert.equal(defaultHost.selectionActions.length, 1);
		assert.equal(defaultHost.selectionActions[0]!.label, "+ Glossary");
		assert.equal(defaultHost.selectionActionRegisterCount, 1);
		assert.equal(defaultHost.selectionActionDisposeCount, 0);

		defaultHost.emitNotification("glossary.updated", { revision: 2, count: 1 });
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(defaultHost.selectionActionRegisterCount, 1, "identical default label must not re-register");
		assert.equal(defaultHost.selectionActionDisposeCount, 0);

		disposeDefault();
		assert.equal(defaultHost.selectionActions.length, 0);
		assert.equal(defaultHost.selectionActionDisposeCount, 1);

		// 2. Overridden labels.addToGlossary -> disposes old handle, re-registers, no churn on identical refresh, updates on change
		const locHost = createMockFrontendHost({
			entries: [SAMPLE_COPI],
			labels: { addToGlossary: "+ Add term" },
		});
		const disposeLoc = await activateFrontend(locHost.ctx);
		assert.equal(locHost.selectionActions.length, 1);
		assert.equal(locHost.selectionActions[0]!.label, "+ Add term");
		assert.equal(locHost.selectionActionRegisterCount, 2);
		assert.equal(locHost.selectionActionDisposeCount, 1);

		// Same label on notification -> no churn
		locHost.emitNotification("glossary.updated", { revision: 2, count: 1 });
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(locHost.selectionActionRegisterCount, 2, "unchanged override label must not churn");
		assert.equal(locHost.selectionActionDisposeCount, 1);

		// Changed label on notification -> disposes prior handle & re-registers with new label
		locHost.setLabels({ addToGlossary: "+ Save term" });
		locHost.emitNotification("glossary.updated", { revision: 3, count: 1 });
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(locHost.selectionActions.length, 1);
		assert.equal(locHost.selectionActions[0]!.label, "+ Save term");
		assert.equal(locHost.selectionActionRegisterCount, 3);
		assert.equal(locHost.selectionActionDisposeCount, 2);

		// Dispose cleans up active handle with zero leaks
		disposeLoc();
		assert.equal(locHost.selectionActions.length, 0);
		assert.equal(locHost.selectionActionDisposeCount, 3);
	});
});

test("Detail Surface click-outside-to-close backdrop dismiss, guards, listener cleanup, and card framing CSS", async () => {
	// 1. Card framing CSS & reduced-motion cascade order invariant
	const cssText = fs.readFileSync(path.resolve("src/styles.css"), "utf8");
	const surfaceBlock = /\.cg-surface\s*\{([^}]*)\}/.exec(cssText)?.[1] ?? "";
	assert.ok(surfaceBlock.includes("margin: 24px auto"), ".cg-surface must use 24px auto card margin");
	assert.ok(surfaceBlock.includes("border-radius: 12px"), ".cg-surface must use 12px card border-radius");
	assert.ok(surfaceBlock.includes("box-shadow:"), ".cg-surface must include subtle card box-shadow");
	assert.ok(
		cssText.indexOf("@media (prefers-reduced-motion: reduce)") < cssText.indexOf('.cg-tooltip[data-instant="true"]'),
		"prefers-reduced-motion must appear strictly before [data-instant=true]",
	);
	assert.equal(cssText.includes("transition: all"), false, "styles must never use transition: all");

	await withDom(async () => {
		const dispatchPtr = (
			target: EventTarget,
			type: "pointerdown" | "pointerup" | "pointercancel",
			opts: { isPrimary?: boolean; button?: number; pointerId?: number; clientX?: number; clientY?: number } = {},
		) => {
			const ev = new Event(type, { bubbles: true });
			Object.defineProperties(ev, {
				isPrimary: { value: opts.isPrimary ?? true },
				button: { value: opts.button ?? 0 },
				pointerId: { value: opts.pointerId ?? 1 },
				clientX: { value: opts.clientX ?? 10 },
				clientY: { value: opts.clientY ?? 10 },
			});
			target.dispatchEvent(ev);
		};

		const scrollEl = document.createElement("div");
		scrollEl.getBoundingClientRect = () =>
			({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
		Object.defineProperty(scrollEl, "clientWidth", { value: 784, configurable: true });
		Object.defineProperty(scrollEl, "clientHeight", { value: 584, configurable: true });
		document.body.appendChild(scrollEl);

		// Track add/removeEventListener balance on document for pointer events
		const origAdd = document.addEventListener.bind(document);
		const origRemove = document.removeEventListener.bind(document);
		let addedPtrListeners = 0;
		let removedPtrListeners = 0;
		document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: unknown) => {
			if (type === "pointerdown" || type === "pointerup" || type === "pointercancel") addedPtrListeners++;
			return origAdd(type, listener, opts as AddEventListenerOptions);
		}) as typeof document.addEventListener;
		document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: unknown) => {
			if (type === "pointerdown" || type === "pointerup" || type === "pointercancel") removedPtrListeners++;
			return origRemove(type, listener, opts as EventListenerOptions);
		}) as typeof document.removeEventListener;

		const host = createMockFrontendHost({
			pathname: "/chat/chat-backdrop-1",
			entries: [SAMPLE_COPI],
			surfaceParent: scrollEl,
		});
		const dispose = await activateFrontend(host.ctx);
		const dec = host.decorators[0]!;
		const baseAdded = addedPtrListeners;
		const baseRemoved = removedPtrListeners;
		const activeSurfacePtrListeners = () => (addedPtrListeners - baseAdded) - (removedPtrListeners - baseRemoved);

		const triggerSpan = document.createElement("span");
		triggerSpan.textContent = "COPI";
		document.body.appendChild(triggerSpan);

		const openDrawer = async () => {
			dec.onActivate?.({
				element: triggerSpan,
				key: "copi",
				matchedText: "COPI",
				scope: "teaching:settled",
				inputType: "mouse",
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(Boolean(host.surfaceContainer), true, "surface must be mounted");
		};

		// A. Opening pointerup without prior post-mount pointerdown MUST NOT self-close
		await openDrawer();
		const disposesBefore = host.surfaceDisposeCalls.length;
		dispatchPtr(host.surfaceContainer!, "pointerup");
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore, "opening pointerup must not self-close");
		assert.equal(Boolean(host.surfaceContainer), true);

		// B. Click inside .cg-surface does NOT close
		const cardEl = host.surfaceContainer!.querySelector(".cg-surface") as HTMLElement;
		const summaryEl = cardEl.querySelector(".cg-surface-summary") as HTMLElement;
		dispatchPtr(summaryEl, "pointerdown");
		dispatchPtr(summaryEl, "pointerup");
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore, "click inside .cg-surface must not close");

		// C. Text-selection drag (pointerdown inside .cg-surface, pointerup outside) does NOT close
		dispatchPtr(summaryEl, "pointerdown");
		dispatchPtr(host.surfaceContainer!, "pointerup");
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore, "text-selection drag ending outside must not close");

		// D. Scrollbar edge clicks on scrollEl (right & bottom scrollbars) do NOT close
		dispatchPtr(scrollEl, "pointerdown", { clientX: 792, clientY: 100 });
		dispatchPtr(scrollEl, "pointerup", { clientX: 792, clientY: 100 });
		dispatchPtr(scrollEl, "pointerdown", { clientX: 100, clientY: 590 });
		dispatchPtr(scrollEl, "pointerup", { clientX: 100, clientY: 590 });
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore, "scrollbar click on scrollEl must not close");

		// E. Non-primary pointer, secondary button (right-click), and pointercancel do NOT close
		dispatchPtr(host.surfaceContainer!, "pointerdown", { isPrimary: false });
		dispatchPtr(host.surfaceContainer!, "pointerup", { isPrimary: false });
		dispatchPtr(host.surfaceContainer!, "pointerdown", { button: 2 });
		dispatchPtr(host.surfaceContainer!, "pointerup", { button: 2 });
		dispatchPtr(host.surfaceContainer!, "pointerdown");
		dispatchPtr(host.surfaceContainer!, "pointercancel");
		dispatchPtr(host.surfaceContainer!, "pointerup");
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore, "non-primary / right-click / cancelled gesture must not close");

		// F. Click on excluded overlays & host Close button does NOT call dispose()
		const dialogOverlay = document.createElement("div");
		dialogOverlay.setAttribute("role", "dialog");
		const dialogBtn = document.createElement("button");
		dialogOverlay.appendChild(dialogBtn);
		document.body.appendChild(dialogOverlay);

		const popupHost = document.createElement("div");
		popupHost.setAttribute("data-interaction-popup-host", "");
		const popupChild = document.createElement("span");
		popupHost.appendChild(popupChild);
		document.body.appendChild(popupHost);

		const menuHost = document.createElement("div");
		menuHost.setAttribute("role", "menu");
		document.body.appendChild(menuHost);

		const radixPopper = document.createElement("div");
		radixPopper.setAttribute("data-radix-popper-content-wrapper", "");
		document.body.appendChild(radixPopper);

		const closeBtn = document.createElement("button");
		closeBtn.setAttribute("aria-label", "Close");
		document.body.appendChild(closeBtn);

		for (const excludedTarget of [dialogBtn, popupChild, menuHost, radixPopper, closeBtn]) {
			dispatchPtr(excludedTarget, "pointerdown");
			dispatchPtr(excludedTarget, "pointerup");
		}
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore, "excluded overlays and Close button must not trigger backdrop dispose");

		// G. Click outside while editing === true does NOT close (unsaved-edit safety!)
		(host.surfaceContainer!.querySelector('[data-action="edit"]') as HTMLButtonElement).click();
		assert.equal(Boolean(host.surfaceContainer!.querySelector("form.cg-form")), true);
		dispatchPtr(host.surfaceContainer!, "pointerdown");
		dispatchPtr(host.surfaceContainer!, "pointerup");
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore, "outside click while editing must not discard edits");

		// Exit edit mode via Cancel -> returns to view mode -> outside pointerdown+pointerup NOW closes once!
		const cancelBtn = Array.from(host.surfaceContainer!.querySelectorAll("button")).find(
			(b) => b.textContent === "Cancel",
		)!;
		cancelBtn.click();
		assert.equal(Boolean(host.surfaceContainer!.querySelector("form.cg-form")), false);

		dispatchPtr(host.surfaceContainer!, "pointerdown");
		dispatchPtr(host.surfaceContainer!, "pointerup");
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore + 1, "outside backdrop click must dispose surface once");
		assert.equal(Boolean(host.surfaceContainer), false);
		assert.equal(activeSurfacePtrListeners(), 0, "pointer listeners must detach cleanly on dispose()");

		// H. Re-open, click on scrollEl inside client area closes; re-open & abort signal detaches listeners cleanly
		await openDrawer();
		assert.equal(activeSurfacePtrListeners(), 3, "active surface must attach 3 pointer listeners");
		dispatchPtr(scrollEl, "pointerdown", { clientX: 20, clientY: 20 });
		dispatchPtr(scrollEl, "pointerup", { clientX: 20, clientY: 20 });
		assert.equal(host.surfaceDisposeCalls.length, disposesBefore + 2, "client-area click on scrollEl must close");
		assert.equal(activeSurfacePtrListeners(), 0);

		await openDrawer();
		assert.equal(activeSurfacePtrListeners(), 3, "active surface must hold pointer listeners before abort");
		host.controller.abort();
		assert.equal(
			addedPtrListeners - removedPtrListeners,
			0,
			"aborting ctx.signal must detach all plugin and surface pointer listeners cleanly",
		);

		// Post-abort outside clicks do not throw or fire extra disposes
		const disposesAfterAbort = host.surfaceDisposeCalls.length;
		dispatchPtr(document.body, "pointerdown");
		dispatchPtr(document.body, "pointerup");
		assert.equal(host.surfaceDisposeCalls.length, disposesAfterAbort);

		dispose();
	});
});

test("P1-G1: styles.css drives host --lh-decorator-underline-* tokens with 0 hardcoded underline/focus/hover/motion overrides", () => {
	const cssText = fs.readFileSync(path.resolve("src/styles.css"), "utf8");
	const decoratorRuleRe =
		/\.lh-plugin-inline-decorator\[data-plugin-decorator\^="concept-glossary\/"\]\s*\{([^}]*)\}/;
	const match = decoratorRuleRe.exec(cssText);
	assert.ok(match, "glossary inline decorator rule must exist");
	const block = match[1]!;

	assert.match(block, /--lh-decorator-underline-style\s*:\s*dotted\s*;/);
	assert.match(block, /--lh-decorator-underline-thickness\s*:\s*1\.5px\s*;/);
	assert.match(
		block,
		/--lh-decorator-underline-color\s*:\s*color-mix\(in srgb,\s*var\(--lh-accent,\s*var\(--primary,\s*#3b82f6\)\)\s*55%,\s*transparent\)\s*;/,
	);
	assert.match(block, /--lh-decorator-underline-hover-color\s*:\s*var\(--lh-accent,\s*var\(--primary,\s*#3b82f6\)\)\s*;/);
	assert.match(block, /cursor\s*:\s*help\s*;/);

	// Zero hardcoded text-decoration-* or focus/hover/reduced-motion overrides on the inline decorator
	assert.equal(/text-decoration-/i.test(cssText), false, "must not hardcode text-decoration-* properties");
	assert.equal(
		/\.lh-plugin-inline-decorator\[data-plugin-decorator\^="concept-glossary\/"\]:focus-visible/.test(cssText),
		false,
		"must not override host :focus-visible focus ring",
	);
	assert.equal(
		/\.lh-plugin-inline-decorator\[data-plugin-decorator\^="concept-glossary\/"\]:hover/.test(cssText),
		false,
		"must not override host :hover underline color",
	);
	const reducedIdx = cssText.indexOf("@media (prefers-reduced-motion: reduce)");
	const instantIdx = cssText.indexOf('.cg-tooltip[data-instant="true"]');
	assert.ok(reducedIdx > 0 && instantIdx > reducedIdx, "prefers-reduced-motion must stay before [data-instant=true]");
	const reducedSection = cssText.slice(reducedIdx, instantIdx);
	assert.equal(
		reducedSection.includes(".lh-plugin-inline-decorator"),
		false,
		"must not duplicate host reduced-motion override for inline decorator",
	);
	assert.equal(reducedSection.includes(".cg-tooltip"), true, "must preserve .cg-tooltip reduced-motion rules");
	assert.equal(reducedSection.includes(".cg-btn"), true, "must preserve .cg-btn reduced-motion rules");
	assert.equal(cssText.includes(".cg-btn:hover"), true, "must preserve .cg-btn:hover inside fine-pointer query");
	assert.equal(/transition\s*:\s*all\b/i.test(cssText), false, "must never use transition: all");
});

test("v1.2.0 D7-UI (B5): detail-surface edit conflict shows Reload latest, handles updated & concurrently deleted entries, and guards post-await aborts", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		let serverEntry: GlossaryEntry | null = structuredClone(SAMPLE_COPI);
		const upsertPayloads: Array<Record<string, unknown>> = [];
		const origCall = host.ctx.call;

		host.ctx.call = (async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			if (op === "glossary.get") {
				return { entry: serverEntry ? structuredClone(serverEntry) : null } as T;
			}
			if (op === "glossary.upsert") {
				const payload = input as Record<string, unknown>;
				upsertPayloads.push(payload);
				if (!serverEntry) {
					throw new Error("Glossary entry was deleted while editing");
				}
				if (payload.expectedUpdatedAt !== serverEntry.updatedAt) {
					throw new Error("Glossary entry was modified concurrently; reload the latest version before saving");
				}
				serverEntry = {
					...serverEntry,
					term: String(payload.term),
					quickSummary: String(payload.quickSummary),
					updatedAt: "2026-07-01T13:00:00.000Z",
				};
				return { entry: structuredClone(serverEntry), created: false, revision: 5 } as T;
			}
			return origCall<T>(op, input);
		}) as PluginFrontendContext["call"];

		const dispose = await activateFrontend(host.ctx);
		const dec = host.decorators[0]!;
		const span = document.createElement("span");
		span.textContent = "COPI";
		document.body.appendChild(span);

		// Open Detail Surface and click Edit
		dec.onActivate?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, 20));
		(host.surfaceContainer!.querySelector('[data-action="edit"]') as HTMLButtonElement).click();

		// Case A: Concurrent background update happens while user is editing
		serverEntry = {
			...serverEntry!,
			aliases: ["Coatomer I"],
			quickSummary: "Background updated COPI summary.",
			updatedAt: "2026-07-01T12:00:00.000Z",
		};

		const form = host.surfaceContainer!.querySelector("form.cg-form") as HTMLFormElement;
		assert.ok(form);
		form.dispatchEvent(new Event("submit", { cancelable: true }));
		await new Promise((r) => setTimeout(r, 20));

		// Must submit optimistic concurrency guards
		assert.equal(upsertPayloads.length, 1);
		assert.equal(upsertPayloads[0]!.expectedUpdatedAt, SAMPLE_COPI.updatedAt, "edit save must send expectedUpdatedAt");
		assert.equal(typeof upsertPayloads[0]!.expectedFingerprint, "string", "edit save must send expectedFingerprint");
		assert.ok((upsertPayloads[0]!.expectedFingerprint as string).length > 0);

		// Conflict UI shows error + Reload latest button
		const errText = host.surfaceContainer!.querySelector(".cg-form-error")?.textContent ?? "";
		assert.match(errText, /modified concurrently/i);
		const reloadBtn = host.surfaceContainer!.querySelector('[data-action="reload-latest"]') as HTMLButtonElement | null;
		assert.ok(reloadBtn, "conflict must render Reload latest button");

		// Clicking Reload latest refreshes edit form with updated serverEntry
		reloadBtn!.click();
		await new Promise((r) => setTimeout(r, 20));
		const refreshedSummary = (host.surfaceContainer!.querySelector('textarea[name="quickSummary"]') as HTMLTextAreaElement)?.value;
		assert.equal(refreshedSummary, "Background updated COPI summary.");
		const refreshedAliases = (host.surfaceContainer!.querySelector('input[name="aliases"]') as HTMLInputElement)?.value;
		assert.equal(refreshedAliases, "Coatomer I");

		// Case B: Entry is concurrently deleted before next Save -> Reload latest MUST exit edit mode (not render blank Add form!)
		serverEntry = null;
		const form2 = host.surfaceContainer!.querySelector("form.cg-form") as HTMLFormElement;
		form2.dispatchEvent(new Event("submit", { cancelable: true }));
		await new Promise((r) => setTimeout(r, 20));
		const reloadBtn2 = host.surfaceContainer!.querySelector('[data-action="reload-latest"]') as HTMLButtonElement | null;
		assert.ok(reloadBtn2, "deleted-while-editing conflict must also render Reload latest button");

		reloadBtn2!.click();
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(host.surfaceContainer!.querySelector("form.cg-form"), null, "Reload latest on deleted entry must exit edit mode");
		assert.ok(
			host.surfaceContainer!.textContent?.includes("This glossary entry was deleted."),
			`expected deleted notice, got: ${host.surfaceContainer!.textContent}`,
		);

		// Case C: Abort during pending glossary.upsert / glossary.get does not throw or mutate detached DOM
		serverEntry = structuredClone(SAMPLE_COPI);
		const pendingUpserts: Array<(v: unknown) => void> = [];
		const prevCall = host.ctx.call;
		host.ctx.call = (async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			if (op === "glossary.upsert") {
				return await new Promise<T>((resolve) => {
					pendingUpserts.push(resolve as (v: unknown) => void);
				});
			}
			return prevCall<T>(op, input);
		}) as PluginFrontendContext["call"];

		dec.onActivate?.({
			element: span,
			key: "copi",
			matchedText: "COPI",
			scope: "teaching:settled",
			inputType: "mouse",
		});
		await new Promise((r) => setTimeout(r, 20));
		(host.surfaceContainer!.querySelector('[data-action="edit"]') as HTMLButtonElement).click();
		(host.surfaceContainer!.querySelector("form.cg-form") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(pendingUpserts.length, 1);
		host.controller.abort();
		pendingUpserts[0]!({ entry: structuredClone(SAMPLE_COPI), created: false, revision: 6 });
		await new Promise((r) => setTimeout(r, 10));

		dispose();
	});
});

test("v1.2.0 D8-frontend (B6): activation rollback, pre-aborted & mid-await abort cleanup, lazy tooltip doc listeners, and abort listener detach", async () => {
	await withDom(async () => {
		let docPtrDelta = 0;
		let docKeyDelta = 0;
		const origDocAdd = document.addEventListener.bind(document);
		const origDocRemove = document.removeEventListener.bind(document);
		document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
			if (type === "pointerdown") docPtrDelta++;
			if (type === "keydown") docKeyDelta++;
			return origDocAdd(type, listener, opts);
		}) as typeof document.addEventListener;
		document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
			if (type === "pointerdown") docPtrDelta--;
			if (type === "keydown") docKeyDelta--;
			return origDocRemove(type, listener, opts);
		}) as typeof document.removeEventListener;

		// 1. Lazy tooltip document listeners: 0 on construct, 0 on early <180ms leave, 0 on muted hover; attach on show(), detach on close/dispose
		const tip = new GlossaryTooltipController({
			getEntry: (slug) =>
				slug === "copi"
					? {
							slug: "copi",
							term: "COPI",
							kind: "concept",
							aliases: [],
							quickSummary: "Retrograde coat.",
							courseTags: [],
							muted: false,
							lookupCount: 0,
							updatedAt: "2026-07-01T00:00:00.000Z",
						}
					: {
							slug: "muted-one",
							term: "Muted",
							kind: "concept",
							aliases: [],
							quickSummary: "Muted.",
							courseTags: [],
							muted: true,
							lookupCount: 0,
							updatedAt: "2026-07-01T00:00:00.000Z",
						},
			onMute: () => undefined,
			onSustainedHover: () => undefined,
			isFinePointer: () => true,
		});
		assert.equal(docPtrDelta, 0, "constructing GlossaryTooltipController must attach 0 document pointerdown listeners");
		assert.equal(docKeyDelta, 0, "constructing GlossaryTooltipController must attach 0 document keydown listeners");

		const trigger = document.createElement("span");
		document.body.appendChild(trigger);
		// Hover muted entry -> 0 listeners
		tip.handleEnter({ element: trigger, key: "muted-one", matchedText: "Muted", scope: "teaching:settled", inputType: "mouse" });
		assert.equal(docPtrDelta, 0);
		assert.equal(docKeyDelta, 0);

		// Hover active entry and leave before 180ms -> 0 listeners
		tip.handleEnter({ element: trigger, key: "copi", matchedText: "COPI", scope: "teaching:settled", inputType: "mouse" });
		tip.handleLeave();
		assert.equal(docPtrDelta, 0);
		assert.equal(docKeyDelta, 0);

		// Keyboard focus opens immediately -> attaches 1 pointerdown + 1 keydown; closeImmediate detaches both!
		tip.handleEnter({ element: trigger, key: "copi", matchedText: "COPI", scope: "teaching:settled", inputType: "keyboard" });
		assert.equal(tip.isOpen, true);
		assert.equal(docPtrDelta, 1);
		assert.equal(docKeyDelta, 1);
		tip.closeImmediate();
		assert.equal(docPtrDelta, 0, "closeImmediate must detach pointerdown listener");
		assert.equal(docKeyDelta, 0, "closeImmediate must detach keydown listener");
		tip.dispose();

		// 2. Throwing registration during activateFrontend rolls back all earlier unregisters & leaves 0 listeners
		const hostThrow = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		hostThrow.ctx.placeAction = () => {
			throw new Error("simulated placeAction failure");
		};
		await assert.rejects(() => activateFrontend(hostThrow.ctx), /simulated placeAction failure/);
		assert.equal(hostThrow.decorators.length, 0, "failed activation must roll back inline decorator");
		assert.equal(hostThrow.selectionActions.length, 0, "failed activation must roll back selection action");
		assert.equal(hostThrow.views.size, 0, "failed activation must roll back overview view");
		assert.equal(docPtrDelta, 0);
		assert.equal(docKeyDelta, 0);

		// 3. Pre-aborted ctx.signal -> early return with 0 registrations
		const hostPreAbort = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		hostPreAbort.controller.abort();
		const noopDispose = await activateFrontend(hostPreAbort.ctx);
		assert.equal(hostPreAbort.decorators.length, 0, "pre-aborted signal must register 0 decorators");
		assert.equal(hostPreAbort.selectionActions.length, 0, "pre-aborted signal must register 0 selection actions");
		assert.equal(hostPreAbort.views.size, 0);
		noopDispose();

		// 4. Abort mid-await during refreshIndex -> cleans up all registrations and 0 leaked signal abort listeners
		const hostMidAbort = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		const origMidCall = hostMidAbort.ctx.call;
		hostMidAbort.ctx.call = (async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			if (op === "glossary.index") {
				hostMidAbort.controller.abort();
			}
			return origMidCall<T>(op, input);
		}) as PluginFrontendContext["call"];
		await activateFrontend(hostMidAbort.ctx);
		assert.equal(hostMidAbort.decorators.length, 0, "abort during initial refreshIndex must dispose registrations");
		assert.equal(hostMidAbort.selectionActions.length, 0);
		assert.equal(hostMidAbort.views.size, 0);

		// 5. Manual dispose() removes ctx.signal abort listener cleanly
		const hostSig = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		let abortListenersDelta = 0;
		const origSigAdd = hostSig.ctx.signal.addEventListener.bind(hostSig.ctx.signal);
		const origSigRemove = hostSig.ctx.signal.removeEventListener.bind(hostSig.ctx.signal);
		hostSig.ctx.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
			if (type === "abort") abortListenersDelta++;
			return origSigAdd(type, listener, opts);
		}) as typeof hostSig.ctx.signal.addEventListener;
		hostSig.ctx.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
			if (type === "abort") abortListenersDelta--;
			return origSigRemove(type, listener, opts);
		}) as typeof hostSig.ctx.signal.removeEventListener;

		const disposeSig = await activateFrontend(hostSig.ctx);
		assert.equal(abortListenersDelta, 1);
		disposeSig();
		assert.equal(abortListenersDelta, 0, "manual dispose() must remove abort listener from ctx.signal");
	});
});

test("v1.2.0 D9 (W2): out-of-order refreshIndex responses never restore deleted or muted highlights and still accept revision 0 after restart", async () => {
	await withDom(async () => {
		const host = createMockFrontendHost({ entries: [SAMPLE_COPI] });
		const resyncListeners: Array<() => void> = [];
		host.ctx.onResync = (listener) => {
			resyncListeners.push(listener);
			return () => {
				const idx = resyncListeners.indexOf(listener);
				if (idx >= 0) resyncListeners.splice(idx, 1);
			};
		};

		let indexCallNum = 0;
		const pendingResolvers: Array<(res: unknown) => void> = [];
		const origCall = host.ctx.call;
		host.ctx.call = (async <T = unknown>(op: string, input?: unknown): Promise<T> => {
			if (op === "glossary.index") {
				indexCallNum++;
				if (indexCallNum === 1) {
					return origCall<T>(op, input);
				}
				return await new Promise<T>((resolve) => {
					pendingResolvers.push(resolve as (res: unknown) => void);
				});
			}
			return origCall<T>(op, input);
		}) as PluginFrontendContext["call"];

		const dispose = await activateFrontend(host.ctx);
		const dec = host.decorators[0]!;
		assert.equal(dec.match("COPI returns cargo.", { scope: "teaching:settled" }).length, 1);

		// Trigger refresh #1 (slow, stale: will return COPI unmuted) and refresh #2 (fast: COPI deleted/empty)
		host.emitNotification("glossary.updated", { revision: 2, count: 1 });
		host.emitNotification("glossary.updated", { revision: 3, count: 0 });
		assert.equal(pendingResolvers.length, 2);

		// Resolve #2 FIRST (deleted -> 0 matches)
		pendingResolvers[1]!({ revision: 3, entries: [] });
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(dec.match("COPI returns cargo.", { scope: "teaching:settled" }).length, 0);

		// Resolve stale #1 SECOND (contains COPI) -> MUST be discarded!
		pendingResolvers[0]!({
			revision: 2,
			entries: [
				{
					slug: "copi",
					term: "COPI",
					kind: "concept",
					aliases: [],
					quickSummary: "Stale COPI.",
					courseTags: [],
					muted: false,
					lookupCount: 0,
					updatedAt: "2026-07-01T11:00:00.000Z",
				},
			],
		});
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(
			dec.match("COPI returns cargo.", { scope: "teaching:settled" }).length,
			0,
			"stale out-of-order refreshIndex response must never restore deleted/muted highlights",
		);

		// Subsequent resync after backend restart (revision resets to 0) MUST still apply cleanly!
		for (const listener of resyncListeners) listener();
		assert.equal(pendingResolvers.length, 3);
		pendingResolvers[2]!({
			revision: 0,
			entries: [
				{
					slug: "copi",
					term: "COPI",
					kind: "concept",
					aliases: [],
					quickSummary: "Fresh after backend restart.",
					courseTags: [],
					muted: false,
					lookupCount: 0,
					updatedAt: "2026-07-01T14:00:00.000Z",
				},
			],
		});
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(
			dec.match("COPI returns cargo.", { scope: "teaching:settled" }).length,
			1,
			"newer refresh with revision: 0 after backend restart must still apply",
		);

		dispose();
	});
});

test("v1.3.0 Polish-1/Polish-3/MK-9: extractChatIdFromPathname, tooltip multi-sense switcher, dwell reset, mute target, +N overflow & title button", async () => {
	// Polish-3: extractChatIdFromPathname excludes /chat/new & decodes safely
	assert.equal(extractChatIdFromPathname("/chat/new"), undefined);
	assert.equal(extractChatIdFromPathname("/chat/new?draft=1"), undefined);
	assert.equal(extractChatIdFromPathname("/chat/chat%20alpha?tab=1"), "chat alpha");
	assert.equal(extractChatIdFromPathname("/chat/%E0%A4%A"), "%E0%A4%A");
	assert.equal(extractChatIdFromPathname("/plugins/concept-glossary/overview"), undefined);

	await withDom(async () => {
		const entries = new Map<string, GlossaryIndexItem>([
			[
				"vec-la",
				{
					slug: "vec-la",
					term: "Vector",
					senseLabel: "Linear algebra",
					kind: "concept",
					aliases: [],
					quickSummary: "Ordered tuple with magnitude and direction.",
					courseTags: ["Linear Algebra"],
					chatIds: ["chat-la"],
					muted: false,
					lookupCount: 0,
					updatedAt: "2026-08-01T10:00:00.000Z",
				},
			],
			[
				"vec-eco",
				{
					slug: "vec-eco",
					term: "Vector",
					senseLabel: "Ecology",
					kind: "process",
					aliases: ["Disease vector"],
					quickSummary: "Organism transmitting a pathogen between hosts.",
					courseTags: ["Ecology"],
					chatIds: ["chat-eco"],
					muted: false,
					lookupCount: 0,
					updatedAt: "2026-08-02T10:00:00.000Z",
				},
			],
			[
				"vec-muted",
				{
					slug: "vec-muted",
					term: "Vector",
					senseLabel: "Hidden",
					kind: "concept",
					aliases: [],
					quickSummary: "Muted sense must be filtered out.",
					courseTags: [],
					chatIds: [],
					muted: true,
					lookupCount: 0,
					updatedAt: "2026-08-03T10:00:00.000Z",
				},
			],
			[
				"vec-cs",
				{
					slug: "vec-cs",
					term: "Vector",
					senseLabel: "Data structures",
					kind: "concept",
					aliases: [],
					quickSummary: "Resizable contiguous array.",
					courseTags: ["CS"],
					muted: false,
					lookupCount: 0,
					updatedAt: "2026-08-04T10:00:00.000Z",
				},
			],
			[
				"vec-phys",
				{
					slug: "vec-phys",
					term: "Vector",
					senseLabel: "Physics",
					kind: "concept",
					aliases: [],
					quickSummary: "Directed physical quantity.",
					courseTags: ["Physics"],
					muted: false,
					lookupCount: 0,
					updatedAt: "2026-08-05T10:00:00.000Z",
				},
			],
			[
				"vec-gen",
				{
					slug: "vec-gen",
					term: "Vector",
					senseLabel: "Genetics",
					kind: "concept",
					aliases: [],
					quickSummary: "DNA carrier molecule.",
					courseTags: ["Genetics"],
					muted: false,
					lookupCount: 0,
					updatedAt: "2026-08-06T10:00:00.000Z",
				},
			],
		]);

		const lookedUp: string[] = [];
		const mutedSlugs: string[] = [];
		const openedDetail: Array<{ slug: string; candidates: string[] }> = [];

		const tip = new GlossaryTooltipController({
			getEntry: (s) => entries.get(s),
			onMute: (s) => {
				mutedSlugs.push(s);
			},
			onOpenDetail: (slug, candidates) => {
				openedDetail.push({ slug, candidates });
			},
			onSustainedHover: (s) => {
				lookedUp.push(s);
			},
			isFinePointer: () => true,
		});

		const span = document.createElement("span");
		span.textContent = "Vector";
		document.body.appendChild(span);

		// Stale muted info.key rescued by active candidate list; muted candidate filtered out
		tip.handleEnter(
			{ element: span, key: "vec-muted", matchedText: "Vector", scope: "teaching:settled", inputType: "keyboard" },
			["vec-muted", "vec-eco", "vec-la"],
		);
		const el = document.body.querySelector(".cg-tooltip") as HTMLElement;
		assert.ok(el);
		assert.equal(el.getAttribute("data-slug"), "vec-eco", "must open first active non-muted candidate");
		const switcher = el.querySelector('[data-testid="tooltip-sense-switcher"]')!;
		assert.ok(switcher);
		assert.equal(switcher.querySelectorAll(".cg-sense-pill").length, 2, "muted sense must not render pill");

		// MK-9: Dwell 450ms on vec-eco, then switch to vec-la -> must reset timer and credit ONLY vec-la!
		await new Promise((r) => setTimeout(r, 450));
		const laPill = switcher.querySelector('.cg-sense-pill[data-slug="vec-la"]') as HTMLButtonElement;
		assert.ok(laPill);
		laPill.click();
		assert.equal(el.getAttribute("data-slug"), "vec-la", "in-place switch must update data-slug");

		// Same-element re-entry while viewing vec-la must NOT snap back to vec-eco
		tip.handleEnter(
			{ element: span, key: "vec-eco", matchedText: "Vector", scope: "teaching:settled", inputType: "mouse" },
			["vec-eco", "vec-la"],
		);
		assert.equal(el.getAttribute("data-slug"), "vec-la", "re-entry must preserve selected sense");

		await new Promise((r) => setTimeout(r, 450));
		assert.deepEqual(lookedUp, [], "MK-9: original vec-eco timer must have been cancelled on pill switch");
		await new Promise((r) => setTimeout(r, 450));
		assert.deepEqual(lookedUp, ["vec-la"], "MK-9: dwell must credit newly selected sense vec-la only");

		// Title button sits inside <h4 class="cg-tooltip-title"> and opens Detail Surface on activeSlug
		const titleEl = el.querySelector("h4.cg-tooltip-title")!;
		assert.equal(titleEl.textContent, "Vector");
		const titleBtn = titleEl.querySelector("button.cg-tooltip-title-btn") as HTMLButtonElement;
		assert.ok(titleBtn);
		titleBtn.click();
		assert.equal(openedDetail.length, 1);
		assert.equal(openedDetail[0]!.slug, "vec-la");
		assert.deepEqual(openedDetail[0]!.candidates, ["vec-eco", "vec-la"]);
		assert.equal(tip.isOpen, false);

		// Re-open with 5 active senses -> 4 pills + "+1" overflow button opening Detail Surface
		tip.handleEnter(
			{ element: span, key: "vec-la", matchedText: "Vector", scope: "teaching:settled", inputType: "keyboard" },
			["vec-la", "vec-eco", "vec-cs", "vec-phys", "vec-gen"],
		);
		const el2 = document.body.querySelector(".cg-tooltip") as HTMLElement;
		const moreBtn = el2.querySelector('[data-action="more-senses"]') as HTMLButtonElement;
		assert.ok(moreBtn);
		assert.equal(moreBtn.textContent, "+1");
		// Switch to vec-cs and click Mute -> MK-9: must mute vec-cs (activeSlug), NOT vec-la!
		(el2.querySelector('.cg-sense-pill[data-slug="vec-cs"]') as HTMLButtonElement).click();
		(el2.querySelector('[data-action="mute"]') as HTMLButtonElement).click();
		assert.deepEqual(mutedSlugs, ["vec-cs"], "MK-9: Mute button must mute activeSlug");

		// Re-open and click +1 overflow -> calls onOpenDetail
		tip.handleEnter(
			{ element: span, key: "vec-la", matchedText: "Vector", scope: "teaching:settled", inputType: "keyboard" },
			["vec-la", "vec-eco", "vec-cs", "vec-phys", "vec-gen"],
		);
		(document.body.querySelector('[data-action="more-senses"]') as HTMLButtonElement).click();
		assert.equal(openedDetail.length, 2);
		assert.equal(openedDetail[1]!.candidates.length, 5);

		tip.dispose();
	});
});

test("v1.3.0 BLOCKER-4 & M-5: Detail Surface switcher (monotonic loadSeq + senseLabel edit), Overview sibling wiring & v1.2.0 locale.json compat", async () => {
	// M-5: v1.2.0 locale.json missing 3 new keys merges cleanly with English defaults
	const merged = mergeGlossaryLabels({
		concept: "Term",
		mute: "Hide",
	});
	assert.equal(merged.concept, "Term");
	assert.equal(merged.mute, "Hide");
	assert.equal(merged.otherMeanings, DEFAULT_GLOSSARY_LABELS.otherMeanings);
	assert.equal(merged.senseLabelField, DEFAULT_GLOSSARY_LABELS.senseLabelField);
	assert.equal(merged.senseDisambiguateHint, DEFAULT_GLOSSARY_LABELS.senseDisambiguateHint);

	await withDom(async () => {
		const fullEntries = new Map<string, GlossaryEntry>([
			[
				"vector",
				{
					slug: "vector",
					term: "Vector",
					senseLabel: "Linear algebra",
					kind: "concept",
					aliases: [],
					quickSummary: "Ordered tuple with magnitude and direction.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-08-01T10:00:00.000Z",
					updatedAt: "2026-08-01T10:00:00.000Z",
				},
			],
			[
				"vector-eco",
				{
					slug: "vector-eco",
					term: "Vector",
					senseLabel: "Ecology",
					kind: "process",
					aliases: ["Disease vector"],
					quickSummary: "Organism transmitting a pathogen between hosts.",
					processSteps: ["Acquire pathogen", "Transmit to host"],
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-08-02T10:00:00.000Z",
					updatedAt: "2026-08-02T10:00:00.000Z",
				},
			],
			[
				"vector-cs",
				{
					slug: "vector-cs",
					term: "Vector",
					senseLabel: "Data structures",
					kind: "concept",
					aliases: [],
					quickSummary: "Resizable contiguous array.",
					detailsByCourse: [],
					sources: [],
					muted: false,
					lookupCount: 0,
					createdAt: "2026-08-03T10:00:00.000Z",
					updatedAt: "2026-08-03T10:00:00.000Z",
				},
			],
		]);
		const indexItems: GlossaryIndexItem[] = Array.from(fullEntries.values()).map((e) => ({
			slug: e.slug,
			term: e.term,
			senseLabel: e.senseLabel,
			kind: e.kind,
			aliases: e.aliases,
			quickSummary: e.quickSummary,
			courseTags: [],
			chatIds: [],
			muted: e.muted,
			lookupCount: e.lookupCount,
			updatedAt: e.updatedAt,
		}));

		// Overview search matches senseLabel
		const filtered = filterAndSortOverviewEntries(indexItems, {
			mode: "active",
			search: "ecology",
			courseTag: "all",
		});
		assert.deepEqual(filtered.map((e) => e.slug), ["vector-eco"]);

		// Test Detail Surface monotonic loadSeq + senseLabel edit payload
		const pendingGets: Array<{ slug: string; resolve: (val: { entry: GlossaryEntry | null }) => void }> = [];
		const upsertPayloads: unknown[] = [];
		let surfaceContainer: HTMLElement | null = null as HTMLElement | null;
		let surfaceCleanup: (() => void) | undefined;

		const mockCtx: PluginFrontendContext = {
			manifest: { apiVersion: 1, id: "concept-glossary", name: "Hover Glossary", version: "1.3.0", minAppVersion: "0.8.0" },
			signal: new AbortController().signal,
			cleanup: () => undefined,
			registerView: () => () => undefined,
			registerAction: () => () => undefined,
			placeAction: () => () => undefined,
			refreshActions: () => undefined,
			registerInlineDecorator: () => () => undefined,
			refreshInlineDecorators: () => undefined,
			registerSelectionAction: () => () => undefined,
			ui: {
				mountMarkdown: (el, p) => {
					el.textContent = p.text;
					return { update: () => undefined, dispose: () => undefined };
				},
				openSurface: (props) => {
					surfaceContainer?.remove();
					const hostEl = document.createElement("div");
					surfaceContainer = hostEl;
					document.body.appendChild(hostEl);
					const ac = new AbortController();
					const rawCleanup = typeof props.content === "function" ? props.content(hostEl, ac.signal) : undefined;
					surfaceCleanup = typeof rawCleanup === "function" ? rawCleanup : undefined;
					return {
						update: () => undefined,
						dispose: () => {
							ac.abort();
							surfaceCleanup?.();
							hostEl.remove();
						},
					};
				},
			},
			call: (async (op: string, input?: unknown) => {
				if (op === "glossary.get") {
					const slug = (input as { slug: string }).slug;
					return await new Promise<{ entry: GlossaryEntry | null }>((resolve) => {
						pendingGets.push({ slug, resolve });
					});
				}
				if (op === "glossary.upsert") {
					upsertPayloads.push(input);
					const inp = input as { slug: string; term: string; senseLabel?: string; quickSummary: string };
					const updated: GlossaryEntry = {
						...fullEntries.get(inp.slug)!,
						term: inp.term,
						...(inp.senseLabel ? { senseLabel: inp.senseLabel } : { senseLabel: undefined }),
						quickSummary: inp.quickSummary,
					};
					fullEntries.set(inp.slug, updated);
					return { entry: updated };
				}
				return {};
			}) as PluginFrontendContext["call"],
			onNotification: () => () => undefined,
			onAppEvent: () => () => undefined,
			onResync: () => () => undefined,
			app: {
				pathname: () => "/plugins/concept-glossary/overview",
				openSession: () => undefined,
				openHome: () => undefined,
				openView: () => undefined,
				openSettings: () => undefined,
				openSideChat: () => true,
			},
		};

		const handle = openDetailSurface(mockCtx, {
			slug: "vector",
			candidateSlugs: ["vector", "vector-eco", "vector-cs"],
			getIndexItem: (s) => indexItems.find((e) => e.slug === s),
			recordLookup: () => undefined,
		});

		// Resolve initial load
		assert.equal(pendingGets.length, 1);
		pendingGets[0]!.resolve({ entry: fullEntries.get("vector")! });
		await new Promise((r) => setTimeout(r, 10));

		const surfaceSwitcher = surfaceContainer!.querySelector('[data-testid="surface-sense-switcher"]')!;
		assert.ok(surfaceSwitcher, "Detail Surface must render sense switcher");
		const pills = Array.from(surfaceSwitcher.querySelectorAll(".cg-sense-pill")) as HTMLButtonElement[];
		assert.deepEqual(pills.map((p) => p.textContent), ["Linear algebra", "Ecology", "Data structures"]);

		// Out-of-order monotonic loadSeq test: click vector-cs (#1) then immediately vector-eco (#2);
		// resolve #2 (Ecology) FIRST, then stale #1 (Data structures) SECOND -> stale response MUST be ignored!
		pills[2]!.click();
		pills[1]!.click();
		assert.equal(pendingGets.length, 3);
		assert.equal(pendingGets[1]!.slug, "vector-cs");
		assert.equal(pendingGets[2]!.slug, "vector-eco");

		pendingGets[2]!.resolve({ entry: fullEntries.get("vector-eco")! });
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(surfaceContainer!.querySelector(".cg-badge--sense")?.textContent, "Ecology");

		pendingGets[1]!.resolve({ entry: fullEntries.get("vector-cs")! });
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(
			surfaceContainer!.querySelector(".cg-badge--sense")?.textContent,
			"Ecology",
			"stale out-of-order glossary.get response must be ignored by monotonic loadSeq",
		);

		// Now switch to vector, then switch back to vector-eco BEFORE vector resolves? CurrentEntry is vector-eco, so click vector (#3), then click Edit? Let's test Edit form senseLabel input!
		(surfaceContainer!.querySelector('[data-action="edit"]') as HTMLButtonElement).click();
		const senseInput = surfaceContainer!.querySelector('input[name="senseLabel"]') as HTMLInputElement;
		assert.ok(senseInput, "Edit form must render senseLabel input");
		assert.equal(senseInput.value, "Ecology");
		senseInput.value = "Infectious ecology";
		(surfaceContainer!.querySelector("form.cg-form") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
		await new Promise((r) => setTimeout(r, 10));
		assert.equal((upsertPayloads[0] as { senseLabel?: string }).senseLabel, "Infectious ecology");
		handle.dispose();

		// BLOCKER-4: Overview row-open AND inline Edit both wire sibling candidateSlugs + getIndexItem
		const ovContainer = document.createElement("div");
		document.body.appendChild(ovContainer);
		const ovAc = new AbortController();
		const unmountOv = mountOverviewView(
			{
				ctx: mockCtx,
				getSnapshot: () => ({ entries: indexItems }),
				subscribe: () => () => undefined,
				recordLookup: () => undefined,
				refreshIndex: async () => undefined,
				searchDebounceMs: 0,
			},
			ovContainer,
			ovAc.signal,
		);
		assert.equal(ovContainer.querySelectorAll(".cg-badge--sense").length, 3, "Overview rows must render senseLabel badges");
		// Click row open -> opens surface with switcher
		const firstRowMain = ovContainer.querySelector('.cg-overview-row[data-slug="vector"] .cg-overview-row-main') as HTMLElement;
		firstRowMain.click();
		pendingGets[pendingGets.length - 1]!.resolve({ entry: fullEntries.get("vector")! });
		await new Promise((r) => setTimeout(r, 10));
		assert.ok(surfaceContainer!.querySelector('[data-testid="surface-sense-switcher"]'), "Overview row-open must show sibling sense switcher");

		// Click inline Edit -> opens Edit form with senseLabel input, and Cancel returns to Detail view WITH switcher!
		const firstRowEdit = ovContainer.querySelector('.cg-overview-row[data-slug="vector"] [data-action="edit"]') as HTMLButtonElement;
		firstRowEdit.click();
		pendingGets[pendingGets.length - 1]!.resolve({ entry: fullEntries.get("vector")! });
		await new Promise((r) => setTimeout(r, 10));
		assert.ok(surfaceContainer!.querySelector('input[name="senseLabel"]'), "Overview inline Edit must open senseLabel input");
		const cancelBtn = Array.from(surfaceContainer!.querySelectorAll("button")).find((b) => b.textContent === "Cancel") as HTMLButtonElement;
		cancelBtn.click();
		assert.ok(surfaceContainer!.querySelector('[data-testid="surface-sense-switcher"]'), "Overview inline Edit must preserve sibling switcher");

		unmountOv();
		ovContainer.remove();
	});
});
