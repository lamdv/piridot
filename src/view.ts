import {
	Component,
	FileSystemAdapter,
	ItemView,
	MarkdownRenderer,
	Notice,
	setIcon,
	WorkspaceLeaf,
	type ViewStateResult,
} from "obsidian";
import type PiridotPlugin from "./main";
import { buildEnv } from "./pi-binary";
import { SlashPopover, type SlashPopoverItem } from "./slash-popover";
import { isVaultSessionFile, sessionDisplayName } from "./vault-sessions";
import {
	SessionController,
	type ChatEntry,
	type SessionChange,
	type SessionStatus,
} from "./session";
import type {
	AssistantMessage,
	ImageContent,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "./transport/types";

export const VIEW_TYPE_PIRIDOT = "piridot";

interface EntryRenderState {
	el: HTMLElement;
	entry: ChatEntry;
	component: Component | null;
	timer: ReturnType<typeof setTimeout> | null;
	version: number;
}

const STREAM_RENDER_INTERVAL_MS = 50;
const BOTTOM_TOLERANCE_PX = 4;
const TOOL_OUTPUT_MAX_CHARS = 4000;

const BUILTIN_SLASH_COMMANDS: { name: string; description: string; usage: string }[] = [
	{ name: "model", description: "Switch model", usage: "/model [query]" },
	{ name: "thinking", description: "Set thinking level", usage: "/thinking [level]" },
	{ name: "sessions", description: "Switch vault-local session", usage: "/sessions" },
	{ name: "new", description: "Start a new session", usage: "/new" },
	{ name: "rename", description: "Rename current session", usage: "/rename <name>" },
	{ name: "compact", description: "Compact conversation context", usage: "/compact [instructions]" },
	{ name: "fork", description: "Fork from an earlier message", usage: "/fork" },
	{ name: "clone", description: "Clone current branch", usage: "/clone" },
];

const BUILTIN_NAMES = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));

export class PiridotView extends ItemView {
	private controller: SessionController | null = null;

	private headerTitleEl!: HTMLElement;
	private modelStripEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private stopButtonEl!: HTMLButtonElement;
	private newChatButtonEl!: HTMLButtonElement;
	private attachButtonEl!: HTMLButtonElement;
	private bannerEl!: HTMLElement;
	private bannerTextEl!: HTMLElement;
	private restartButtonEl!: HTMLButtonElement;
	private messagesEl!: HTMLElement;
	private inputEl!: HTMLTextAreaElement;
	private sendButtonEl!: HTMLButtonElement;
	private slashPopover!: SlashPopover;
	private slashCommand: string | null = null;

	private readonly entryStates = new Map<string, EntryRenderState>();
	private readonly thinkingOpen = new Map<string, boolean>();
	private readonly toolOpen = new Map<string, boolean>();

	private currentStatus: SessionStatus = "stopped";
	private pendingSteering: string[] = [];
	private pendingFollowUp: string[] = [];
	private closed = false;

