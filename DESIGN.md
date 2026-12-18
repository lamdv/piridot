# Piridot — Design

Status: **v0.3.0 implemented** (v1 chat, session/model control, rich input). Scope is v1/v0.3 unless marked deferred.

## 1. Goal

Show an Obsidian chat view backed by a long-lived Pi process in RPC mode
(`pi --mode rpc`), so the vault user can talk to a coding agent that operates
on the vault (cwd = vault root), with streaming text, tool activity, and
session persistence handled by Pi itself.

## 2. Locked decisions

| Area | Decision |
|---|---|
| Transport | Plugin spawns `pi --mode rpc` as a child process; no bridge daemon |
| Process scope | One child process per open chat view |
| Session scope | One open chat view = one Pi session; resumable via `--session <file>` |
| cwd | Vault root |
| Tools | Pi defaults (`read`, `bash`, `edit`, `write`); no `--tools` override |
| Context | Explicit attach only; nothing auto-injected |
| v1 features | Chat only: history load, streaming, composer, steer, stop/abort |
| Send while streaming | `streamingBehavior: "steer"` |
| Esc | `clear_queue` → restore queued text to composer → `abort` |
| Extension UI | Stubbed (`notify` → `Notice`; dialogs auto-`cancelled: true`; rest ignored) |
| Launch state | Blank on each Obsidian launch by default; optional `resumeLastSession` setting (default off) auto-resumes the last vault-local session |
| Location | `.obsidian/plugins/piridot/` (source + build, in-vault) |
| Stack | Plain TypeScript + DOM, esbuild, no UI framework |
| Build artifacts | `main.js` committed; `node_modules/` + `data.json` gitignored |

### ### v0.2.0 additions

Session & model control with slash-command popover foundation:

- Vault-local session picker (`listVaultSessions`): only direct, non-symlink
  `.jsonl` files under the cwd's Pi session directory whose session header
  `cwd` equals the vault root; honors `PI_CODING_AGENT_DIR` and
  `PI_CODING_AGENT_SESSION_DIR`.
- Optional `resumeLastSession` setting (default off) persists and validates
  `lastSessionFile`; off means a fresh launch starts blank.
- Slash-command popover in the composer: built-ins (`/model`, `/thinking`,
  `/sessions`, `/new`, `/rename`, `/compact`, `/fork`, `/clone`) plus
  Pi-discovered commands from `get_commands` (selecting inserts `/name `).
- Header model/thinking indicator strip (`provider · model name · thinking level`).
- New RPC commands: `get_available_models`, `set_model`,
  `get_available_thinking_levels`, `set_thinking_level`, `get_commands`,
  `switch_session`, `fork`, `get_fork_messages`, `clone`, `set_session_name`,
  `compact`, and `thinking_level_changed` event handling.

### v0.3.0 additions

Rich input (remainder):

- `@` note mentions: typing a token starting with `@` (at the start of the
  composer or after whitespace) opens a mention popover ranked from vault
  markdown files (fuzzy match on basename + path, capped at 50). Selecting
  replaces the token with `@<note path>` plus a trailing space. Blur/Esc/no
  matches close the popover.
- Image attachments: pasting or dropping image files onto the view reads them
  as base64 `ImageContent` (20 MB limit), shows removable thumbnails above the
  composer, and sends them with `prompt { images }`. User messages render the
  attached images.
- Composer history & drafts: sent prompts are kept in a bounded history (100)
  and recalled with Up/Down when the caret is on the first/last line and no
  popover is open; the pending draft is restored when stepping back forward.
  Unsent drafts are per-session (keyed by session file, `__new__` before one
  exists) and persisted via Obsidian local storage (`piridot:composer`).
  Switching sessions saves the current draft and restores the target session's
  draft; sending or running a slash command clears it.
- Follow-up sends: while streaming, Enter/Send steers; the Follow up button or
  Ctrl/Cmd+Enter queues `streamingBehavior: "followUp"` (delivered after the
  agent finishes the current run).
- New modules: `src/composer-state.ts` (pure drafts/history),
  `src/mentions.ts` (mention context + replacement), `src/images.ts` (image
  filtering/reading). `SessionController.prompt(text, { images, behavior })`
  forwards images and the streaming behavior.

### Deferred to later themes

Rich extension UI dialogs, token/cost footer (`get_session_stats`), transcript
tools, expanded settings/packaging.

## 3. Architecture

```
Obsidian view (ItemView)
  └─ SessionController      state machine: messages, status, queue, errors
       └─ RpcClient         spawn, strict-LF JSONL, request id correlation, events
            └─ pi --mode rpc (child process, cwd = vault root)
```

