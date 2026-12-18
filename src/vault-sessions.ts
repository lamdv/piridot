import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface VaultSessionSummary {
	/** Absolute path to the session jsonl file. */
	path: string;
	fileName: string;
	name?: string;
	/** ISO timestamp from the session header. */
	timestamp?: string;
	mtimeMs: number;
	sizeBytes: number;
	messageCount: number;
}

interface SessionHeader {
	type?: string;
	version?: number;
	id?: string;
	timestamp?: string;
	cwd?: string;
}

const MAX_HEADER_BYTES = 1024 * 1024;

function expandTilde(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/")) return join(homedir(), value.slice(2));
	return value;
}

/** Encode a cwd the way Pi names its per-project session directory. */
export function encodeCwdForSessionDir(cwd: string): string {
	const resolved = resolve(cwd);
	const safePath = `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return safePath;
}

/**
 * Resolve the Pi session directory for a vault root. Honors
 * PI_CODING_AGENT_SESSION_DIR and PI_CODING_AGENT_DIR like Pi itself.
 */
export function getVaultSessionDir(
	vaultRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const custom = env.PI_CODING_AGENT_SESSION_DIR?.trim();
	if (custom) return resolve(expandTilde(custom));
	const agentDirEnv = env.PI_CODING_AGENT_DIR?.trim();
	const agentDir = agentDirEnv
		? resolve(expandTilde(agentDirEnv))
		: join(homedir(), ".pi", "agent");
	return join(agentDir, "sessions", encodeCwdForSessionDir(vaultRoot));
}

async function readFirstLine(filePath: string): Promise<string | null> {
	const handle = await open(filePath, "r");
	try {
		let total = 0;
		const chunks: Buffer[] = [];
		const buffer = Buffer.alloc(4096);
		while (total < MAX_HEADER_BYTES) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
			if (bytesRead === 0) break;
			const slice = buffer.subarray(0, bytesRead);
			const newlineIndex = slice.indexOf(0x0a);
			if (newlineIndex !== -1) {
				chunks.push(Buffer.from(slice.subarray(0, newlineIndex)));
				return Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
			}
			chunks.push(Buffer.from(slice));
			total += bytesRead;
		}
		if (chunks.length === 0) return null;
		return Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
	} finally {
		await handle.close();
	}
}

function parseHeaderLine(line: string | null): SessionHeader | null {
	if (!line || !line.trim()) return null;
	try {
		const parsed = JSON.parse(line) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const header = parsed as SessionHeader;
		if (header.type !== "session") return null;
		return header;
	} catch {
		return null;
	}
}

export async function readSessionHeader(
	filePath: string,
): Promise<SessionHeader | null> {
	try {
		return parseHeaderLine(await readFirstLine(filePath));
	} catch {
		return null;
	}
}

async function isDirectNonSymlinkFile(
	dir: string,
	filePath: string,
): Promise<boolean> {
	const resolvedDir = resolve(dir);
	const resolvedFile = resolve(filePath);
	if (dirname(resolvedFile) !== resolvedDir) return false;
	if (!resolvedFile.endsWith(".jsonl")) return false;

	try {
		const info = await lstat(resolvedFile);
		if (info.isSymbolicLink() || !info.isFile()) return false;
		const realDir = await realpath(resolvedDir);
		const realFile = await realpath(resolvedFile);
		if (dirname(realFile) !== realDir) return false;
	} catch {
		return false;
	}
	return true;
}

/**
 * True only when `filePath` is a regular non-symlink .jsonl directly inside
 * this vault's session directory and its session header cwd matches vaultRoot.
 */
export async function isVaultSessionFile(
	vaultRoot: string,
	filePath: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
	const dir = getVaultSessionDir(vaultRoot, env);
	if (!(await isDirectNonSymlinkFile(dir, filePath))) return false;
	const header = await readSessionHeader(resolve(filePath));
	return Boolean(header && header.cwd === vaultRoot);
}

async function inspectSessionFile(
	vaultRoot: string,
	dir: string,
	fileName: string,
): Promise<VaultSessionSummary | null> {
	const path = resolve(dir, fileName);
	if (!(await isDirectNonSymlinkFile(dir, path))) return null;

	let content: string;
	let info;
	try {
		content = await readFile(path, "utf8");
		info = await lstat(path);
	} catch {
		return null;
	}

	const lines = content.split("\n");
	const headerLine = lines.find((line) => line.trim().length > 0);
	const header = parseHeaderLine(headerLine ?? null);
	if (!header || header.cwd !== vaultRoot) return null;

	let messageCount = 0;
	let name: string | undefined;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;
		if (/^\s*\{\s*"type"\s*:\s*"message"/.test(line)) {
			messageCount++;
			continue;
		}
		if (line.includes('"type":"session_info"') || line.includes('"type": "session_info"')) {
			try {
				const entry = JSON.parse(line) as { type?: string; name?: unknown };
				if (entry.type === "session_info" && typeof entry.name === "string") {
					name = entry.name;
				}
			} catch {
				// ignore malformed entry line
			}
		}
	}

	return {
		path,
		fileName,
		name,
		timestamp: header.timestamp,
		mtimeMs: info.mtimeMs,
		sizeBytes: info.size,
		messageCount,
	};
}

/** List only valid vault-local sessions, newest first. */
export async function listVaultSessions(
	vaultRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<VaultSessionSummary[]> {
	const dir = getVaultSessionDir(vaultRoot, env);
	let names: string[];
	try {
		const entries = await readdir(dir, { withFileTypes: true });
		names = entries
			.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
			.map((entry) => entry.name);
	} catch {
		return [];
	}

	const sessions: VaultSessionSummary[] = [];
	for (const fileName of names) {
		const summary = await inspectSessionFile(vaultRoot, dir, fileName);
		if (summary) sessions.push(summary);
	}
	sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return sessions;
}

/** Display name for a session file, used when no session_info name is set. */
export function sessionDisplayName(summary: VaultSessionSummary): string {
	if (summary.name?.trim()) return summary.name.trim();
	return basename(summary.fileName, ".jsonl");
}
