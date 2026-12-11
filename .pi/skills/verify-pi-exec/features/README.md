# pi-exec verification map

This directory is the maintained source for verifying the user-facing local behavior of `pi-exec`. Read this index before driving the extension, then follow the matching feature file.

## Baseline preconditions

- `npm run typecheck` passes in the repo root.
- Launch an isolated harness with `--run-dir "$RUN_DIR"` (under `/tmp/pxv-<id>`) and `--bg-after 1`.
- Set `EVIDENCE_DIR="/tmp/pxv-evidence-$RUN_ID"` outside `$RUN_DIR`.
- Run `verify-pi-exec.mjs doctor --run-dir "$RUN_DIR"` and confirm `ok: true`, `src/index.ts` loaded, `bashHasBackgroundParam: true`, and `tmpDir` inside `$RUN_DIR`.
- Never drive an instance not started by this verification run.

## Driving conventions

- Alias `H=".pi/skills/verify-pi-exec/scripts/verify-pi-exec.mjs"` in your shell.
- Start each feature from a clean launched `$RUN_DIR` unless its preconditions say otherwise.
- Treat commands, flags, key names, and expected substrings as literal.
- Save step outputs with `--out "$EVIDENCE_DIR/<feature>-<step>.json"`.
- Run `$H cleanup --run-dir "$RUN_DIR"` after every run; never delete `$EVIDENCE_DIR` during cleanup.

## Proof and skip reporting

- Capture both the triggering action and the resulting state/side effect.
- Tool/process proof includes the `bash` result (`pgid`, `fullOutputPath`), `<bash-result>` notification, and `ps-group` or filesystem checks (`output.log` size/lines/mode).
- `/jobs` UI proof includes the status widget text, list selector screen (`Background commands`), and overlay viewer screen.
- Record the feature ID and entry point with every artifact set.
- Report any skipped remote (`docker:`/`ssh:`) or unreachable path explicitly with the unmet precondition; never claim it passed via a local path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-pi-exec.mjs` starts with `Preconditions:` and uses labeled bullets pairing each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Background launch](./background-launch.md) covers explicit `background: true`, auto-backgrounding after `backgroundAfterSecs`, timeout foreground retention, session-leader isolation, nested-call rejection, and `<bash-result>` notifications.
- [Process-group cleanup](./process-group-cleanup.md) covers stopping child trees via `/jobs` `Esc`, `SIGTERM -> SIGKILL` escalation for trap-ignoring groups, foreground abort cleanup, session shutdown, and restart unknown-job reporting.
- [Log tail & truncation](./log-tail-truncation.md) covers >2000-line and >50 KB single-line tail truncation, preserved full `output.log`, and foreground untruncated log removal.
- [`/jobs` UI & widget](./jobs-ui.md) covers the empty `/jobs` notice, running-count status widget, filterable `Background commands` list, live log overlay viewer, `Esc` stop, `Ctrl+O` expand, and `Ctrl+C` back.
