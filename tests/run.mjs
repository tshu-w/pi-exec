// Runs `node` with the given arguments, as `node --test ...`, in an environment built from scratch, so that tests and
// what they start never see the user's home, configuration, sessions, credentials, or daemons: of this process's
// variables only PATH and those named in PASS; a temporary HOME, TMPDIR, and XDG directories; PI_OFFLINE; and stand-ins
// for the clipboard, openers, editors, notifications, the keychain, and service managers.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Variables a test explicitly opts into.
const PASS = ["PI_EXEC_TEST_SSH", "PI_EXEC_TEST_IMAGE", "SSH_AUTH_SOCK", "DOCKER_HOST"];
const PROGRAMS = ["pbcopy", "pbpaste", "wl-copy", "wl-paste", "xclip", "xsel", "open", "xdg-open", "osascript", "security", "launchctl", "systemctl", "notify-send", "terminal-notifier", "editor"];

// Short, for Unix socket paths, which have at most 103 bytes on macOS.
const root = mkdtempSync("/tmp/pt-");
const dir = (name) => (mkdirSync(join(root, name), { recursive: true }), join(root, name));
const bin = dir("bin");
const [log, clipboard] = [join(root, "programs.log"), join(root, "clipboard")];
const program = `#!/bin/sh
name=$(basename "$0")
printf '%s\\n' "$name $*" >> '${log}'
case "$name" in
pbcopy|wl-copy) cat > '${clipboard}' ;;
pbpaste|wl-paste) cat '${clipboard}' 2>/dev/null ;;
xclip|xsel) case " $* " in *" -o "*|*" -out "*|*" --output "*) cat '${clipboard}' 2>/dev/null ;; *) cat > '${clipboard}' ;; esac ;;
esac
exit 0
`;
for (const name of PROGRAMS) writeFileSync(join(bin, name), program, { mode: 0o755 });
// The SSH and Docker integration tests run only when chosen: ssh reads the account's own ~/.ssh whatever HOME is, and
// docker reaches the host's daemon.
const refuse = `#!/bin/sh\necho "$(basename "$0"): not available in tests" >&2\nexit 255\n`;
if (!process.env.PI_EXEC_TEST_SSH) writeFileSync(join(bin, "ssh"), refuse, { mode: 0o755 });
if (!process.env.PI_EXEC_TEST_IMAGE) writeFileSync(join(bin, "docker"), refuse, { mode: 0o755 });
const noNative = join(bin, "no-native-clipboard.cjs");
writeFileSync(noNative, `const Module = require("node:module");
const load = Module._load;
Module._load = function (request, ...rest) {
	if (/-platform(-x11)?\\.node$/.test(request)) throw new Error("no native clipboard in tests");
	return load.call(this, request, ...rest);
};
`);

const env = {
	PATH: `${bin}:${process.env.PATH}`,
	LANG: "en_US.UTF-8",
	HOME: dir("home"),
	TMPDIR: dir("tmp"),
	XDG_CONFIG_HOME: dir("config"),
	XDG_DATA_HOME: dir("data"),
	XDG_STATE_HOME: dir("state"),
	XDG_CACHE_HOME: dir("cache"),
	PI_OFFLINE: "1",
	GIT_CONFIG_NOSYSTEM: "1",
	EDITOR: join(bin, "editor"),
	VISUAL: join(bin, "editor"),
	WAYLAND_DISPLAY: "pi-test",
	NODE_OPTIONS: `--require ${noNative}`,
	...Object.fromEntries(PASS.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]])),
};
const child = spawn(process.execPath, process.argv.slice(2), { env, stdio: "inherit" });
// A signal for this process goes to the tests, which end before it cleans up.
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => child.kill(name));
const cleanup = () => rmSync(root, { recursive: true, force: true });
child.on("error", (error) => {
	cleanup();
	throw error;
});
child.on("exit", (code) => {
	cleanup();
	process.exit(code ?? 1);
});
