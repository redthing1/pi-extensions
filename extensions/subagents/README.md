# Subagents

Delegate focused tasks to child Pi processes, locally or through Teleport.

## Usage

```ts
subagent({
  tasks: [{
    label: "review",
    task: "Review the authentication flow.",
    tools: ["read", "grep", "parent_message"]
  }],
  background: true
})
```

Each task requires `task` and `tools`; `tools: []` grants no tools. Working
directory, model, and thinking level default to the parent's. A model override
stays within the parent's provider and scoped models. `background` is required:
`true` returns child IDs immediately; `false` briefly waits for findings or results.

| Tool | Action |
| --- | --- |
| `subagent_list` | List outstanding work or inspect selected children. |
| `subagent_send` | Send context or steering to a running child. |
| `subagent_wait` | Receive the next findings or results, waiting up to 30 seconds. |
| `subagent_cancel` | Request cancellation and wait up to 30 seconds for cleanup. |

With [Background Work](../background-work/README.md), Ctrl+B or `/background`
releases foreground waits while children continue. Subagent waits share a
30-second budget per agent run; use `timeoutSeconds` for a shorter wait. Updates
arrive between steps or resume an idle parent.

Large results provide continuation calls. Status and completion notices do not
collect an answer; reading its final page does. `includeCollected: true` shows
retained history. Up to 64 child records are retained; collected history makes
room for new work.

`/subagents` opens the live panel. A child granted `parent_message` can send findings
while it continues. Escape interrupts the parent and silences existing automatic
updates; results remain available for explicit collection. Finished children cannot
be reopened.

## Settings

In `~/.pi/agent/subagents/config.json`:

```json
{ "maxConcurrency": 4 }
```

Four children run at once by default; excess tasks queue. Children inherit the
applicable workspace and policy contributions. They do not inherit ambient
extensions or delegation tools. Session replacement, reload, and shutdown stop
owned work.

Run records live under `runs/subagents` in the Pi agent directory. Client ZDR keeps
messages and results in memory and cleans temporary launch inputs when children end.
