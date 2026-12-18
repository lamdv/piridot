# Piridot (Obsidian plugin)

A chat interface inside Obsidian linked to a Pi RPC session (`pi --mode rpc`).

- **Status**: v0.2.1 — chat, streaming, tool cards, steer/stop/Esc, slash-command popover, model/thinking strip, vault-local session picker, optional resume-last-session, attach note, Flatpak host spawn.
- **Design**: see [DESIGN.md](./DESIGN.md).
- **Requirements**: Obsidian desktop (uses Node `child_process`), `pi` CLI installed.
- **Flatpak Obsidian**: the plugin detects Flatpak and launches pi on the host via
  `flatpak-spawn --host --watch-bus --directory=<vault> <pi>`. This needs the D-Bus
  permission once (then fully quit and reopen Obsidian):
  `flatpak override --user --talk-name=org.freedesktop.Flatpak md.obsidian.Obsidian`

## Scope (v0.2.1)

- One chat view = one pi session, spawned as `pi --mode rpc` with `cwd` = vault root.
- Streaming assistant text + thinking + collapsible tool-call cards.
- Steer while streaming, Stop/Esc (clears queue, restores queued text, aborts).
- New chat, session-file resume within the same Obsidian launch; optional vault-local resume on launch (`resumeLastSession`, default off).
- Slash-command popover: `/model`, `/thinking`, `/sessions`, `/new`, `/rename`, `/compact`, `/fork`, `/clone`, plus Pi-discovered prompt/skill/extension commands.
- Header strip shows `provider · model name · thinking level`.
- Explicit note attachment only (`@<path>`, no implicit context).
- Full default pi tools (`read`, `bash`, `edit`, `write`).
- Error banner with stderr tail + Restart button.

Deferred to later v2 themes: image paste, `@` mention autocomplete, rich extension UI,
token/cost footer, transcript tools, packaging/CI.

## Layout

```
piridot/
├── manifest.json
├── README.md
├── DESIGN.md
├── .gitignore
└── src/
    └── transport/
```

Build files (`package.json`, `esbuild.config.mjs`, `tsconfig.json`, `main.js`, `styles.css`)
are added in milestone 1. `main.js` is committed like the other vault plugins;
`node_modules/` and `data.json` stay ignored.
