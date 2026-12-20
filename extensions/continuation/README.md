# Goal and Persist

An unfinished goal takes precedence over Persist. **Esc** interrupts either
mode. Send a message to resume with new instructions, or press **F8** to
continue immediately. A pause set with **F8** lasts across messages.

## Persist

In the terminal, `/persist` toggles Persist for the current conversation
branch. Use `/persist on` or `/persist off` to set it explicitly.

With Persist on, Pi checks whether it has completed your request before
stopping. Even a short answer can cost one extra model request. Pi waits
for job and subagent results without polling the model.

`/persist status` shows or hides progress and the next step above the editor.
Ctrl+O shows checkpoints and handoffs.

## Goal

Set one explicit objective with an optional token budget.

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

Budgets accept values such as `80k` and `1.5m`.
Setting a new objective through `/goal <objective>` asks before replacing an
existing goal.

The model can read, explicitly create, complete, or mark a repeatedly blocked
goal through `get_goal`, `create_goal`, and `update_goal`. A normal settlement
continues an active goal. A terminal provider error leaves it waiting until a
successful turn or `/goal resume`.
