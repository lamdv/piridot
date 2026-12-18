export interface ComposerStateSnapshot {
	drafts: Record<string, string>;
	history: string[];
}

const MAX_HISTORY = 100;

/**
 * Pure composer state (no DOM / Obsidian dependencies): unsent drafts keyed by
 * session and the sent-message history with Up/Down navigation.
 */
export class ComposerState {
	private readonly drafts = new Map<string, string>();
	private readonly history: string[] = [];
	private historyIndex: number | null = null;
	private historyDraft = "";

	constructor(snapshot?: Partial<ComposerStateSnapshot> | null) {
		const rawDrafts = snapshot?.drafts;
		if (rawDrafts && typeof rawDrafts === "object") {
			for (const [key, value] of Object.entries(rawDrafts)) {
				if (typeof value === "string" && value.length > 0) {
					this.drafts.set(key, value);
				}
			}
		}
		const rawHistory = snapshot?.history;
		if (Array.isArray(rawHistory)) {
			for (const entry of rawHistory) {
				if (typeof entry === "string" && entry.length > 0) {
					this.history.push(entry);
				}
			}
			if (this.history.length > MAX_HISTORY) {
				this.history.splice(0, this.history.length - MAX_HISTORY);
			}
		}
	}

	getDraft(key: string): string {
		return this.drafts.get(key) ?? "";
	}

	setDraft(key: string, text: string): void {
		if (text.length > 0) this.drafts.set(key, text);
		else this.drafts.delete(key);
	}

	clearDraft(key: string): void {
		this.drafts.delete(key);
	}

	getHistory(): readonly string[] {
		return this.history;
	}

	pushHistory(text: string): void {
		const trimmed = text.trim();
		if (!trimmed) return;
		if (this.history[this.history.length - 1] !== trimmed) {
			this.history.push(trimmed);
			if (this.history.length > MAX_HISTORY) {
				this.history.splice(0, this.history.length - MAX_HISTORY);
			}
		}
		this.resetHistoryNavigation();
	}

	/**
	 * Step backward through sent messages. The text currently in the composer
	 * is kept as a pending draft so stepping forward restores it. Returns
	 * undefined when there is no history or the oldest entry is already shown.
	 */
	historyPrevious(currentText: string): string | undefined {
		if (this.history.length === 0) return undefined;
		if (this.historyIndex === null) {
			this.historyDraft = currentText;
			this.historyIndex = this.history.length - 1;
			return this.history[this.historyIndex];
		}
		if (this.historyIndex === 0) return undefined;
		this.historyIndex--;
		return this.history[this.historyIndex];
	}

	historyNext(): string | undefined {
		if (this.historyIndex === null) return undefined;
		if (this.historyIndex >= this.history.length - 1) {
			const draft = this.historyDraft;
			this.historyIndex = null;
			this.historyDraft = "";
			return draft;
		}
		this.historyIndex++;
		return this.history[this.historyIndex];
	}

	resetHistoryNavigation(): void {
		this.historyIndex = null;
		this.historyDraft = "";
	}

	snapshot(): ComposerStateSnapshot {
		return {
			drafts: Object.fromEntries(this.drafts),
			history: [...this.history],
		};
	}
}
