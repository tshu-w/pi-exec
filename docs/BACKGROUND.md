# Background commands

A `bash` command runs in the foreground or the background, locally, in a Docker container, or on an SSH host. In the background, the tool call returns at once, and the model gets the result in a notification when the command ends.

## 1. Model-facing tool

### `bash`

#### `description`

Pi's `bash` description, with `last ` removed from its truncation note, this after its `Optionally provide a timeout in seconds.`, where `<N>` is `backgroundAfterSecs` and `<M>` is `defaultTimeoutSecs` (§2):

```text
Without one, a command is stopped after <M> seconds. A command still running after <N> seconds moves to the background.
```

and at its end:

```text
When a background command ends, you receive a notification with the result.
```

#### `promptGuidelines`

Pi's `bash` guidelines.

#### `parameters`

- `command`: as in Pi's `bash`.
- `timeout`: `Timeout in seconds (default: <M>)`.
- `background`: whether to return at once and run the command in the background (default: `false`).

## 2. Moving to the background

A foreground command still running after `backgroundAfterSecs` seconds (under `"pi-exec"` in Pi's settings: a positive number of seconds up to 2147483, default 120; any other value means 120) moves to the background, whether or not it has a timeout. A timeout bounds how long a command runs, counted from its launch, connecting to its environment included; without one, a command stops after `defaultTimeoutSecs` seconds (also under `"pi-exec"`: a positive number up to 2147483, default 3600; any other value means 3600). Pi stops a command at its limit; one lost with an unreachable environment may run on there. With `background=true`, a command starts in the background, under the same limits. A long-running service takes a timeout as long as it should run.

A `timeout` above 2147483 seconds fails before the command starts:

```text
`timeout` must be at most 2147483 seconds.
```

The results, for a moved and a started command, include no output; details are `{ pgid, fullOutputPath }`, with no `structuredContent`:

```text
Command moved to the background (process group 12345). Full output: /tmp/pi-bash-a1b2c3/output.log
Command started (process group 12345). Full output: /tmp/pi-bash-a1b2c3/output.log
```

In nested tool calls, such as from a `codemode` script, commands stay in the foreground until they end or reach their limit, and `background` fails with:

```text
`background` is not available in nested tool calls.
```

## 3. Logs

Each command writes its output to `${TMPDIR:-/tmp}/pi-bash-XXXXXX/output.log` in its environment; it is the `Full output` file in results and notifications. A foreground command's log is deleted when the command ends untruncated, without waiting; a failed deletion keeps it. Background commands' logs are kept.

## 4. Notifications

When a background command ends, the model gets a steer message:

```text
<bash-result pgid="12345" status="failed">
Command: npm run build
Wall time 312.4 seconds
Output:

<output>

[Showing lines 1-666 and 2467-3800 of 3800. Full output: /tmp/pi-bash-a1b2c3/output.log]

Command exited with code 1
</bash-result>
```

`Command` is the first line, followed by ` …` if there are more. Output collapses `\r` progress overwrites and truncates long output to the first 1/3 and last 2/3 within Pi's limits.

Each `status` maps to a last line:

- `succeeded`: none.
- `failed`: `Command exited with code N`, `Command timed out after N seconds`, `Command timed out after the default N seconds; set a longer timeout if it needs more time`, `Command terminated without an exit code`, or `Command lost because the environment became unreachable`.
- `cancelled`: `Cancelled by the user.` (stopped in `/jobs`) or `Cancelled by the system: the environment changed.` ([Environment switch and session end](#6-environment-switch-and-session-end)).
- `unknown`: `The command may still be running (process group N). Check before retrying. Full output: <log>` when its stop could not reach its environment, which keeps its log; and in the report after a restart ([Environment switch and session end](#6-environment-switch-and-session-end)).

A foreground command whose stop could not reach its environment ends with the same line after Pi's last line, as `Command aborted`. A user `!` command's output ends with it, before Pi's `(command cancelled)`; a foreground command being stopped does not move to the background meanwhile.

Sessions of older versions keep the `completed` and `stopped` they recorded.

Notification details are `{ id, pgid, command, status, seconds }`, plus `truncation` and `fullOutputPath` when the output was truncated.

## 5. User interface

A moved or started command's tool call shows `$ <command>` and, in place of the duration, a muted `Moved to the background · <log>` or `Started · <log>`.

A notification shows a header like `$ npm run build  failed  5m 12s`, then the last 5 output lines (`Ctrl+O` expands), Pi's truncation warning when truncated, and the last line, as in Pi's `bash`.

While background commands run, a line shows above the editor:

```text
1 command running · /jobs to view
2 commands running · /jobs to view
```

`/jobs` opens a filterable list titled **Background commands** of the session's background commands, ended ones included, with rows `$ <command>  <status>  <time>`. `Enter` shows a command as its tool call would, live from the last 2000 lines or 50 KB of its log. `Esc` stops it without confirmation (`Cancelled by the user.`); `Ctrl+C` goes back.

## 6. Environment switch and session end

`/env` stops the commands in the environment left; a foreground one ends with `Cancelled by the system: the environment changed.`. Leaving the session stops all background commands without notifications; commands in an unreachable environment keep running.

The session records each background command. When the session starts again, Pi Exec finds every recorded background command in the current branch that has no notification yet, whether stopped by a session end or left by an exited Pi process. Their outcome is unknown: a command in an unreachable environment may still run. It reports them in one notification without starting a turn, then records them as reported:

```text
<bash-result pgid="<pgid>" status="unknown">
Command: <command>
Outcome unknown after restart; the command may still be running. Check before retrying.
Full output: <log>
</bash-result>
```

`Full output` appears while the log exists. Several commands are reported one after another in the same message, separated by blank lines.

While a background command runs, Pi Exec answers the `session:busy` event (`pi.events.emit("session:busy", query)` with `query = { busy: false }`) by setting `query.busy` to `true`, so an idle session is not shut down. While a command it moved to the background past `backgroundAfterSecs` runs, it also sets `query.awaited` to `true` and adds its job ID to `query.awaitedJobs` when the caller passes that array: the model is waiting for that result, as it is not for a command started with `background: true`.
