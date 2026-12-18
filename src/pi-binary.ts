import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter } from "node:path";

/**
 * Extra PATH entries checked before the inherited PATH. GUI-launched Electron
 * apps often miss Homebrew / local bin directories.
 */
const EXTRA_PATH_DIRS = [
	"/opt/homebrew/bin",
	"/usr/local/bin",
	"/home/linuxbrew/.linuxbrew/bin",
];

/** True when running inside a Flatpak sandbox (e.g. Flatpak Obsidian). */
export function isFlatpak(): boolean {
	return Boolean(process.env.FLATPAK_ID) || existsSync("/.flatpak-info");
}

export function buildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const existing = base.PATH ?? base.Path ?? "";
	const parts = existing.split(delimiter).filter(Boolean);
	for (const dir of EXTRA_PATH_DIRS) {
		if (!parts.includes(dir)) parts.unshift(dir);
	}
	return { ...base, PATH: parts.join(delimiter) };
}

export interface BinaryTestResult {
	ok: boolean;
	message: string;
}

/** Run `<binary> --version` to verify the configured pi executable. */
export function testPiBinary(binaryPath: string): Promise<BinaryTestResult> {
	return new Promise((resolve) => {
		const trimmed = binaryPath.trim();
		if (!trimmed) {
			resolve({ ok: false, message: "Binary path is empty." });
			return;
		}

		let settled = false;
		let output = "";

		const child = spawn(trimmed, ["--version"], {
			env: buildEnv(),
			stdio: ["ignore", "pipe", "pipe"],
		});

		const timeout = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill();
			resolve({ ok: false, message: "Timed out waiting for `--version`." });
		}, 5000);

		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});

		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			resolve({ ok: false, message: `Failed to start: ${err.message}` });
		});

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			const text = output.trim();
			if (code === 0) {
				resolve({ ok: true, message: text || "OK" });
			} else {
				resolve({
					ok: false,
					message: text || `Exited with code ${code ?? "unknown"}`,
				});
			}
		});
	});
}
