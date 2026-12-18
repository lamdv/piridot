import { FileSystemAdapter, Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { DEFAULT_SETTINGS, PiridotSettingTab, type PiridotSettings } from "./settings";
import { isVaultSessionFile } from "./vault-sessions";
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
		if (!this.settings.resumeLastSession) {
			delete this.settings.lastSessionFile;
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	getVaultRoot(): string {
		const adapter = this.app.vault.adapter;
		if (adapter instanceof FileSystemAdapter) return adapter.getBasePath();
		return process.cwd();
	}

	/** Persist the last used session only when the setting is on and it is vault-local. */
	async recordSessionFile(file: string | undefined): Promise<void> {
		if (!this.settings.resumeLastSession || !file) return;
		if (this.settings.lastSessionFile === file) return;
		const valid = await isVaultSessionFile(this.getVaultRoot(), file);
		if (!valid) return;
		this.settings.lastSessionFile = file;
		await this.saveSettings();
	}

	/** Validate the stored session file before auto-resuming on launch. */
	async getResumeSessionFile(): Promise<string | undefined> {
		if (!this.settings.resumeLastSession) return undefined;
		const file = this.settings.lastSessionFile;
		if (!file) return undefined;
		const valid = await isVaultSessionFile(this.getVaultRoot(), file);
		if (!valid) {
			delete this.settings.lastSessionFile;
			await this.saveSettings();
			return undefined;
		}
		return file;
	}
}