- Own minimal `RpcClient` (~150 lines) rather than importing
  `@earendil-works/pi-coding-agent`: the package is ESM with a heavy index,
  and the protocol surface used by v1 is tiny. Protocol types are copied from
  the Pi RPC docs, so there is zero runtime dependency on the pi package.
- `PiTransport` is kept as an interface so a WebSocket bridge (option B) could
  replace the subprocess later without touching the view/controller.
- Docs used: `pi-coding-agent/docs/rpc.md`, `rpc-commands.md`, `json.md`,
  `rpc-extension-ui.md`, `message-types.md`.

## 4. File layout

```
.obsidian/plugins/piridot/
├── manifest.json          # id: piridot, isDesktopOnly: true
├── README.md
├── DESIGN.md              # this file
├── .gitignore
├── package.json           # milestone 1
├── tsconfig.json          # milestone 1
├── esbuild.config.mjs     # milestone 1: src/main.ts → main.js (cjs)
├── styles.css             # milestone 1
├── main.js                # build output, committed
└── src/
    ├── main.ts            # plugin entry: registerView, commands, settings tab
    ├── settings.ts        # piBinaryPath (cwd fixed to vault root)
    ├── session.ts         # SessionController: state + event reducer + queue
    ├── view.ts            # ItemView: header, message list, composer
    └── transport/
        ├── rpc-client.ts  # spawn + JSONL + id correlation + event emitter
        └── types.ts       # v1 subset of RPC command/event/response types
```

## 5. Process & session lifecycle

| Event | Behavior |
|---|---|
| Open chat | Command "Open pi chat" / ribbon → new view → spawn `pi --mode rpc` |
| Startup | `get_state` and `get_messages` to hydrate UI |
| New chat | `new_session`; clear rendered history |
| Resume | View state stores `sessionFile`; spawn with `--session <file>` |
| Obsidian launch | Blank: no auto-resume; `lastSessionFile` is not persisted |
| Close view / unload | Close child stdin (orderly shutdown), 3s grace, then SIGTERM → SIGKILL |
| Child exits | Inline banner with stderr tail + Restart button; no auto-restart loop |
| pi binary | Default `pi`, fallback `/home/linuxbrew/.linuxbrew/bin/pi`, overridable in settings |
| Flatpak host | When `FLATPAK_ID` / `/.flatpak-info` is present, spawn `flatpak-spawn --host --watch-bus --directory=<cwd> <pi>` so pi and its tools run on the host (requires Flatpak D-Bus talk permission for `org.freedesktop.Flatpak`) |
| PATH | Augment with common dirs (`/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin`) because GUI-launched Electron often misses them |

## 6. Protocol handling

Strict JSONL framing: split **only on LF**, strip an optional preceding CR;
never use `readline` (it also splits on U+2028/U+2029). Drain stdout
continuously. Stderr is diagnostics only — kept in a ring buffer, never parsed.

### Commands (v1)

`prompt`, `abort`, `clear_queue`, `get_state`, `get_messages`, `new_session`.
Every command gets a unique `id`, a response timeout, and surfaces
`success: false` errors. `prompt` disposition `"handled"` means no run started.

### Events → UI reducer

| Event | Handling |
|---|---|
| `message_start` / `message_update` | Reconstruct live message per `contentIndex` (`text_delta`, `thinking_delta`, `toolcall_delta`) |
| `text_end` / `thinking_end` / `toolcall_end` | Replace live buffer with authoritative content |
| `message_end` | Replace partial message with final `message` |
| `tool_execution_start/update/end` | Collapsible tool card keyed by `toolCallId` (name, args, streamed output, error, duration) |
| `agent_start` / `turn_start` / `turn_end` / `agent_end` | Busy state stays until `agent_settled` (retries, retry/compaction, steer may follow) |
| `agent_settled` | End busy state; `aborted` distinguishes abort |
| `auto_retry_start/end`, `compaction_start/end` | Subtle inline status rows |
| `queue_update` | Track pending steering queue for Esc restore |
| `extension_error` | Error notification |

### Sending

- Idle: `prompt` with no `streamingBehavior` (images attached when present).
- Streaming: `prompt` with `streamingBehavior: "steer"` by default, or
  `"followUp"` when sent via the Follow up button / Ctrl+Cmd+Enter.
- Esc: `clear_queue` → if queue non-empty, put text back in the composer, then
  `abort`. `abort` continues queued messages if any remain.

### Extension UI

