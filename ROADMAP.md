# Piridot v2 Roadmap

Status: **v0.3.0 shipped** (chat, streaming, tool cards, steer/Stop/Esc, new chat, attach note, sticky auto-scroll, Flatpak host spawn; slash-command popover, model/thinking strip, vault-local session picker, optional resume-last-session; `@` note mentions, image paste/drop, composer history/drafts, follow-up sends).
Policy: **one theme = one minor version**. 1.0.0 is stabilization + community-plugin readiness.

| Version | Theme | Scope |
|---|---|---|
| **0.2.0** | 1 — Session & model control + slash-popover foundation | See detailed spec below |
| 0.3.0 | 2 — Rich input (remainder) | `@` note mentions, image paste/drag-drop, composer history/draft, `followUp` send option |
| 0.4.0 | 3 — Extension UI | Real `select`/`confirm`/`input`/`editor` modals, `setStatus`/`setWidget`/`setTitle` |
| 0.5.0 | 4 — Observability & status | Footer: tokens/cost/context usage (`get_session_stats`), unread indicator + optional notification, structured run timeline |
| 0.6.0 | 5 — Transcript UX | Copy message/transcript, search, jump-to-bottom button, export HTML (`export_html`), edit & resend via fork, long-session perf |
| 0.7.0 | 6 — Resilience, settings, packaging | Expanded settings, auto-restart option, test harness in repo + CI, release workflow, Flatpak health check |
| 1.0.0 | — | Stabilization + community-plugin readiness |

Per-version done criteria: implement → `npm run build` → smoke tests → reload in Obsidian + verify → bump version in `manifest.json`, `package.json`, `package-lock.json`, `versions.json` → commit vault → sync/push standalone repo `git@github.com:lamdv/piridot.git` (preserve its LICENSE).

---

## v0.3.0 — Rich input (remainder) (shipped)

Theme 2 remainder:

- **`@` note mentions**: mention popover for vault markdown notes (fuzzy on
  basename + path, capped at 50 results); selection inserts `@<note path> `.
  Closes on Esc/blur/whitespace/no matches.
- **Image paste/drag-drop**: clipboard images and dropped image files become
  removable pending thumbnails above the composer; sent via `prompt { images }`
  as base64 `ImageContent` (20 MB cap per image).
- **Composer history/draft**: Up/Down history recall (first/last line, popover
  closed) with draft restoration; per-session drafts persisted to Obsidian local
  storage and restored on session switch; cleared on send/slash actions.
- **`followUp` send option**: while streaming, Enter/Send steers and the
  Follow up button or Ctrl/Cmd+Enter queues `streamingBehavior: "followUp"`.
- New pure modules `src/composer-state.ts`, `src/mentions.ts`, `src/images.ts`;
  `SessionController.prompt` accepts `{ images, behavior }`.
- Smoke tests extended (transport 9/9, session 18/18).

---

## v0.2.1 — Patch release (shipped)

- Model/thinking strip split into two lines (model line + level-only line) to avoid truncation in narrow sidebars.
- `/model` now refreshes the model catalog before showing the picker by restarting an idle Pi process (reloading configured/refreshed models without losing the current session); while streaming it falls back to the current list so runs aren’t interrupted.
- Docs/version metadata synced to `0.2.1`; smoke tests extended (transport 9/9, session 13/13).

---

## v0.2.0 — Session & model control + slash-command popover foundation

### Locked decisions

1. **Vault-local sessions only.** Session picker must never list or open sessions that don't belong to this vault:
   - cwd is the vault root.
   - Pi session directory for a cwd = `<pi agent dir>/sessions/<encoded cwd>` where encoded cwd is `--` + cwd with leading `/` stripped and remaining `/` replaced by `-` + `--` (for `/home/ldang/Documents/my-vault` → `--home-ldang-Documents-my-vault--`). Default pi agent dir `~/.pi/agent`; honor `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` if present.
   - List only `*.jsonl` files directly in that directory.
   - Additionally parse each candidate session's first line (session header) and require `header.cwd === vaultRoot` before listing/opening. Reject anything else, even a symlink.
2. **Resume last session setting**: default **OFF**, user-configurable in settings (`resumeLastSession`). When ON, persist `lastSessionFile` (vault-local, validated as above) in plugin `data.json` and auto-resume on Obsidian launch. When OFF, fresh Obsidian launch starts blank. Existing in-launch view-state resume (launchNonce) stays.
3. **Slash-command popover** in the composer is the primary control surface for model, thinking level, and session operations:
   - Trigger: `/` at the start of the composer input. Keyboard nav ↑/↓, Enter select, Esc close, type-to-filter (fuzzy).
   - **Piridot built-ins** (handled locally by the plugin, never sent to pi):
     - `/model [query]` → picker from `get_available_models` (show `provider · name`), calls `set_model {provider, modelId}`
     - `/thinking [level]` → picker from `get_available_thinking_levels`, calls `set_thinking_level {level}`
     - `/sessions` → vault-local session picker → `switch_session {sessionPath}`; hydrate history after switch; handle `cancelled`
     - `/new` → `new_session`
     - `/rename <name>` → `set_session_name`
     - `/compact [instructions]` → `compact {customInstructions?}`
     - `/fork` → list `get_fork_messages` picker → `fork {entryId}`; put returned text in composer
     - `/clone` → `clone`
   - **Pi-discovered commands** from `get_commands`: prompt templates (`/name`), skills (`/skill:name`), extension commands. Selecting inserts `/name ` (send with Enter to let pi execute/expand); show source hint in the popover.
