# owner-switch-01-toggle: say "I'm using the PC", then "I'm done"

Persona: the person at the machine, who runs several Claude Code sessions that build and test in the background, and now wants the machine for their own work. Mouse and keyboard, desktop app.
Goal: heavy jobs from every session stop competing with them until they say they are done.
Entry state: the desktop app with a session open, the plugin enabled in lease mode (the default), the switch off, its widget never closed.
Preconditions: no `owner-busy.json` in the lock folder, or one that says `"on": false`. For step 4, a second session that can run a build.

## Steps

| # | Intent | Action | Expected visible result |
| - | ------ | ------ | ----------------------- |
| 1 | See whether the machine is theirs | Look at the edge of the chat area or the session rail | A small pane titled `PC use` reads `PC free`, `no limits`, and has one button, `I'm using the PC`. The locks pane is not open. No other pane lost its place. |
| 2 | Claim the machine | Click `I'm using the PC` | The pane reads `PC in use`, then the time, `1 job · 4 cores · no GPU`, and the button reads `I'm done`. A toast says one heavy job at a time. Under the prompt: `Owner is using the PC: 1 job · 4 cores · no GPU`. |
| 3 | Read the details | Expand the pane | The same state in sentences: one heavy job at a time, at most 4 cores, graphics card refused; one button, `I'm done`; a line naming the command for the limits. |
| 4 | Check that it holds elsewhere | In the second session, start two builds | Within 15 seconds its line under the prompt shows the switch. The first build runs; the second is refused with "The owner is using the PC", the minutes, and that it is queued. |
| 5 | Give the machine back | Click `I'm done` | The pane reads `PC free`; the line under the prompt loses the switch's text and keeps any lock text. The queued build is admitted on its next try. |

## Success criteria

- After step 2 the record says on, and stays on after every session is closed and the app restarted: a new session shows `PC in use` and the line under the prompt.
- After step 5 the record says off in every session within 15 seconds.
- A build that ran before step 2 is never stopped.

## Edge and error branches

| Step | Condition | Expected result and recovery |
| ---- | --------- | ---------------------------- |
| 2 | The click expands the pane instead of pressing the button | The expanded pane shows the same button; pressing it there turns the switch. |
| 2 | The record cannot be saved | A toast says the switch could not be turned; the pane keeps its old state. Press again. |
| 1 | The record is damaged | The pane reads `PC free` with a red line saying the record is damaged and counts as off; one toast per session says the same. A press writes it anew. |
| 1 | The session runs `lockModel` `mutex` | A red line says the switch is not enforced here; the line under the prompt says so too. |
| 1 | The person closed the widget earlier | No widget. `/hwlock busy widget` opens it again; `/hwlock busy on` and `off` work without it. |
| 2 | The person wants other limits | `/hwlock busy on cores=2 gpu=allow`; the pane and the line under the prompt show `2 cores` and `GPU allowed`. A wrong value is answered with the usage, and nothing changes. |
| 4 | The command is sent by the model, not typed | `on`, `off` and `widget` are refused as "for the person at the keyboard"; `status` answers. |
| 1 | A surface without the widget seat (terminal) | Nothing opens unasked. `/hwlock busy widget` opens an ordinary pane with the same content. |

## Accessibility per step

| Step | Keyboard only | Screen reader announcement | Contrast | Focus |
| ---- | ------------- | -------------------------- | -------- | ----- |
| 1 | `/hwlock busy` answers the state as text | The pane's text: state, limits, button label | State is in words and a mark (`✓`, `🧑`), not colour alone | The pane opens without taking the keyboard |
| 2, 5 | `/hwlock busy on`, `/hwlock busy off`; in a focused pane Tab reaches the one button | The button's label says what a press does; the toast states the new state | The on state is bold as well as coloured | Stays where it was; the prompt keeps the keyboard |
| 3 | The pane's own focus keys | Full sentences, no abbreviations | As step 1 | The person's, on expanding |

## Variants

- Sizes: the widget (about 28 columns: every line is cut at the end, never wrapped) and the expanded pane (lines wrap).
- Surfaces: desktop app (widget), terminal (an ordinary pane, only when asked).
- Themes: light and dark; colour carries no meaning by itself.

## What changed

- 2026-12-23 PM-9: first version, written with the feature. Steps 1 to 3 and 5 are covered by the plugin's tests through the test harness; where the app anchors the widget, whether a click on the small form presses the button, and that other plugins' panes keep their place are not walked yet.