- `notify` → Obsidian `Notice` (type mapped from `notifyType`).
- `select` / `confirm` / `input` / `editor` → immediately respond
  `extension_ui_response { id, cancelled: true }` (stub).
- `setStatus` / `setWidget` / `setTitle` / `set_editor_text` → ignored.

## 7. UI (v1)

- Right-sidebar `ItemView`, view type `piridot`.
- **Header**: session name (from `get_state.sessionName`, fallback "Piridot"),
  status indicator, **Stop** while streaming, **New chat**, **Attach note**.
- **Message list**:
  - User → text bubble.
  - Assistant → ordered blocks: collapsible thinking, markdown text via
    `MarkdownRenderer` (wikilinks clickable), tool-call cards.
  - Tool results → attached to matching tool card.
  - Streaming caret while running.
- **Composer**: textarea, Enter = send (Ctrl/Cmd+Enter = follow-up), Shift+Enter = newline, disabled until
  process ready; Esc = stop + restore queue text; `/` slash popover, `@` note
  mention popover, pending image thumbnails, Up/Down history recall, per-session
  draft restore.
- **Attach note**: inserts an explicit `@<note path>` reference into the
  message; no implicit context ever added.
- **Errors**: startup failure (binary not found), command failures, and child
  exit shown inline, not only as notices.

## 8. Settings

Stored in `data.json` (gitignored):

| Key | Default | Notes |
|---|---|---|
| `piBinaryPath` | `pi` | Test button in settings tab |
| `cwd` | vault root | Fixed in v1; not user-configurable |

## 9. Security & operational notes

- The agent runs with Pi's default tools on the vault: it can read, execute
  bash, edit, and write. This is an accepted default.
- Pi loads vault `AGENTS.md` / `CLAUDE.md` automatically since cwd is the vault.
- Pi session files land in `~/.pi/agent/sessions/--home-ldang-Documents-my-vault--/`
  and are owned by Pi, not the plugin.
- Never leave orphan child processes on view close, plugin unload, or window
  close (handle `onunload` + `window.beforeunload`).
- Always consume stdout; a stalled reader can block Pi.

## 10. Milestones

1. **Scaffold**: `package.json`, `tsconfig.json`, esbuild config, `styles.css`,
   settings tab, dev build → `main.js` loadable in Obsidian.
2. **Transport**: `src/transport/{types,rpc-client}.ts` with LF framing, id
   correlation, timeouts, exit/stderr handling; exercised against a sandbox pi process.
3. **Chat view**: view scaffolding, spawn + hydrate (`get_messages`/`get_state`),
   streaming text and thinking, markdown rendering.
4. **Tools & control**: tool-call cards, busy state, steer send, Esc/abort with
   queue restore, Stop button, error banners.
5. **Sessions**: new chat, session file tracking, resume on reopen (not across
   Obsidian launch), rename display.
6. **Polish**: attach-note action, extension UI notify, styling, unload cleanup.

## 11. Decisions log

- 2026-12-18 — Design locked: subprocess per view, vault-root cwd, default
  tools, explicit attach, chat-first v1, stubbed extension UI, in-vault build,
  plain TypeScript + DOM.
- 2026-12-18 — Steer while streaming; Esc clears queue, restores text, aborts.
- 2026-12-18 — No session restore on Obsidian launch; start blank.
- 2026-12-18 — Docs live in plugin folder (no separate vault note).
- 2026-12-18 — Fix: view field renamed `headerTitleEl` (was shadowing ItemView `titleEl`, breaking `View.load()` before `onOpen`); tsconfig `useDefineForClassFields: false`.
- 2026-12-18 — Fix: Flatpak Obsidian runs pi via `flatpak-spawn --host` because the sandbox cannot see host `pi`/node and lacks host tooling.
- 2026-12-18 — v1 implementation completed through milestone 6: tool cards, steer/Stop/Esc queue restore, error banner + Restart, new chat, view-state session resume (launch-nonce gated so fresh launches stay blank), attach-note, system notices for retries/compaction.
- 2026-12-18 — v0.2.0: locked vault-local sessions only (session dir + header cwd + non-symlink validation), added `resumeLastSession` (default off) with validated `lastSessionFile`, slash-popover foundation with built-ins and Pi-discovered commands, header model/thinking strip, and session/model RPC controls.
- 2026-12-18 — v0.3.0: `@` note mentions, image paste/drop attachments, per-session composer drafts + Up/Down history, and follow-up sends while streaming (`behavior: "followUp"` / Ctrl/Cmd+Enter).
