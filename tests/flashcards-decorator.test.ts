import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import type {
	PluginFrontendContext,
	PluginNotification,
	PluginSurfaceProps,
} from "learnharness-plugin-api";
import {
	COURSE_TAGS_ATTR,
	DOM_DECORATED_ATTR,
	FlashcardsGlossaryDecorator,
	GLOSSARY_DECORATOR_QUALIFIED_ID,
	GLOSSARY_SLUG_ATTR,
	GROUP_HOVER_ATTR,
	INLINE_DECORATOR_CLASS,
	MATCHED_TEXT_ATTR,
	MATCH_GROUP_ATTR,
	collectKnownCourseTags,
	extractCardContextFromElement,
	inferCourseTagsForAnswer,
	matchCourseTagsFromTexts,
	unwrapElement,
} from "../src/flashcards-decorator.ts";
import { activate as activateFrontend } from "../src/main.ts";
import { createGlossaryMatcher } from "../src/matcher.ts";
import { TOOLTIP_COLD_DELAY_MS } from "../src/tooltip.ts";
import {
	GLOSSARY_UPDATED_TOPIC,
	type GlossaryEntry,
	type GlossaryIndexItem,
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

function flushMicrotasksAndTimers(ms = 25): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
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
		processSteps: overrides.processSteps,
		detailsByCourse: overrides.detailsByCourse ?? [],
		sources: overrides.sources ?? [],
		muted: overrides.muted ?? false,
		lookupCount: overrides.lookupCount ?? 0,
		createdAt: overrides.createdAt ?? now,
		updatedAt: overrides.updatedAt ?? now,
	};
}

function toIndexItem(entry: GlossaryEntry): GlossaryIndexItem {
	return {
		slug: entry.slug,
		term: entry.term,
		...(entry.senseLabel ? { senseLabel: entry.senseLabel } : {}),
		kind: entry.kind,
		aliases: [...entry.aliases],
		...(entry.strictCase !== undefined ? { strictCase: entry.strictCase } : {}),
		quickSummary: entry.quickSummary,
		courseTags: Array.from(
			new Set([
				...entry.detailsByCourse.map((d) => d.courseTag),
				...entry.sources.map((s) => s.courseTag).filter((x): x is string => Boolean(x)),
			]),
		),
		chatIds: Array.from(new Set(entry.sources.map((s) => s.chatId).filter(Boolean))),
		muted: entry.muted,
		lookupCount: entry.lookupCount,
		updatedAt: entry.updatedAt,
	};
}

function createFlashcardsHost(options: {
	pathname?: string;
	entries: GlossaryEntry[];
}) {
	const controller = new AbortController();
	let pathname = options.pathname ?? "/plugins/flashcards";
	const entryMap = new Map<string, GlossaryEntry>(
		options.entries.map((e) => [e.slug, structuredClone(e)]),
	);
	const notifListeners = new Set<(e: PluginNotification) => void>();
	const openSessionCalls: string[] = [];
	const sideChatCalls: unknown[] = [];
	let surfaceContainer: HTMLElement | null = null;
	let revision = 1;

	const ctx: PluginFrontendContext = {
		manifest: {
			apiVersion: 1,
			id: "concept-glossary",
			name: "Hover Glossary",
			version: "1.4.0",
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
				return {
					revision,
					entries: Array.from(entryMap.values()).map(toIndexItem),
				} as T;
			}
			if (op === "glossary.get") {
				const slug = (input as { slug: string }).slug;
				return { entry: entryMap.get(slug) ?? null } as T;
			}
			if (op === "glossary.recordLookup") {
				const slug = (input as { slug: string }).slug;
				const entry = entryMap.get(slug);
				if (!entry) return { recorded: false, reason: "not_found" } as T;
				entry.lookupCount++;
				return { recorded: true, lookupCount: entry.lookupCount } as T;
			}
			if (op === "glossary.mute") {
				const { slug, muted } = input as { slug: string; muted: boolean };
				const entry = entryMap.get(slug);
				if (entry) {
					entry.muted = muted;
					revision++;
				}
				return { entry } as T;
			}
			throw new Error(`Unexpected RPC op: ${op}`);
		},
		onNotification: (listener) => {
			notifListeners.add(listener);
			return () => notifListeners.delete(listener);
		},
		onAppEvent: () => () => undefined,
		onResync: () => () => undefined,
		app: {
			pathname: () => pathname,
			openSession: (id) => {
				openSessionCalls.push(id);
			},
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
		openSessionCalls,
		sideChatCalls,
		getSurface: () => surfaceContainer,
		setPathname: (p: string) => {
			pathname = p;
		},
		upsertEntry: (entry: GlossaryEntry) => {
			entryMap.set(entry.slug, structuredClone(entry));
			revision++;
		},
		emitUpdated: () => {
			for (const l of notifListeners) {
				l({ pluginId: "concept-glossary", topic: GLOSSARY_UPDATED_TOPIC, data: { revision } });
			}
		},
	};
}

