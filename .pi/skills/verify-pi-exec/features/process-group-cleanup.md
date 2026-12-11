# Process-group cleanup

Process-group cleanup stops an entire detached command tree (parent shell and child processes), escalates from `SIGTERM` to `SIGKILL` after 250 ms when a process ignores `SIGTERM`, stops background commands on session shutdown, and reports interrupted jobs once on session restart.

## Sub-features

- `cleanup-group-tree` terminates both the shell leader and spawned child processes in the same PGID when stopped.
- `cleanup-sigterm-to-sigkill` escalates to `SIGKILL` when a process traps and ignores `SIGTERM`, leaving zero surviving PGID members.
- `cleanup-fg-abort` stops a running foreground command's process group when its `AbortSignal` aborts.
- `cleanup-session-shutdown` stops all running background commands silently on session shutdown and clears `session:busy`.
- `cleanup-restart-report` emits one `status="unknown"` `<bash-result>` report on session reload and does not duplicate it on subsequent reloads.

## How to get to it (user POV)

- Open `/jobs`, press `Enter` on a running command, and press `Esc` to stop it (`Cancelled by the user.`).
- Abort an in-flight foreground `bash` command.
- End or leave a Pi session while background commands are running, then resume/reload the session.

## Driving it with verify-pi-exec.mjs

Preconditions:

- Isolated harness launched with `--bg-after 1` and `doctor` reports `ok: true`.
- No background commands are running (`sessionBusy: false`).

- **Start SIGTERM-ignoring process group with child.** Run `$H bash --run-dir "$RUN_DIR" --cmd "trap '' TERM; sleep 300 & echo ready; wait" --background --out "$EVIDENCE_DIR/cleanup-trap-start.json"`. Record `PGID` from `details.pgid` and `LOG` from `details.fullOutputPath`.
- **Verify group members are alive.** Run `$H ps-group --pgid "$PGID" --out "$EVIDENCE_DIR/cleanup-before-stop.json"`. Output shows `alive: true` with both shell and `sleep` members sharing `pgid: $PGID`.
- **Stop via `/jobs` viewer `Esc`.** Open `/jobs`, enter the viewer, and press `Esc`:
  - `$H jobs-open --run-dir "$RUN_DIR" --out "$EVIDENCE_DIR/cleanup-jobs-list.json"`
  - `$H jobs-key --run-dir "$RUN_DIR" --key enter --out "$EVIDENCE_DIR/cleanup-jobs-viewer.json"`
  - `$H jobs-key --run-dir "$RUN_DIR" --key escape --wait-ms 500 --out "$EVIDENCE_DIR/cleanup-jobs-after-esc.json"`
  - `$H jobs-key --run-dir "$RUN_DIR" --key ctrl+c --out "$EVIDENCE_DIR/cleanup-jobs-closed.json"`
- **Verify SIGTERM->SIGKILL eliminated entire PGID.** Wait for the cancellation notification and check OS processes:
  - `$H wait-notifications --run-dir "$RUN_DIR" --count 1 --out "$EVIDENCE_DIR/cleanup-cancel-notify.json"`
  - `$H ps-group --pgid "$PGID" --out "$EVIDENCE_DIR/cleanup-after-stop.json"`
  Notification has `status="cancelled"` with `Cancelled by the user.`, and `ps-group` shows `alive: false` and `members: []`.
- **Foreground abort cleanup.** Run `$H bash --run-dir "$RUN_DIR" --cmd "trap '' TERM; sleep 300" --timeout 30 --abort-after-ms 300 --out "$EVIDENCE_DIR/cleanup-fg-abort.json"`. Response has `ok: false` and `error` mentions `aborted` (and no lingering `sleep 300` remains after cleanup).
- **Session shutdown & reload unknown report.** Start a second background job, verify `sessionBusy: true`, shut down, verify group is dead with zero new notifications, then reload twice:
  - `$H bash --run-dir "$RUN_DIR" --cmd "exec sleep 300" --background --out "$EVIDENCE_DIR/cleanup-shutdown-start.json"` (record `PGID2` and `LOG2`)
  - `$H shutdown --run-dir "$RUN_DIR" --out "$EVIDENCE_DIR/cleanup-shutdown.json"` (`sessionBusy: false`, `bashResultCount` unchanged at `1`)
  - `$H ps-group --pgid "$PGID2" --out "$EVIDENCE_DIR/cleanup-shutdown-ps.json"` (`alive: false`, `members: []`)
  - `$H reload --run-dir "$RUN_DIR" --out "$EVIDENCE_DIR/cleanup-reload-1.json"` (one new `<bash-result pgid="$PGID2" status="unknown">` containing `Outcome unknown after restart` and `Full output: $LOG2`)
  - `$H reload --run-dir "$RUN_DIR" --out "$EVIDENCE_DIR/cleanup-reload-2.json"` (`bashResultCount` does not increase on the second reload)

## Gotchas

- `stop()` waits up to 250 ms between `SIGTERM` and `SIGKILL`; pass `--wait-ms 500` after `escape` (or wait for `wait-notifications`) before running `ps-group`.
- Never test `stop` by running raw `kill` with `-1`, `0`, or PID `1`; drive stop through `/jobs`, `shutdown`, or `cleanup`.
- `shutdown` leaves the daemon running so you can immediately call `reload` to verify `reportLost`; always run `cleanup` afterward to exit the daemon and remove `$RUN_DIR`.
