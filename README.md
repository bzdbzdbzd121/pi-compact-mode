# pi-compact-mode

A compact transcript display for the [pi coding agent](https://github.com/earendil-works/pi). It folds tool calls, thinking content, and skill invocations into tight, one-line records so the terminal does not scroll endlessly while the agent works.

## What it looks like

During one request, thinking lines and tool call lines share one activity block. There are no blank lines inside the block; one blank line separates it from the user message above and from the model's visible answer below.

```text
User message

○ thinking  Let me check the renderer first, then…
✓ read      src/foo.ts  offset=1 limit=50
✓ write     src/foo.ts  content="hello\nworld\n"
✓ edit      src/foo.ts  edits=[{"oldText":"hello\nworld","newText":"hello\ncompact\nworld"}]
✓ bash      $ npm test  timeout=30
✓ thinking  Tests passed, ready to finish…
✓ skill     second-opinion  location=~/.pi/agent/skills/second-opinion/SKILL.md

Assistant's visible answer…
```

- **Tool calls**: one line per top-level call, with status symbol (`○` running, `✓` success, `✗` error), tool name, target path or command, and remaining arguments. Output is hidden while collapsed; lines wider than the terminal are truncated with `…`.
- **Thinking**: shown as a streaming `thinking` line in the transcript. Each paragraph streams from its start, freezes with `…` when the line is full, clears the line when a new paragraph begins, and turns into `✓` when thinking ends. Built-in Thinking blocks (including the collapsed `Thinking...` label) are hidden.
- **Skill invocations** (`/skill:...`): a single `✓ skill  <name>  location=<path>` line instead of a padded `[skill]` box.
- **Expansion**: `Ctrl+O` restores pi's native full tool details and expanded skill content. Inside the activity block, tool lines are hidden while expanded and thinking lines remain.
- **Persistence**: activity snapshots are stored as custom session entries and do not enter the model context. They are restored on reload/resume (with a `thinking` label normalized for older snapshots).
- **Recent window**: `/compact-mode recent <N>` keeps only the latest `N` activity lines (thinking lines and tool calls each count as one record) visible across the whole session. As new records arrive, older ones scroll out of the compact view. Hidden records stay in the session data and are shown when expanded with `Ctrl+O` or when compact mode is off. Use `/compact-mode recent off` (or `0`) to show all records again. When records within an activity block are folded out of the recent window, a hint line such as `… (+3)` appears at the top of that block's visible records, showing how many records of that block are folded. This setting is saved to `<agent-dir>/compact-mode.json` (default `~/.pi/agent/compact-mode.json`) and restored in new sessions.
- **Toggle**: `/compact-mode on`, `/compact-mode off`, `/compact-mode status`, or just `/compact-mode` to switch.

## Requirements

- pi coding agent with interactive TUI mode (tested on pi 1.10.0).
- No extra npm runtime dependencies; it uses the host-provided `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`.

## Install

From GitHub:

```bash
pi install git:github.com/bzdbzdbzd121/pi-compact-mode
```

Or try it for one invocation without installing:

```bash
pi -e git:github.com/bzdbzdbzd121/pi-compact-mode
```

Local checkout:

```bash
pi install ./pi-compact-mode
# or
pi -e ./pi-compact-mode
```

If you copy the single file manually, put `extensions/compact-mode.ts` at `~/.pi/agent/extensions/compact-mode.ts` (auto-discovered).

Remove it with:

```bash
pi remove git:github.com/bzdbzdbzd121/pi-compact-mode
```

## Commands

| Command | Description |
|---|---|
| `/compact-mode` | Toggle compact mode |
| `/compact-mode on` | Enable compact mode |
| `/compact-mode off` | Restore default pi tool/thinking/skill display |
| `/compact-mode recent <N>` | Show only the latest N activity records across the session (rolling window) |
| `/compact-mode recent off` | Show all activity records again (also accepts `0`, `all`, `none`) |
| `/compact-mode recent` | Show the current recent-window setting and usage |
| `/compact-mode status` | Show current state and recent-window setting |
| `/compact-mode help` | Print usage for all subcommands |

The on/off toggle is per-process; a fresh session starts with compact mode enabled. The recent-window setting is persisted on disk and restored in new sessions.

## Notes and known limitations

- **Image tool results** (screenshots, image reads, etc.) are still rendered by pi's host `ToolExecutionComponent` in compact mode; pi's renderer API has no hook to suppress them. Text output remains hidden as described.
- **Sessions recorded before installing this extension** have no activity snapshots. In compact mode those historical tool calls are hidden; use `Ctrl+O` or `/compact-mode off` to inspect them.
- **Turning compact mode off while work is running** keeps recording activity in memory. If you re-enable it later in the same process, the accumulated blocks are flushed into the transcript; if you exit or `/reload` while still off, those pending blocks are not persisted.
- **Shell padding**: when expanded or when compact mode is off, tool rows use an approximate box shell (horizontal padding and background, but no extra top/bottom background padding lines).
- **Rare message ordering**: if a provider emits visible assistant text before a later thinking/toolCall block in the same message, the new activity block may appear before that text.
- **Internal component patches**: to hide built-in thinking blocks when `hideThinkingBlock` is `false`, compact skill invocations, and suppress custom-entry spacer lines for fully hidden activity blocks, the extension patches `AssistantMessageComponent.updateContent`, `SkillInvocationMessageComponent.updateDisplay`, and narrowly wraps `Container.prototype.addChild` for activity components at runtime. These are pi internals; after disabling/removing the extension, restart pi to clear the patches. A pi update may change internal fields and disable the corresponding visual tweak (the extension still loads normally).
- Tested on pi 1.10.0 interactive TUI. Print/RPC/JSON modes are explicitly skipped for activity recording. Provider thinking event coverage and non-Linux platforms are not exhaustively tested.

## Development

The package entry is declared in `package.json`:

```json
{
  "pi": {
    "extensions": ["./extensions/compact-mode.ts"]
  }
}
```

Edit `extensions/compact-mode.ts`, then test with a reload in pi or:

```bash
pi -e ./extensions/compact-mode.ts
```

## License

MIT
