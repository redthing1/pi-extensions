# Apply Patch

Use `apply_patch` for related changes across files in the active workspace,
locally or over Teleport. It takes one `input` string with a Codex-style patch.
Group changes to each file under one header and include enough context to
match each hunk exactly once.

Pi checks the entire patch before writing. If a write fails, Pi stops and
reports what changed. Re-read affected files before retrying.
