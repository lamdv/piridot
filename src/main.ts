import { Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { DEFAULT_SETTINGS, PiridotSettingTab, type PiridotSettings } from "./settings";
import { PiridotView, VIEW_TYPE_PIRIDOT } from "./view";

export default class PiridotPlugin extends Plugin {
	settings: PiridotSettings = { ...DEFAULT_SETTINGS };
	/** Random per-launch token so sessions don't auto-resume across app launches. */
	readonly launchNonce: string =
		Math.random().toString(36).slice(2) + Date.now().toString(36);

	async onload(): Promise<void> {
		await this.loadSettings();

		this.registerView(VIEW_TYPE_PIRIDOT, (leaf) => new PiridotView(leaf, this));

		this.addRibbonIcon("message-square", "Open Piridot", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-piridot",
			name: "Open Piridot",
			callback: () => {
				void this.activateView();
			},
		});

		this.addSettingTab(new PiridotSettingTab(this.app, this));
	}

	onunload(): void {
		// Detaching closes each view (onClose), which stops its pi process.
		this.app.workspace.detachLeavesOfType(VIEW_TYPE_PIRIDOT);
	}

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null =
			workspace.getLeavesOfType(VIEW_TYPE_PIRIDOT)[0] ?? null;

		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) {
				new Notice("Piridot: could not open a view in the right sidebar.");
				return;
			}
			await leaf.setViewState({ type: VIEW_TYPE_PIRIDOT, active: true });
		}

		await workspace.revealLeaf(leaf);
	}

	async loadSettings(): Promise<void> {
		const stored = (await this.loadData()) as Partial<PiridotSettings> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}
