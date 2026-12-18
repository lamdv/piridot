import { RpcClient } from "./transport/rpc-client";
import { isFlatpak } from "./pi-binary";
import {
	isVaultSessionFile,
	listVaultSessions,
	type VaultSessionSummary,
} from "./vault-sessions";
import type {
	AgentMessage,
	AssistantMessage,
	CompactionResult,
	ForkMessage,
	ForkResult,
	ImageContent,
	RpcAssistantMessageEvent,
	RpcClientEvent,
	RpcCommandInfo,
	RpcExtensionUIRequest,
	RpcModel,
	RpcSessionState,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "./transport/types";

export type SessionStatus = "starting" | "ready" | "streaming" | "error" | "stopped";

export interface ChatEntry {
	id: string;
	message: AgentMessage;
	/** True while the assistant message is still being streamed. */
	streaming: boolean;
}

export interface ToolExecutionState {
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	status: "running" | "done" | "error";
	partialOutput?: string;
	resultText?: string;
	isError?: boolean;
	durationMs?: number;
}

export type SessionChange =
	| { type: "reset"; entries: ChatEntry[] }
	| { type: "entry"; entry: ChatEntry }
	| { type: "status"; status: SessionStatus; detail?: string }
	| { type: "session"; name?: string; file?: string }
	| { type: "control" }
	| { type: "error"; message: string }
	| { type: "tool"; tool: ToolExecutionState }
	| { type: "notice"; message: string }
	| { type: "queue"; steering: string[]; followUp: string[] };

export interface PromptOptions {
	images?: ImageContent[];
	/**
	 * While streaming: "steer" (default) delivers the message after the current
	 * turn's tool calls, "followUp" waits until the agent finishes the run.
	 */
	behavior?: "steer" | "followUp";
}

export interface SessionControllerOptions {
	cliPath: string;
	args?: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	/** Resume this session file instead of starting fresh. */
	sessionFile?: string;
	onChange: (change: SessionChange) => void;
	onNotify?: (message: string, notifyType: "info" | "warning" | "error") => void;
}

/**
 * Owns one Pi RPC session for one chat view:
 * lifecycle, hydration, event reduction into renderable entries, tool state,
 * queue tracking, session file tracking and status.
 */
export class SessionController {
	private client: RpcClient | null = null;
	private readonly _entries: ChatEntry[] = [];
	private readonly toolStates = new Map<string, ToolExecutionState>();

	private entryCounter = 0;
	private openMessageId: string | null = null;
	private readonly toolCallArgBuffers = new Map<number, string>();

	private _status: SessionStatus = "stopped";
	private _statusDetail: string | undefined;
	private _sessionName: string | undefined;
	private _sessionFile: string | undefined;
	private _model: RpcModel | undefined;
	private _thinkingLevel: string | undefined;
	private _commands: RpcCommandInfo[] = [];
	private disposed = false;

	constructor(private readonly options: SessionControllerOptions) {
		this._sessionFile = options.sessionFile;
	}

	get status(): SessionStatus {
		return this._status;
	}

	get isBusy(): boolean {
		return this._status === "streaming";
	}

	get entries(): readonly ChatEntry[] {
		return this._entries;
	}

	get sessionName(): string | undefined {
		return this._sessionName;
	}

	get sessionFile(): string | undefined {
		return this._sessionFile;
	}

	get model(): RpcModel | undefined {
		return this._model;
	}

	get thinkingLevel(): string | undefined {
		return this._thinkingLevel;
	}

	get commands(): readonly RpcCommandInfo[] {
		return this._commands;
	}

	getToolState(toolCallId: string): ToolExecutionState | undefined {
		return this.toolStates.get(toolCallId);
	}

	async start(): Promise<void> {
		if (this.client || this.disposed) return;
		this.setStatus("starting");

		// Inside a Flatpak sandbox the host pi/node usually is not reachable
		// (and the sandbox lacks host tooling), so run pi on the host via
		// `flatpak-spawn --host` when available.
		const useFlatpakHost = isFlatpak();
		const args = [...(this.options.args ?? [])];
		if (this._sessionFile) args.push("--session", this._sessionFile);

		const client = new RpcClient({
			cliPath: useFlatpakHost ? "flatpak-spawn" : this.options.cliPath,
			argsPrefix: useFlatpakHost
				? [
						"--host",
						"--watch-bus",
						`--directory=${this.options.cwd}`,
						this.options.cliPath,
					]
				: undefined,
			args,
			cwd: this.options.cwd,
			env: this.options.env,
		});
		this.client = client;

		client.onEvent((event) => this.handleEvent(event));
		client.onExit((info) => this.handleExit(info));
		client.onProtocolError((message) => {
			console.error(`[piridot] protocol error: ${message}`);
		});

		try {
			await client.start();
		} catch (err) {
			this.client = null;
			this.fail(err instanceof Error ? err.message : String(err));
			return;
		}

		if (this.disposed) {
			await client.stop();
			return;
		}

		try {
			const [state, messages, commands] = await Promise.all([
				client.getState(),
				client.getMessages(),
				client.getCommands().catch(() => null),
			]);
			if (this.disposed) return;

			if (commands) this._commands = commands;
			this.applyState(state, true);

			this._entries.length = 0;
			this.toolStates.clear();
			this.openMessageId = null;
			for (const message of messages) {
				this._entries.push({
					id: this.nextEntryId(),
					message,
					streaming: false,
				});
			}
			this.options.onChange({ type: "reset", entries: [...this._entries] });
			this.setStatus(state.isStreaming ? "streaming" : "ready");
		} catch (err) {
			if (this.disposed) return;
			this.fail(err instanceof Error ? err.message : String(err));
		}
	}

	/**
	 * Send a prompt, optionally with image attachments. While streaming the
	 * message is queued as a steering message (default) or as a follow-up
	 * delivered after the agent finishes the current run.
	 */
	async prompt(text: string, options: PromptOptions = {}): Promise<void> {
		const client = this.client;
		if (!client || !client.isRunning) {
			throw new Error("Pi is not running.");
		}
		if (this._status === "starting") {
			throw new Error("Pi is still starting.");
		}

		const streaming = this._status === "streaming";
		const streamingBehavior = streaming
			? options.behavior === "followUp"
				? "followUp"
				: "steer"
			: undefined;
		const result = await client.prompt(text, {
			images: options.images,
			streamingBehavior,
		});
		if (result?.disposition === "started" && !streaming) {
			this.setStatus("streaming");
		}
	}

	/**
	 * Clear the pending queue, abort the active run and return the queued
	 * messages so the view can restore them to the composer (Esc / Stop).
	 */
	async interrupt(): Promise<string[]> {
		const client = this.client;
		if (!client || !client.isRunning) return [];

		let restored: string[] = [];
		try {
			const queue = await client.clearQueue();
			restored = [...(queue.steering ?? []), ...(queue.followUp ?? [])];
		} catch (err) {
			console.error("[piridot] clear_queue failed", err);
		}

		this.setQueue([], []);
		try {
			await client.abort();
		} catch (err) {
			console.error("[piridot] abort failed", err);
		}

		if (this.client?.isRunning && this._status === "streaming") {
			this.setStatus("ready");
		}
		return restored;
	}

	/** Start a fresh Pi session and clear the rendered conversation. */
	async newSession(): Promise<void> {
		const client = this.requireClient();
		const result = await client.newSession();
		if (result?.cancelled) return;

		this.toolCallArgBuffers.clear();
		this.setQueue([], []);
		await this.hydrate();
	}

	// ------------------------------------------------------------------------
	// models, thinking, commands
	// ------------------------------------------------------------------------

	async listModels(): Promise<RpcModel[]> {
		return this.requireClient().getAvailableModels();
	}

	/**
	 * Reload Pi's model catalog before showing the /model picker. Pi's RPC
	 * surface has no refresh command, so an idle process is restarted to pick
	 * up newly configured/refreshed models.
	 */
	async refreshModels(): Promise<RpcModel[]> {
		const client = this.requireClient();
		if (this._status === "streaming" || this._status === "starting") {
			return client.getAvailableModels();
		}
		try {
			const state = await client.getState();
			if (state.sessionFile) this.updateSessionFile(state.sessionFile);
		} catch {
			// Best-effort capture before restarting.
		}
		await this.restart();
		return this.requireClient().getAvailableModels();
	}

	async setModel(provider: string, modelId: string): Promise<RpcModel> {
		const client = this.requireClient();
		const model = await client.setModel(provider, modelId);
		if (model) {
			this._model = model;
			this.emitControl();
		}
		try {
			const state = await client.getState();
			if (!this.disposed) this.applyState(state, false);
		} catch {
			// Local model update already applied; state refresh is best-effort.
		}
		return model;
	}

	async listThinkingLevels(): Promise<string[]> {
		return this.requireClient().getAvailableThinkingLevels();
	}

	async setThinkingLevel(level: string): Promise<void> {
		const client = this.requireClient();
		await client.setThinkingLevel(level);
		this._thinkingLevel = level;
		this.emitControl();
	}

	async listCommands(): Promise<RpcCommandInfo[]> {
		const client = this.requireClient();
		const commands = await client.getCommands();
		this._commands = commands;
		this.emitControl();
		return commands;
	}

	// ------------------------------------------------------------------------
	// sessions
	// ------------------------------------------------------------------------

	async listVaultSessions(): Promise<VaultSessionSummary[]> {
		return listVaultSessions(this.options.cwd, this.options.env);
	}

	async switchSession(sessionPath: string): Promise<boolean> {
		const client = this.requireClient();
		const valid = await isVaultSessionFile(
			this.options.cwd,
			sessionPath,
			this.options.env,
		);
		if (!valid) {
			throw new Error("Refusing to open a session outside this vault.");
		}
		const result = await client.switchSession(sessionPath);
		if (result?.cancelled) {
			this.options.onChange({ type: "notice", message: "Session switch cancelled." });
			return false;
		}
		await this.hydrate();
		return true;
	}

	async forkMessages(): Promise<ForkMessage[]> {
		return this.requireClient().getForkMessages();
	}

	async fork(entryId: string): Promise<ForkResult> {
		const client = this.requireClient();
		const result = await client.fork(entryId);
		if (result?.cancelled) {
			this.options.onChange({ type: "notice", message: "Fork cancelled." });
			return result;
		}
		this.toolCallArgBuffers.clear();
		this.setQueue([], []);
		await this.hydrate();
		return result;
	}

	async clone(): Promise<boolean> {
		const client = this.requireClient();
		const result = await client.clone();
		if (result?.cancelled) {
			this.options.onChange({ type: "notice", message: "Clone cancelled." });
			return false;
		}
		this.toolCallArgBuffers.clear();
		this.setQueue([], []);
		await this.hydrate();
		return true;
	}

	async setSessionName(name: string): Promise<void> {
		const client = this.requireClient();
		const trimmed = name.trim();
		if (!trimmed) throw new Error("Session name cannot be empty.");
		await client.setSessionName(trimmed);
		this.updateSessionName(trimmed);
	}

	async compact(customInstructions?: string): Promise<CompactionResult | undefined> {
		return this.requireClient().compact(customInstructions);
	}

	private requireClient(): RpcClient {
		const client = this.client;
		if (!client || !client.isRunning) {
			throw new Error("Pi is not running.");
		}
		return client;
	}

	private async hydrate(): Promise<void> {
		const client = this.requireClient();
		const [state, messages] = await Promise.all([
			client.getState(),
			client.getMessages(),
		]);
		if (this.disposed) return;

		this._entries.length = 0;
		this.toolStates.clear();
		this.openMessageId = null;
		for (const message of messages) {
			this._entries.push({
				id: this.nextEntryId(),
				message,
				streaming: false,
			});
		}
		this.applyState(state, false);
		this.options.onChange({ type: "reset", entries: [...this._entries] });
		this.setStatus(state.isStreaming ? "streaming" : "ready");
	}

	private async refreshState(): Promise<void> {
		const client = this.client;
		if (!client || !client.isRunning) return;
		try {
			const state = await client.getState();
			if (this.disposed) return;
			this.applyState(state, false);
		} catch {
			// Best-effort state sync.
		}
	}

	/** Restart the pi process, resuming the current session file if known. */
	async restart(): Promise<void> {
		if (this.disposed) return;
		const old = this.client;
		this.client = null;
		this.openMessageId = null;
		this.toolCallArgBuffers.clear();
		this.toolStates.clear();
		this.setQueue([], []);
		if (old) {
			try {
				await old.stop();
			} catch {
				// ignore stop errors
			}
		}
		await this.start();
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		const client = this.client;
		this.client = null;
		if (!client) return;
		await client.stop();
		if (this._status !== "error") {
			this.setStatus("stopped");
		}
	}

	// ------------------------------------------------------------------------
	// event reduction
	// ------------------------------------------------------------------------

	private handleEvent(event: RpcClientEvent): void {
		if (this.disposed) return;

		if (event.type === "extension_ui_request") {
			this.handleExtensionUI(event);
			return;
		}

		switch (event.type) {
			case "agent_start": {
				this.setStatus("streaming");
				break;
			}
			case "agent_settled": {
				this.finalizeOpenEntry();
				if (this.client?.isRunning) this.setStatus("ready");
				void this.refreshState();
				break;
			}
			case "session_info_changed": {
				this.updateSessionName(event.name);
				break;
			}
			case "thinking_level_changed": {
				if (this._thinkingLevel !== event.level) {
					this._thinkingLevel = event.level;
					this.emitControl();
				}
				break;
			}
			case "extension_error": {
				this.options.onChange({
					type: "error",
					message: `Extension error (${event.event}): ${event.error}`,
				});
				break;
			}
			case "message_start": {
				const entry: ChatEntry = {
					id: this.nextEntryId(),
					message: event.message,
					streaming: event.message.role === "assistant",
				};
				this._entries.push(entry);
				this.openMessageId = entry.id;
				this.toolCallArgBuffers.clear();
				this.options.onChange({ type: "entry", entry });
				break;
			}
			case "message_update": {
				this.applyAssistantUpdate(event.assistantMessageEvent);
				break;
			}
			case "message_end": {
				this.finishMessage(event.message);
				break;
			}
			case "tool_execution_start": {
				const tool: ToolExecutionState = {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args ?? {},
					status: "running",
				};
				this.toolStates.set(tool.toolCallId, tool);
				this.options.onChange({ type: "tool", tool: { ...tool } });
				break;
			}
			case "tool_execution_update": {
				const existing = this.toolStates.get(event.toolCallId);
				if (!existing) break;
				const text = extractContentText(event.partialResult);
				if (text !== undefined) existing.partialOutput = text;
				this.options.onChange({ type: "tool", tool: { ...existing } });
				break;
			}
			case "tool_execution_end": {
				const existing = this.toolStates.get(event.toolCallId) ?? {
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: {},
					status: "running" as const,
				};
				existing.status = event.isError ? "error" : "done";
				existing.isError = event.isError;
				existing.durationMs = event.durationMs;
				const text = extractContentText(event.result);
				if (text !== undefined) existing.resultText = text;
				this.toolStates.set(existing.toolCallId, existing);
				this.options.onChange({ type: "tool", tool: { ...existing } });
				break;
			}
			case "queue_update": {
				this.setQueue(event.steering ?? [], event.followUp ?? []);
				break;
			}
			case "auto_retry_start": {
				this.options.onChange({
					type: "notice",
					message: `Retrying (${event.attempt}/${event.maxAttempts})… ${event.errorMessage}`,
				});
				break;
			}
			case "auto_retry_end": {
				if (!event.success) {
					this.options.onChange({
						type: "notice",
						message: `Retry failed${event.finalError ? `: ${event.finalError}` : ""}`,
					});
				}
				break;
			}
			case "compaction_start": {
				this.options.onChange({
					type: "notice",
					message: `Compacting context (${event.reason})…`,
				});
				break;
			}
			case "compaction_end": {
				if (event.result) {
					const before = event.result.tokensBefore;
					const after = event.result.estimatedTokensAfter;
					this.options.onChange({
						type: "notice",
						message: `Context compacted: ${before} → ${after ?? "?"} tokens`,
					});
				} else if (event.aborted) {
					this.options.onChange({ type: "notice", message: "Compaction aborted" });
				} else if (event.errorMessage) {
					this.options.onChange({
						type: "notice",
						message: `Compaction failed: ${event.errorMessage}`,
					});
				}
				break;
			}
			case "summarization_retry_scheduled": {
				this.options.onChange({
					type: "notice",
					message: `Summarization retry (${event.attempt}/${event.maxAttempts}) in ${event.delayMs}ms`,
				});
				break;
			}
			default: {
				// turn_*, entry_appended, thinking_level_changed, etc.
				break;
			}
		}
	}

	private applyAssistantUpdate(update: RpcAssistantMessageEvent): void {
		const entry = this.findOpenEntry();
		if (!entry || entry.message.role !== "assistant") return;
		const message = entry.message;

		switch (update.type) {
			case "text_start": {
				message.content[update.contentIndex] = { type: "text", text: "" };
				break;
			}
			case "text_delta": {
				const block = this.ensureTextBlock(message, update.contentIndex);
				block.text += update.delta;
				break;
			}
			case "text_end": {
				message.content[update.contentIndex] = {
					type: "text",
					text: update.content,
				};
				break;
			}
			case "thinking_start": {
				message.content[update.contentIndex] = { type: "thinking", thinking: "" };
				break;
			}
			case "thinking_delta": {
				const block = this.ensureThinkingBlock(message, update.contentIndex);
				block.thinking += update.delta;
				break;
			}
			case "thinking_end": {
				message.content[update.contentIndex] = {
					type: "thinking",
					thinking: update.content,
				};
				break;
			}
			case "toolcall_start": {
				message.content[update.contentIndex] = {
					type: "toolCall",
					id: update.id,
					name: update.toolName,
					arguments: {},
				};
				this.toolCallArgBuffers.set(update.contentIndex, "");
				break;
			}
			case "toolcall_delta": {
				const prev = this.toolCallArgBuffers.get(update.contentIndex) ?? "";
				this.toolCallArgBuffers.set(update.contentIndex, prev + update.delta);
				break;
			}
			case "toolcall_end": {
				message.content[update.contentIndex] = update.toolCall;
				this.toolCallArgBuffers.delete(update.contentIndex);
				break;
			}
			default: {
				// "start", "done", "error" carry no incremental content.
				break;
			}
		}

		this.options.onChange({ type: "entry", entry });
	}

	private finishMessage(message: AgentMessage): void {
		const openEntry = this.findOpenEntry();
		if (openEntry) {
			openEntry.message = message;
			openEntry.streaming = false;
			this.openMessageId = null;
			this.toolCallArgBuffers.clear();
			this.options.onChange({ type: "entry", entry: openEntry });
			return;
		}

		const entry: ChatEntry = {
			id: this.nextEntryId(),
			message,
			streaming: false,
		};
		this._entries.push(entry);
		this.options.onChange({ type: "entry", entry });
	}

	private finalizeOpenEntry(): void {
		const openEntry = this.findOpenEntry();
		if (!openEntry) return;
		openEntry.streaming = false;
		this.openMessageId = null;
		this.toolCallArgBuffers.clear();
		this.options.onChange({ type: "entry", entry: openEntry });
	}

	private handleExtensionUI(request: RpcExtensionUIRequest): void {
		switch (request.method) {
			case "select":
			case "confirm":
			case "input":
			case "editor": {
				// v1 stub: dialogs are auto-cancelled.
				void this.client
					?.respondExtensionUI({
						type: "extension_ui_response",
						id: request.id,
						cancelled: true,
					})
					.catch((err: unknown) => {
						console.error("[piridot] failed to cancel extension dialog", err);
					});
				break;
			}
			case "notify": {
				this.options.onNotify?.(request.message, request.notifyType ?? "info");
				break;
			}
			default: {
				// setStatus / setWidget / setTitle / set_editor_text: ignored in v1.
				break;
			}
		}
	}

	private handleExit(info: {
		code: number | null;
		signal: NodeJS.Signals | null;
		error?: string;
		expected: boolean;
	}): void {
		if (this.disposed || info.expected) return;

		const parts: string[] = [];
		if (info.error) parts.push(info.error);
		if (info.code !== null) parts.push(`code ${info.code}`);
		if (info.signal !== null) parts.push(`signal ${info.signal}`);
		const detail = parts.join(", ") || "unknown reason";
		const stderrTail = this.client?.getStderrTail().trim();

		this.finalizeOpenEntry();

		this._statusDetail = stderrTail
			? `${detail} — ${stderrTail.slice(-500)}`
			: detail;
		this.setStatus("error", this._statusDetail);
	}

	// ------------------------------------------------------------------------
	// helpers
	// ------------------------------------------------------------------------

	private findOpenEntry(): ChatEntry | undefined {
		if (!this.openMessageId) return undefined;
		return this._entries.find((e) => e.id === this.openMessageId);
	}

	private ensureTextBlock(message: AssistantMessage, index: number): TextContent {
		const existing = message.content[index];
		if (existing && existing.type === "text") return existing;
		const block: TextContent = { type: "text", text: "" };
		message.content[index] = block;
		return block;
	}

	private ensureThinkingBlock(
		message: AssistantMessage,
		index: number,
	): ThinkingContent {
		const existing = message.content[index];
		if (existing && existing.type === "thinking") return existing;
		const block: ThinkingContent = { type: "thinking", thinking: "" };
		message.content[index] = block;
		return block;
	}

	private setQueue(steering: string[], followUp: string[]): void {
		this.options.onChange({ type: "queue", steering, followUp });
	}

	private updateSessionName(name: string | undefined): void {
		if (this._sessionName === name) return;
		this._sessionName = name;
		this.options.onChange({ type: "session", name, file: this._sessionFile });
	}

	private updateSessionFile(file: string | undefined): void {
		if (this._sessionFile === file) return;
		this._sessionFile = file;
		this.options.onChange({ type: "session", name: this._sessionName, file });
	}

	private applyState(state: RpcSessionState, emitControl: boolean): void {
		this.updateSessionFile(state.sessionFile);
		this.updateSessionName(state.sessionName);
		let changed = emitControl;
		if (state.model !== this._model) {
			this._model = state.model;
			changed = true;
		}
		if (state.thinkingLevel !== this._thinkingLevel) {
			this._thinkingLevel = state.thinkingLevel;
			changed = true;
		}
		if (changed) this.emitControl();
	}

	private emitControl(): void {
		this.options.onChange({ type: "control" });
	}

	private setStatus(status: SessionStatus, detail?: string): void {
		if (this._status === status && this._statusDetail === detail) return;
		this._status = status;
		this._statusDetail = detail;
		this.options.onChange({ type: "status", status, detail });
	}

	private fail(message: string): void {
		this.setStatus("error", message);
	}

	private nextEntryId(): string {
		return `entry-${++this.entryCounter}`;
	}
}

/** Extract plain text from a tool result / partial result payload. */
export function extractContentText(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (value === null || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	const content = record.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const block of content) {
			if (
				block &&
				typeof block === "object" &&
				(block as Record<string, unknown>).type === "text" &&
				typeof (block as Record<string, unknown>).text === "string"
			) {
				parts.push((block as Record<string, unknown>).text as string);
			}
		}
		if (parts.length > 0) return parts.join("\n");
	}
	return undefined;
}

// Re-export useful tool call type alias for the view (keeps imports tidy).
export type { ToolCall };