test("Flashcards spoiler boundary: never decorates question side, title, or controls; decorates review & preview .fc-answer", async () => {
	await withDom(async (dom) => {
		const entries = [
			makeEntry({
				slug: "atp",
				term: "ATP",
				strictCase: true,
				quickSummary: "Primary energy currency of the cell.",
			}),
			makeEntry({
				slug: "mitochondria",
				term: "Mitochondria",
				quickSummary: "Organelles generating cellular ATP via oxidative phosphorylation.",
			}),
		];

		// 1. Review card BEFORE reveal (empty .fc-answer, hidden title, question has ATP & Mitochondria)
		dom.document.body.innerHTML = `
			<div class="fc-root fc-review-surface">
				<div class="fc-review-stage">
					<h2 class="fc-review-title" hidden>ATP and Mitochondria</h2>
					<div class="fc-review-card">
						<div class="fc-markdown"><p>Which organelle produces ATP in eukaryotic cells, and why are Mitochondria essential?</p></div>
						<div class="fc-answer"></div>
					</div>
					<div class="fc-review-footer">
						<button type="button">Reveal ATP answer</button>
						<input type="text" value="ATP" />
					</div>
				</div>
			</div>
			<div class="fc-root fc-dialog fc-preview-dialog">
				<h2 class="fc-dialog-heading">Mitochondria preview</h2>
				<div class="fc-review-card fc-preview-card">
					<div class="fc-markdown"><p>Question mentioning ATP and Mitochondria</p></div>
					<div class="fc-answer">
						<div class="fc-markdown"><p>Mitochondria generate ATP during respiration.</p></div>
					</div>
				</div>
			</div>
		`;

		const host = createFlashcardsHost({ entries });
		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true });

		try {
			const reviewCard = dom.document.querySelector(".fc-review-surface .fc-review-card")!;
			const reviewQuestion = reviewCard.querySelector(":scope > .fc-markdown")!;
			const reviewTitle = dom.document.querySelector(".fc-review-surface .fc-review-title")!;
			const reviewFooter = dom.document.querySelector(".fc-review-surface .fc-review-footer")!;
			const reviewAnswer = reviewCard.querySelector(".fc-answer")!;

			// Strict spoiler check before reveal: 0 spans on question, title, footer, empty answer
			assert.equal(reviewQuestion.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(reviewTitle.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(reviewFooter.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(reviewAnswer.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);

			// Preview card: question & heading untouched, preview .fc-answer decorated!
			const previewDialog = dom.document.querySelector(".fc-preview-dialog")!;
			const previewHeading = previewDialog.querySelector(".fc-dialog-heading")!;
			const previewQuestion = previewDialog.querySelector(".fc-preview-card > .fc-markdown")!;
			const previewAnswer = previewDialog.querySelector(".fc-preview-card .fc-answer")!;

			assert.equal(previewHeading.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(previewQuestion.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);
			const previewSpans = Array.from(previewAnswer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`));
			assert.deepEqual(
				previewSpans.map((s) => ({
					text: s.textContent,
					key: s.getAttribute("data-decorator-key"),
					slug: s.getAttribute(GLOSSARY_SLUG_ATTR),
					plugin: s.getAttribute("data-plugin-decorator"),
					cls: s.className,
					tabindex: s.getAttribute("tabindex"),
				})),
				[
					{
						text: "Mitochondria",
						key: "mitochondria",
						slug: "mitochondria",
						plugin: GLOSSARY_DECORATOR_QUALIFIED_ID,
						cls: INLINE_DECORATOR_CLASS,
						tabindex: "0",
					},
					{
						text: "ATP",
						key: "atp",
						slug: "atp",
						plugin: GLOSSARY_DECORATOR_QUALIFIED_ID,
						cls: INLINE_DECORATOR_CLASS,
						tabindex: "0",
					},
				],
			);

			// 2. Dynamically reveal the review card answer (triggers MutationObserver automatically!)
			reviewTitle.removeAttribute("hidden");
			const revealedMd = dom.document.createElement("div");
			revealedMd.className = "fc-markdown";
			revealedMd.innerHTML = "<p>ATP is synthesized inside Mitochondria.</p>";
			reviewAnswer.appendChild(revealedMd);

			await flushMicrotasksAndTimers();

			// Question & title STILL have 0 spans; revealed .fc-answer is decorated!
			assert.equal(reviewQuestion.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(reviewTitle.querySelectorAll(`[${DOM_DECORATED_ATTR}]`).length, 0);
			const revealedSpans = Array.from(reviewAnswer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`));
			assert.deepEqual(
				revealedSpans.map((s) => s.getAttribute("data-decorator-key")),
				["atp", "mitochondria"],
			);
		} finally {
			dispose();
		}
	});
});

test("Flashcards hover tooltip & click/keyboard Detail Surface work on /plugins/flashcards inside interaction layer", async () => {
	await withDom(async (dom) => {
		const entries = [
			makeEntry({
				slug: "enzyme",
				term: "Enzyme",
				quickSummary: "Biological catalyst lowering activation energy.",
				sources: [
					{
						chatId: "chat-bio-42",
						chatTitle: "Enzyme Kinetics",
						courseTag: "Biochemistry",
						addedAt: "2026-04-01T10:00:00.000Z",
					},
				],
			}),
		];

		// Mirror exact LearnHarness PluginSurface layer + popup host structure
		dom.document.body.innerHTML = `
			<div data-interaction-layer="surface-fc">
				<div data-plugin-session-surface-frame="">
					<div class="fc-root fc-review-surface">
						<div class="fc-review-stage">
							<h2 class="fc-review-title">Biochemistry — Catalysis</h2>
							<div class="fc-review-card">
								<div class="fc-markdown"><p>What speeds up biochemical reactions?</p></div>
								<div class="fc-answer">
									<div class="fc-markdown"><p>An Enzyme lowers the activation energy barrier.</p></div>
								</div>
							</div>
						</div>
					</div>
				</div>
				<div data-interaction-popup-host="surface-fc"></div>
			</div>
		`;

		const host = createFlashcardsHost({ pathname: "/plugins/flashcards", entries });
		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true });

		try {
			const span = dom.document.querySelector<HTMLElement>(
				`.fc-answer span[${DOM_DECORATED_ATTR}="1"]`,
			);
			assert.ok(span, "Expected decorated Enzyme span inside .fc-answer");
			assert.equal(span.textContent, "Enzyme");

			// 1. Pointer hover (pointerover) opens tooltip after cold delay inside [data-interaction-popup-host="surface-fc"]
			const overEv = new dom.Event("pointerover", { bubbles: true });
			Object.defineProperty(overEv, "pointerType", { value: "mouse" });
			Object.defineProperty(overEv, "buttons", { value: 0 });
			span.dispatchEvent(overEv);
			await flushMicrotasksAndTimers(TOOLTIP_COLD_DELAY_MS + 40);

			const popupHost = dom.document.querySelector('[data-interaction-popup-host="surface-fc"]')!;
			const tooltipEl = popupHost.querySelector(".cg-tooltip");
			assert.ok(tooltipEl, "Tooltip should portal into owning [data-interaction-popup-host]");
			assert.equal(tooltipEl.getAttribute("data-state"), "open");
			assert.equal(tooltipEl.getAttribute("data-slug"), "enzyme");
			assert.match(tooltipEl.textContent ?? "", /Biological catalyst/);
			// Non-chat route (/plugins/flashcards): "Ask about it" must be hidden
			assert.equal(tooltipEl.querySelector('[data-action="ask-side-chat"]'), null);

			// Pointer leave triggers closing flow; click closes immediately & opens Detail Surface
			const outEv = new dom.Event("pointerout", { bubbles: true });
			span.dispatchEvent(outEv);

			// Keyboard focusin re-opens tooltip immediately
			span.dispatchEvent(new dom.Event("focusin", { bubbles: true }));
			assert.equal(popupHost.querySelector(".cg-tooltip")?.getAttribute("data-state"), "open");

			// Click opens Detail Surface cleanly, hides "Ask in side-chat", offers "Open source chat"
			span.dispatchEvent(new dom.Event("click", { bubbles: true }));
			await flushMicrotasksAndTimers();

			// Tooltip closed immediately on click
			assert.equal(dom.document.querySelector(".cg-tooltip"), null);

			const surface = host.getSurface();
			assert.ok(surface, "Detail Surface should open on click");
			assert.match(surface.textContent ?? "", /Biological catalyst/);
			assert.equal(surface.querySelector('[data-action="ask-side-chat"]'), null);
			const openSourceBtn = surface.querySelector<HTMLButtonElement>(
				'[data-action="open-source-session"]',
			);
			assert.ok(openSourceBtn, "Non-chat route should offer Open source chat");

			// Keyboard Space on focused glossary span activates Detail Surface WITHOUT triggering Flashcards root keydown
			let fcRootKeydownCount = 0;
			const fcRoot = dom.document.querySelector(".fc-root")!;
			fcRoot.addEventListener("keydown", () => {
				fcRootKeydownCount++;
			});

			const spaceEv = new dom.Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
			Object.defineProperty(spaceEv, "key", { value: " " });
			span.dispatchEvent(spaceEv);
			await flushMicrotasksAndTimers();

			assert.equal(spaceEv.defaultPrevented, true);
			assert.equal(fcRootKeydownCount, 0, "Space on glossary span must not propagate to Flashcards review shortcuts");
			assert.ok(host.getSurface(), "Detail Surface should open on keyboard activation");

			// Space pressed outside glossary span still reaches Flashcards root normally
			const stage = dom.document.querySelector(".fc-review-stage")!;
			const stageSpaceEv = new dom.Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
			Object.defineProperty(stageSpaceEv, "key", { value: " " });
			stage.dispatchEvent(stageSpaceEv);
			assert.equal(fcRootKeydownCount, 1);
		} finally {
			dispose();
		}
	});
});

