# codemap

A Claude Code mod that keeps a live treemap of the current git repository in a pane beside
the conversation, and lights up the code that is being searched, read, and edited as Claude and
its subagents work.

## Install

At the prompt of a terminal session:

```
/plugin install codemap --marketplace SDNick484/codemap
```

From a shell:

```
claude plugin install codemap --marketplace SDNick484/codemap
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add
marketplace with `SDNick484/codemap`, then Add plugin.

Then, inside any git repository, run `/codemap` to show the map, and `/codemap` again to hide it.
The map is drawn in the terminal. Other apps show the list of touched files instead.

## The map

- A tile is a file, sized by its bytes with a cap. Large folders fold into one tile.
- Dim: untouched. Blue: searched. Light: read. Orange: edited. Only the lines touched light up.
- The file touched last glows, then fades over about 7 seconds.
- A letter on a colored cell is an agent at work, on the line it is at. `A` is the main agent.
- Pins, in a tile's lower right corner: `M` a change not committed, `!` a failed edit, `2`
  touched by two or more agents.
- Under the map: files read and edited, lines read, the active agents, and the last 8 files
  touched, each with its agent and operation.

New and deleted files join and leave the map within a few seconds. A subagent in its own git
worktree lights the same map. With `NO_COLOR` set the map is drawn in shades of the terminal's own
colors. With `prefersReducedMotion` on in Claude Code's settings nothing glows or fades.

## What it does not do

- It only observes. It never changes or delays a tool call.
- It makes no network calls, and keeps paths and line numbers, never file contents.
- Bash is read with care, not completely: `cat`, `nl`, `head`, `tail`, `sed -n`, `rg`, `grep`, and
  `rm`, in simple commands. Loops, variables, wildcards, and anything else unsure are skipped.
  Changes a command makes to files come from the diff that Claude Code itself records.

## Cost

On a repository of 14,130 files, with the pane open, a fade costs about 1% of one CPU core at 5
frames a second. The timer stops when nothing fades. After a command that may have changed files, `git
ls-files` and `git status` run in the background, at most once every 3 seconds.

## Code

- `src/events.ts` and `src/shell.ts`: finished tool calls to events.
- `src/layout.ts`: files and a size to tiles.
- `hooks/register.tsx`, `src/paint.ts`, `src/panel.ts`, `src/files.ts`: the mod.

The first two parts import nothing from Claude Code, so they can be reused elsewhere. To
work on the mod, load it with `claude --plugin-dir /path/to/codemap`, and run the tests with
`claude plugin test .`.

MIT licensed.
