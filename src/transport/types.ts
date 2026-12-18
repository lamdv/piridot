/**
 * Minimal v1 subset of the Pi RPC protocol types.
 *
 * Source of truth: pi-coding-agent docs (`rpc-commands.md`, `json.md`,
 * `message-types.md`, `rpc-extension-ui.md`). Kept local so the plugin has no
 * runtime or type dependency on the pi package.
 */

// ============================================================================
// Messages and content blocks
// ============================================================================

export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string;
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string;
	redacted?: boolean;
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	thoughtSignature?: string;
	namespace?: string;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export interface SystemMessage {
	role: "system";
	content: string | TextContent[];
	sections?: Record<string, string | null>;
	timestamp: number;
}

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	timestamp: number;
}

export type AssistantStopReason =
	| "pending"
	| "stop"
	| "length"
	| "toolUse"
	| "error"
	| "aborted"
	| "deferred";

export interface AssistantMessage {
	role: "assistant";
	content: (TextContent | ThinkingContent | ToolCall)[];
	api: string;
	provider: string;
	model: string;
	responseModel?: string;
	responseId?: string;
	providerThinkingLevel?: string;
	thinkingLevel?: string;
	usage: Usage;
	stopReason: AssistantStopReason;
	errorMessage?: string;
	rawStopReason?: string;
	endTurn?: boolean;
	timestamp: number;
}

export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	details?: unknown;
	usage?: Usage;
	isError: boolean;
	timestamp: number;
}

export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	fullOutputError?: string;
	excludeFromContext?: boolean;
	timestamp: number;
}

export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string | null;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
}

export type AgentMessage =
	| SystemMessage
	| UserMessage
	| AssistantMessage
	| ToolResultMessage
	| BashExecutionMessage
	| CustomMessage
	| BranchSummaryMessage
	| CompactionSummaryMessage;

// ============================================================================
// Commands (stdin)
// ============================================================================

export type RpcCommand =
	| {
			type: "prompt";
			message: string;
			images?: ImageContent[];
			streamingBehavior?: "steer" | "followUp";
	  }
	| { type: "abort" }
	| { type: "clear_queue" }
	| { type: "get_state" }
	| { type: "get_messages" }
	| { type: "new_session"; parentSession?: string }
	| { type: "get_available_models" }
	| { type: "set_model"; provider: string; modelId: string }
	| { type: "get_available_thinking_levels" }
	| { type: "set_thinking_level"; level: string }
	| { type: "get_commands" }
	| { type: "switch_session"; sessionPath: string }
	| { type: "fork"; entryId: string }
	| { type: "get_fork_messages" }
	| { type: "clone" }
	| { type: "set_session_name"; name: string }
	| { type: "compact"; customInstructions?: string };


// ============================================================================
// Responses (stdout)
// ============================================================================

export interface RpcResponse<T = unknown> {
	type: "response";
	id?: string;
	command: string;
	success: boolean;
	data?: T;
	error?: string;
}

export interface PromptResult {
	disposition: "started" | "queued" | "handled";
}

export interface ClearQueueResult {
	steering: string[];
	followUp: string[];
}

export interface NewSessionResult {
	cancelled: boolean;
}

export interface GetAvailableModelsResult {
	models: RpcModel[];
}

export interface GetAvailableThinkingLevelsResult {
	levels: string[];
}

export interface SwitchSessionResult {
	cancelled: boolean;
}

export interface ForkResult {
	text?: string;
	cancelled: boolean;
}

export interface CloneResult {
	cancelled: boolean;
}

export interface ForkMessage {
	entryId: string;
	text: string;
}

export interface GetForkMessagesResult {
	messages: ForkMessage[];
}

export interface RpcCommandSourceInfo {
	path?: string;
	source?: string;
	scope?: string;
	origin?: string;
	baseDir?: string;
}

export interface RpcCommandInfo {
	name: string;
	description?: string;
	source: "extension" | "prompt" | "skill" | string;
	sourceInfo?: RpcCommandSourceInfo;
}

export interface GetCommandsResult {
	commands: RpcCommandInfo[];
}

export interface RpcModel {
	id: string;
	name: string;
	api: string;
	provider: string;
	baseUrl?: string;
	reasoning?: boolean;
	input?: string[];
	contextWindow?: number;
	maxTokens?: number;
	cost?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
}

