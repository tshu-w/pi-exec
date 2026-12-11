---
name: verify-pi-exec
description: "Verify pi-exec against its real local detached process groups, auto-backgrounding, SIGTERM->SIGKILL cleanup, log tail/truncation, and /jobs UI + bash tool surface in an isolated temp directory."
---

# Verify pi-exec

`pi-exec` (`src/index.ts`) is a Pi extension whose primary local surface is the extended `bash` tool (`background`, auto-backgrounding after `backgroundAfterSecs`, `<bash-result>` steer notifications, detached `${TMPDIR}/pi-bash-XXXXXX/output.log`), the `/jobs` interactive UI + status widget, and `/env`. Remote `docker:`/`ssh:` targets are secondary surfaces and require an explicitly provisioned container or SSH host (`PI_EXEC_TEST_IMAGE` / `PI_EXEC_TEST_SSH`); baseline verification covers local execution only.

Every run isolates `HOME`, `TMPDIR`, `PI_CODING_AGENT_DIR`, `cwd`, `sessions`, and its Unix control socket under a unique `--run-dir` (concurrent runs do not share state). Keep the `--run-dir` path short (under 85 chars on macOS so `<run-dir>/ctrl.sock` stays within the 103-byte Unix socket limit).

## Launch

Ensure dependencies exist and TypeScript compiles once before starting:

```bash
npm run typecheck
```

Start an isolated verification instance loading the real `src/index.ts` through `@earendil-works/pi-coding-agent` from an empty disposable directory:

```bash
RUN_ID="r$(date +%s)-$$"
RUN_DIR="/tmp/pxv-$RUN_ID"
EVIDENCE_DIR="/tmp/pxv-evidence-$RUN_ID"
mkdir -p "$EVIDENCE_DIR"

.pi/skills/verify-pi-exec/scripts/verify-pi-exec.mjs launch \
  --run-dir "$RUN_DIR" \
  --bg-after 1
```

Ready means `launch` exits `0` and prints JSON with `"ok": true`, `"bashHasBackgroundParam": true`, and `"commands": ["jobs", "env"]` (or containing both). Never drive an instance you did not start.

Teardown is always:

```bash
.pi/skills/verify-pi-exec/scripts/verify-pi-exec.mjs cleanup --run-dir "$RUN_DIR"
```

## Doctor

Run this read-only check before driving or whenever state looks wrong:

```bash
.pi/skills/verify-pi-exec/scripts/verify-pi-exec.mjs doctor --run-dir "$RUN_DIR"
```

Confirm:
- `ok` is `true` and `extensionPaths` includes `<repo>/src/index.ts`.
- `bashHasBackgroundParam` is `true` and `bashDescription` reflects the configured `backgroundAfterSecs`.
- `commands` includes `jobs` and `env`.
- `tmpDir` and `agentDir` are inside `$RUN_DIR`, never your real `$HOME`.

## Drive

All actions go through `.pi/skills/verify-pi-exec/scripts/verify-pi-exec.mjs` (every subcommand prints JSON and accepts `--out <file>` to save evidence):

- **Run `bash` tool:** `verify-pi-exec.mjs bash --run-dir "$RUN_DIR" --cmd '<shell>' [--background] [--timeout <secs>] [--nested] [--abort-after-ms <ms>]`
- **Wait for `<bash-result>` notifications:** `verify-pi-exec.mjs wait-notifications --run-dir "$RUN_DIR" --count <n> [--timeout-ms <ms>]`
- **Inspect OS process group (read-only):** `verify-pi-exec.mjs ps-group --pgid <pgid>`
- **Inspect UI widget / statuses / session busy:** `verify-pi-exec.mjs state --run-dir "$RUN_DIR"`
- **Open `/jobs`:** `verify-pi-exec.mjs jobs-open --run-dir "$RUN_DIR"`
- **Read active `/jobs` screen (ANSI stripped):** `verify-pi-exec.mjs jobs-screen --run-dir "$RUN_DIR"`
- **Send key or filter text to `/jobs`:** `verify-pi-exec.mjs jobs-key --run-dir "$RUN_DIR" --key <enter|escape|ctrl+c|ctrl+o|up|down|backspace|text> [--wait-ms <ms>]`
- **Run `/env`:** `verify-pi-exec.mjs env --run-dir "$RUN_DIR" [--args '<spec>']`
- **Trigger session shutdown / reload:** `verify-pi-exec.mjs shutdown --run-dir "$RUN_DIR"` and `verify-pi-exec.mjs reload --run-dir "$RUN_DIR"`

Read [features/README.md](./features/README.md) and follow the matching feature file for exact preconditions, actions, and assertions.

## Evidence

Write all proof artifacts to `$EVIDENCE_DIR` (outside `$RUN_DIR` so `cleanup` never deletes them).

Proof standards:
- Drive the real `src/index.ts` extension via the harness, never unit stubs or internal setters.
- Capture both the action response and the resulting state (`--out "$EVIDENCE_DIR/<step>.json"`), not just a final status line.
- Verify OS and filesystem side effects alongside tool/UI output: `ps-group` before and after stop, `output.log` permissions (`0700` dir) and full line/byte counts on disk, `/jobs` rendered screen text, and `<bash-result>` notification payloads.
- Record the feature ID and entry point in a manifest (`$EVIDENCE_DIR/manifest.json`) or filenames.

## Cleanup

Tear down after every run (including failed runs):

```bash
.pi/skills/verify-pi-exec/scripts/verify-pi-exec.mjs cleanup --run-dir "$RUN_DIR"
```

`cleanup` gracefully shuts down the session, kills only the recorded daemon PID and any surviving positive PGIDs recorded in `$RUN_DIR/tracked-pgids.json` (never kills by process name, never signals `-1`, `0`, or PID `1`), and removes `$RUN_DIR` only if `$RUN_DIR/.verify-pi-exec-run` exists. It never deletes `$EVIDENCE_DIR`. Verify proof artifacts still exist in `$EVIDENCE_DIR` after `cleanup`.

## Helpers

- [scripts/verify-pi-exec.mjs](./scripts/verify-pi-exec.mjs) — executable Node harness managing isolated `pi-exec` sessions, real local detached process groups, and a headless Pi TUI surface for `/jobs` and `/env`. Run directly or via `node .pi/skills/verify-pi-exec/scripts/verify-pi-exec.mjs <subcommand>`.

## Feature map

Start from [features/README.md](./features/README.md). Keep the map accurate as `pi-exec` evolves with `/maintain-verification-skill`.
