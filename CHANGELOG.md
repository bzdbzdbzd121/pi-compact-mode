# Changelog

## [0.1.0] - 2026-12-17

- Initial release.
- Tool calls render as one compact line per call (`read`, `edit`, `bash`, MCP/custom tools) with target path/command, remaining arguments, status symbol, and width truncation; raw tool output stays hidden until expanded.
- Thinking content renders as a single streaming transcript line: grows from the start, freezes with `…` when the line is full, restarts on a new paragraph, and finishes with `✓`.
- Skill invocations render as a compact `✓ skill  <name>  location=<path>` line.
- Request activity is grouped into one block with no blank lines between records, preserving a blank line before the block and before the assistant's visible answer.
- Activity snapshots persist as custom session entries (excluded from LLM context) and survive reload/resume.
- `Ctrl+O` expands full native tool/skill/thinking details; `/compact-mode on|off|status` toggles compact mode.
