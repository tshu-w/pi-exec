# Background launch

Background launch lets the `bash` tool start commands immediately in the background or move long-running commands without a timeout to the background after `backgroundAfterSecs`, returning a process group and log path while delivering a `<bash-result>` steer notification upon completion.

## Sub-features

- `bg-explicit` starts a command immediately in the background when `background: true` is passed.
- `bg-auto-move` moves a foreground command without `timeout` to the background once `backgroundAfterSecs` elapses.
- `bg-timeout-stays-fg` keeps a command in the foreground past `backgroundAfterSecs` when `timeout` is specified.
- `bg-session-leader` runs each command as its own detached session/process-group leader with a `0700` temp log directory.
- `bg-nested-reject` rejects `background: true` in nested tool calls.

## How to get to it (user POV)

- Call the `bash` tool with `background: true`.
- Call the `bash` tool without `timeout` for a command running longer than `backgroundAfterSecs`.
- Call the `bash` tool with `timeout` set to keep a longer command in the foreground.
- Call the `bash` tool with `background: true` from a nested tool context (such as a `codemode` script).

## Driving it with verify-pi-exec.mjs

Preconditions:

- Isolated harness launched with `--bg-after 1` and `doctor` reports `ok: true`.
- `$RUN_DIR/tmp` starts empty and no background commands are running.

- **Explicit background start.** Start a short background command. Run `$H bash --run-dir "$RUN_DIR" --cmd "printf 'one\ntwo'" --background --out "$EVIDENCE_DIR/bg-explicit-start.json"`. Response has `ok: true`, `text` matching `Command started (process group <pgid>). Full output: <tmp>/pi-bash-*/output.log`, `details.pgid`, `details.fullOutputPath`, and `structuredContent: null`.
- **Completion notification.** Wait for the first notification. Run `$H wait-notifications --run-dir "$RUN_DIR" --count 1 --out "$EVIDENCE_DIR/bg-explicit-notify.json"`. Notification text has `<bash-result pgid="<pgid>" status="succeeded">`, output `one\ntwo`, and `details.fullOutputPath` is omitted because output was not truncated.
- **Auto-move after threshold.** Run a command longer than `backgroundAfterSecs` without a timeout. Run `$H bash --run-dir "$RUN_DIR" --cmd "sleep 1.5; echo moved-done; exit 1" --out "$EVIDENCE_DIR/bg-auto-move.json"`. Tool returns after ~1s with `Command moved to the background (process group <pgid>). Full output: <log>` and `widget` shows `1 command running · /jobs to view`.
- **Verify log dir permissions and process group.** Check the log directory mode (`stat -f '%Lp' "$(dirname "$LOG")"` on macOS or `stat -c '%a'` on Linux) is `700`, and run `$H wait-notifications --run-dir "$RUN_DIR" --count 2 --out "$EVIDENCE_DIR/bg-auto-notify.json"`. Second notification has `status="failed"` and ends with `Command exited with code 1\n</bash-result>`.
- **Timeout stays foreground.** Run a command exceeding `backgroundAfterSecs` with a timeout. Run `$H bash --run-dir "$RUN_DIR" --cmd "sleep 1.5; echo fg-done" --timeout 10 --out "$EVIDENCE_DIR/bg-timeout-fg.json"`. Response returns `fg-done` directly with `details.pgid` absent.
- **Session leader check.** Run `$H bash --run-dir "$RUN_DIR" --cmd "ps -o stat= -p \$(ps -o pgid= -p \$\$)" --out "$EVIDENCE_DIR/bg-session-leader.json"`. Output contains `s` (session leader).
- **Nested call rejection.** Run `$H bash --run-dir "$RUN_DIR" --cmd "true" --background --nested --out "$EVIDENCE_DIR/bg-nested.json"`. Response has `ok: false` and `error` equals `` `background` is not available in nested tool calls. ``.

## Gotchas

- `backgroundAfterSecs` defaults to `120` if missing or non-positive in `settings.json`; launch with `--bg-after 1` so auto-move is fast and deterministic.
- Background commands keep their `output.log` on disk even after completion; copy any log excerpts you want into `$EVIDENCE_DIR` before running `cleanup`.
- `wait-notifications --count N` counts cumulative `bash-result` messages in the current session, not just messages since the last command.
