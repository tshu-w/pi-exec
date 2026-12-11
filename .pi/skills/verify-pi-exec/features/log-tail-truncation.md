# Log tail & truncation

Log tail & truncation caps `bash` notifications and live views to the last 2,000 lines or 50 KB, includes a truncation notice pointing to the complete `output.log`, preserves full logs for background or truncated runs, and deletes untruncated foreground logs automatically.

## Sub-features

- `log-line-truncation` truncates multi-thousand-line background output to the last 2,000 lines with exact line range notice and full log path.
- `log-byte-partial-line` truncates an oversized (>50 KB) single line to its last 50.0 KB with byte-length notice and `lastLinePartial: true`.
- `log-full-preserved` retains the complete untruncated output in `${TMPDIR}/pi-bash-XXXXXX/output.log`.
- `log-fg-untruncated-removed` removes the temporary `pi-bash-*` directory and `output.log` when a foreground command finishes without truncation.

## How to get to it (user POV)

- Run a background `bash` command that emits >2,000 lines or a >50 KB single line, then read the `<bash-result>` notification and inspect the `Full output:` file.
- Run a short foreground `bash` command and inspect `${TMPDIR}` after it finishes.

## Driving it with verify-pi-exec.mjs

Preconditions:

- Isolated harness launched with `--bg-after 1` and `doctor` reports `ok: true`.
- `$RUN_DIR/tmp` is empty before starting.

- **Foreground untruncated log removal.** Run `$H bash --run-dir "$RUN_DIR" --cmd "echo short-fg" --out "$EVIDENCE_DIR/log-fg-short.json"`. Wait up to 500 ms and list `$RUN_DIR/tmp` (`ls -A "$RUN_DIR/tmp"`). Output is `short-fg` and `$RUN_DIR/tmp` contains zero `pi-bash-*` directories.
- **Line-limit truncation (>2000 lines).** Run `$H bash --run-dir "$RUN_DIR" --cmd "seq 1 3000" --background --out "$EVIDENCE_DIR/log-lines-start.json"` (record `LOG1` from `details.fullOutputPath`), then `$H wait-notifications --run-dir "$RUN_DIR" --count 1 --out "$EVIDENCE_DIR/log-lines-notify.json"`. Notification text contains `[Showing lines 1001-3000 of 3000. Full output: $LOG1]`, `details.truncation.truncatedBy` is `"lines"`, `details.fullOutputPath` equals `LOG1`, and `wc -l < "$LOG1"` equals `3000`.
- **Byte-limit partial single-line truncation (>50 KB).** Run `$H bash --run-dir "$RUN_DIR" --cmd "perl -e 'print \"a\" x 210000, \"\\n\"'" --background --out "$EVIDENCE_DIR/log-bytes-start.json"` (record `LOG2`), then `$H wait-notifications --run-dir "$RUN_DIR" --count 2 --out "$EVIDENCE_DIR/log-bytes-notify.json"`. Notification text contains `[Showing last 50.0KB of line 1 (line is 205.1KB). Full output: $LOG2]`, `details.truncation.lastLinePartial` is `true`, `details.truncation.totalLines` is `1`, and `wc -c < "$LOG2"` equals `210001`.
- **Capture rendered notification & disk stats.** Confirm `notifications[0].rendered` includes `[Full output: $LOG1. Truncated: showing 2000 of 3000 lines]` and save `wc -lc "$LOG1" "$LOG2" > "$EVIDENCE_DIR/log-disk-counts.txt"` before cleanup.

## Gotchas

- Foreground untruncated log removal happens asynchronously right after command exit; allow a brief poll (~200 ms) before asserting `$RUN_DIR/tmp` is empty.
- `output.log` lives inside `$RUN_DIR/tmp/pi-bash-XXXXXX/`; `cleanup` deletes `$RUN_DIR`, so capture `wc` stats or copies into `$EVIDENCE_DIR` before running `cleanup`.
- `perl` is used for deterministic single-line byte generation because POSIX `head`/`tr` behavior with long lines differs across platforms.
