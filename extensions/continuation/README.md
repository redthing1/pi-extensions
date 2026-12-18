# Goal and Persist

## Persist

In the terminal, `/persist` toggles Persist for the current conversation
branch. Use `/persist on` or `/persist off` to set it explicitly.

With Persist on, Pi checks whether it has completed your request before
stopping. Even a short answer can cost one extra model request. Pi waits
for job and subagent results without polling the model.

`/persist status` shows or hides progress and the next step above the editor.
Ctrl+O shows checkpoints and handoffs. F8 pauses or resumes continuation.
Use the usual interrupt to stop running work.

## Goal

An unfinished goal takes precedence over Persist. Set one explicit objective
with an optional token budget.

```text
/goal Implement the new command --budget 80k
```

`/goal` opens setup or the current goal panel. The footer shows progress.
A goal belongs to the current conversation branch.

| Command | Action |
| --- | --- |
| `/goal status` | Show state and usage. |
| `/goal pause` | Pause continuation. |
| `/goal resume` | Resume a paused, blocked, or waiting goal. |
| `/goal replace <objective> [--budget 80k]` | Replace the goal without confirmation. |
| `/goal budget <tokens>`, `/goal budget clear` | Set or remove the budget. |
| `/goal clear` | Clear the goal. |

Budgets accept values such as `80k` and `1.5m`. F8 pauses or resumes the goal.
Setting a new objective through `/goal <objective>` asks before replacing an
existing goal.

The model can read, explicitly create, complete, or mark a repeatedly blocked
goal through `get_goal`, `create_goal`, and `update_goal`. A normal settlement
continues an active goal. A terminal provider error leaves it waiting until a
successful turn or `/goal resume`.
