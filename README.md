# Pi Exec

Pi Exec runs Pi's built-in tools in a Docker container or on an SSH host while
Pi stays local, moves long commands to the background, and refines tool output.

```bash
pi install git:github.com/tshu-w/pi-exec
```

## Usage

```bash
pi --env docker:[user@]container[:/path]
pi --env ssh:[user@]host[:/path]
```

Without a path, the working directory is the user's home. In a session,
`/env` shows the current environment, `/env <environment>` switches, and
`/env off` returns to local execution. Typed while a turn works, neither
switches, and Pi Exec asks to wait for the current response to finish; run by
the model as a tool call, as through pi-control's `commands`, it switches at
once, for the tool calls after it.
Switching stops the background commands of the environment it leaves.

Built-in tools and user `!` commands run in the environment, and paths
resolve there; Pi's `shellCommandPrefix` runs before each command there too.
Pi Exec reads project context files such as `AGENTS.md` from the environment
and saves the environment with the session. If the environment
specified by `--env` is unreachable, tools fail instead of running locally.
An environment that stops answering is tried once at a time, for at most
20 seconds; for 10 seconds after a failure, its tools fail at once with the
same reason. A turn then goes on with the project context files last read
there.
Agents that [pi-agents](https://github.com/tshu-w/pi-agents) creates run in
the same environment, resolve `cwd` there, and cannot be disowned.

Pi Exec moves a `bash` command without a timeout to the background if it is
still running after `backgroundAfterSecs` and notifies the model when it ends.
`/jobs` lists background commands. See [docs/BACKGROUND.md](docs/BACKGROUND.md).

Tool output refinements (inspired by Hugging Face's
[Oppi](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har))
apply both locally and in remote environments:
- `bash` collapses `\r` progress overwrites and truncates long output to the
  first 1/3 and last 2/3 within Pi's limits, for both foreground results and
  background notifications.
- `edit` appends the diff (up to 200 lines or 10 KB) to its result.
- `read` includes the file path when returning an image.

## Configuration

In Pi's `settings.json`:

```json
"pi-exec": { "backgroundAfterSecs": 120 }
```

## Requirements

The environment needs POSIX `sh`, and `setsid` or `perl`. The `grep` and
`find` tools run `rg` and `fd` there as Pi runs them locally: those on its PATH,
else Pi's managed ones in `bin/` of Pi's agent directory there. Without them,
this machine downloads them as Pi does, for that system and architecture, keeps
them in pi-domo's data directory (`tools/`), and puts them there; offline
(`PI_OFFLINE`) or where that fails, the tools fail with Pi's error. The local
machine needs `docker` or `ssh`.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run test:min-pi
```

`npm run test:min-pi` runs the tests again against the lowest Pi that `peerDependencies` allow, in a temporary copy, leaving `node_modules` and the lock file as they are; the type check runs against the latest Pi only, as Pi loads extensions without one. A change passes when both runs pass.

Tests run in an isolated environment with a temporary HOME. The SSH and
Docker integration tests run only when `PI_EXEC_TEST_SSH` names a host, as
`localhost`, or `PI_EXEC_TEST_IMAGE` an image, as `alpine:3`; they skip what
is unavailable.

## License

[AGPL-3.0](LICENSE)
