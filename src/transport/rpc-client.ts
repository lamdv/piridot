import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type {
	AgentMessage,
	ClearQueueResult,
	CloneResult,
	CompactionResult,
	ForkMessage,
	ForkResult,
	GetAvailableModelsResult,
	GetAvailableThinkingLevelsResult,
	GetCommandsResult,
	GetForkMessagesResult,
	GetMessagesResult,
	ImageContent,
	NewSessionResult,
	PromptResult,
	RpcClientEvent,
	RpcCommand,
	RpcCommandInfo,
	RpcExtensionUIResponse,
	RpcModel,
	RpcResponse,
	RpcSessionState,
	SwitchSessionResult,
} from "./types";

export class RpcError extends Error {
	constructor(
		message: string,
		readonly command?: string,
	) {
		super(message);
		this.name = "RpcError";
	}
}

export interface RpcClientOptions {
	/** Path or name of the pi executable (or a launcher such as flatpak-spawn). */
	cliPath: string;
	/** Arguments inserted before `--mode rpc` (e.g. launcher flags + target command). */
	argsPrefix?: string[];
	/** Extra arguments appended after `--mode rpc`. */
	args?: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** Per-request response timeout (default 30s). */
	requestTimeoutMs?: number;
	/** Grace period after closing stdin before SIGTERM (default 3s). */
	shutdownGraceMs?: number;
	/** Max bytes kept from stderr for diagnostics (default 64 KiB). */
	stderrLimitBytes?: number;
}

export interface RpcExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
	error?: string;
	/** True when exit was initiated by stop(). */
	expected: boolean;
}

export type RpcEventListener = (event: RpcClientEvent) => void;
export type RpcExitListener = (info: RpcExitInfo) => void;
export type RpcProtocolErrorListener = (message: string, raw?: string) => void;

/**
 * Transport abstraction so the plugin could swap the subprocess for a bridge
 * (e.g. WebSocket daemon) later without touching the UI/controller.
 */
export interface PiTransport {
	readonly isRunning: boolean;
	start(): Promise<void>;
	stop(): Promise<void>;
	onEvent(listener: RpcEventListener): () => void;
	onExit(listener: RpcExitListener): () => void;
	onProtocolError(listener: RpcProtocolErrorListener): () => void;
	prompt(
		message: string,
		options?: { images?: ImageContent[]; streamingBehavior?: "steer" | "followUp" },
	): Promise<PromptResult>;
	abort(): Promise<void>;
	clearQueue(): Promise<ClearQueueResult>;
	getState(): Promise<RpcSessionState>;
	getMessages(): Promise<AgentMessage[]>;
	newSession(parentSession?: string): Promise<NewSessionResult>;
	getAvailableModels(): Promise<RpcModel[]>;
	setModel(provider: string, modelId: string): Promise<RpcModel>;
	getAvailableThinkingLevels(): Promise<string[]>;
	setThinkingLevel(level: string): Promise<void>;
	getCommands(): Promise<RpcCommandInfo[]>;
	switchSession(sessionPath: string): Promise<SwitchSessionResult>;
	fork(entryId: string): Promise<ForkResult>;
	getForkMessages(): Promise<ForkMessage[]>;
	clone(): Promise<CloneResult>;
	setSessionName(name: string): Promise<void>;
	compact(customInstructions?: string): Promise<CompactionResult | undefined>;
	respondExtensionUI(response: RpcExtensionUIResponse): Promise<void>;
	getStderrTail(): string;
}

interface PendingRequest {
	command: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const DEFAULT_STDERR_LIMIT_BYTES = 64 * 1024;
const ABORT_TIMEOUT_MS = 120_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Long-lived client for `pi --mode rpc`.
 *
 * Framing is strict JSONL: records are split on LF only (never readline,
 * which also splits on U+2028/U+2029). Stdout is drained continuously.
 * Stderr is diagnostic only and kept in a bounded tail buffer.
 */
export class RpcClient implements PiTransport {
	private child: ChildProcessWithoutNullStreams | null = null;
	private spawned = false;
	private processEnded = true;
	private stopping = false;
	private stopPromise: Promise<void> | null = null;

	private stdoutDecoder: StringDecoder | null = null;
	private stdoutBuffer = "";
	private stderrBuffer = "";

	private writeQueue: Promise<void> = Promise.resolve();
	private requestCounter = 0;
	private readonly pending = new Map<string, PendingRequest>();

	private readonly eventListeners = new Set<RpcEventListener>();
	private readonly exitListeners = new Set<RpcExitListener>();
	private readonly protocolErrorListeners = new Set<RpcProtocolErrorListener>();

