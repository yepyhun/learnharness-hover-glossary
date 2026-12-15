/**
 * Self-contained ambient type declarations for LearnHarness Plugin API v1
 * including Rev 3 Core Inline Decorator, Selection Action, and Side-Chat hooks.
 * Zero external runtime dependencies: erased completely at bundle time.
 */
declare module "learnharness-plugin-api" {
	export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	export type PluginCleanup = () => void | Promise<void>;
	export type PluginAgentKind = "prober" | "teacher" | "practice";
	export type PluginCallPurpose = "user" | "background";

	export interface PluginManifest {
		apiVersion: 1;
		id: string;
		name: string;
		version: string;
		minAppVersion: string;
		description?: string;
		author?: string;
		main?: string;
		backend?: string;
		styles?: string;
	}

	export interface PluginNotification {
		pluginId: string;
		topic: string;
		data?: unknown;
	}

	export interface PluginModelSpec {
		provider: string;
		id: string;
		thinkingLevel?: ThinkingLevel;
	}

	export interface ModelCatalogEntry {
		id: string;
		name: string;
		provider: string;
		reasoning: boolean;
		input: ("text" | "image")[];
		supportedLevels: ThinkingLevel[];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
		contextWindow: number | null;
		maxTokens: number | null;
	}

	export interface CatalogDefaults {
		model: { provider: string; id: string };
		thinkingLevel?: ThinkingLevel;
	}

	export interface CatalogProvider {
		id: string;
		envVar: string;
		keyPresent: boolean;
	}

	export interface ModelSlotEntry {
		model: { provider: string; id: string };
		thinkingLevel?: ThinkingLevel;
	}

	export interface ModelCatalogResponse {
		models: ModelCatalogEntry[];
		defaults: CatalogDefaults | null;
		rolePins?: Record<string, ModelSlotEntry | null>;
		slots: {
			strong?: ModelSlotEntry | null;
			cheap?: ModelSlotEntry | null;
			vision?: ModelSlotEntry | null;
			[key: string]: ModelSlotEntry | null | undefined;
		};
		providers: CatalogProvider[];
	}

	export interface TextContentBlock {
		type: "text";
		text: string;
	}

	export interface ToolCallContentBlock {
		type: "toolCall";
		id: string;
		name: string;
		arguments?: Record<string, unknown>;
	}

	export interface GenericContentBlock {
		type: string;
		text?: string;
		id?: string;
		name?: string;
		arguments?: unknown;
		[key: string]: unknown;
	}

	export type MessageContentBlock = TextContentBlock | ToolCallContentBlock | GenericContentBlock;

	export interface LhUserMessage {
		id: string;
		role: "user";
		content: string | MessageContentBlock[];
		timestamp?: number;
	}

	export interface LhAssistantMessage {
		id: string;
		role: "assistant";
		content: MessageContentBlock[];
		stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
		errorMessage?: string;
		provider?: string;
		model?: string;
		timestamp?: number;
	}

	export interface LhToolResultMessage {
		id: string;
		role: "toolResult";
		toolCallId: string;
		toolName: string;
		content: MessageContentBlock[];
		isError?: boolean;
		timestamp?: number;
	}

	export interface LhCustomMessage {
		id: string;
		role: "custom";
		customType: string;
		content: string;
		display?: boolean;
		details?: unknown;
		timestamp?: number;
	}

	export type LhMessage = LhUserMessage | LhAssistantMessage | LhToolResultMessage | LhCustomMessage;

	export interface PlanNode {
		id: string;
		title: string;
		summary?: string;
	}

	export interface PlanEdge {
		from: string;
		to: string;
	}

	export interface PlanTree {
		nodes: PlanNode[];
		edges: PlanEdge[];
		version: number;
	}

	export interface SideChatAnchor {
		messageId: string;
		partId: string;
		blockIndex: number;
		blockText: string;
	}

	export interface SideChatMessage {
		id: string;
		role: "user" | "assistant";
		text: string;
		quotes?: string[];
		at: string;
		model?: string;
		stopped?: boolean;
		pending?: boolean;
		error?: string;
	}

	export interface SideChatThread {
		id: string;
		anchor: SideChatAnchor;
		open: boolean;
		createdAt: string;
		messages: SideChatMessage[];
	}

	export interface ChatListItem {
		id: string;
		title: string;
		createdAt: string;
		updatedAt: string;
		kind?: "teach" | "practice";
		busy?: boolean;
	}

