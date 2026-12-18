import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type PiridotPlugin from "./main";
import { testPiBinary } from "./pi-binary";

export interface PiridotSettings {
	piBinaryPath: string;
	resumeLastSession: boolean;
	lastSessionFile?: string;
}

export const DEFAULT_SETTINGS: PiridotSettings = {
	piBinaryPath: "pi",
	resumeLastSession: false,
};

export class PiridotSettingTab extends PluginSettingTab {
	private saveTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(app: App, private readonly plugin: PiridotPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Resume last session")
			.setDesc(
				"On Obsidian launch, automatically resume the last vault-local Pi session. Off starts with a blank chat.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.resumeLastSession)
					.onChange(async (value) => {
						this.plugin.settings.resumeLastSession = value;
						if (!value) {
							delete this.plugin.settings.lastSessionFile;
						}
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Pi binary path")
			.setDesc(
				"Path to the pi executable (or its name on PATH). The agent runs with the vault root as its working directory.",
			)
			.addText((text) => {
				text
					.setPlaceholder(DEFAULT_SETTINGS.piBinaryPath)
					.setValue(this.plugin.settings.piBinaryPath)
					.onChange((value) => {
						this.plugin.settings.piBinaryPath =
							value.trim() || DEFAULT_SETTINGS.piBinaryPath;
						this.scheduleSave();
					});

				text.inputEl.addEventListener("blur", () => {
					const normalized =
						text.getValue().trim() || DEFAULT_SETTINGS.piBinaryPath;
					text.setValue(normalized);
					this.plugin.settings.piBinaryPath = normalized;
					this.flushSave();
				});
			})
			.addButton((button) =>
				button.setButtonText("Test").onClick(async () => {
					button.setDisabled(true);
					try {
						const result = await testPiBinary(this.plugin.settings.piBinaryPath);
						if (result.ok) {
							new Notice(`Pi binary OK: ${result.message}`);
						} else {
							new Notice(`Pi binary failed: ${result.message}`, 8000);
						}
					} finally {
						button.setDisabled(false);
					}
				}),
			);
	}

	hide(): void {
		this.flushSave();
	}

	private scheduleSave(): void {
		if (this.saveTimer !== null) clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			void this.plugin.saveSettings();
		}, 400);
	}

	private flushSave(): void {
		if (this.saveTimer !== null) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
			void this.plugin.saveSettings();
		}
	}
}