	private readonly requestTimeoutMs: number;
	private readonly shutdownGraceMs: number;
	private readonly stderrLimitBytes: number;

	constructor(private readonly options: RpcClientOptions) {
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
		this.stderrLimitBytes = options.stderrLimitBytes ?? DEFAULT_STDERR_LIMIT_BYTES;
	}

	get isRunning(): boolean {
		return this.spawned && !this.processEnded && this.child !== null;
	}

	// ------------------------------------------------------------------------
	// Lifecycle
	// ------------------------------------------------------------------------

	async start(): Promise<void> {
		if (this.child) {
			throw new RpcError("RpcClient is already started");
		}

		this.spawned = false;
		this.processEnded = false;
		this.stopping = false;
		this.stopPromise = null;
		this.stdoutDecoder = new StringDecoder("utf8");
		this.stdoutBuffer = "";
		this.stderrBuffer = "";
		this.writeQueue = Promise.resolve();

		const args = [
			...(this.options.argsPrefix ?? []),
			"--mode",
			"rpc",
			...(this.options.args ?? []),
		];
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(this.options.cliPath, args, {
				cwd: this.options.cwd,
				env: this.options.env ?? process.env,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (err) {
			this.processEnded = true;
			throw new RpcError(
				`Failed to start pi: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		this.child = child;

		child.stdout.on("data", (chunk: Buffer) => this.handleStdout(chunk));
		child.stderr.on("data", (chunk: Buffer) => this.handleStderr(chunk));

		child.on("error", (err: Error) => {
			if (!this.spawned) return; // startup failure handled below
			this.handleProcessEnd({
				code: null,
				signal: null,
				error: err.message,
				expected: this.stopping,
			});
		});
		child.on("exit", (code, signal) => {
			this.handleProcessEnd({
				code,
				signal,
				expected: this.stopping,
			});
		});

		await new Promise<void>((resolve, reject) => {
			const onSpawn = (): void => {
				cleanup();
				this.spawned = true;
				resolve();
			};
			const onError = (err: Error): void => {
				cleanup();
				this.child = null;
				this.processEnded = true;
				reject(new RpcError(`Failed to start pi: ${err.message}`));
			};
			const cleanup = (): void => {
				child.off("spawn", onSpawn);
				child.off("error", onError);
			};
			child.once("spawn", onSpawn);
			child.once("error", onError);
		});
	}

	/**
	 * Orderly shutdown: close stdin, wait for exit, then SIGTERM, then SIGKILL.
	 * Never rejects.
	 */
	async stop(): Promise<void> {
		const child = this.child;
		if (!child) return;
		if (this.stopPromise) return this.stopPromise;

		this.stopping = true;
		const promise = (async (): Promise<void> => {
			try {
				if (!child.stdin.destroyed) child.stdin.end();
			} catch {
				// ignore: child may already be gone
			}

			if (await this.waitForExit(child, this.shutdownGraceMs)) return;

			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			if (await this.waitForExit(child, 1_000)) return;

			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
			await this.waitForExit(child, 1_000);
		})();

		this.stopPromise = promise;
		try {
			await promise;
		} finally {
			this.stopPromise = null;
			this.stopping = false;
		}
	}

	private waitForExit(
		child: ChildProcessWithoutNullStreams,
		timeoutMs: number,
	): Promise<boolean> {
		if (this.processEnded || child.exitCode !== null || child.signalCode !== null) {
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			const onExit = (): void => {
				clearTimeout(timer);
				resolve(true);
			};
			const timer = setTimeout(() => {
				child.off("exit", onExit);
				resolve(false);
			}, timeoutMs);
			child.once("exit", onExit);
		});
	}

	private handleProcessEnd(info: RpcExitInfo): void {
		if (this.processEnded) return;
		this.processEnded = true;
		this.spawned = false;
		this.child = null;

		this.flushStdout();

		const reason = this.describeExit(info);
		const pending = [...this.pending.values()];
		this.pending.clear();
		for (const req of pending) {
			clearTimeout(req.timer);
			req.reject(new RpcError(reason, req.command));
		}

		for (const listener of [...this.exitListeners]) {
			try {
				listener(info);
			} catch (err) {
				console.error("[piridot] exit listener threw", err);
			}
		}
	}

	private describeExit(info: RpcExitInfo): string {
		if (info.error) return `Pi process error: ${info.error}`;
		const parts: string[] = [];
		if (info.code !== null) parts.push(`code ${info.code}`);
		if (info.signal !== null) parts.push(`signal ${info.signal}`);
		return `Pi process exited (${parts.join(", ") || "unknown reason"})`;
	}

	// ------------------------------------------------------------------------
	// Subscriptions
	// ------------------------------------------------------------------------

	onEvent(listener: RpcEventListener): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	onExit(listener: RpcExitListener): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	onProtocolError(listener: RpcProtocolErrorListener): () => void {
		this.protocolErrorListeners.add(listener);
		return () => this.protocolErrorListeners.delete(listener);
	}

	getStderrTail(): string {
		return this.stderrBuffer;
	}

	// ------------------------------------------------------------------------
	// Typed commands
	// ------------------------------------------------------------------------

	prompt(
		message: string,
		options: {
			images?: ImageContent[];
			streamingBehavior?: "steer" | "followUp";
		} = {},
	): Promise<PromptResult> {
		const command: RpcCommand = { type: "prompt", message };
		if (options.images && options.images.length > 0) command.images = options.images;
		if (options.streamingBehavior) command.streamingBehavior = options.streamingBehavior;
		return this.request<PromptResult>(command);
	}

	abort(): Promise<void> {
		return this.request<void>({ type: "abort" }, { timeoutMs: ABORT_TIMEOUT_MS });
	}

	clearQueue(): Promise<ClearQueueResult> {
		return this.request<ClearQueueResult>({ type: "clear_queue" });
	}

	getState(): Promise<RpcSessionState> {
		return this.request<RpcSessionState>({ type: "get_state" });
	}

	async getMessages(): Promise<AgentMessage[]> {
		const result = await this.request<GetMessagesResult>({ type: "get_messages" });
		return result?.messages ?? [];
	}

	newSession(parentSession?: string): Promise<NewSessionResult> {
		const command: RpcCommand = { type: "new_session" };
		if (parentSession) command.parentSession = parentSession;
		return this.request<NewSessionResult>(command);
	}

	async getAvailableModels(): Promise<RpcModel[]> {
		const result = await this.request<GetAvailableModelsResult>({
			type: "get_available_models",
		});
		return result?.models ?? [];
	}

	setModel(provider: string, modelId: string): Promise<RpcModel> {
		return this.request<RpcModel>({ type: "set_model", provider, modelId });
	}

	async getAvailableThinkingLevels(): Promise<string[]> {
		const result = await this.request<GetAvailableThinkingLevelsResult>({
			type: "get_available_thinking_levels",
		});
		return result?.levels ?? [];
	}

	async setThinkingLevel(level: string): Promise<void> {
		await this.request<void>({ type: "set_thinking_level", level });
	}

	async getCommands(): Promise<RpcCommandInfo[]> {
		const result = await this.request<GetCommandsResult>({ type: "get_commands" });
		return result?.commands ?? [];
	}

	switchSession(sessionPath: string): Promise<SwitchSessionResult> {
		return this.request<SwitchSessionResult>({
			type: "switch_session",
			sessionPath,
		});
	}

	fork(entryId: string): Promise<ForkResult> {
		return this.request<ForkResult>({ type: "fork", entryId });
	}

	async getForkMessages(): Promise<ForkMessage[]> {
		const result = await this.request<GetForkMessagesResult>({
			type: "get_fork_messages",
		});
		return result?.messages ?? [];
	}

	clone(): Promise<CloneResult> {
		return this.request<CloneResult>({ type: "clone" });
	}

	async setSessionName(name: string): Promise<void> {
		await this.request<void>({ type: "set_session_name", name });
	}

	async compact(customInstructions?: string): Promise<CompactionResult | undefined> {
		const command: RpcCommand = { type: "compact" };
		if (customInstructions && customInstructions.trim()) {
			command.customInstructions = customInstructions.trim();
		}
		return this.request<CompactionResult | undefined>(command);
	}

	async respondExtensionUI(response: RpcExtensionUIResponse): Promise<void> {
		await this.enqueueWrite(JSON.stringify(response) + "\n");
	}

	// ------------------------------------------------------------------------
	// Request/response correlation
	// ------------------------------------------------------------------------

	request<T = unknown>(
		command: RpcCommand,
		options: { timeoutMs?: number } = {},
	): Promise<T> {
		if (!this.isRunning) {
			return Promise.reject(new RpcError("Pi process is not running", command.type));
		}

		const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
		const id = `req-${++this.requestCounter}`;
		const record = { ...command, id };
		const line = JSON.stringify(record) + "\n";

		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (!this.pending.delete(id)) return;
				reject(
					new RpcError(
						`Request "${command.type}" timed out after ${timeoutMs}ms`,
						command.type,
					),
				);
			}, timeoutMs);

			this.pending.set(id, {
				command: command.type,
				resolve: resolve as (value: unknown) => void,
				reject,
				timer,
			});

			this.enqueueWrite(line).catch((err: unknown) => {
				const req = this.pending.get(id);
				if (!req) return;
				this.pending.delete(id);
				clearTimeout(req.timer);
				req.reject(err instanceof Error ? err : new Error(String(err)));
			});
		});
	}

	// ------------------------------------------------------------------------
	// stdin writing (respects backpressure)
	// ------------------------------------------------------------------------

	private enqueueWrite(line: string): Promise<void> {
		const task = this.writeQueue.then(() => this.writeLine(line));
		// Keep the queue alive even if one write fails.
		this.writeQueue = task.catch(() => undefined);
		return task;
	}

	private writeLine(line: string): Promise<void> {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) {
			return Promise.reject(new RpcError("Pi process is not running"));
		}

		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const cleanup = (): void => {
				stdin.off("error", onError);
				stdin.off("drain", onDrain);
			};
			const done = (err?: Error): void => {
				if (settled) return;
				settled = true;
				cleanup();
				if (err) reject(err);
				else resolve();
			};
			const onError = (err: Error): void => done(err);
			const onDrain = (): void => done();

			stdin.once("error", onError);
			try {
				const flushed = stdin.write(line, "utf8");
				if (flushed) done();
				else stdin.once("drain", onDrain);
			} catch (err) {
				done(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	// ------------------------------------------------------------------------
	// stdout parsing (strict LF JSONL)
	// ------------------------------------------------------------------------

	private handleStdout(chunk: Buffer): void {
		const decoder = this.stdoutDecoder;
		if (!decoder) return;
		this.stdoutBuffer += decoder.write(chunk);
		this.drainStdoutLines();
	}

	private drainStdoutLines(): void {
		let newlineIndex = this.stdoutBuffer.indexOf("\n");
		while (newlineIndex !== -1) {
			let line = this.stdoutBuffer.slice(0, newlineIndex);
			this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line.length > 0) this.handleLine(line);
			newlineIndex = this.stdoutBuffer.indexOf("\n");
		}
	}

	private flushStdout(): void {
		if (this.stdoutDecoder) {
			this.stdoutBuffer += this.stdoutDecoder.end();
			this.stdoutDecoder = null;
		}
		this.drainStdoutLines();
		const rest = this.stdoutBuffer.trim();
		this.stdoutBuffer = "";
		if (rest.length > 0) this.handleLine(rest);
	}

	private handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.emitProtocolError("Failed to parse stdout record as JSON", line);
			return;
		}
		if (!isRecord(parsed) || typeof parsed.type !== "string") {
			this.emitProtocolError("Stdout record is not a typed JSON object", line);
			return;
		}
		this.handleRecord(parsed);
	}

	private handleRecord(record: Record<string, unknown>): void {
		if (record.type === "response") {
			this.handleResponse(record as unknown as RpcResponse);
			return;
		}
		this.emitEvent(record as unknown as RpcClientEvent);
	}

	private handleResponse(response: RpcResponse): void {
		const id = response.id;
		if (id !== undefined) {
			const req = this.pending.get(id);
			if (req) {
				this.pending.delete(id);
				clearTimeout(req.timer);
				if (response.success) {
					req.resolve(response.data);
				} else {
					req.reject(
						new RpcError(
							response.error ?? `Command "${response.command}" failed`,
							response.command,
						),
					);
				}
				return;
			}
		}

		if (response.command === "parse" && !response.success) {
			this.emitProtocolError(response.error ?? "Pi failed to parse a command");
			return;
		}

		this.emitProtocolError(
			`Unexpected response for command "${response.command}"`,
		);
	}

	private handleStderr(chunk: Buffer): void {
		this.stderrBuffer += chunk.toString("utf8");
		if (this.stderrBuffer.length > this.stderrLimitBytes) {
			this.stderrBuffer = this.stderrBuffer.slice(
				this.stderrBuffer.length - this.stderrLimitBytes,
			);
		}
	}

	// ------------------------------------------------------------------------
	// listener dispatch
	// ------------------------------------------------------------------------

	private emitEvent(event: RpcClientEvent): void {
		for (const listener of [...this.eventListeners]) {
			try {
				listener(event);
			} catch (err) {
				console.error("[piridot] event listener threw", err);
			}
		}
	}

	private emitProtocolError(message: string, raw?: string): void {
		for (const listener of [...this.protocolErrorListeners]) {
			try {
				listener(message, raw);
			} catch (err) {
				console.error("[piridot] protocol error listener threw", err);
			}
		}
	}
}