	export interface ChatRecord {
		id: string;
		title: string;
		createdAt: string;
		updatedAt: string;
		messages: LhMessage[];
		kind?: "teach" | "practice";
		tree?: PlanTree;
		sideChats?: SideChatThread[];
		version?: number;
	}

	export interface ProvenancePoint {
		chatId: string;
		messageId: string;
	}

	export interface GraphNode {
		id: string;
		name: string;
		statement: string;
		aliases: string[];
		createdAt: string;
		provenance: ProvenancePoint[];
	}

	export interface GraphSnapshot {
		nodes: GraphNode[];
		chains?: unknown[];
	}

	export interface PluginLearningData {
		readonly directory: string;
		listSessions(): ChatListItem[];
		getSession(id: string): ChatRecord | null;
		graph(): GraphSnapshot;
	}

	export interface InferenceUserMessage {
		role: "user";
		content: string;
		timestamp: number;
	}

	export interface InferenceContext {
		systemPrompt?: string;
		messages: InferenceUserMessage[];
	}

	export interface PluginInferenceOptions {
		temperature?: number;
		maxTokens?: number;
		timeoutMs?: number;
		maxRetries?: number;
		maxRetryDelayMs?: number;
		/** Explicitly forbidden under LH-03: never pass options.reasoning. */
		reasoning?: never;
	}

	export interface PluginInferenceRequest {
		model: PluginModelSpec;
		context: InferenceContext;
		purpose: PluginCallPurpose;
		options?: PluginInferenceOptions;
		signal?: AbortSignal;
	}

	export interface AssistantMessage {
		role: "assistant";
		content: MessageContentBlock[];
		stopReason: "stop" | "length" | "toolUse" | "error" | "aborted";
		errorMessage?: string;
	}

	export interface PluginInference {
		catalog(): Promise<ModelCatalogResponse>;
		complete(request: PluginInferenceRequest): Promise<AssistantMessage>;
	}

	export interface PluginInstructions {
		agents: PluginAgentKind[];
		text: string;
	}

	export interface PluginToolContext {
		readonly chatId: string;
		readonly agent: PluginAgentKind;
	}

	export interface AgentToolResult<TDetails = unknown> {
		content: TextContentBlock[];
		details?: TDetails;
		isError?: boolean;
	}

	export interface AgentTool<TParams = Record<string, unknown>> {
		name: string;
		label: string;
		description: string;
		parameters: Record<string, unknown>;
		execute(
			toolCallId: string,
			params: TParams,
			signal?: AbortSignal,
		): Promise<AgentToolResult<unknown>>;
	}

	export interface PluginTools {
		agents: PluginAgentKind[];
		create(context: PluginToolContext): AgentTool<any>[];
	}

	export type ServerEvent =
		| { type: "turn-started"; chatId: string }
		| { type: "turn-settled"; chatId: string }
		| { type: "side-chats-changed"; chatId: string }
		| { type: "record-changed"; chatId: string }
		| { type: "chats-changed" }
		| { type: "jobs-changed"; chatId?: string }
		| { type: "activity-changed" }
		| { type: "sources-changed" }
		| { type: "subscriptions-changed" }
		| { type: "compaction-changed"; chatId: string; running: boolean }
		| { type: "plugins-changed"; communityEnabled?: boolean }
		| { type: "plugin-message"; pluginId: string; topic: string; data?: unknown };

	export interface PluginBackendContext {
		readonly manifest: PluginManifest;
		readonly directory: string;
		readonly dataDirectory: string;
		readonly signal: AbortSignal;
		cleanup(dispose: PluginCleanup): void;
		learning: PluginLearningData;
		inference: PluginInference;
		registerInstructions(contribution: PluginInstructions): () => void;
		registerTools(contribution: PluginTools): () => void;
		handle(name: string, handler: (input: unknown) => unknown | Promise<unknown>): () => void;
		events: {
			on(listener: (event: ServerEvent) => void): () => void;
			emit(topic: string, data?: unknown): void;
		};
	}

	export interface PluginBackendModule {
		activate(context: PluginBackendContext): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	// ─── Rev 3 Core Inline Decorator, Selection Action & Side-Chat Hooks ──────

	export type PluginInlineDecoratorScope =
		| "teaching:settled"
		| "teaching:prompt"
		| "practice:settled"
		| "practice:prompt";

	export interface PluginInlineDecorationRange {
		start: number;
		end: number;
		key: string;
	}

