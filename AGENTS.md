# AGENTS.md — Piridot Plugin

Guidance for AI agents working in this Obsidian plugin (`piridot`). The vault-level `../../../../AGENTS.md` still applies; this file covers plugin specifics.

## What this is

An Obsidian desktop plugin that chats with a Pi coding agent via `pi --mode rpc`. One open chat view = one long-lived Pi child process with `cwd` = vault root.

- **Design**: `DESIGN.md` (locked decisions, protocol handling, decisions log)
- **Roadmap**: `ROADMAP.md` (themes/versions, acceptance criteria)
- **Current version**: `manifest.json` / `package.json` (currently `0.3.0`)
- **Standalone repo**: `git@github.com:lamdv/piridot.git` (preserve its `LICENSE`)

## Architecture

```
Obsidian ItemView (src/view.ts)
  └─ SessionController (src/session.ts)     messages, status, queue, controls, session ops
       ├─ RpcClient (src/transport/rpc-client.ts)  spawn + LF JSONL + request correlation
       └─ vault-sessions.ts                 vault-local session dir + header validation
SlashPopover (src/slash-popover.ts)         reusable filtering/nested picker
```

Key files:

- `src/main.ts` — plugin lifecycle, view registration, settings load/save, `resumeLastSession` validation/persistence.
- `src/settings.ts` — `piBinaryPath`, `resumeLastSession` (default false), optional `lastSessionFile`.
- `src/session.ts` — controller state machine, event reducer, model/thinking/commands, session switch/fork/clone/rename/compact, queue/steer/abort.
- `src/view.ts` — header, two-line model/thinking strip, message rendering, composer, slash/mention popovers, pending image attachments, draft/history wiring, follow-up sends, attach note.
- `src/composer-state.ts` — pure per-session drafts + sent-message history/navigation (persisted via Obsidian local storage `piridot:composer`).
- `src/mentions.ts` — `@` mention context detection and replacement helpers.
- `src/images.ts` — image file filtering, clipboard/drop collection, base64 `ImageContent` conversion.
- `src/transport/types.ts` — local copy of Pi RPC types (no runtime dependency on pi package).
- `src/transport/rpc-client.ts` — subprocess transport, strict LF-only JSONL framing (never `readline`), timeouts, shutdown escalation.
- `src/vault-sessions.ts` — resolve session dir (honors `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`), list only direct non-symlink `.jsonl` files whose header `cwd === vaultRoot`.
- `src/pi-binary.ts` — PATH augmentation, Flatpak detection, binary test.

## Build & test

```bash
npm run build      # tsc -noEmit + esbuild production → main.js
```

Smoke harness lives outside the plugin at `/home/ldang/Documents/my-vault/sandbox/pi-chat-smoke/`:

```bash
cd /home/ldang/Documents/my-vault/sandbox/pi-chat-smoke
node smoke.mjs          # transport tests (9)
node session-smoke.mjs  # session/controller/vault-session/composer tests (18)
```

After changing TS sources used by tests, regenerate sandbox bundles:

```bash
cd /home/ldang/Documents/my-vault/.obsidian/plugins/piridot
./node_modules/.bin/esbuild src/transport/rpc-client.ts --bundle --platform=node --format=esm --outfile=../../../sandbox/pi-chat-smoke/rpc-client.mjs
./node_modules/.bin/esbuild src/session.ts --bundle --platform=node --format=esm --outfile=../../../sandbox/pi-chat-smoke/session.mjs
./node_modules/.bin/esbuild src/vault-sessions.ts --bundle --platform=node --format=esm --outfile=../../../sandbox/pi-chat-smoke/vault-sessions.mjs
./node_modules/.bin/esbuild src/composer-state.ts --bundle --platform=node --format=esm --outfile=../../../sandbox/pi-chat-smoke/composer-state.mjs
./node_modules/.bin/esbuild src/mentions.ts --bundle --platform=node --format=esm --outfile=../../../sandbox/pi-chat-smoke/mentions.mjs
./node_modules/.bin/esbuild src/images.ts --bundle --platform=node --format=esm --outfile=../../../sandbox/pi-chat-smoke/images.mjs
```

When adding RPC commands, update both the plugin transport and `sandbox/pi-chat-smoke/fake-rpc-child.mjs`, then extend the smoke tests.

## Live verification (Flatpak Obsidian)

```bash
export XDG_RUNTIME_DIR=/run/user/1000/.flatpak/md.obsidian.Obsidian/xdg-run
obsidian plugin:reload id=piridot
obsidian command id=piridot:open-piridot
obsidian eval code='...'   # inspect live DOM/state
```

- Flatpak Obsidian spawns Pi on the host via `flatpak-spawn --host --watch-bus --directory=<cwd> pi ...`.
- Vault root: `/home/ldang/Documents/my-vault`
- Plugin dir: `.obsidian/plugins/piridot`
- Plugin settings live in `data.json` (gitignored).

## Locked conventions & constraints

- Plain TypeScript + DOM; no UI framework.
- Minimal custom RPC client; protocol types kept local.
- Strict LF JSONL framing; stdout always drained; stderr diagnostics only.
- Never auto-inject context; explicit attach only.
- Vault-local sessions only: reject foreign paths, symlinks, and headers with different `cwd`.
- Model strip is two lines: `provider · model name` then level only (no `thinking:` prefix).
- `/model` refreshes the catalog by restarting an idle Pi process with the current session file; while streaming it falls back to the current list.
- Extension UI dialogs remain auto-cancelled stubs until Theme 3 (v0.4.0).
- Do not implement later themes (v0.4+) unless explicitly requested; keep changes scoped to the current roadmap theme.
- Never commit `node_modules/` or `data.json`; commit built `main.js`.
- Do not touch `.obsidian/` config outside this plugin.

## Release / sync workflow

1. `npm run build`
2. Run both smoke suites.
3. Reload in Obsidian and verify live.
4. Bump version in `manifest.json`, `package.json`, `package-lock.json`, `versions.json` (add `x.y.z: minAppVersion`).
5. Update `DESIGN.md` decisions log and `ROADMAP.md` status/notes.
6. Commit vault plugin files (~ `git add .obsidian/plugins/piridot/...`, never `git add .`).
7. Sync files to the standalone `lamdv/piridot` repo, preserve `LICENSE`, commit and push.
