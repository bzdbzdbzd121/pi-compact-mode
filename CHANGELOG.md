# Changelog

## [Unreleased]

- Add `/compact-mode recent <N>` rolling window: show only the latest N activity lines across the whole session (thinking and tool calls each count as one record), with `/compact-mode recent off` to show all again. Hidden records remain in session data and are visible with `Ctrl+O` or when compact mode is off. The recent-window setting is persisted to `<agent-dir>/compact-mode.json` and restored in new sessions. When records are folded out of the window, a `… (+N)` hint is shown at the top of the block's visible records, counting only records folded in that block. Add `/compact-mode help` to print usage for all subcommands.
- Stream tool-call rows as soon as the model starts emitting a tool call.
- Keep activity entries registered while compact mode is off so loading or switching sessions with compact mode off still shows them after re-enabling.
- Write the recent-window config atomically, expand `~` in `PI_CODING_AGENT_DIR`, narrow the `Container.prototype.addChild` patch to custom-entry activity components, and scan the session branch backwards when refreshing the recent window.

## [0.1.0] - 2026-12-17

- Initial release.
- Tool calls render as one compact line per call (`read`, `edit`, `bash`, MCP/custom tools) with target path/command, remaining arguments, status symbol, and width truncation; raw tool output stays hidden until expanded.
- Thinking content renders as a single streaming transcript line: grows from the start, freezes with `…` when the line is full, restarts on a new paragraph, and finishes with `✓`.
- Skill invocations render as a compact `✓ skill  <name>  location=<path>` line.
- Request activity is grouped into one block with no blank lines between records, preserving a blank line before the block and before the assistant's visible answer.
- Activity snapshots persist as custom session entries (excluded from LLM context) and survive reload/resume.
- `Ctrl+O` expands full native tool/skill/thinking details; `/compact-mode on|off|status` toggles compact mode.