4. **Model indicator strip beneath the header**: two lines — model (`provider · model name`, e.g. `deepseek · DeepSeek V4.1 Flash`) and thinking level (level only, e.g. `low`, no `thinking:` prefix). Updates from `get_state`, after `set_model` / `set_thinking_level`, on `thinking_level_changed`, and after `switch_session`/`new_session`. Footer stays reserved for usage/cost/context in 0.5.0.
5. **Scope guard**: do NOT include 0.3+ features (no `@` mention autocomplete, image paste, extension UI dialogs beyond current stub, footer stats, transcript tools) unless trivially needed.

### RPC commands to add (transport `types.ts` + `rpc-client.ts`)

`get_available_models`, `set_model`, `get_available_thinking_levels`, `set_thinking_level`, `set_thinking_level` events (`thinking_level_changed`), `get_commands`, `switch_session`, `fork`, `get_fork_messages`, `clone`, `set_session_name`, `compact`. (Existing: `prompt`, `abort`, `clear_queue`, `get_state`, `get_messages`, `new_session`.)

### Suggested file work

- `src/transport/types.ts`, `src/transport/rpc-client.ts` — add command + response/result types and typed client methods.
- `src/session.ts` — controller methods: `listModels`, `setModel`, `listThinkingLevels`, `setThinkingLevel`, `listCommands`, `listVaultSessions` (via helper), `switchSession`, `forkMessages`, `fork`, `clone`, `setSessionName`, `compact`; track current model/thinking/commands; emit change event for header strip; localStorage of last session when enabled (plugin handles persistence).
- `src/vault-sessions.ts` (new) — vault-local session dir resolution + header cwd validation + listing metadata (name, mtime, messageCount/size).
- `src/slash-popover.ts` or inside `view.ts` — reusable popover component with filtering/nested pickers.
- `src/view.ts` — header status strip; slash trigger in composer; pickers; wire session ops and rename; handle state refresh.
- `src/settings.ts` — `resumeLastSession` toggle; persist `lastSessionFile` only when enabled.
- `src/main.ts` — load/save lastSessionFile honoring setting; pass resume file to view on startup when enabled.
- Update `DESIGN.md` decisions log; bump version to `0.2.0` (manifest, package.json, package-lock, versions.json).

### Acceptance criteria

- `/` opens popover; typing filters; ↑↓/Enter/Esc work; built-ins and `get_commands` entries displayed with hints.
- `/model` changes model, strip updates, subsequent run uses selected model (verify via `get_state`/fake tests).
- `/thinking` changes level, strip updates.
- `/sessions` lists ONLY sessions from this vault's session dir with valid header `cwd === vaultRoot`; selecting one loads its history; foreign-path/symlink/other-cwd sessions are excluded (test this).
- `resumeLastSession` off → fresh launch blank; on → resumes last session used in this vault (only vault-local).
- `/rename`, `/compact`, `/new`, `/fork`, `/clone` work via popover; errors surface as notices; existing Stop/Esc/steer/tool-card/sticky-scroll behavior unchanged.
- `npm run build` passes; transport/session smoke tests extended and passing (extend harness in `/home/ldang/Documents/my-vault/sandbox/pi-chat-smoke/`; fake pi may need new commands); reload Obsidian + verify panel and strip with live pi.
- Experiment carefully in Flatpak: plugin runs inside Flatpak Obsidian; it can read `~/.pi` via home filesystem access — verify session listing works.

### Verification notes (environment)

- Obsidian is Flatpak (`md.obsidian.Obsidian`); CLI at `obsidian` with `XDG_RUNTIME_DIR=/run/user/1000/.flatpak/md.obsidian.Obsidian/xdg-run`; plugin reload `obsidian plugin:reload id=piridot`; open `obsidian command id=piridot:open-piridot`; `obsidian tabs`.
- Plugin runs pi on host via `flatpak-spawn --host --watch-bus --directory=<cwd> pi ...` (D-Bus talk permission already granted via flatpak override).
- Vault root `/home/ldang/Documents/my-vault`; plugin dir `.obsidian/plugins/piridot`; standalone repo `git@github.com:lamdv/piridot.git` (already has v0.1.0 commit + LICENSE).
- Vault has its own git remote (`obsidian-vault.git`) separate from plugin repo: commit plugin changes in vault repo, and sync plugin files to the standalone repo & push.