	export interface PluginInlineDecoratorMatchContext {
		readonly scope: PluginInlineDecoratorScope;
	}

	export interface PluginInlineDecoratorEvent {
		readonly element: HTMLElement;
		readonly key: string;
		readonly matchedText: string;
		readonly scope: PluginInlineDecoratorScope;
		readonly sourceMessageId?: string;
		readonly inputType: "mouse" | "pen" | "touch" | "keyboard";
	}

	export interface PluginInlineDecorator {
		id: string;
		scopes?: readonly PluginInlineDecoratorScope[];
		match(
			text: string,
			context: PluginInlineDecoratorMatchContext,
		): readonly PluginInlineDecorationRange[];
		onEnter?(event: PluginInlineDecoratorEvent): void;
		onLeave?(event: PluginInlineDecoratorEvent): void;
		onActivate?(event: PluginInlineDecoratorEvent): void;
	}

	export interface PluginSelectionContext {
		readonly text: string;
		readonly sourceMessageId: string;
		readonly sessionId: string;
		readonly sessionKind: "teaching" | "practice";
		readonly selector: Readonly<{
			text: string;
			start: number;
			end: number;
			prefix: string;
			suffix: string;
		}>;
	}

	export interface PluginSelectionAction {
		id: string;
		label: string;
		ariaLabel?: string;
		icon?: string;
		when?(context: PluginSelectionContext): boolean;
		run(context: PluginSelectionContext): boolean | void | Promise<boolean | void>;
	}

	export interface PluginOpenSideChatOptions {
		sourceMessageId?: string;
		quote?: string;
		draft?: string;
		anchor?: HTMLElement | null;
	}

	// ─── Frontend Views, Actions & Controlled Host UI ─────────────────────────

	export interface PluginView {
		id: string;
		name: string;
		mount(container: HTMLElement, signal: AbortSignal): void | PluginCleanup | Promise<void | PluginCleanup>;
	}

	export interface PluginAction {
		id: string;
		name: string;
		icon?: string;
		disabled?: boolean | ((context: unknown) => boolean);
		run(context: unknown): void | Promise<void>;
	}

	export type PluginActionPlacement =
		| { id: string; actionId: string; location: "sidebar" | "graph" }
		| { id: string; actionId: string; location: "top-bar"; sessions?: ("teaching" | "practice")[]; views?: string[] };

	export interface PluginWidgetOptions {
		signal: AbortSignal;
	}

	export interface PluginWidgetHandle<Props> {
		update(props: Partial<Props>): void;
		dispose(): void;
	}

	export type PluginUiContent =
		| HTMLElement
		| ((container: HTMLElement, signal: AbortSignal) => void | (() => void) | Promise<void | (() => void)>);

	export interface PluginMarkdownProps {
		text: string;
	}

	export interface PluginSurfaceProps {
		title: string;
		background?: "dimmed" | "opaque";
		content: PluginUiContent;
		onClose?: () => void | Promise<void>;
	}

	export interface PluginUi {
		mountMarkdown(
			container: HTMLElement,
			props: PluginMarkdownProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginMarkdownProps>;
		openSurface(
			props: PluginSurfaceProps,
			options: PluginWidgetOptions,
		): PluginWidgetHandle<PluginSurfaceProps>;
	}

	export interface PluginFrontendContext {
		readonly manifest: PluginManifest;
		readonly signal: AbortSignal;
		cleanup(dispose: PluginCleanup): void;
		registerView(view: PluginView): () => void;
		registerAction(action: PluginAction): () => void;
		placeAction(placement: PluginActionPlacement): () => void;
		refreshActions(): void;
		registerInlineDecorator(decorator: PluginInlineDecorator): () => void;
		refreshInlineDecorators(): void;
		registerSelectionAction(action: PluginSelectionAction): () => void;
		readonly ui: PluginUi;
		call<T = unknown>(operation: string, input?: unknown): Promise<T>;
		onNotification(listener: (event: PluginNotification) => void): () => void;
		onAppEvent(listener: (event: ServerEvent) => void): () => void;
		onResync(listener: () => void): () => void;
		app: {
			pathname(): string;
			openSession(id: string): void;
			openHome(): void;
			openView(id: string): void;
			openSettings(): void;
			openSideChat(options?: PluginOpenSideChatOptions): boolean;
		};
	}

	export interface PluginFrontendModule {
		activate(context: PluginFrontendContext): void | PluginCleanup | Promise<void | PluginCleanup>;
	}
}
