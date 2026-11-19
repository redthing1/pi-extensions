# Background Work

Run commands in the background and receive updates in Pi's TUI.

## Usage

| Tool | Action |
| --- | --- |
| `bash({command, background: true})` | Run a command and receive its final result. |
| `monitor({command, timeout?})` | Receive intermediate events, such as service readiness or file changes. |
| `background_wait({id})` | Wait briefly for a result needed for the next step. |
| `background_status({id?})` | Inspect jobs and available output. |
| `background_stop({id})` | Request cancellation and report the job’s state. |

Background commands return immediately. Automatic updates arrive between agent
steps or start a new turn when the agent is idle. They wait while a form is open.
Explicit waits share a 30-second budget per agent run.

Foreground Bash moves to the background after 30 seconds. Press Ctrl+B or use
`/background` to move it there sooner or release a command or subagent wait.
Remap `extension.background.promote` in `keybindings.json`. Set it to `[]` to
disable the shortcut.

Escape in the main editor or `/background mute` turns off automatic updates for
existing jobs. The jobs keep running and their results remain available.

## Limits

Have a monitor command print one concise event per line. Monitors batch events at
least five seconds apart. The default lifetime is 300 seconds, capped at 1800.
Oversized events or backlogs stop the watcher with an error.

Up to eight managed commands can run, including foreground work, with 64 retained
job records. Command capture stops at 32 MiB; redirect larger output to a file.
Page retained output through `read_output`.

Commands use the execution timeout set at launch. Request a longer `timeout` when
starting work that needs it.

Jobs use the selected Bash tool, including Teleport and Safety policies. Workspace
loss never falls back to local execution. Session replacement, reload, and
shutdown stop owned work. Explicit background requests require the TUI.
