export interface SlashPopoverItem {
	id: string;
	label: string;
	hint?: string;
	detail?: string;
	onSelect: () => void | Promise<void>;
}

export function fuzzyScore(query: string, target: string): number {
	if (!query) return 1;
	const q = query.toLowerCase();
	const t = target.toLowerCase();
	const direct = t.indexOf(q);
	if (direct !== -1) return 1000 - direct * 2 + (direct === 0 ? 100 : 0);

	let score = 0;
	let ti = 0;
	let lastMatch = -1;
	for (let qi = 0; qi < q.length; qi++) {
		const ch = q[qi];
		if (/\s/.test(ch)) continue;
		const found = t.indexOf(ch, ti);
		if (found === -1) return 0;
		score += found === lastMatch + 1 ? 12 : 4;
		if (found === 0) score += 8;
		lastMatch = found;
		ti = found + 1;
	}
	return score;
}

/**
 * Reusable keyboard-driven filtering popover used by the composer slash menu
 * and its nested pickers (models, thinking levels, sessions, fork points).
 */
export class SlashPopover {
	private readonly rootEl: HTMLElement;
	private readonly listEl: HTMLElement;
	private items: SlashPopoverItem[] = [];
	private visible: SlashPopoverItem[] = [];
	private activeIndex = 0;
	private query = "";
	private emptyText = "No matches";
	private opened = false;

	constructor(parent: HTMLElement, onClose?: () => void) {
		this.rootEl = parent.createDiv({ cls: "piridot-slash-popover" });
		this.rootEl.hide();
		this.listEl = this.rootEl.createDiv({ cls: "piridot-slash-list" });
		this.rootEl.addEventListener("mousedown", (event) => {
			// Keep focus in the composer while interacting with the popover.
			event.preventDefault();
		});
		this.onClose = onClose;
	}

	private readonly onClose?: () => void;

	get isOpen(): boolean {
		return this.opened;
	}

	open(items: SlashPopoverItem[], query = "", emptyText = "No matches"): void {
		this.items = items;
		this.query = query;
		this.emptyText = emptyText;
		this.activeIndex = 0;
		this.opened = true;
		this.rootEl.show();
		this.render();
	}

	setItems(items: SlashPopoverItem[], emptyText?: string): void {
		this.items = items;
		if (emptyText !== undefined) this.emptyText = emptyText;
		this.activeIndex = 0;
		if (this.opened) this.render();
	}

	setQuery(query: string): void {
		if (this.query === query) return;
		this.query = query;
		this.activeIndex = 0;
		if (this.opened) this.render();
	}

	close(): void {
		if (!this.opened) return;
		this.opened = false;
		this.rootEl.hide();
		this.onClose?.();
	}

	/** Returns true when the key event was consumed by the popover. */
	handleKeyDown(event: KeyboardEvent): boolean {
		if (!this.opened) return false;
		switch (event.key) {
			case "ArrowDown": {
				event.preventDefault();
				if (this.visible.length === 0) return true;
				this.activeIndex = (this.activeIndex + 1) % this.visible.length;
				this.render();
				return true;
			}
			case "ArrowUp": {
				event.preventDefault();
				if (this.visible.length === 0) return true;
				this.activeIndex =
					(this.activeIndex - 1 + this.visible.length) % this.visible.length;
				this.render();
				return true;
			}
			case "Enter": {
				event.preventDefault();
				const item = this.visible[this.activeIndex];
				if (item) void Promise.resolve(item.onSelect()).catch(() => undefined);
				return true;
			}
			case "Tab": {
				event.preventDefault();
				const item = this.visible[this.activeIndex];
				if (item) void Promise.resolve(item.onSelect()).catch(() => undefined);
				return true;
			}
			case "Escape": {
				event.preventDefault();
				event.stopPropagation();
				this.close();
				return true;
			}
			default:
				return false;
		}
	}

	private render(): void {
		const query = this.query.trim();
		if (query) {
			this.visible = this.items
				.map((item, index) => ({
					item,
					index,
					score: fuzzyScore(query, `${item.label} ${item.hint ?? ""}`),
				}))
				.filter((entry) => entry.score > 0)
				.sort((a, b) => b.score - a.score || a.index - b.index)
				.map((entry) => entry.item);
		} else {
			this.visible = [...this.items];
		}
		if (this.activeIndex >= this.visible.length) {
			this.activeIndex = Math.max(0, this.visible.length - 1);
		}

		this.listEl.empty();
		if (this.visible.length === 0) {
			this.listEl.createDiv({ cls: "piridot-slash-empty", text: this.emptyText });
			return;
		}
		this.visible.forEach((item, index) => {
			const row = this.listEl.createDiv({
				cls: `piridot-slash-item${index === this.activeIndex ? " is-active" : ""}`,
			});
			row.dataset.index = String(index);
			row.createSpan({ cls: "piridot-slash-label", text: item.label });
			if (item.hint) {
				row.createSpan({ cls: "piridot-slash-hint", text: item.hint });
			}
			if (item.detail) {
				row.createSpan({ cls: "piridot-slash-detail", text: item.detail });
			}
			row.addEventListener("pointerenter", () => {
				if (this.activeIndex === index) return;
				this.activeIndex = index;
				this.render();
			});
			row.addEventListener("click", () => {
				this.activeIndex = index;
				void Promise.resolve(item.onSelect()).catch(() => undefined);
			});
		});
		const active = this.listEl.querySelector<HTMLElement>(".piridot-slash-item.is-active");
		active?.scrollIntoView({ block: "nearest" });
	}
}