test("Flashcards decorator skips code, pre, katex, a, button, inputs, svg, and pre-marked glossary spans inside .fc-answer", async () => {
	await withDom(async (dom) => {
		const entries = [
			makeEntry({
				slug: "osmosis",
				term: "Osmosis",
				quickSummary: "Net movement of solvent across a semipermeable membrane.",
			}),
		];

		dom.document.body.innerHTML = `
			<div class="fc-root">
				<div class="fc-answer">
					<p>
						Skip <code>Osmosis</code>,
						<span class="katex"><span class="katex-html">Osmosis</span></span>,
						<span data-katex="1">Osmosis</span>,
						<a href="#ref">Osmosis</a>,
						<button type="button">Osmosis</button>,
						<svg><text>Osmosis</text></svg>,
						<span data-glossary-slug="osmosis">Osmosis</span>,
						<span data-lh-glossary-term="1">Osmosis</span>,
						but decorate prose Osmosis here.
					</p>
					<pre>Osmosis in code block</pre>
				</div>
			</div>
		`;

		const host = createFlashcardsHost({ entries });
		const dispose = await activateFrontend(host.ctx);

		try {
			const answer = dom.document.querySelector(".fc-answer")!;
			const decorated = Array.from(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`));
			assert.equal(decorated.length, 1, "Only the single prose occurrence should be decorated");
			assert.equal(decorated[0]!.textContent, "Osmosis");
			assert.equal(answer.querySelectorAll(`code [${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(answer.querySelectorAll(`pre [${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(answer.querySelectorAll(`.katex [${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(answer.querySelectorAll(`[data-katex] [${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(answer.querySelectorAll(`a [${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(answer.querySelectorAll(`button [${DOM_DECORATED_ATTR}]`).length, 0);
			assert.equal(answer.querySelectorAll(`svg [${DOM_DECORATED_ATTR}]`).length, 0);
		} finally {
			dispose();
		}
	});
});

test("Idempotency, live index refresh re-decoration, unwrapElement, and clean dispose()", async () => {
	await withDom(async (dom) => {
		const ribosome = makeEntry({
			slug: "ribosome",
			term: "Ribosome",
			quickSummary: "Molecular machine synthesizing proteins from mRNA.",
		});
		const lysosome = makeEntry({
			slug: "lysosome",
			term: "Lysosome",
			quickSummary: "Acidic organelle containing hydrolytic enzymes.",
		});

		dom.document.body.innerHTML = `
			<div class="fc-root">
				<div class="fc-answer">
					<p>The Ribosome translates mRNA while the Lysosome degrades macromolecules.</p>
				</div>
			</div>
		`;

		// Direct decorator unit check for repeated sweep idempotency
		let currentEntries: GlossaryIndexItem[] = [toIndexItem(ribosome)];
		let currentMatcher = createGlossaryMatcher(currentEntries);
		const events: string[] = [];

		const decorator = new FlashcardsGlossaryDecorator({
			getMatcher: () => currentMatcher,
			onEnter: (ev) => events.push(`enter:${ev.key}`),
			onLeave: (ev) => events.push(`leave:${ev.key}`),
			onActivate: (ev) => events.push(`activate:${ev.key}`),
			rootDocument: dom.document,
		});
		decorator.updateIndex(currentEntries);

		const answer = dom.document.querySelector<HTMLElement>(".fc-answer")!;
		const originalText = answer.textContent;

		// Repeated sweeps must never double-wrap or alter textContent
		decorator.sweep();
		decorator.sweep();
		decorator.sweep();
		await flushMicrotasksAndTimers();

		assert.equal(answer.textContent, originalText);
		assert.equal(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`).length, 1);
		assert.equal(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}] span[${DOM_DECORATED_ATTR}]`).length, 0);

		// Index update: add Lysosome, mute Ribosome -> cleanly re-decorates!
		currentEntries = [toIndexItem({ ...ribosome, muted: true }), toIndexItem(lysosome)];
		currentMatcher = createGlossaryMatcher(currentEntries);
		decorator.updateIndex(currentEntries);

		assert.equal(answer.textContent, originalText);
		const updatedSpans = Array.from(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`));
		assert.deepEqual(
			updatedSpans.map((s) => s.getAttribute("data-decorator-key")),
			["lysosome"],
		);

		// Dispose unwraps cleanly and disconnects MutationObserver + listeners
		decorator.dispose();
		assert.equal(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`).length, 0);
		assert.equal(answer.textContent, originalText);

		// Mutations after dispose must NOT re-decorate
		const extraP = dom.document.createElement("p");
		extraP.textContent = "Another Lysosome mention.";
		answer.appendChild(extraP);
		await flushMicrotasksAndTimers();
		assert.equal(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`).length, 0);

		// Also verify full activate() + GLOSSARY_UPDATED_TOPIC live refresh
		const host = createFlashcardsHost({ entries: [ribosome] });
		const disposeFrontend = await activateFrontend(host.ctx);
		try {
			assert.deepEqual(
				Array.from(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`)).map((s) =>
					s.getAttribute("data-decorator-key"),
				),
				["ribosome"],
			);
			host.upsertEntry(lysosome);
			host.emitUpdated();
			await flushMicrotasksAndTimers();
			assert.deepEqual(
				Array.from(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`)).map((s) =>
					s.getAttribute("data-decorator-key"),
				),
				["ribosome", "lysosome", "lysosome"],
			);
		} finally {
			disposeFrontend();
		}

		// After frontend dispose, all wrappers removed cleanly
		assert.equal(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`).length, 0);
		assert.equal(unwrapElement(answer), 0);
	});
});

test("Generic language-agnostic course-tag inference disambiguates polysemous terms from .fc-review-title and .fc-library active deck", async () => {
	await withDom(async (dom) => {
		const nucleusBio = makeEntry({
			slug: "nucleus-cell",
			term: "Nucleus",
			senseLabel: "Cell organelle",
			quickSummary: "Membrane-bound organelle housing eukaryotic genomic DNA.",
			detailsByCourse: [
				{ courseTag: "Cell Biology", markdown: "Enclosed by double membrane.", updatedAt: "2026-04-01T10:00:00.000Z" },
				{ courseTag: "General", markdown: "Ignored generic tag.", updatedAt: "2026-04-01T10:00:00.000Z" },
			],
			updatedAt: "2026-04-01T10:00:00.000Z",
		});
		const nucleusPhys = makeEntry({
			slug: "nucleus-phys",
			term: "Nucleus",
			senseLabel: "Atomic core",
			quickSummary: "Dense central core of an atom composed of protons and neutrons.",
			detailsByCourse: [
				{ courseTag: "Nuclear Physics", markdown: "Held together by strong nuclear force.", updatedAt: "2026-04-02T10:00:00.000Z" },
				{ courseTag: "Knowledge Graph", markdown: "Ignored generic tag.", updatedAt: "2026-04-02T10:00:00.000Z" },
			],
			updatedAt: "2026-04-02T10:00:00.000Z",
		});
		const vectorMath = makeEntry({
			slug: "vector-algebra",
			term: "Vector",
			senseLabel: "Euclidean arrow",
			quickSummary: "Quantity having both magnitude and direction in a vector space.",
			detailsByCourse: [
				{ courseTag: "Linear Algebra", markdown: "Element of a vector space.", updatedAt: "2026-04-01T10:00:00.000Z" },
			],
			updatedAt: "2026-04-01T10:00:00.000Z",
		});
		const vectorBio = makeEntry({
			slug: "vector-genetics",
			term: "Vector",
			senseLabel: "Gene carrier",
			quickSummary: "DNA molecule used as a vehicle to transfer foreign genetic material.",
			detailsByCourse: [
				{ courseTag: "Molecular Genetics", markdown: "Plasmids and viral vectors.", updatedAt: "2026-04-02T10:00:00.000Z" },
			],
			updatedAt: "2026-04-02T10:00:00.000Z",
		});

		// 1. Verify generic tags are excluded and prefix overlap avoids false matches
		const known = collectKnownCourseTags([
			toIndexItem(nucleusBio),
			toIndexItem(nucleusPhys),
			toIndexItem(makeEntry({
				slug: "staining",
				term: "Staining",
				detailsByCourse: [{ courseTag: "Microbiology", markdown: "Gram stain", updatedAt: "2026-04-01T10:00:00.000Z" }],
			})),
			toIndexItem(makeEntry({
				slug: "glycolysis",
				term: "Glycolysis",
				detailsByCourse: [{ courseTag: "Biochemistry", markdown: "Glucose breakdown", updatedAt: "2026-04-01T10:00:00.000Z" }],
			})),
		]);
		assert.equal(known.some((t) => t.folded === "general" || t.folded === "knowledge graph"), false);
		assert.deepEqual(matchCourseTagsFromTexts(["Biochemical Pathways Review"], known), ["Biochemistry"]);
		assert.deepEqual(matchCourseTagsFromTexts(["Microscope Calibration"], known), []);

		// 2. Review title disambiguates Nucleus -> Cell Biology (despite Nuclear Physics having newer updatedAt!)
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div class="fc-tree-row-content" aria-selected="true">
						<button class="fc-tree-label" type="button">Linear Algebra Fundamentals</button>
					</div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<div class="fc-review-stage">
					<h2 class="fc-review-title">Cell Biology — Eukaryotic Organelles</h2>
					<div class="fc-review-card">
						<div class="fc-markdown"><p>Where is chromosomal DNA stored?</p></div>
						<div class="fc-answer">
							<div class="fc-markdown"><p>Inside the Nucleus.</p></div>
						</div>
					</div>
				</div>
			</div>
		`;

		const host = createFlashcardsHost({
			pathname: "/plugins/flashcards",
			entries: [nucleusBio, nucleusPhys, vectorMath, vectorBio],
		});
		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true });

		try {
			const span = dom.document.querySelector<HTMLElement>(
				`.fc-review-surface .fc-answer span[${DOM_DECORATED_ATTR}="1"]`,
			);
			assert.ok(span);
			assert.equal(span.getAttribute("data-decorator-key"), "nucleus-cell");
			assert.deepEqual(JSON.parse(span.getAttribute(COURSE_TAGS_ATTR) ?? "[]"), ["Cell Biology"]);

			// Hovering ranks Cell Biology sense first AND exposes Nuclear Physics in sense switcher
			span.dispatchEvent(new dom.Event("focusin", { bubbles: true }));
			const tip = dom.document.querySelector(".cg-tooltip");
			assert.ok(tip);
			assert.equal(tip.getAttribute("data-slug"), "nucleus-cell");
			const pills = Array.from(tip.querySelectorAll(".cg-sense-pill")).map((p) =>
				p.getAttribute("data-slug"),
			);
			assert.deepEqual(pills, ["nucleus-cell", "nucleus-phys"]);

			// Switch card title to Nuclear Physics -> re-decorates and ranks nucleus-phys first!
			const titleEl = dom.document.querySelector(".fc-review-title")!;
			titleEl.textContent = "Nuclear Physics — Binding Energy";
			await flushMicrotasksAndTimers();

			const updatedSpan = dom.document.querySelector<HTMLElement>(
				`.fc-review-surface .fc-answer span[${DOM_DECORATED_ATTR}="1"]`,
			);
			assert.ok(updatedSpan);
			assert.equal(updatedSpan.getAttribute("data-decorator-key"), "nucleus-phys");

			// 3. Fallback to active deck in .fc-library when card heading has no matching courseTag
			titleEl.textContent = "Card 14";
			const answerMd = dom.document.querySelector(".fc-review-surface .fc-answer .fc-markdown")!;
			answerMd.innerHTML = "<p>A Vector can be scaled by any scalar.</p>";
			await flushMicrotasksAndTimers();

			const vecSpan = dom.document.querySelector<HTMLElement>(
				`.fc-review-surface .fc-answer span[${DOM_DECORATED_ATTR}="1"]`,
			);
			assert.ok(vecSpan);
			// Linear Algebra wins over newer Molecular Genetics thanks to .fc-library active deck label!
			assert.equal(vecSpan.getAttribute("data-decorator-key"), "vector-algebra");
			assert.deepEqual(JSON.parse(vecSpan.getAttribute(COURSE_TAGS_ATTR) ?? "[]"), ["Linear Algebra"]);
		} finally {
			dispose();
		}
	});
});

test("Flashcards course-tag inference: 4-char abbreviation matching, activated deck row tracking, and unambiguous single-course library fallback", async () => {
	await withDom(async (dom) => {
		const barrierComm = makeEntry({
			slug: "barrier-comm",
			term: "Barrier",
			senseLabel: "Clinical communication",
			quickSummary: "Obstacle hindering patient-clinician understanding.",
			detailsByCourse: [
				{
					courseTag: "Medical Communication",
					markdown: "Language, cultural, or emotional barriers in interviews.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
			updatedAt: "2026-04-01T10:00:00.000Z",
		});
		const barrierPhys = makeEntry({
			slug: "barrier-phys",
			term: "Barrier",
			senseLabel: "Fluid dynamics",
			quickSummary: "Physical boundary impeding laminar flow.",
			detailsByCourse: [
				{
					courseTag: "Fluid Physics",
					markdown: "Boundary layers form along solid barriers.",
					updatedAt: "2026-04-05T10:00:00.000Z",
				},
			],
			updatedAt: "2026-04-05T10:00:00.000Z",
		});
		const singleTokenComm = makeEntry({
			slug: "channel-comm",
			term: "Channel",
			detailsByCourse: [
				{
					courseTag: "Communication",
					markdown: "Medium carrying a signal.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
		});
		const unicodeTagEntry = makeEntry({
			slug: "naive-comm",
			term: "Signal",
			detailsByCourse: [
				{
					courseTag: "Na\u00efve Communication",
					markdown: "Baseline signal model.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
		});
		const selfPrefixTagEntry = makeEntry({
			slug: "cell-cellular",
			term: "Membrane",
			detailsByCourse: [
				{
					courseTag: "Cell Cellular",
					markdown: "Synthetic double-token prefix guard fixture.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
		});

		const known = collectKnownCourseTags([
			toIndexItem(barrierComm),
			toIndexItem(barrierPhys),
			toIndexItem(singleTokenComm),
			toIndexItem(unicodeTagEntry),
			toIndexItem(selfPrefixTagEntry),
		]);

		// 1. Safe 4-char abbreviation matching for multi-token tags without false positives
		assert.deepEqual(
			matchCourseTagsFromTexts(["Medical Comm - Block 2"], known),
			["Medical Communication"],
			"multi-token tag should match when 1 token matches strictly and another matches via 4-char abbreviation prefix",
		);
		assert.deepEqual(
			matchCourseTagsFromTexts(["Naive Comm - Block 1"], known),
			["Na\u00efve Communication"],
			"abbreviation prefix match should stay language-agnostic across Unicode folding",
		);
		assert.deepEqual(
			matchCourseTagsFromTexts(["Comm - Block 2"], known),
			[],
			"isolated 4-char word without another strict token match must NOT match multi-token or single-token tags",
		);
		assert.deepEqual(
			matchCourseTagsFromTexts(["Comm"], known),
			[],
			"single-token tag Communication must NOT match 4-char abbreviation Comm",
		);
		assert.deepEqual(
			matchCourseTagsFromTexts(["Medi Comm"], known),
			[],
			"two 4-char abbreviations with zero strict matches must NOT match",
		);
		assert.deepEqual(
			matchCourseTagsFromTexts(["Cell Notes"], known),
			[],
			"single heading token must NOT double-count as both strict match and abbreviation prefix",
		);

		// 2. Clicking a deck row's Review button in .fc-library tracks deck context for .fc-review-surface
		//    even when no row is aria-selected / checked (and even when another row IS aria-selected!).
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div class="fc-tree-row" data-deck="comm">
						<span class="fc-tree-label">Medical Comm - Block 2</span>
						<button type="button" class="fc-review-btn">Review</button>
					</div>
					<div class="fc-tree-row" data-deck="phys" aria-selected="true">
						<span class="fc-tree-label">Fluid Physics - Unit 1</span>
						<button type="button" class="fc-review-btn">Review</button>
					</div>
				</div>
			</div>
		`;

		const commBtn = dom.document.querySelector<HTMLButtonElement>('[data-deck="comm"] .fc-review-btn')!;

		const host = createFlashcardsHost({
			pathname: "/plugins/flashcards",
			entries: [barrierComm, barrierPhys],
		});
		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true });

		try {
			// User clicks Review on "Medical Comm - Block 2"
			commBtn.dispatchEvent(new dom.Event("click", { bubbles: true }));

			// Flashcards mounts review overlay with a proposition-only title (no course name)
			const overlay = dom.document.createElement("div");
			overlay.className = "fc-root fc-review-surface";
			overlay.innerHTML = `
				<div class="fc-review-stage">
					<h2 class="fc-review-title">[T01-03] Cultural competence 4 elements</h2>
					<div class="fc-review-card">
						<div class="fc-markdown"><p>Name one obstacle in interviews.</p></div>
						<div class="fc-answer">
							<div class="fc-markdown"><p>Overcoming a Barrier improves rapport.</p></div>
						</div>
					</div>
				</div>
			`;
			dom.document.body.appendChild(overlay);
			await flushMicrotasksAndTimers();

			const span = overlay.querySelector<HTMLElement>(`.fc-answer span[${DOM_DECORATED_ATTR}="1"]`);
			assert.ok(span, "Expected decorated Barrier span inside review .fc-answer");
			assert.equal(
				span.getAttribute("data-decorator-key"),
				"barrier-comm",
				"Activated deck Medical Comm - Block 2 must beat aria-selected Fluid Physics and newer updatedAt",
			);
			assert.deepEqual(
				JSON.parse(span.getAttribute(COURSE_TAGS_ATTR) ?? "[]"),
				["Medical Communication"],
			);

			// Keyboard Enter on Fluid Physics row Review button switches activated deck context
			const physBtn = dom.document.querySelector<HTMLButtonElement>('[data-deck="phys"] .fc-review-btn')!;
			const enterEv = new dom.Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(enterEv, "key", { value: "Enter" });
			physBtn.dispatchEvent(enterEv);
			await flushMicrotasksAndTimers();

			const switchedSpan = overlay.querySelector<HTMLElement>(`.fc-answer span[${DOM_DECORATED_ATTR}="1"]`);
			assert.ok(switchedSpan);
			assert.equal(switchedSpan.getAttribute("data-decorator-key"), "barrier-phys");
			assert.deepEqual(
				JSON.parse(switchedSpan.getAttribute(COURSE_TAGS_ATTR) ?? "[]"),
				["Fluid Physics"],
			);

			// Tier 1 local .fc-review-title still takes priority over lastActivatedDeckLabel
			const titleEl = overlay.querySelector(".fc-review-title")!;
			titleEl.textContent = "Medical Communication — Active Listening";
			await flushMicrotasksAndTimers();

			const localOverrideSpan = overlay.querySelector<HTMLElement>(
				`.fc-answer span[${DOM_DECORATED_ATTR}="1"]`,
			);
			assert.ok(localOverrideSpan);
			assert.equal(localOverrideSpan.getAttribute("data-decorator-key"), "barrier-comm");
		} finally {
			dispose();
		}

		// 3. Tier 2.5: Unambiguous single-course .fc-library fallback vs mixed-course library returning []
		const twoCourseKnown = collectKnownCourseTags([toIndexItem(barrierComm), toIndexItem(barrierPhys)]);

		// 3a. Single-course library (all visible decks resolve to Medical Communication, none selected/clicked)
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div class="fc-tree-row"><span class="fc-tree-label">Medical Comm - Block 1</span></div>
					<div class="fc-tree-row"><span class="fc-tree-label">Medical Comm - Block 2</span></div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<h2 class="fc-review-title">[T01-03] Cultural competence 4 elements</h2>
				<div class="fc-answer"><p>Barrier</p></div>
			</div>
		`;
		const singleAnswer = dom.document.querySelector<HTMLElement>(".fc-review-surface .fc-answer")!;
		assert.deepEqual(
			inferCourseTagsForAnswer(singleAnswer, twoCourseKnown),
			["Medical Communication"],
			"Single-course library fallback should return the sole unambiguous courseTag",
		);

		// 3b. Mixed-course library (2 distinct courseTags across decks) -> must return [] (never guess!)
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div class="fc-tree-row"><span class="fc-tree-label">Medical Comm - Block 1</span></div>
					<div class="fc-tree-row"><span class="fc-tree-label">Fluid Physics - Unit 1</span></div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<h2 class="fc-review-title">[T01-03] Cultural competence 4 elements</h2>
				<div class="fc-answer"><p>Barrier</p></div>
			</div>
		`;
		const mixedAnswer = dom.document.querySelector<HTMLElement>(".fc-review-surface .fc-answer")!;
		assert.deepEqual(
			inferCourseTagsForAnswer(mixedAnswer, twoCourseKnown),
			[],
			"Mixed-course library must return [] rather than guessing a courseTag",
		);

		// 3c. Library with an unmatched deck alongside a matched deck -> must return [] (not all decks resolve to one course)
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div class="fc-tree-row"><span class="fc-tree-label">Medical Comm - Block 1</span></div>
					<div class="fc-tree-row"><span class="fc-tree-label">World History - Chapter 4</span></div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<h2 class="fc-review-title">[T01-03] Cultural competence 4 elements</h2>
				<div class="fc-answer"><p>Barrier</p></div>
			</div>
		`;
		const partialAnswer = dom.document.querySelector<HTMLElement>(".fc-review-surface .fc-answer")!;
		assert.deepEqual(
			inferCourseTagsForAnswer(partialAnswer, twoCourseKnown),
			[],
			"Library with unmatched unrelated decks must return []",
		);
	});
});

test("Flashcards real-DOM edge cases: strict vs abbrev ranking, abbrev token dedup, expanded deck + Archive Tier 2.5, scope-action reset, and child cue deck lookup", async () => {
	await withDom(async (dom) => {
		const medicalComm = makeEntry({
			slug: "barrier-comm",
			term: "Barrier",
			senseLabel: "Clinical communication",
			quickSummary: "Obstacle hindering patient-clinician understanding.",
			detailsByCourse: [
				{
					courseTag: "Medical Communication",
					markdown: "Communication barriers in interviews.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
			updatedAt: "2026-04-01T10:00:00.000Z",
		});
		const fluidPhys = makeEntry({
			slug: "barrier-phys",
			term: "Barrier",
			senseLabel: "Fluid dynamics",
			quickSummary: "Physical boundary impeding laminar flow.",
			detailsByCourse: [
				{
					courseTag: "Fluid Physics",
					markdown: "Boundary layers form along solid barriers.",
					updatedAt: "2026-04-05T10:00:00.000Z",
				},
			],
			updatedAt: "2026-04-05T10:00:00.000Z",
		});
		const medicalSkills = makeEntry({
			slug: "skills-entry",
			term: "Intake",
			detailsByCourse: [
				{
					courseTag: "Medical Skills",
					markdown: "Clinical intake skills.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
		});
		const medicalCommonComm = makeEntry({
			slug: "common-comm-entry",
			term: "Intake",
			detailsByCourse: [
				{
					courseTag: "Medical Common Communication",
					markdown: "Synthetic double-prefix tag fixture.",
					updatedAt: "2026-04-01T10:00:00.000Z",
				},
			],
		});

		// 1. Strict-only multi-token match ranks strictly ahead of abbreviation-assisted match (kills M4),
		//    and a single 4-char heading token ("comm") cannot satisfy two unmatched tag tokens.
		const rankingTags = collectKnownCourseTags([
			toIndexItem(medicalComm),
			toIndexItem(medicalSkills),
			toIndexItem(medicalCommonComm),
		]);
		const ranked = matchCourseTagsFromTexts(["Medical Comm Skills"], rankingTags);
		assert.equal(
			ranked[0],
			"Medical Skills",
			"Strict 2-token match (Medical Skills) must rank strictly ahead of abbreviation-assisted matches",
		);
		assert.ok(ranked.includes("Medical Communication"));
		assert.ok(ranked.includes("Medical Common Communication"));

		// 2. Real PluginTree DOM Tier 2.5: expanded single-course deck (with visible prop + cue labels)
		//    AND Archive row still resolves the sole deck courseTag.
		const twoCourseKnown = collectKnownCourseTags([toIndexItem(medicalComm), toIndexItem(fluidPhys)]);
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div data-plugin-tree-row="deck:d1" data-plugin-tree-depth="0">
						<div class="fc-tree-row-content" data-fc-occurrence="deck:d1">
							<span class="fc-tree-label">Medical Comm - Block 2</span>
						</div>
					</div>
					<div data-plugin-tree-row="deck:d1:p:p1" data-plugin-tree-depth="1">
						<div class="fc-tree-row-content" data-fc-occurrence="deck:d1:p:p1">
							<span class="fc-tree-label">[T01-03] Cultural competence 4 elements</span>
						</div>
					</div>
					<div data-plugin-tree-row="deck:d1:p:p1:cue:c1" data-plugin-tree-depth="2">
						<div class="fc-tree-row-content" data-fc-occurrence="deck:d1:p:p1:cue:c1">
							<span class="fc-tree-label">What are the four elements?</span>
						</div>
					</div>
					<div data-plugin-tree-row="archive" data-plugin-tree-depth="0">
						<div class="fc-tree-row-content" data-fc-occurrence="archive">
							<span class="fc-tree-label">Archive</span>
						</div>
					</div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<h2 class="fc-review-title">[T01-03] Cultural competence 4 elements</h2>
				<div class="fc-answer"><p>Barrier</p></div>
			</div>
		`;
		const expandedAnswer = dom.document.querySelector<HTMLElement>(".fc-review-surface .fc-answer")!;
		assert.deepEqual(
			inferCourseTagsForAnswer(expandedAnswer, twoCourseKnown),
			["Medical Communication"],
			"Expanded single-course deck with child prop/cue rows and Archive row must still resolve sole courseTag",
		);

		// 3. Scope actions ("Review all" / "Review selected") clear stale lastActivatedDeckLabel;
		//    clicking a child cue row resolves owning deck label; clicking Archive clears stale deck label.
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-scope-actions">
					<button type="button" class="fc-review-all-btn">Review all</button>
					<button type="button" class="fc-review-selected-btn">Review selected</button>
				</div>
				<div class="fc-tree">
					<div data-plugin-tree-row="deck:d1" data-plugin-tree-depth="0">
						<div class="fc-tree-row-content" data-fc-occurrence="deck:d1">
							<input type="checkbox" class="fc-deck-check" />
							<span class="fc-tree-label">Medical Comm - Block 2</span>
							<button type="button" class="fc-deck-review-btn">Review</button>
						</div>
					</div>
					<div data-plugin-tree-row="deck:d1:p:p1:cue:c1" data-plugin-tree-depth="2">
						<div class="fc-tree-row-content" data-fc-occurrence="deck:d1:p:p1:cue:c1">
							<span class="fc-tree-label">What hinders clinical rapport?</span>
							<button type="button" class="fc-cue-preview-btn">Preview</button>
						</div>
					</div>
					<div data-plugin-tree-row="deck:d2" data-plugin-tree-depth="0">
						<div class="fc-tree-row-content" data-fc-occurrence="deck:d2">
							<input type="checkbox" class="fc-deck-check" />
							<span class="fc-tree-label">Fluid Physics - Unit 1</span>
							<button type="button" class="fc-deck-review-btn">Review</button>
						</div>
					</div>
					<div data-plugin-tree-row="archive" data-plugin-tree-depth="0">
						<div class="fc-tree-row-content" data-fc-occurrence="archive">
							<span class="fc-tree-label">Archive</span>
							<button type="button" class="fc-archive-btn">Open</button>
						</div>
					</div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<h2 class="fc-review-title">[T01-03] General card</h2>
				<div class="fc-answer"><p>Overcoming a Barrier.</p></div>
			</div>
		`;

		const host = createFlashcardsHost({
			pathname: "/plugins/flashcards",
			entries: [medicalComm, fluidPhys],
		});
		const dispose = await activateFrontend(host.ctx, { isFinePointer: () => true });

		try {
			const reviewAnswer = dom.document.querySelector<HTMLElement>(".fc-review-surface .fc-answer")!;

			// 3a. Click child cue row Preview -> resolves owning deck d1 ("Medical Comm - Block 2"), NOT cue question text!
			const cuePreviewBtn = dom.document.querySelector<HTMLButtonElement>(".fc-cue-preview-btn")!;
			cuePreviewBtn.dispatchEvent(new dom.Event("click", { bubbles: true }));
			await flushMicrotasksAndTimers();

			let span = reviewAnswer.querySelector<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`)!;
			assert.equal(
				span.getAttribute("data-decorator-key"),
				"barrier-comm",
				"Activating child cue row must resolve owning deck label Medical Comm - Block 2",
			);
			assert.deepEqual(JSON.parse(span.getAttribute(COURSE_TAGS_ATTR) ?? "[]"), ["Medical Communication"]);

			// 3b. Click "Review all" in .fc-scope-actions -> clears stale Medical Communication deck label!
			//     With mixed-course library (d1 + d2) and no checked rows, inferred courseTags becomes [] (falls back to newer barrier-phys).
			const reviewAllBtn = dom.document.querySelector<HTMLButtonElement>(".fc-review-all-btn")!;
			reviewAllBtn.dispatchEvent(new dom.Event("click", { bubbles: true }));
			await flushMicrotasksAndTimers();

			span = reviewAnswer.querySelector<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`)!;
			assert.equal(
				span.getAttribute(COURSE_TAGS_ATTR),
				null,
				"Review all must clear stale lastActivatedDeckLabel and not leak previous deck tag in mixed library",
			);

			// 3c. Activate d1 again, then check d2 checkbox + click "Review selected" -> Tier 2 checked box wins!
			const d1ReviewBtn = dom.document.querySelector<HTMLButtonElement>(
				'[data-plugin-tree-row="deck:d1"] .fc-deck-review-btn',
			)!;
			d1ReviewBtn.dispatchEvent(new dom.Event("click", { bubbles: true }));
			await flushMicrotasksAndTimers();
			span = reviewAnswer.querySelector<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`)!;
			assert.equal(span.getAttribute("data-decorator-key"), "barrier-comm");

			const d2Check = dom.document.querySelector<HTMLInputElement>(
				'[data-plugin-tree-row="deck:d2"] input[type="checkbox"]',
			)!;
			d2Check.checked = true;
			const reviewSelectedBtn = dom.document.querySelector<HTMLButtonElement>(".fc-review-selected-btn")!;
			reviewSelectedBtn.dispatchEvent(new dom.Event("click", { bubbles: true }));
			await flushMicrotasksAndTimers();

			span = reviewAnswer.querySelector<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`)!;
			assert.equal(
				span.getAttribute("data-decorator-key"),
				"barrier-phys",
				"Review selected must clear stale d1 activation so checked d2 checkbox resolves Fluid Physics",
			);
			assert.deepEqual(JSON.parse(span.getAttribute(COURSE_TAGS_ATTR) ?? "[]"), ["Fluid Physics"]);

			// 3d. Uncheck d2, activate d1, then click Archive row -> clears stale deck label
			d2Check.checked = false;
			d1ReviewBtn.dispatchEvent(new dom.Event("click", { bubbles: true }));
			await flushMicrotasksAndTimers();
			span = reviewAnswer.querySelector<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`)!;
			assert.equal(span.getAttribute("data-decorator-key"), "barrier-comm");

			const archiveBtn = dom.document.querySelector<HTMLButtonElement>(".fc-archive-btn")!;
			archiveBtn.dispatchEvent(new dom.Event("click", { bubbles: true }));
			await flushMicrotasksAndTimers();
			span = reviewAnswer.querySelector<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`)!;
			assert.equal(
				span.getAttribute(COURSE_TAGS_ATTR),
				null,
				"Clicking Archive row must clear stale lastActivatedDeckLabel",
			);
		} finally {
			dispose();
		}
	});
});

test("Trap 1: Cross-inline-element matching wraps linked spans across transparent inline tags without splitting semantics", async () => {
	await withDom(async (dom) => {
		const entries = [
			makeEntry({
				slug: "reflective-listening",
				term: "Reflective listening",
				quickSummary: "Mirroring back a speaker's meaning to verify understanding.",
			}),
			makeEntry({
				slug: "listening",
				term: "Listening",
				quickSummary: "General auditory attention.",
			}),
			makeEntry({
				slug: "resist-righting-reflex",
				term: "Resist the righting reflex",
				quickSummary: "Avoid prematurely fixing a patient's problem during counseling.",
			}),
			makeEntry({
				slug: "sbar-protocol",
				term: "SBAR protocol",
				quickSummary: "Structured clinical handoff framework: Situation, Background, Assessment, Recommendation.",
			}),
			makeEntry({
				slug: "understand",
				term: "Understand",
				quickSummary: "Explore patient motivations empathetically.",
			}),
		];

		dom.document.body.innerHTML = `
			<div class="fc-root fc-review-surface">
				<div class="fc-answer">
					<ul>
						<li id="li-rl"><strong>R</strong>eflective listening</li>
						<li id="li-rr"><strong>R</strong>esist the righting reflex</li>
						<li id="li-sbar"><strong>SBAR</strong> <em>protocol</em></li>
						<li id="li-nested"><strong><em>U</em></strong>nderstand</li>
						<li id="li-partial"><strong>Note: R</strong>esist the righting reflex</li>
						<li id="li-shared"><strong>R</strong>eflective listening uses SBAR <em>protocol</em></li>
						<li id="li-single">Plain Listening in one node.</li>
					</ul>
				</div>
			</div>
		`;

		const indexItems = entries.map(toIndexItem);
		const matcher = createGlossaryMatcher(indexItems);
		const decorator = new FlashcardsGlossaryDecorator({
			getMatcher: () => matcher,
			onEnter: () => undefined,
			onLeave: () => undefined,
			onActivate: () => undefined,
			rootDocument: dom.document,
		});
		decorator.updateIndex(indexItems);

		try {
			// 1. <strong>R</strong>eflective listening beats shorter "Listening"
			const rlSpans = Array.from(
				dom.document.querySelectorAll<HTMLElement>(`#li-rl span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(rlSpans.length, 2, "Expected 2 linked segments across <strong> boundary");
			assert.deepEqual(
				rlSpans.map((s) => s.textContent),
				["R", "eflective listening"],
			);
			const rlGroup = rlSpans[0]!.getAttribute("data-cg-match-group");
			assert.ok(rlGroup && /^\d+$/.test(rlGroup), "Expected numeric data-cg-match-group");
			for (const s of rlSpans) {
				assert.equal(s.getAttribute("data-decorator-key"), "reflective-listening");
				assert.equal(s.getAttribute(GLOSSARY_SLUG_ATTR), "reflective-listening");
				assert.equal(s.getAttribute("data-cg-match-group"), rlGroup);
				assert.equal(s.getAttribute("data-cg-matched-text"), "Reflective listening");
				assert.equal(s.className, INLINE_DECORATOR_CLASS);
				assert.equal(s.getAttribute("data-plugin-decorator"), GLOSSARY_DECORATOR_QUALIFIED_ID);
			}

			// 2. <strong>R</strong>esist the righting reflex
			const rrSpans = Array.from(
				dom.document.querySelectorAll<HTMLElement>(`#li-rr span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(rrSpans.length, 2);
			assert.deepEqual(
				rrSpans.map((s) => s.textContent),
				["R", "esist the righting reflex"],
			);
			assert.equal(rrSpans[0]!.getAttribute("data-decorator-key"), "resist-righting-reflex");
			assert.equal(rrSpans[0]!.getAttribute("data-cg-match-group"), rrSpans[1]!.getAttribute("data-cg-match-group"));

			// 3. <strong>SBAR</strong> <em>protocol</em> wraps interior whitespace too (3 segments)
			const sbarSpans = Array.from(
				dom.document.querySelectorAll<HTMLElement>(`#li-sbar span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(sbarSpans.length, 3, "Interior whitespace slice must also be wrapped to prevent gaps/flicker");
			assert.deepEqual(
				sbarSpans.map((s) => s.textContent),
				["SBAR", " ", "protocol"],
			);
			const sbarGroup = sbarSpans[0]!.getAttribute("data-cg-match-group");
			assert.ok(sbarGroup && /^\d+$/.test(sbarGroup));
			for (const s of sbarSpans) {
				assert.equal(s.getAttribute("data-decorator-key"), "sbar-protocol");
				assert.equal(s.getAttribute("data-cg-match-group"), sbarGroup);
				assert.equal(s.getAttribute("data-cg-matched-text"), "SBAR protocol");
			}

			// 4. Nested <strong><em>U</em></strong>nderstand
			const nestedSpans = Array.from(
				dom.document.querySelectorAll<HTMLElement>(`#li-nested span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(nestedSpans.length, 2);
			assert.deepEqual(
				nestedSpans.map((s) => s.textContent),
				["U", "nderstand"],
			);
			assert.equal(nestedSpans[0]!.getAttribute("data-decorator-key"), "understand");
			assert.equal(
				nestedSpans[0]!.getAttribute("data-cg-match-group"),
				nestedSpans[1]!.getAttribute("data-cg-match-group"),
			);

			// 5. Partial bold prefix: "Note: " stays unwrapped inside <strong>
			const partialLi = dom.document.querySelector<HTMLElement>("#li-partial")!;
			const partialSpans = Array.from(
				partialLi.querySelectorAll<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(partialSpans.length, 2);
			assert.deepEqual(
				partialSpans.map((s) => s.textContent),
				["R", "esist the righting reflex"],
			);
			assert.equal(partialLi.querySelector("strong")!.textContent, "Note: R");
			assert.equal(partialLi.textContent, "Note: Resist the righting reflex");

			// 6. Single text node participating in 2 separate cross-element matches
			const sharedLi = dom.document.querySelector<HTMLElement>("#li-shared")!;
			const sharedSpans = Array.from(
				sharedLi.querySelectorAll<HTMLElement>(`span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(sharedSpans.length, 4);
			assert.deepEqual(
				sharedSpans.map((s) => ({
					text: s.textContent,
					key: s.getAttribute("data-decorator-key"),
				})),
				[
					{ text: "R", key: "reflective-listening" },
					{ text: "eflective listening", key: "reflective-listening" },
					{ text: "SBAR ", key: "sbar-protocol" },
					{ text: "protocol", key: "sbar-protocol" },
				],
			);
			assert.equal(sharedLi.textContent, "Reflective listening uses SBAR protocol");
			assert.notEqual(
				sharedSpans[0]!.getAttribute("data-cg-match-group"),
				sharedSpans[2]!.getAttribute("data-cg-match-group"),
			);

			// 7. Single-node match keeps backward-compatible markup (no group or matched-text attrs)
			const singleSpans = Array.from(
				dom.document.querySelectorAll<HTMLElement>(`#li-single span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(singleSpans.length, 1);
			assert.equal(singleSpans[0]!.textContent, "Listening");
			assert.equal(singleSpans[0]!.getAttribute("data-cg-match-group"), null);
			assert.equal(singleSpans[0]!.getAttribute("data-cg-matched-text"), null);
		} finally {
			decorator.dispose();
		}
	});
});

test("Trap 2: Hard boundaries (code, a, br, li, sup, sub) never allow cross-boundary glossary matches", async () => {
	await withDom(async (dom) => {
		const entries = [
			makeEntry({ slug: "foobar", term: "foobar", quickSummary: "Synthetic code boundary term." }),
			makeEntry({
				slug: "resist-righting-reflex",
				term: "Resist the righting reflex",
				quickSummary: "Counseling principle.",
			}),
			makeEntry({ slug: "sbar-protocol", term: "SBAR protocol", quickSummary: "Handoff framework." }),
			makeEntry({ slug: "word1", term: "word1", quickSummary: "Superscript guard term." }),
			makeEntry({ slug: "h2o", term: "H2O", strictCase: true, quickSummary: "Water molecule." }),
		];

		dom.document.body.innerHTML = `
			<div class="fc-root fc-review-surface">
				<div class="fc-answer">
					<p id="p-code"><code>foo</code>bar</p>
					<p id="p-link"><a href="#">R</a>esist the righting reflex</p>
					<p id="p-br">SBAR<br>protocol</p>
					<ul id="ul-li"><li>SBAR</li><li>protocol</li></ul>
					<p id="p-sup">word<sup>1</sup></p>
					<p id="p-sub">H<sub>2</sub>O</p>
				</div>
			</div>
		`;

		const indexItems = entries.map(toIndexItem);
		const matcher = createGlossaryMatcher(indexItems);
		const decorator = new FlashcardsGlossaryDecorator({
			getMatcher: () => matcher,
			onEnter: () => undefined,
			onLeave: () => undefined,
			onActivate: () => undefined,
			rootDocument: dom.document,
		});
		decorator.updateIndex(indexItems);

		try {
			const answer = dom.document.querySelector(".fc-answer")!;
			assert.equal(
				answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`).length,
				0,
				"Hard boundaries must produce 0 cross-boundary glossary decorations",
			);
		} finally {
			decorator.dispose();
		}
	});
});

test("Trap 3: Bit-for-bit innerHTML preservation on unwrapElement() and repeated updateIndex() re-decoration", async () => {
	await withDom(async (dom) => {
		const rl = makeEntry({ slug: "reflective-listening", term: "Reflective listening" });
		const sbar = makeEntry({ slug: "sbar-protocol", term: "SBAR protocol" });
		const rr = makeEntry({ slug: "resist-righting-reflex", term: "Resist the righting reflex" });

		dom.document.body.innerHTML = `
			<div class="fc-root fc-review-surface">
				<div class="fc-answer">
					<ul>
						<li><strong>R</strong>eflective listening</li>
						<li><strong>SBAR</strong> <em>protocol</em></li>
						<li><strong>Note: R</strong>esist the righting reflex</li>
					</ul>
				</div>
			</div>
		`;

		const answer = dom.document.querySelector<HTMLElement>(".fc-answer")!;
		const originalHTML = answer.innerHTML;

		let currentEntries = [toIndexItem(rl), toIndexItem(sbar), toIndexItem(rr)];
		let currentMatcher = createGlossaryMatcher(currentEntries);
		const decorator = new FlashcardsGlossaryDecorator({
			getMatcher: () => currentMatcher,
			onEnter: () => undefined,
			onLeave: () => undefined,
			onActivate: () => undefined,
			rootDocument: dom.document,
		});
		decorator.updateIndex(currentEntries);

		assert.ok(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`).length >= 7);

		// Repeated updateIndex cycles (mute -> restore -> sweep) must remain lossless
		currentEntries = [toIndexItem({ ...sbar, muted: true }), toIndexItem(rl)];
		currentMatcher = createGlossaryMatcher(currentEntries);
		decorator.updateIndex(currentEntries);

		currentEntries = [toIndexItem(rl), toIndexItem(sbar), toIndexItem(rr)];
		currentMatcher = createGlossaryMatcher(currentEntries);
		decorator.updateIndex(currentEntries);
		decorator.sweep();

		// unwrapElement restores bit-for-bit original HTML
		unwrapElement(answer);
		assert.equal(answer.innerHTML, originalHTML);

		// Re-decorate and dispose() also restores bit-for-bit original HTML
		decorator.updateIndex(currentEntries);
		assert.ok(answer.querySelectorAll(`span[${DOM_DECORATED_ATTR}="1"]`).length >= 7);
		decorator.dispose();
		assert.equal(answer.innerHTML, originalHTML);
	});
});

test("Trap 4: Group hover continuity, focus+hover overlap, touch guard, single tab stop, and 2nd-segment activation", async () => {
	await withDom(async (dom) => {
		const entries = [
			makeEntry({
				slug: "resist-righting-reflex",
				term: "Resist the righting reflex",
				quickSummary: "Avoid prematurely fixing problems.",
			}),
			makeEntry({
				slug: "sbar-protocol",
				term: "SBAR protocol",
				quickSummary: "Structured clinical handoff.",
			}),
		];

		dom.document.body.innerHTML = `
			<div class="fc-root fc-review-surface">
				<div class="fc-answer">
					<ul>
						<li id="li-rr"><strong>R</strong>esist the righting reflex</li>
						<li id="li-ws"><strong> </strong><em>SBAR</em> <span>protocol</span></li>
					</ul>
				</div>
			</div>
		`;

		let clock = 1000;
		const enters: Array<{ key: string; matchedText: string; element: HTMLElement; inputType: string }> = [];
		const leaves: Array<{ key: string; matchedText: string; element: HTMLElement; inputType: string }> = [];
		const activates: Array<{ key: string; matchedText: string; element: HTMLElement; inputType: string }> = [];

		const indexItems = entries.map(toIndexItem);
		const matcher = createGlossaryMatcher(indexItems);
		const decorator = new FlashcardsGlossaryDecorator({
			getMatcher: () => matcher,
			onEnter: (ev) =>
				enters.push({
					key: ev.key,
					matchedText: ev.matchedText,
					element: ev.element,
					inputType: ev.inputType,
				}),
			onLeave: (ev) =>
				leaves.push({
					key: ev.key,
					matchedText: ev.matchedText,
					element: ev.element,
					inputType: ev.inputType,
				}),
			onActivate: (ev) =>
				activates.push({
					key: ev.key,
					matchedText: ev.matchedText,
					element: ev.element,
					inputType: ev.inputType,
				}),
			now: () => clock,
			rootDocument: dom.document,
		});
		decorator.updateIndex(indexItems);

		try {
			const rrSpans = Array.from(
				dom.document.querySelectorAll<HTMLElement>(`#li-rr span[${DOM_DECORATED_ATTR}="1"]`),
			);
			assert.equal(rrSpans.length, 2);
			const [seg1, seg2] = rrSpans as [HTMLElement, HTMLElement];

			// Single tabindex="0" on first non-whitespace segment
			assert.equal(seg1.getAttribute("tabindex"), "0");
			assert.equal(seg2.getAttribute("tabindex"), null);

			const wsTabbables = Array.from(
				dom.document.querySelectorAll<HTMLElement>('#li-ws [tabindex="0"]'),
			);
			assert.equal(wsTabbables.length, 1, "Grouped match must have exactly 1 keyboard tab stop");
			assert.equal(wsTabbables[0]!.textContent, "SBAR", "Tab stop must be on first non-whitespace segment");

			// 1. Hover seg1 -> enters once with full matchedText & longest-non-ws anchor (seg2)
			const over1 = new dom.Event("pointerover", { bubbles: true });
			Object.defineProperty(over1, "pointerType", { value: "mouse" });
			Object.defineProperty(over1, "buttons", { value: 0 });
			seg1.dispatchEvent(over1);

			assert.equal(enters.length, 1);
			assert.equal(leaves.length, 0);
			assert.equal(enters[0]!.key, "resist-righting-reflex");
			assert.equal(enters[0]!.matchedText, "Resist the righting reflex");
			assert.equal(enters[0]!.element, seg2, "Anchor must be longest non-whitespace segment in group");
			assert.equal(seg1.getAttribute("data-cg-group-hover"), "1");
			assert.equal(seg2.getAttribute("data-cg-group-hover"), "1");

			// 2. Move pointer seg1 -> seg2 -> 0 leaves, 0 extra enters, highlight preserved
			const out1To2 = new dom.Event("pointerout", { bubbles: true });
			Object.defineProperty(out1To2, "relatedTarget", { value: seg2 });
			seg1.dispatchEvent(out1To2);

			const over2From1 = new dom.Event("pointerover", { bubbles: true });
			Object.defineProperty(over2From1, "pointerType", { value: "mouse" });
			Object.defineProperty(over2From1, "buttons", { value: 0 });
			Object.defineProperty(over2From1, "relatedTarget", { value: seg1 });
			seg2.dispatchEvent(over2From1);

			assert.equal(enters.length, 1, "Moving across linked segments must not re-open tooltip");
			assert.equal(leaves.length, 0, "Moving across linked segments must not fire onLeave");
			assert.equal(seg1.getAttribute("data-cg-group-hover"), "1");
			assert.equal(seg2.getAttribute("data-cg-group-hover"), "1");

			// 3. Leave from seg2 to outside -> clears hover & removes data-cg-group-hover from both
			const out2Outside = new dom.Event("pointerout", { bubbles: true });
			Object.defineProperty(out2Outside, "relatedTarget", { value: dom.document.body });
			seg2.dispatchEvent(out2Outside);

			assert.equal(leaves.length, 1);
			assert.equal(seg1.getAttribute("data-cg-group-hover"), null);
			assert.equal(seg2.getAttribute("data-cg-group-hover"), null);

			// 4. Focus + hover overlap: leaving hover while focused keeps data-cg-group-hover="1"
			const overAgain = new dom.Event("pointerover", { bubbles: true });
			Object.defineProperty(overAgain, "pointerType", { value: "mouse" });
			Object.defineProperty(overAgain, "buttons", { value: 0 });
			seg1.dispatchEvent(overAgain);

			clock += 1000;
			seg1.dispatchEvent(new dom.Event("focusin", { bubbles: true }));
			assert.equal(seg1.getAttribute("data-cg-group-hover"), "1");
			assert.equal(seg2.getAttribute("data-cg-group-hover"), "1");

			const outWhileFocused = new dom.Event("pointerout", { bubbles: true });
			Object.defineProperty(outWhileFocused, "relatedTarget", { value: dom.document.body });
			seg1.dispatchEvent(outWhileFocused);
			assert.equal(
				seg1.getAttribute("data-cg-group-hover"),
				"1",
				"Clearing hover while group is keyboard-focused must keep group highlight",
			);
			assert.equal(seg2.getAttribute("data-cg-group-hover"), "1");

			seg1.dispatchEvent(new dom.Event("focusout", { bubbles: true }));
			assert.equal(seg1.getAttribute(GROUP_HOVER_ATTR), null);
			assert.equal(seg2.getAttribute(GROUP_HOVER_ATTR), null);

			// 4b. Reverse overlap: focus first, hover second, focusout must keep highlight until hover leaves
			clock += 1000;
			seg1.dispatchEvent(new dom.Event("focusin", { bubbles: true }));
			const overWhileFocused2 = new dom.Event("pointerover", { bubbles: true });
			Object.defineProperty(overWhileFocused2, "pointerType", { value: "mouse" });
			Object.defineProperty(overWhileFocused2, "buttons", { value: 0 });
			seg2.dispatchEvent(overWhileFocused2);
			seg1.dispatchEvent(new dom.Event("focusout", { bubbles: true }));
			assert.equal(
				seg1.getAttribute(GROUP_HOVER_ATTR),
				"1",
				"Clearing focus while group is pointer-hovered must keep group highlight",
			);
			assert.equal(seg2.getAttribute(GROUP_HOVER_ATTR), "1");
			const outAfterFocusOut = new dom.Event("pointerout", { bubbles: true });
			Object.defineProperty(outAfterFocusOut, "relatedTarget", { value: dom.document.body });
			seg2.dispatchEvent(outAfterFocusOut);
			assert.equal(seg1.getAttribute(GROUP_HOVER_ATTR), null);
			assert.equal(seg2.getAttribute(GROUP_HOVER_ATTR), null);

			// 5. Touch pointerover must NOT set sticky data-cg-group-hover
			const touchOver = new dom.Event("pointerover", { bubbles: true });
			Object.defineProperty(touchOver, "pointerType", { value: "touch" });
			Object.defineProperty(touchOver, "buttons", { value: 0 });
			seg1.dispatchEvent(touchOver);
			assert.equal(seg1.getAttribute(GROUP_HOVER_ATTR), null);
			assert.equal(seg2.getAttribute(GROUP_HOVER_ATTR), null);

			// Clean up touch hover before click check
			const touchOut = new dom.Event("pointerout", { bubbles: true });
			seg1.dispatchEvent(touchOut);

			// 6. Click on 2nd segment activates with full matchedText & card context inside .fc-answer
			seg2.dispatchEvent(new dom.Event("click", { bubbles: true }));
			assert.equal(activates.length, 1);
			assert.equal(activates[0]!.key, "resist-righting-reflex");
			assert.equal(activates[0]!.matchedText, "Resist the righting reflex");
			assert.equal(activates[0]!.element, seg2);
			assert.equal(seg2.getAttribute(MATCHED_TEXT_ATTR), "Resist the righting reflex");
			assert.ok(seg2.getAttribute(MATCH_GROUP_ATTR));
			assert.ok(activates[0]!.element.closest(".fc-answer"), "Activated element must be inside .fc-answer");
			assert.match(
				extractCardContextFromElement(activates[0]!.element) ?? "",
				/Resist the righting reflex/,
			);
		} finally {
			decorator.dispose();
		}
	});
});

test("Trap 5: Hierarchical course-tag sub-tag ranking, parent-token leak prevention, 1-token parent, and Tier 2.5 root collapse", async () => {
	await withDom(async (dom) => {
		const tags = [
			"Clinical Communication",
			"Clinical Communication \u2013 B11",
			"Clinical Communication \u2013 A8. Suggestive Communication",
			"Clinical Communication \u2013 A8 Communication",
			"Clinical Communication \u2013 E-health",
			"Clinical Communication \u2013 A2",
			"Biology",
			"Biology \u2013 A2",
		];
		const entries = tags.map((courseTag, idx) =>
			toIndexItem(
				makeEntry({
					slug: `entry-${idx}`,
					term: `Concept${idx}`,
					detailsByCourse: [
						{ courseTag, markdown: `Detail for ${courseTag}`, updatedAt: "2026-04-01T10:00:00.000Z" },
					],
				}),
			),
		);
		const known = collectKnownCourseTags(entries);

		// 1. Multi-topic deck: base tag ranks #1, matched sub-tags stay secondary,
		//    unmatched sub-tags (including parent-token-repeating "A8. Suggestive Communication") are excluded!
		const set6 = matchCourseTagsFromTexts(["Clinical Comm - Set 6 (A2, A4, B11)"], known);
		assert.equal(
			set6[0],
			"Clinical Communication",
			"Base course tag must rank #1 for multi-topic abbreviated deck heading",
		);
		assert.ok(set6.includes("Clinical Communication \u2013 B11"), "Matched B11 sub-tag should remain secondary");
		assert.ok(set6.includes("Clinical Communication \u2013 A2"), "Matched A2 sub-tag should remain secondary");
		assert.equal(
			set6.includes("Clinical Communication \u2013 A8. Suggestive Communication"),
			false,
			"Repeated parent token ('Communication') in sub-tag suffix must NOT leak a false match",
		);
		assert.equal(
			set6.includes("Clinical Communication \u2013 E-health"),
			false,
			"Unrelated sub-tag E-health must NOT match Set 6",
		);

		// 1b. Parent-token filter guards (kills both false-positive and false-negative branches):
		const fullParentSet6 = matchCourseTagsFromTexts(["Clinical Communication - Set 6 (A2, A4, B11)"], known);
		assert.equal(
			fullParentSet6.includes("Clinical Communication \u2013 A8 Communication"),
			false,
			"Sub-tag whose only 3+ char suffix token repeats parent ('Communication') must NOT falsely match full parent heading",
		);
		const abbrevSuggestive = matchCourseTagsFromTexts(["Clinical Comm - Suggestive"], known);
		assert.ok(
			abbrevSuggestive.includes("Clinical Communication \u2013 A8. Suggestive Communication"),
			"Abbreviated parent + distinct suffix token ('Suggestive') must still match sub-tag",
		);

		// 2. Explicit full sub-tag heading still ranks the sub-tag #1
		const explicitB11 = matchCourseTagsFromTexts(["Clinical Communication \u2013 B11"], known);
		assert.equal(explicitB11[0], "Clinical Communication \u2013 B11");

		// 3. Concise generic heading ("Communication") ranks base tag ahead of sub-tags
		const conciseComm = matchCourseTagsFromTexts(["Communication"], known);
		assert.equal(conciseComm[0], "Clinical Communication");

		// 4. 1-token parent + 2-char suffix ("Biology - A2" and "Biology - Set 1 (A2)") matches both Biology and Biology – A2
		const bioA2 = matchCourseTagsFromTexts(["Biology - A2"], known);
		assert.ok(bioA2.includes("Biology"), "Biology - A2 must include parent Biology");
		assert.ok(bioA2.includes("Biology \u2013 A2"), "Biology - A2 must include Biology – A2");

		const bioSetA2 = matchCourseTagsFromTexts(["Biology - Set 1 (A2)"], known);
		assert.equal(bioSetA2[0], "Biology", "Multi-topic 1-token parent heading must rank parent #1");
		assert.ok(
			bioSetA2.includes("Biology \u2013 A2"),
			"1-token parent sub-tag Biology – A2 must qualify in Step 3 when suffix matches",
		);

		const bioReviewOnly = matchCourseTagsFromTexts(["Biology Review"], known);
		assert.deepEqual(
			bioReviewOnly,
			["Biology"],
			"1-token parent heading without sub-tag suffix must exclude Biology – A2",
		);

		// 4b. 1-token parent guard: unrelated heading sharing only suffix must NOT match,
		//     and inflected 1-token parent in Step 3 must still rank base tag #1 ahead of sub-tag!
		const bioReviewKnown = collectKnownCourseTags([
			toIndexItem(
				makeEntry({
					slug: "bio-root",
					term: "Mitosis",
					detailsByCourse: [{ courseTag: "Biology", markdown: "Root", updatedAt: "2026-04-01T10:00:00.000Z" }],
				}),
			),
			toIndexItem(
				makeEntry({
					slug: "bio-rev",
					term: "Meiosis",
					detailsByCourse: [
						{ courseTag: "Biology \u2013 Review", markdown: "Sub", updatedAt: "2026-04-01T10:00:00.000Z" },
					],
				}),
			),
			toIndexItem(
				makeEntry({
					slug: "chem-root",
					term: "Covalent",
					detailsByCourse: [{ courseTag: "Chemistry", markdown: "Root", updatedAt: "2026-04-01T10:00:00.000Z" }],
				}),
			),
		]);
		assert.deepEqual(
			matchCourseTagsFromTexts(["Physics Review"], bioReviewKnown),
			[],
			"Unrelated heading matching only sub-tag suffix must NOT falsely match Biology – Review",
		);
		assert.deepEqual(
			matchCourseTagsFromTexts(["Chemistry Review"], bioReviewKnown),
			["Chemistry"],
			"Chemistry Review must match only Chemistry and never leak Biology – Review",
		);
		const inflectedBioA2 = matchCourseTagsFromTexts(["Biological - Set 1 (A2)"], known);
		assert.deepEqual(
			inflectedBioA2,
			["Biology", "Biology \u2013 A2"],
			"Inflected 1-token parent must rank base tag Biology #1 ahead of Biology – A2",
		);

		// 5. Tier 2.5 root-course collapse: multi-deck single-course library with sub-tags resolves root course
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div class="fc-tree-row"><span class="fc-tree-label">Clinical Comm - Set 1 (A2)</span></div>
					<div class="fc-tree-row"><span class="fc-tree-label">Clinical Communication \u2013 B11</span></div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<h2 class="fc-review-title">[T01-01] Interview structure</h2>
				<div class="fc-answer"><p>Concept0</p></div>
			</div>
		`;
		const singleRootAnswer = dom.document.querySelector<HTMLElement>(".fc-review-surface .fc-answer")!;
		assert.deepEqual(
			inferCourseTagsForAnswer(singleRootAnswer, known),
			["Clinical Communication"],
			"Tier 2.5 must collapse hierarchical sub-tags to sole root course",
		);

		// 6. Tier 2.5 mixed-course library still returns []
		dom.document.body.innerHTML = `
			<div class="fc-root fc-library">
				<div class="fc-tree">
					<div class="fc-tree-row"><span class="fc-tree-label">Clinical Comm - Set 1 (A2)</span></div>
					<div class="fc-tree-row"><span class="fc-tree-label">Biology - A2</span></div>
				</div>
			</div>
			<div class="fc-root fc-review-surface">
				<h2 class="fc-review-title">[T01-01] Mixed card</h2>
				<div class="fc-answer"><p>Concept0</p></div>
			</div>
		`;
		const mixedRootAnswer = dom.document.querySelector<HTMLElement>(".fc-review-surface .fc-answer")!;
		assert.deepEqual(
			inferCourseTagsForAnswer(mixedRootAnswer, known),
			[],
			"Tier 2.5 mixed-course library must still return []",
		);
	});
});
