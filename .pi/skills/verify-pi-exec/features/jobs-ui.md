# `/jobs` UI & widget

`/jobs` lets a user monitor active and finished background commands from a status widget above the editor, open a filterable list titled `Background commands`, inspect live tail output in an overlay viewer, expand output with `Ctrl+O`, stop a running command with `Esc`, and return with `Ctrl+C`.

## Sub-features

- `jobs-empty-notice` shows `No background commands.` when `/jobs` runs with no background history.
- `jobs-widget-count` updates the widget between `1 command running · /jobs to view`, `2 commands running · /jobs to view`, and hidden when none run.
- `jobs-list-filter` opens the `Background commands` selector with `$ <command>  <status>  <time>` rows and filters rows as text is typed.
- `jobs-live-viewer` opens the overlay viewer on `Enter`, showing live output and footer hints `escape stop` and `ctrl+c back`.
- `jobs-viewer-stop-and-back` stops a running job without confirmation on `Esc`, updates the viewer to `Cancelled by the user.`, and closes on `Ctrl+C`.

## How to get to it (user POV)

- Run `/jobs` in the Pi prompt when zero, one, or multiple background commands exist.
- Observe the widget line above the editor while background commands run.
- Type to filter in the `Background commands` list, press `Up`/`Down` to navigate, `Enter` to open the live viewer, `Ctrl+O` to toggle output expansion, `Esc` to stop a running command (or cancel the list), and `Ctrl+C` to close the viewer.

## Driving it with verify-pi-exec.mjs

Preconditions:

- Isolated harness launched with `--bg-after 1` and `doctor` reports `ok: true`.
- No background commands have been started yet in this session.

- **Empty `/jobs` notice.** Run `$H jobs-open --run-dir "$RUN_DIR" --out "$EVIDENCE_DIR/jobs-empty.json"`. `modalOpen` is `false` and `uiNotifications` contains `{ "message": "No background commands.", "type": "info" }`.
- **Widget singular and plural counts.** Start two background commands:
  - `$H bash --run-dir "$RUN_DIR" --cmd "echo alpha-live; sleep 30" --background --out "$EVIDENCE_DIR/jobs-start-1.json"` (`widget` equals `1 command running · /jobs to view`)
  - `$H bash --run-dir "$RUN_DIR" --cmd "echo beta-live; sleep 30" --background --out "$EVIDENCE_DIR/jobs-start-2.json"` (`widget` equals `2 commands running · /jobs to view`)
- **Open `/jobs` list and fuzzy filter.** Open `/jobs` and type `alpha`:
  - `$H jobs-open --run-dir "$RUN_DIR" --out "$EVIDENCE_DIR/jobs-list.json"` (`modalOpen: true`, `screen` shows `Background commands` and both `$ echo alpha-live; sleep 30` and `$ echo beta-live; sleep 30` with `running`)
  - `$H jobs-key --run-dir "$RUN_DIR" --key "alpha" --out "$EVIDENCE_DIR/jobs-filtered.json"` (`screen` keeps `alpha-live` and filters out `beta-live`)
- **Open live overlay viewer.** Press `Enter` on the filtered item. Run `$H jobs-key --run-dir "$RUN_DIR" --key enter --wait-ms 200 --out "$EVIDENCE_DIR/jobs-viewer.json"`. `overlay` is `true`, `screen` shows `$ echo alpha-live; sleep 30`, live output `alpha-live`, and footer `escape stop  ctrl+c back`.
- **Toggle expand & stop via `Esc`.** Toggle expand (`Ctrl+O`), then stop with `Esc`, then return with `Ctrl+C`:
  - `$H jobs-key --run-dir "$RUN_DIR" --key ctrl+o --out "$EVIDENCE_DIR/jobs-viewer-expanded.json"`
  - `$H jobs-key --run-dir "$RUN_DIR" --key escape --wait-ms 400 --out "$EVIDENCE_DIR/jobs-viewer-stopped.json"` (`screen` shows `Cancelled by the user.` and `escape stop` hint disappears; `widget` drops to `1 command running · /jobs to view`)
  - `$H jobs-key --run-dir "$RUN_DIR" --key ctrl+c --out "$EVIDENCE_DIR/jobs-viewer-closed.json"` (`modalOpen: false`)
- **Stop remaining command and confirm widget clears.** Open `/jobs`, select `beta-live`, press `Esc`, press `Ctrl+C`, and verify `$H state --run-dir "$RUN_DIR" --out "$EVIDENCE_DIR/jobs-final-state.json"` has `widget: null` and `sessionBusy: false`.

## Gotchas

- The live viewer debounces output and status re-renders by 100 ms (`src/ui.ts`); pass `--wait-ms 200` (or `400` after `escape`) before asserting updated screen text.
- Pressing `Esc` in the `Background commands` list closes the list without stopping any job; pressing `Esc` inside the opened job viewer stops that job without confirmation.
- Pressing `Ctrl+C` closes the job viewer back to the prompt, not the list selector.