export interface RpcSessionState {
	model?: RpcModel;
	thinkingLevel?: string;
	isStreaming: boolean;
	isCompacting: boolean;
	steeringMode?: string;
	followUpMode?: string;
	sessionFile?: string;
	sessionId?: string;
	sessionName?: string;
	autoCompactionEnabled?: boolean;
	messageCount?: number;
	pendingMessageCount?: number;
}

export interface GetMessagesResult {
	messages: AgentMessage[];
}

// ============================================================================
// Session events (stdout)
// ============================================================================

export type RpcAssistantMessageEvent =
	| { type: "start" }
	| { type: "text_start"; contentIndex: number }
	| { type: "text_delta"; contentIndex: number; delta: string }
	| { type: "text_end"; contentIndex: number; content: string }
	| { type: "thinking_start"; contentIndex: number }
	| { type: "thinking_delta"; contentIndex: number; delta: string }
	| { type: "thinking_end"; contentIndex: number; content: string }
	| {
			type: "toolcall_start";
			contentIndex: number;
			id: string;
			toolName: string;
	  }
	| { type: "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall }
	| { type: "done"; reason: string; message?: AgentMessage }
	| { type: "error"; reason: string; error?: string };

export interface CompactionResult {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	usage?: Usage;
	details?: unknown;
}

export type RpcSessionEvent =
	| { type: "agent_start" }
	| { type: "agent_end"; messages: AgentMessage[]; willRetry: boolean }
	| { type: "agent_settled"; aborted: boolean }
	| { type: "turn_start" }
	| {
			type: "turn_end";
			message: AssistantMessage;
			toolResults: ToolResultMessage[];
	  }
	| { type: "message_start"; message: AgentMessage }
	| {
			type: "message_update";
			usage?: Usage;
			assistantMessageEvent: RpcAssistantMessageEvent;
	  }
	| { type: "message_end"; message: AgentMessage }
	| {
			type: "tool_execution_start";
			toolCallId: string;
			toolName: string;
			args: Record<string, unknown>;
	  }
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			args: Record<string, unknown>;
			partialResult: unknown;
	  }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			result: unknown;
			isError: boolean;
			durationMs?: number;
	  }
	| { type: "queue_update"; steering: string[]; followUp: string[] }
	| { type: "entry_appended"; entry: unknown }
	| { type: "session_info_changed"; name?: string }
	| { type: "thinking_level_changed"; level: string }
	| { type: "compaction_start"; reason: string }
	| {
			type: "compaction_end";
			reason: string;
			result?: CompactionResult;
			aborted?: boolean;
			willRetry?: boolean;
			errorMessage?: string;
	  }
	| {
			type: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| {
			type: "auto_retry_end";
			success: boolean;
			attempt: number;
			finalError?: string;
	  }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction" | "branchSummary";
			reason?: string;
	  }
	| { type: "summarization_retry_finished" }
	| {
			type: "extension_error";
			extensionPath: string;
			event: string;
			error: string;
	  };

// ============================================================================
// Extension UI subprotocol
// ============================================================================

export interface RpcExtensionUIRequestBase {
	type: "extension_ui_request";
	id: string;
}

export type RpcExtensionUIRequest =
	| (RpcExtensionUIRequestBase & {
			method: "select";
			title: string;
			options: string[];
			timeout?: number;
	  })
	| (RpcExtensionUIRequestBase & {
			method: "confirm";
			title: string;
			message: string;
			timeout?: number;
	  })
	| (RpcExtensionUIRequestBase & {
			method: "input";
			title: string;
			placeholder?: string;
			timeout?: number;
	  })
	| (RpcExtensionUIRequestBase & {
			method: "editor";
			title: string;
			prefill?: string;
			timeout?: number;
	  })
	| (RpcExtensionUIRequestBase & {
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  })
	| (RpcExtensionUIRequestBase & {
			method: "setStatus";
			statusKey: string;
			statusText?: string;
	  })
	| (RpcExtensionUIRequestBase & {
			method: "setWidget";
			widgetKey: string;
			widgetLines?: string[];
			widgetPlacement?: "aboveEditor" | "belowEditor";
	  })
	| (RpcExtensionUIRequestBase & { method: "setTitle"; title?: string })
	| (RpcExtensionUIRequestBase & { method: "set_editor_text"; text?: string });

export interface RpcExtensionUIResponse {
	type: "extension_ui_response";
	id: string;
	value?: string;
	confirmed?: boolean;
	cancelled?: boolean;
}

/** Any record the client may receive from Pi on stdout. */
export type RpcClientEvent = RpcSessionEvent | RpcExtensionUIRequest;