	/** Sticky-follow state: true = keep pinned to the newest output. */
	private stickToBottom = true;
	/** Last scrollTop we set programmatically, to ignore our own scroll events. */
	private lastProgrammaticScrollTop: number | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: PiridotPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_PIRIDOT;
	}

	getDisplayText(): string {
		return this.controller?.sessionName ?? "Piridot";
	}

	getIcon(): string {
		return "message-square";
	}

	// ------------------------------------------------------------------------
	// lifecycle & view state
	// ------------------------------------------------------------------------

	getState(): Record<string, unknown> {
		return {
			sessionFile: this.controller?.sessionFile,
			launchNonce: this.plugin.launchNonce,
		};
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		await super.setState(state, result);
		const stored = (state ?? {}) as {
			sessionFile?: string;
			launchNonce?: string;
		};
		// Within the same Obsidian launch resume the view's session. On a fresh
		// launch only resume when the resumeLastSession setting is on.
		let resume: string | undefined;
		if (stored.sessionFile && stored.launchNonce === this.plugin.launchNonce) {
			resume = stored.sessionFile;
		} else {
			resume = await this.plugin.getResumeSessionFile();
		}
		if (resume) {
			const valid = await isVaultSessionFile(this.plugin.getVaultRoot(), resume);
			if (!valid) resume = undefined;
		}
		await this.startSession(resume);
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		try {
			this.buildLayout();
		} catch (err) {
			console.error("[piridot] failed to open view", err);
			this.contentEl.empty();
			this.contentEl.createDiv({
				cls: "piridot-placeholder",
				text: `Piridot failed to open: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	async onClose(): Promise<void> {
		this.closed = true;
		for (const state of this.entryStates.values()) {
			this.disposeEntryState(state);
		}
		this.entryStates.clear();
		this.thinkingOpen.clear();
		this.toolOpen.clear();

		const controller = this.controller;
		this.controller = null;
		if (controller) await controller.dispose();

		this.contentEl.empty();
	}

	private async startSession(sessionFile?: string): Promise<void> {
		if (this.controller || this.closed) return;
		const controller = new SessionController({
			cliPath: this.plugin.settings.piBinaryPath,
			cwd: this.getVaultRoot(),
			env: buildEnv(),
			sessionFile,
			onChange: (change) => this.handleChange(change),
			onNotify: (message, notifyType) => {
				new Notice(message, notifyType === "error" ? 8000 : 4000);
			},
		});
		this.controller = controller;
		void controller.start().catch((err: unknown) => {
			console.error("[piridot] failed to start session", err);
		});
	}

	// ------------------------------------------------------------------------
	// layout
	// ------------------------------------------------------------------------

	private buildLayout(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass("piridot-view");

		const header = root.createDiv({ cls: "piridot-header" });
		this.headerTitleEl = header.createDiv({
			cls: "piridot-header-title",
			text: "Piridot",
		});
		this.statusEl = header.createDiv({
			cls: "piridot-status",
			text: "Starting…",
		});

		const actions = header.createDiv({ cls: "piridot-header-actions" });
		this.stopButtonEl = this.createActionButton(
			actions,
			"square",
			"Stop (Esc)",
			() => void this.handleInterrupt(),
		);
		this.stopButtonEl.addClass("is-stop");
		this.stopButtonEl.hide();
		this.newChatButtonEl = this.createActionButton(actions, "plus", "New chat", () => {
			void this.handleNewChat();
		});
		this.attachButtonEl = this.createActionButton(
			actions,
			"paperclip",
			"Attach current note",
			() => this.attachCurrentNote(),
		);
		this.newChatButtonEl.disabled = true;
		this.attachButtonEl.disabled = true;

		this.modelStripEl = root.createDiv({ cls: "piridot-model-strip" });

		this.bannerEl = root.createDiv({ cls: "piridot-banner" });
		this.bannerTextEl = this.bannerEl.createDiv({
			cls: "piridot-banner-text",
		});
		this.restartButtonEl = this.bannerEl.createEl("button", {
			cls: "piridot-banner-restart",
			text: "Restart",
		});
		this.restartButtonEl.addEventListener("click", () => {
			void this.handleRestart();
		});
		this.bannerEl.hide();

		this.messagesEl = root.createDiv({ cls: "piridot-messages" });
		this.messagesEl.addEventListener("scroll", () => this.handleMessagesScroll());
		this.messagesEl.addEventListener(
			"wheel",
			(event: WheelEvent) => {
				// Explicit upward scroll disables sticky-follow immediately.
				if (event.deltaY < 0) this.stickToBottom = false;
			},
			{ passive: true },
		);

		const composer = root.createDiv({ cls: "piridot-composer" });
		this.inputEl = composer.createEl("textarea", {
			cls: "piridot-input",
			attr: {
				placeholder: "Message Pi…",
				rows: "3",
				spellcheck: "false",
			},
		});
		this.sendButtonEl = composer.createEl("button", {
			cls: "piridot-send",
			text: "Send",
		});
		this.slashPopover = new SlashPopover(composer, () => {
			this.slashCommand = null;
		});
		this.setComposerEnabled(false);

		this.inputEl.addEventListener("keydown", (event: KeyboardEvent) => {
			if (this.slashPopover.isOpen && this.slashPopover.handleKeyDown(event)) {
				return;
			}
			if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				void this.send();
			}
		});
		this.inputEl.addEventListener("input", () => this.handleComposerInput());
		this.inputEl.addEventListener("focus", () => {
			if (this.inputEl.value.startsWith("/") && !this.slashPopover.isOpen) {
				this.handleComposerInput();
			}
		});
		this.contentEl.addEventListener("keydown", (event: KeyboardEvent) => {
			if (event.key === "Escape" && this.controller?.isBusy) {
				event.preventDefault();
				event.stopPropagation();
				void this.handleInterrupt();
			}
		});
		this.sendButtonEl.addEventListener("click", () => {
			void this.send();
		});
	}

	private createActionButton(
		parent: HTMLElement,
		icon: string,
		label: string,
		onClick: () => void,
	): HTMLButtonElement {
		const button = parent.createEl("button", {
			cls: "clickable-icon piridot-action",
		});
		setIcon(button, icon);
		button.setAttribute("aria-label", label);
		button.setAttribute("title", label);
		button.addEventListener("click", onClick);
		return button;
	}

	// ------------------------------------------------------------------------
	// session changes
	// ------------------------------------------------------------------------

	private handleChange(change: SessionChange): void {
		switch (change.type) {
			case "reset": {
				this.resetEntries(change.entries);
				break;
			}
			case "entry": {
				this.handleEntry(change.entry);
				break;
			}
			case "status": {
				this.applyStatus(change.status, change.detail);
				break;
			}
			case "session": {
				this.headerTitleEl.setText(change.name || "Piridot");
				if ("file" in change) {
					void this.plugin.recordSessionFile(change.file);
				}
				break;
			}
			case "control": {
				this.refreshControlStrip();
				break;
			}
			case "error": {
				new Notice(change.message, 6000);
				break;
			}
			case "tool": {
				this.refreshToolEntry(change.tool.toolCallId);
				break;
			}
			case "notice": {
				this.addSystemRow(change.message);
				break;
			}
			case "queue": {
				this.pendingSteering = change.steering;
				this.pendingFollowUp = change.followUp;
				this.refreshStatusLabel();
				break;
			}
		}
	}

	private applyStatus(status: SessionStatus, detail?: string): void {
		this.currentStatus = status;
		this.refreshControlStrip();
		this.statusEl.toggleClass("is-error", status === "error");
		this.statusEl.toggleClass("is-streaming", status === "streaming");
		this.refreshStatusLabel();

		const ready = status === "ready";
		const streaming = status === "streaming";
		const editable = ready || streaming;

		this.setComposerEnabled(editable);
		this.inputEl.setAttribute(
			"placeholder",
			streaming ? "Steer Pi…" : "Message Pi…",
		);

		this.stopButtonEl.toggle(streaming);
		this.stopButtonEl.disabled = !streaming;
		this.newChatButtonEl.disabled = !editable;
		this.attachButtonEl.disabled = !editable;

		if (status === "error") {
			this.showBanner(detail || "Pi process failed.");
		} else {
			this.bannerEl.hide();
		}
	}

	private refreshStatusLabel(): void {
		const labels: Record<SessionStatus, string> = {
			starting: "Starting…",
			ready: "Ready",
			streaming: "Streaming…",
			error: "Error",
			stopped: "Stopped",
		};
		let text = labels[this.currentStatus];
		const queued = this.pendingSteering.length + this.pendingFollowUp.length;
		if (this.currentStatus === "streaming" && queued > 0) {
			text += ` (+${queued} queued)`;
		}
		this.statusEl.setText(text);
	}

	private setComposerEnabled(enabled: boolean): void {
		this.inputEl.disabled = !enabled;
		this.sendButtonEl.disabled = !enabled;
	}

	private showBanner(message: string): void {
		this.bannerTextEl.setText(message);
		this.bannerEl.show();
	}

	private addSystemRow(message: string): void {
		this.messagesEl.createDiv({ cls: "piridot-system-row", text: message });
		this.followBottom();
	}

	private refreshControlStrip(): void {
		const controller = this.controller;
		this.modelStripEl.empty();
		if (!controller) return;

		const modelLine = this.modelStripEl.createDiv({ cls: "piridot-model-line" });
		if (controller.model) {
			modelLine.setText(`${controller.model.provider} · ${controller.model.name}`);
		} else if (controller.status !== "starting") {
			modelLine.setText("No model");
		}
		if (controller.thinkingLevel) {
			this.modelStripEl.createDiv({
				cls: "piridot-thinking-line",
				text: controller.thinkingLevel,
			});
		}
	}

	// ------------------------------------------------------------------------
	// slash popover
	// ------------------------------------------------------------------------

	private getSlashInputParts(): { token: string; arg: string } {
		const value = this.inputEl.value;
		if (!value.startsWith("/")) return { token: "", arg: "" };
		const rest = value.slice(1);
		const match = /^(\S*)(?:\s([\s\S]*))?$/.exec(rest);
		return {
			token: match?.[1] ?? "",
			arg: (match?.[2] ?? "").trim(),
		};
	}

	private handleComposerInput(): void {
		const value = this.inputEl.value;
		if (!value.startsWith("/") || value.includes("\n")) {
			if (this.slashPopover.isOpen) this.closeSlash();
			return;
		}
		const { token, arg } = this.getSlashInputParts();
		const hasSpace = /^\S*\s/.test(value.slice(1));

		if (this.slashCommand) {
			if (token !== this.slashCommand) {
				this.slashCommand = null;
				this.openTopLevelSlash(token);
				return;
			}
			this.slashPopover.setQuery(arg);
			return;
		}

		if (hasSpace && !BUILTIN_NAMES.has(token)) {
			// Inserted Pi commands (or unknown commands) take arguments via prompt.
			this.closeSlash();
			return;
		}
		this.openTopLevelSlash(token);
	}

	private openTopLevelSlash(query: string): void {
		const items: SlashPopoverItem[] = BUILTIN_SLASH_COMMANDS.map((command) => ({
			id: `builtin:${command.name}`,
			label: `/${command.name}`,
			hint: `${command.description} — ${command.usage}`,
			detail: "built-in",
			onSelect: () => this.handleBuiltinSelection(command.name),
		}));

		const controller = this.controller;
		if (controller) {
			for (const command of controller.commands) {
				const sourceLabel = command.source || "command";
				const scope = command.sourceInfo?.scope;
				items.push({
					id: `pi:${command.name}`,
					label: `/${command.name}`,
					hint: command.description || `${sourceLabel} command`,
					detail: scope ? `${sourceLabel} · ${scope}` : sourceLabel,
					onSelect: () => this.insertPiCommand(command.name),
				});
			}
		}

		this.slashPopover.open(items, query, "No matching commands");
	}

	private insertPiCommand(name: string): void {
		this.closeSlash();
		this.inputEl.value = `/${name} `;
		const cursor = this.inputEl.value.length;
		this.inputEl.focus();
		this.inputEl.setSelectionRange(cursor, cursor);
	}

	private handleBuiltinSelection(name: string): void {
		const { arg } = this.getSlashInputParts();
		switch (name) {
			case "model":
			case "thinking":
			case "sessions":
			case "fork": {
				if (!arg) {
					this.inputEl.value = `/${name} `;
					const cursor = this.inputEl.value.length;
					this.inputEl.setSelectionRange(cursor, cursor);
				}
				this.slashCommand = name;
				void this.loadNestedPicker(name, arg);
				return;
			}
			case "new": {
				void this.runSlashAction("New session", async () => {
					await this.requireController().newSession();
					this.finishSlash();
				});
				return;
			}
			case "clone": {
				void this.runSlashAction("Clone session", async () => {
					await this.requireController().clone();
					this.finishSlash();
				});
				return;
			}
			case "rename": {
				if (!arg) {
					new Notice("Piridot: usage /rename <name>", 4000);
					return;
				}
				void this.runSlashAction("Rename session", async () => {
					await this.requireController().setSessionName(arg);
					this.finishSlash();
				});
				return;
			}
			case "compact": {
				void this.runSlashAction("Compact", async () => {
					await this.requireController().compact(arg || undefined);
					this.finishSlash();
				});
				return;
			}
		}
	}

	private async loadNestedPicker(name: string, query: string): Promise<void> {
		const controller = this.requireController();
		this.slashPopover.open(
			[{ id: "loading", label: "Loading…", onSelect: () => undefined }],
			query,
			"Nothing to pick",
		);
		try {
			let items: SlashPopoverItem[] = [];
			if (name === "model") {
				const models = await controller.refreshModels();
				items = models.map((model) => ({
					id: `model:${model.provider}:${model.id}`,
					label: `${model.provider} · ${model.name}`,
					hint: model.id,
					detail:
						controller.model?.provider === model.provider &&
						controller.model?.id === model.id
							? "current"
							: undefined,
					onSelect: async () => {
						await this.runSlashAction("Switch model", async () => {
							await controller.setModel(model.provider, model.id);
							this.finishSlash();
						});
					},
				}));
			} else if (name === "thinking") {
				const levels = await controller.listThinkingLevels();
				items = levels.map((level) => ({
					id: `thinking:${level}`,
					label: level,
					hint: level === controller.thinkingLevel ? "current" : undefined,
					detail: "thinking level",
					onSelect: async () => {
						await this.runSlashAction("Set thinking level", async () => {
							await controller.setThinkingLevel(level);
							this.finishSlash();
						});
					},
				}));
			} else if (name === "sessions") {
				const sessions = await controller.listVaultSessions();
				items = sessions.map((session) => ({
					id: `session:${session.path}`,
					label: sessionDisplayName(session),
					hint: `${formatSessionDate(session.timestamp, session.mtimeMs)} · ${session.messageCount} msg${session.messageCount === 1 ? "" : "s"} · ${formatBytes(session.sizeBytes)}`,
					detail: session.path === controller.sessionFile ? "current" : undefined,
					onSelect: async () => {
						await this.runSlashAction("Switch session", async () => {
							await controller.switchSession(session.path);
							this.finishSlash();
						});
					},
				}));
			} else if (name === "fork") {
				const messages = await controller.forkMessages();
				items = messages.map((message) => ({
					id: `fork:${message.entryId}`,
					label: summarizeText(message.text),
					hint: message.entryId,
					detail: "fork point",
					onSelect: async () => {
						await this.runSlashAction("Fork session", async () => {
							const result = await controller.fork(message.entryId);
							this.finishSlash();
							if (result?.text) {
								this.inputEl.value = result.text;
								const cursor = result.text.length;
								this.inputEl.focus();
								this.inputEl.setSelectionRange(cursor, cursor);
							}
						});
					},
				}));
			}
			if (this.slashCommand !== name) return;
			const emptyText =
				name === "sessions"
					? "No vault-local sessions found"
					: name === "fork"
						? "No forkable messages"
						: "No matches";
			this.slashPopover.open(items, this.getSlashInputParts().arg, emptyText);
		} catch (err) {
			this.finishSlash();
			this.notifyError(err);
		}
	}

	private requireController(): SessionController {
		const controller = this.controller;
		if (!controller) throw new Error("Pi is not running.");
		return controller;
	}

	private async runSlashAction(label: string, fn: () => Promise<void>): Promise<void> {
		try {
			await fn();
		} catch (err) {
			this.notifyError(err, label);
		}
	}

	private notifyError(err: unknown, label?: string): void {
		const message = err instanceof Error ? err.message : String(err);
		new Notice(`Piridot${label ? ` (${label})` : ""}: ${message}`, 8000);
	}

	private closeSlash(): void {
		this.slashCommand = null;
		this.slashPopover.close();
	}

	private finishSlash(): void {
		this.closeSlash();
		this.inputEl.value = "";
		this.inputEl.focus();
	}

	// ------------------------------------------------------------------------
	// actions
	// ------------------------------------------------------------------------

	private async send(): Promise<void> {
		const controller = this.controller;
		if (
			!controller ||
			(controller.status !== "ready" && controller.status !== "streaming")
		) {
			return;
		}

		const text = this.inputEl.value.trim();
		if (!text) return;

		this.stickToBottom = true;
		this.inputEl.value = "";
		try {
			await controller.prompt(text);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			new Notice(`Piridot: ${message}`, 8000);
			if (!this.inputEl.value) this.inputEl.value = text;
		}
	}

	private async handleInterrupt(): Promise<void> {
		const controller = this.controller;
		if (!controller || controller.status !== "streaming") return;
		try {
			const restored = await controller.interrupt();
			if (restored.length > 0) {
				const queuedText = restored.join("\n");
				this.inputEl.value = this.inputEl.value
					? `${this.inputEl.value}\n${queuedText}`
					: queuedText;
				this.inputEl.focus();
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			new Notice(`Piridot: ${message}`, 8000);
		}
	}

	private async handleNewChat(): Promise<void> {
		const controller = this.controller;
		if (!controller) return;
		try {
			await controller.newSession();
			this.inputEl.value = "";
			this.inputEl.focus();
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			new Notice(`Piridot: ${message}`, 8000);
		}
	}

	private async handleRestart(): Promise<void> {
		const controller = this.controller;
		if (!controller) return;
		this.bannerEl.hide();
		try {
			await controller.restart();
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			new Notice(`Piridot: ${message}`, 8000);
		}
	}

	private attachCurrentNote(): void {
		if (this.inputEl.disabled) return;
		const file = this.app.workspace.getActiveFile();
		if (!file) {
			new Notice("Piridot: no active note to attach.");
			return;
		}
		const insert = `@${file.path} `;
		const input = this.inputEl;
		const start = input.selectionStart ?? input.value.length;
		const end = input.selectionEnd ?? input.value.length;
		input.value = input.value.slice(0, start) + insert + input.value.slice(end);
		const cursor = start + insert.length;
		input.focus();
		input.setSelectionRange(cursor, cursor);
	}

	// ------------------------------------------------------------------------
	// entry rendering
	// ------------------------------------------------------------------------

	private resetEntries(entries: ChatEntry[]): void {
		for (const state of this.entryStates.values()) {
			this.disposeEntryState(state);
		}
		this.entryStates.clear();
		this.thinkingOpen.clear();
		this.toolOpen.clear();
		this.messagesEl.empty();
		this.stickToBottom = true;

		for (const entry of entries) {
			this.handleEntry(entry);
		}
		this.scrollToBottom();
	}

	private handleEntry(entry: ChatEntry): void {
		let state = this.entryStates.get(entry.id);
		if (!state) {
			const el = this.messagesEl.createDiv({ cls: "piridot-entry" });
			state = {
				el,
				entry,
				component: null,
				timer: null,
				version: 0,
			};
			this.entryStates.set(entry.id, state);
			this.applyEntryClasses(state, entry);
		} else {
			state.entry = entry;
		}

		// Tool results are folded into the matching tool-call card.
		if (entry.message.role === "toolResult") {
			this.refreshToolEntry(entry.message.toolCallId);
			if (this.hasToolCallInEntries(entry.message.toolCallId)) {
				state.el.empty();
				state.el.hide();
				return;
			}
		}

		if (entry.streaming) {
			if (state.timer === null) {
				state.timer = setTimeout(() => {
					state!.timer = null;
					this.renderEntry(state!.entry, state!);
					this.followBottom();
				}, STREAM_RENDER_INTERVAL_MS);
			}
			return;
		}

		if (state.timer !== null) {
			clearTimeout(state.timer);
			state.timer = null;
		}
		this.renderEntry(entry, state);
		this.followBottom();
	}

	private refreshToolEntry(toolCallId: string): void {
		for (const state of this.entryStates.values()) {
			const message = state.entry.message;
			if (
				message.role === "assistant" &&
				message.content.some(
					(block) => block.type === "toolCall" && block.id === toolCallId,
				)
			) {
				if (state.timer !== null) {
					clearTimeout(state.timer);
					state.timer = null;
				}
				this.renderEntry(state.entry, state);
				this.followBottom();
			}
		}
	}

	private hasToolCallInEntries(toolCallId: string): boolean {
		const entries = this.controller?.entries ?? [];
		for (const entry of entries) {
			const message = entry.message;
			if (
				message.role === "assistant" &&
				message.content.some(
					(block) => block.type === "toolCall" && block.id === toolCallId,
				)
			) {
				return true;
			}
		}
		return false;
	}

	private findToolResultMessage(
		toolCallId: string,
	): ToolResultMessage | undefined {
		const entries = this.controller?.entries ?? [];
		for (const entry of entries) {
			const message = entry.message;
			if (message.role === "toolResult" && message.toolCallId === toolCallId) {
				return message;
			}
		}
		return undefined;
	}

	private applyEntryClasses(state: EntryRenderState, entry: ChatEntry): void {
		state.el.className = "piridot-entry";
		state.el.addClass(`is-${entry.message.role}`);
		if (entry.streaming) state.el.addClass("is-streaming");
	}

	private renderEntry(entry: ChatEntry, state: EntryRenderState): void {
		this.applyEntryClasses(state, entry);
		state.el.show();

		if (state.component) {
			this.removeChild(state.component);
			state.component.unload();
			state.component = null;
		}
		state.el.empty();

		const component = new Component();
		this.addChild(component);
		state.component = component;
		const version = ++state.version;

		const message = entry.message;
		switch (message.role) {
			case "user": {
				this.renderUserMessage(state.el, message.content);
				break;
			}
			case "assistant": {
				this.renderAssistantMessage(
					state,
					message,
					component,
					version,
					entry.streaming,
				);
				break;
			}
			case "toolResult": {
				this.renderToolResult(state.el, message.toolName, message.content);
				break;
			}
			case "bashExecution": {
				this.renderBashExecution(
					state.el,
					message.command,
					message.output,
					message.exitCode,
				);
				break;
			}
			case "system": {
				this.renderPlainBlock(state.el, "system", textOnly(message.content));
				break;
			}
			case "branchSummary": {
				this.renderPlainBlock(state.el, "branch summary", message.summary);
				break;
			}
			case "compactionSummary": {
				this.renderPlainBlock(
					state.el,
					"compaction summary",
					message.summary,
				);
				break;
			}
			case "custom": {
				this.renderPlainBlock(
					state.el,
					message.customType || "custom",
					textOnly(message.content),
				);
				break;
			}
			default: {
				this.renderPlainBlock(
					state.el,
					"message",
					JSON.stringify(message).slice(0, 1000),
				);
			}
		}
	}

	private renderUserMessage(
		container: HTMLElement,
		content: string | (TextContent | ImageContent)[],
	): void {
		const bubble = container.createDiv({ cls: "piridot-bubble piridot-user-bubble" });
		const blocks =
			typeof content === "string"
				? [{ type: "text" as const, text: content }]
				: content;
		for (const block of blocks) {
			if (block.type === "text") {
				bubble.createDiv({ cls: "piridot-user-text", text: block.text });
			} else if (block.type === "image") {
				const img = bubble.createEl("img", { cls: "piridot-user-image" });
				img.src = `data:${block.mimeType};base64,${block.data}`;
			}
		}
	}

	private renderAssistantMessage(
		state: EntryRenderState,
		message: AssistantMessage,
		component: Component,
		version: number,
		streaming: boolean,
	): void {
		if (message.content.length === 0) {
			state.el.createDiv({ cls: "piridot-pending", text: "…" });
			return;
		}

		message.content.forEach((block, index) => {
			if (block.type === "text") {
				const md = state.el.createDiv({ cls: "piridot-markdown" });
				if (block.text.trim()) {
					void MarkdownRenderer.render(
						this.app,
						block.text,
						md,
						this.getSourcePath(),
						component,
					)
						.then(() => {
							if (state.version !== version) return;
							this.followBottom();
						})
						.catch((err: unknown) => {
							console.error("[piridot] markdown render failed", err);
						});
				}
				return;
			}

			if (block.type === "thinking") {
				const key = `${state.entry.id}:${index}`;
				const details = state.el.createEl("details", {
					cls: "piridot-thinking",
				});
				if (this.thinkingOpen.get(key)) details.open = true;
				details.createEl("summary", {
					cls: "piridot-thinking-summary",
					text: streaming ? "Thinking…" : "Thinking",
				});
				details.createDiv({
					cls: "piridot-thinking-body",
					text: block.thinking || "…",
				});
				details.addEventListener("toggle", () => {
					this.thinkingOpen.set(key, details.open);
				});
				return;
			}

			if (block.type === "toolCall") {
				this.renderToolCard(state.el, block);
			}
		});
	}

	private renderToolCard(container: HTMLElement, block: ToolCall): void {
		const live = this.controller?.getToolState(block.id);
		const resultMessage = this.findToolResultMessage(block.id);

		let status: "running" | "done" | "error" | "unknown" = "unknown";
		let args: Record<string, unknown> = block.arguments ?? {};
		let outputText: string | undefined;
		let isError = false;
		let durationMs: number | undefined;

		if (live) {
			status = live.status;
			args = Object.keys(live.args).length > 0 ? live.args : args;
			outputText = live.resultText ?? live.partialOutput;
			isError = live.isError ?? false;
			durationMs = live.durationMs;
		} else if (resultMessage) {
			status = resultMessage.isError ? "error" : "done";
			isError = resultMessage.isError;
			outputText = textOnly(resultMessage.content);
		}

		const key = `tool:${block.id}`;
		const details = container.createEl("details", {
			cls: `piridot-tool-card is-${status}`,
		});
		const defaultOpen = status === "running" || isError;
		const storedOpen = this.toolOpen.get(key);
		if (storedOpen ?? defaultOpen) details.open = true;

		const summary = details.createEl("summary", { cls: "piridot-tool-summary" });
		summary.createSpan({
			cls: "piridot-tool-name",
			text: `⚙ ${block.name}`,
		});
		const statusLabel =
			status === "running"
				? "running…"
				: status === "error"
					? "error"
					: status === "done"
						? "done"
						: "";
		if (statusLabel) {
			summary.createSpan({
				cls: `piridot-tool-status is-${status}`,
				text: statusLabel,
			});
		}
		if (durationMs !== undefined) {
			summary.createSpan({
				cls: "piridot-tool-duration",
				text: `${Math.round(durationMs)}ms`,
			});
		}
		const argsPreview = JSON.stringify(args);
		if (argsPreview && argsPreview !== "{}") {
			summary.createSpan({
				cls: "piridot-tool-args-preview",
				text:
					argsPreview.length > 80
						? `${argsPreview.slice(0, 80)}…`
						: argsPreview,
			});
		}

		const body = details.createDiv({ cls: "piridot-tool-body" });
		if (Object.keys(args).length > 0) {
			const section = body.createDiv({ cls: "piridot-tool-section" });
			section.createDiv({ cls: "piridot-tool-label", text: "Args" });
			section.createEl("pre", {
				cls: "piridot-tool-pre",
				text: prettyJson(args),
			});
		}
		if (outputText !== undefined && outputText.length > 0) {
			const section = body.createDiv({ cls: "piridot-tool-section" });
			section.createDiv({
				cls: "piridot-tool-label",
				text: status === "running" ? "Output (running)" : "Output",
			});
			const trimmed =
				outputText.length > TOOL_OUTPUT_MAX_CHARS
					? `${outputText.slice(0, TOOL_OUTPUT_MAX_CHARS)}…`
					: outputText;
			section.createEl("pre", {
				cls: `piridot-tool-pre${isError ? " is-error" : ""}`,
				text: trimmed,
			});
		}

		details.addEventListener("toggle", () => {
			this.toolOpen.set(key, details.open);
		});
	}

	private renderToolResult(
		container: HTMLElement,
		toolName: string,
		content: (TextContent | ImageContent)[],
	): void {
		const el = container.createDiv({ cls: "piridot-tool-result" });
		el.createDiv({ cls: "piridot-tool-result-title", text: `↳ ${toolName}` });
		const text = textOnly(content).trim();
		if (text) {
			el.createDiv({
				cls: "piridot-tool-result-body",
				text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text,
			});
		}
	}

	private renderBashExecution(
		container: HTMLElement,
		command: string,
		output: string,
		exitCode: number | undefined,
	): void {
		const el = container.createDiv({ cls: "piridot-bash" });
		el.createDiv({
			cls: "piridot-bash-command",
			text: `$ ${command}`,
		});
		if (output.trim()) {
			const trimmed = output.trim();
			el.createDiv({
				cls: "piridot-bash-output",
				text: trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}…` : trimmed,
			});
		}
		if (exitCode !== undefined && exitCode !== 0) {
			el.createDiv({
				cls: "piridot-bash-exit",
				text: `exit code ${exitCode}`,
			});
		}
	}

	private renderPlainBlock(
		container: HTMLElement,
		label: string,
		text: string,
	): void {
		const el = container.createDiv({ cls: "piridot-plain" });
		el.createDiv({ cls: "piridot-plain-label", text: label });
		if (text.trim()) {
			el.createDiv({
				cls: "piridot-plain-body",
				text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text,
			});
		}
	}

	// ------------------------------------------------------------------------
	// helpers
	// ------------------------------------------------------------------------

	private disposeEntryState(state: EntryRenderState): void {
		if (state.timer !== null) {
			clearTimeout(state.timer);
			state.timer = null;
		}
		if (state.component) {
			this.removeChild(state.component);
			state.component.unload();
			state.component = null;
		}
		state.el.remove();
	}

	private isAtBottom(): boolean {
		const el = this.messagesEl;
		if (!el) return true;
		return (
			el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_TOLERANCE_PX
		);
	}

	private handleMessagesScroll(): void {
		const el = this.messagesEl;
		if (!el) return;
		if (
			this.lastProgrammaticScrollTop !== null &&
			Math.abs(el.scrollTop - this.lastProgrammaticScrollTop) <= 1
		) {
			// Scroll event caused by our own scrollToBottom(); keep following.
			this.lastProgrammaticScrollTop = null;
			return;
		}
		this.lastProgrammaticScrollTop = null;
		// Re-enable sticky-follow when the user scrolls back to the bottom.
		this.stickToBottom = this.isAtBottom();
	}

	private followBottom(): void {
		if (this.stickToBottom) this.scrollToBottom();
	}

	private scrollToBottom(): void {
		const el = this.messagesEl;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
		this.lastProgrammaticScrollTop = el.scrollTop;
	}

	private getVaultRoot(): string {
		const adapter = this.app.vault.adapter;
		if (adapter instanceof FileSystemAdapter) {
			return adapter.getBasePath();
		}
		return process.cwd();
	}

	private getSourcePath(): string {
		return this.app.workspace.getActiveFile()?.path ?? "";
	}
}

function textOnly(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function prettyJson(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function summarizeText(text: string): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	return singleLine.length > 80 ? `${singleLine.slice(0, 80)}…` : singleLine;
}

function formatSessionDate(iso: string | undefined, mtimeMs: number): string {
	const date = iso ? new Date(iso) : new Date(mtimeMs);
	if (Number.isNaN(date.getTime())) return "unknown date";
	return date.toLocaleString(undefined, {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
