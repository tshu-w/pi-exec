import "./isolated.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Container } from "@earendil-works/pi-tui";
import { launch, removeLog, stop } from "../src/detached.ts";
import { createWriteOperations } from "../src/files.ts";
import { parseEnvironment } from "../src/target.ts";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-exec-failure-home-"));
const { pi, ai, createSession, callTool } = await import("./pi.mjs");

const start = (cwd, flags, sessionManager) => createSession({ cwd, flags, sessionManager, route: () => ai.fauxAssistantMessage("ok"), tools: ["bash", "write"] });

async function assertBlocked(session, cwd) {
	await assert.rejects(callTool(session, "write", { path: "must-not-exist", content: "no" }), /is unavailable/);
	await assert.rejects(callTool(session, "bash", { command: "touch must-not-exist" }), /is unavailable/);
	await assert.rejects(session.extensionRunner.emitUserBash({ type: "user_bash", command: "touch must-not-exist", excludeFromContext: false, cwd }), /is unavailable/);
	assert.equal(existsSync(join(cwd, "must-not-exist")), false);
}

test("an unreachable --env blocks local execution, also in sessions that inherit it, until /env off", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-failure-"));
	const session = await start(cwd, { env: "docker:pi-exec-does-not-exist:/work" }, pi.SessionManager.create(cwd, join(cwd, "sessions")));
	try {
		await assertBlocked(session, cwd);

		const saved = session.sessionManager.getBranch().filter((entry) => entry.customType === "env-state").pop();
		const childManager = pi.SessionManager.create(cwd, join(cwd, "child"));
		childManager.appendCustomEntry("env-state", structuredClone(saved.data));
		const child = await start(cwd, {}, childManager);
		try { await assertBlocked(child, cwd); } finally { child.dispose(); }

		await session.prompt("/env off");
		await callTool(session, "write", { path: "local-after-off", content: "ok" });
		assert.ok(existsSync(join(cwd, "local-after-off")));
	} finally {
		session.dispose();
	}
});

test("/env typed while a turn works does not switch, as pi-domo, and does once it ends", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-busy-"));
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const session = await createSession({
		cwd,
		flags: { env: "docker:pi-exec-does-not-exist:/work" },
		sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")),
		route: async () => (await gate, ai.fauxAssistantMessage("ok")),
		tools: ["bash", "write"],
	});
	try {
		const notices = [];
		const env = (args) => session.extensionRunner.getCommand("env").handler(args, { ...session.extensionRunner.createCommandContext(), hasUI: true, ui: { ...session.extensionRunner.createCommandContext().ui, notify: (message, type) => notices.push([type, message]) } });
		const turn = session.prompt("hello");
		for (let i = 0; i < 100 && session.isIdle; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(session.isIdle, false);
		await env("off");
		assert.deepEqual(notices, [["error", "Wait for the current response to finish before switching the execution environment."]]);
		await assertBlocked(session, cwd);
		release();
		await turn;
		await env("off");
		assert.deepEqual(notices.at(-1), ["info", "Execution environment disabled. Tools now execute locally."]);
	} finally {
		release();
		session.dispose();
	}
});

test("/env run as a tool call during a turn switches at once, for the calls after it", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-tool-env-"));
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const session = await createSession({
		cwd,
		flags: { env: "docker:pi-exec-does-not-exist:/work" },
		sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")),
		route: async () => (await gate, ai.fauxAssistantMessage("ok")),
		tools: ["bash", "write"],
	});
	try {
		const notices = [];
		// As pi-control's commands tool gives a command run as a tool call.
		const base = session.extensionRunner.createCommandContext();
		const ctx = { ...base, hasUI: true, toolCallId: "call-1", ui: { ...base.ui, notify: (message, type) => notices.push([type, message]) } };
		const turn = session.prompt("hello");
		for (let i = 0; i < 100 && session.isIdle; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(session.isIdle, false);
		await session.extensionRunner.getCommand("env").handler("off", ctx);
		assert.deepEqual(notices, [["info", "Execution environment disabled. Tools now execute locally."]]);
		await callTool(session, "write", { path: "local-in-turn", content: "ok" });
		assert.ok(existsSync(join(cwd, "local-in-turn")));
		release();
		await turn;
	} finally {
		release();
		session.dispose();
	}
});

test("parseEnvironment rejects option-like targets and control characters", async () => {
	for (const spec of ["ssh:-oProxyCommand=id", "ssh:-u@host", "docker:--privileged", "ssh:a b", "ssh:host\tfoo"]) {
		assert.throws(() => parseEnvironment(spec), /Invalid environment:/);
	}
	assert.deepEqual(parseEnvironment("ssh:my-user@my-host:/work"), {
		target: { backend: "ssh", user: "my-user", host: "my-host" },
		path: "/work",
	});

	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-tampered-"));
	const manager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	manager.appendCustomEntry("env-state", { environment: "ssh:-oProxyCommand=id:/work", home: "/root" });
	const session = await start(cwd, {}, manager);
	try {
		await assertBlocked(session, cwd);
	} finally {
		session.dispose();
	}
});

test("writeFile respects remote umask for new files and ssh passes --", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-exec-umask-"));
	const seen = [];
	const realSpawn = childProcess.spawn;
	t.mock.method(childProcess, "spawn", (file, args, options) => {
		seen.push({ file, args });
		const script = args[args.length - 1];
		return realSpawn("sh", ["-c", `umask 0077; ${script}`], options);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	const ops = createWriteOperations({ target: { backend: "ssh", host: "fake" } });
	const secret = join(dir, ".env");
	await ops.writeFile(secret, "KEY=1\n");
	assert.equal(statSync(secret).mode & 0o777, 0o600);
	assert.equal(seen[0].file, "ssh");
	assert.equal(seen[0].args[0], "--");
	assert.equal(seen[0].args[1], "fake");
});

test("writeFile rejects directories without polluting them and preserves symlinks", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-exec-write-"));
	const realSpawn = childProcess.spawn;
	t.mock.method(childProcess, "spawn", (_file, args, options) => realSpawn("sh", ["-c", args[args.length - 1]], options));
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	const ops = createWriteOperations({ target: { backend: "ssh", host: "fake" } });
	const subdir = join(dir, "sub");
	mkdirSync(subdir);
	await assert.rejects(ops.writeFile(subdir, "nope"), /EISDIR/);
	assert.deepEqual(readdirSync(subdir), []);

	const dirLink = join(dir, "sub-link");
	symlinkSync(subdir, dirLink);
	await assert.rejects(ops.writeFile(dirLink, "nope"), /EISDIR/);
	assert.deepEqual(readdirSync(subdir), []);

	const realFile = join(dir, "real.txt");
	writeFileSync(realFile, "old");
	chmodSync(realFile, 0o640);
	const fileLink = join(dir, "link.txt");
	symlinkSync("real.txt", fileLink);
	await ops.writeFile(fileLink, "new");
	assert.equal(lstatSync(fileLink).isSymbolicLink(), true);
	assert.equal(readFileSync(realFile, "utf8"), "new");
	assert.equal(statSync(realFile).mode & 0o777, 0o640);

	const newlineTarget = join(dir, "trailing\n");
	writeFileSync(newlineTarget, "before");
	const newlineLink = join(dir, "newline-link");
	symlinkSync("trailing\n", newlineLink);
	await ops.writeFile(newlineLink, "after");
	assert.equal(readFileSync(newlineTarget, "utf8"), "after");
	assert.equal(existsSync(join(dir, "trailing")), false);
});

test("launch detects nocwd even when ssh prints a warning banner on stderr", async (t) => {
	t.mock.method(childProcess, "spawn", () => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		queueMicrotask(() => {
			child.stderr.emit("data", Buffer.from("Warning: Permanently added 'fake' (ED25519) to the list of known hosts.\nnocwd\n"));
			child.emit("close", 1);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	await assert.rejects(
		launch({ backend: "ssh", host: "fake" }, { command: "true", cwd: "/missing", onStart: () => {}, onData: () => {} }),
		{ message: "nocwd" },
	);
});

test("remote grep strips a leading @ from path", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-grep-at-"));
	const seen = [];
	t.mock.method(childProcess, "spawn", (_file, args) => {
		if (!String(args.at(-1)).includes("uname -s") && args.at(-1) !== "sh -c 'true'") seen.push(args[args.length - 1]);
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		const match = JSON.stringify({ type: "match", data: { path: { text: "/work/sub/a.txt" }, line_number: 1, lines: { text: "hit\n" } } });
		queueMicrotask(() => {
			const probe = String(args.at(-1)).includes("uname -s");
			child.stdout.emit("data", Buffer.from(probe ? "/usr/bin/rg\n/root/.pi/agent/bin\nLinux\nx86_64\n-\n" : `d\n${match}\n`));
			child.emit("close", 0);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	const manager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	manager.appendCustomEntry("env-state", { environment: "ssh:fake:/work", home: "/root" });
	const session = await createSession({ cwd, sessionManager: manager, route: () => ai.fauxAssistantMessage("ok"), tools: ["grep"] });
	try {
		const result = await callTool(session, "grep", { pattern: "hit", path: "@sub" });
		assert.equal(result.content[0].text, "a.txt:1: hit");
		assert.match(seen[0], /\/work\/sub/);
		assert.doesNotMatch(seen[0], /\/work\/@sub/);
	} finally {
		session.dispose();
	}
});

test("launchLocal keeps log directory when aborted after spawn, and removes it on pre-spawn failure", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-local-abort-"));
	const ac = new AbortController();
	let detached;
	try {
		await assert.rejects(
			launch(undefined, {
				command: "sleep 30",
				cwd,
				signal: ac.signal,
				onStart: (d) => { detached = d; ac.abort(); },
				onData: () => {},
			}),
			{ message: "aborted" },
		);
		assert.ok(detached);
		assert.equal(existsSync(detached.log), true);
	} finally {
		if (detached) {
			try { process.kill(-detached.pgid, "SIGKILL"); } catch {}
			await removeLog(undefined, detached.log);
		}
	}

	const preTmp = mkdtempSync(join(tmpdir(), "pi-exec-prespawn-tmp-"));
	const prevTmp = process.env.TMPDIR;
	process.env.TMPDIR = preTmp;
	try {
		await assert.rejects(
			launch(undefined, { command: "true", cwd, shell: ["/nonexistent-pi-exec-shell", "-c"], onStart: () => {}, onData: () => {} }),
		);
		for (let i = 0; i < 50 && readdirSync(preTmp).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(readdirSync(preTmp), []);
	} finally {
		if (prevTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = prevTmp;
	}
});

test("remote stop distinguishes already-gone processes from kill failures while alive", async (t) => {
	const realSpawn = childProcess.spawn;
	let stubKill = "";
	t.mock.method(childProcess, "spawn", (_file, args, options) => {
		const raw = args[args.length - 1];
		const inner = raw.replace(/^sh -c '/, "").replace(/'$/, "").replaceAll("'\\''", "'");
		return realSpawn("sh", ["-c", `${stubKill}\n${inner}`], options);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	const target = { backend: "ssh", host: "fake" };

	// Process already gone (ESRCH) -> true
	stubKill = `kill() { echo "sh: kill: ($2) - No such process" >&2; return 1; }`;
	assert.equal(await stop(target, [424242]), true);

	// Kill fails with EPERM while process still exists -> false
	stubKill = `kill() { echo "sh: kill: ($2) - Operation not permitted" >&2; return 1; }`;
	assert.equal(await stop(target, [424242]), false);

	// TERM and KILL fail silently while kill -0 still reports alive -> false
	stubKill = `kill() { [ "$1" = "-0" ] && return 0; return 1; }`;
	assert.equal(await stop(target, [424242]), false);

	// SIGKILL succeeds -> true
	stubKill = `kill() { return 0; }`;
	assert.equal(await stop(target, [424242]), true);
});

test("launchLocal keeps logical PWD for symlinked cwd, resolves relative TMPDIR against cwd, and survives fs.watch errors", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-exec-symlink-cwd-"));
	mkdirSync(join(root, "physical", "project"), { recursive: true });
	const alias = join(root, "alias");
	symlinkSync(join(root, "physical", "project"), alias);

	const chunks = [];
	let detached;
	try {
		const res = await launch(undefined, {
			command: "cd .. && pwd",
			cwd: alias,
			onStart: (d) => { detached = d; },
			onData: (d) => chunks.push(d),
		});
		assert.equal(res.exitCode, 0);
		assert.equal(Buffer.concat(chunks).toString("utf8").trim(), root);
	} finally {
		if (detached) await removeLog(undefined, detached.log);
	}

	const parentChunks = [];
	let parentDetached;
	try {
		const res = await launch(undefined, {
			command: `printf '%s\\n%s\\n' "$PWD" "$(pwd -P)"`,
			cwd: `${alias}/..`,
			onStart: (d) => { parentDetached = d; },
			onData: (d) => parentChunks.push(d),
		});
		assert.equal(res.exitCode, 0);
		assert.deepEqual(Buffer.concat(parentChunks).toString("utf8").trim().split("\n"), [root, realpathSync(root)]);
	} finally {
		if (parentDetached) await removeLog(undefined, parentDetached.log);
	}
	await assert.rejects(
		launch(undefined, { command: "pwd", cwd: `${root}/missing/..`, onStart: () => {}, onData: () => {} }),
		{ message: "nocwd" },
	);

	const relCwd = mkdtempSync(join(tmpdir(), "pi-exec-rel-tmp-"));
	const relTmp = join(relCwd, "rel-tmp");
	mkdirSync(relTmp);
	const prevTmp = process.env.TMPDIR;
	process.env.TMPDIR = "rel-tmp";
	let relDetached;
	try {
		const res = await launch(undefined, {
			command: "printf ok",
			cwd: relCwd,
			onStart: (d) => { relDetached = d; },
			onData: () => {},
		});
		assert.equal(res.exitCode, 0);
		assert.ok(relDetached?.log.startsWith(`${realpathSync(relTmp)}/pi-bash-`));
	} finally {
		if (prevTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = prevTmp;
		if (relDetached) await removeLog(undefined, relDetached.log);
	}

	const physicalTmp = join(root, "physical", "tmp");
	mkdirSync(physicalTmp);
	const symOut = [];
	let symDetached;
	try {
		const res = await launch(undefined, {
			command: "printf ok",
			cwd: alias,
			env: { ...process.env, TMPDIR: "../tmp" },
			onStart: (d) => { symDetached = d; },
			onData: (d) => symOut.push(d),
		});
		assert.equal(res.exitCode, 0);
		assert.equal(Buffer.concat(symOut).toString("utf8"), "ok");
		assert.ok(symDetached?.log.startsWith(`${realpathSync(physicalTmp)}/pi-bash-`));
	} finally {
		if (symDetached) await removeLog(undefined, symDetached.log);
	}

	for (const mode of ["sync", "async"]) {
		const probe = childProcess.spawnSync(process.execPath, [
			"--input-type=module",
			"-e",
			`
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
fs.watch = ${mode === "sync"
	? `() => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); }`
	: `() => { const w = new EventEmitter(); w.close = () => {}; setTimeout(() => w.emit("error", new Error("watch failed")), 10); return w; }`};
syncBuiltinESMExports();
const { launch, removeLog } = await import(${JSON.stringify(new URL("../src/detached.ts", import.meta.url).href)});
let out = "", log;
const ended = await launch(undefined, {
	command: "sleep 0.15; printf ok",
	cwd: ${JSON.stringify(root)},
	onStart: (d) => { log = d.log; },
	onData: (d) => { out += d.toString(); },
});
if (log) await removeLog(undefined, log);
process.stdout.write(JSON.stringify({ out, exitCode: ended.exitCode }));
`,
		], { encoding: "utf8" });
		assert.equal(probe.status, 0, probe.stderr);
		assert.deepEqual(JSON.parse(probe.stdout), { out: "ok", exitCode: 0 });
	}
});

test("/jobs selector handles mouse events through Container", async () => {
	pi.initTheme?.();
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-jobs-mouse-"));
	const session = await start(cwd, {}, pi.SessionManager.create(cwd, join(cwd, "sessions")));
	try {
		const started = await callTool(session, "bash", { command: "echo hi", background: true });
		assert.ok(started.details.pgid);
		const cmd = session.extensionRunner.getCommand("jobs");
		const base = session.extensionRunner.createCommandContext();
		let selector;
		const seen = [];
		const ctx = {
			...base,
			hasUI: true,
			ui: {
				...base.ui,
				custom: async (factory) => {
					let resolved;
					const done = (v) => { resolved = v; };
					const comp = factory({ terminal: { rows: 24 }, requestRender() {} }, base.ui.theme ?? { fg: (_c, t) => t, bold: (t) => t, bg: (_c, t) => t }, { matches: () => false }, done);
					if (!selector) {
						selector = comp;
						assert.ok(comp instanceof Container);
						if (typeof Container.prototype.handleMouse === "function") {
							assert.equal(typeof comp.handleMouse, "function");
							const lines = comp.render(80);
							const row = lines.findIndex((l) => l.includes("echo hi"));
							assert.ok(row >= 0);
							const press = comp.handleMouse({ type: "press", button: "left", x: 4, y: row, width: 80, height: lines.length, shift: false, ctrl: false, alt: false });
							assert.equal(press?.focusTarget, comp);
							comp.handleMouse({ type: "click", button: "left", x: 4, y: row, width: 80, height: lines.length, shift: false, ctrl: false, alt: false });
							seen.push(resolved);
						}
					}
					return undefined;
				},
			},
		};
		await cmd.handler("", ctx);
		if (typeof Container.prototype.handleMouse === "function") assert.deepEqual(seen, ["0"]);
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown" });
		session.dispose();
	}
});

test("local removeLog removes only known log/status files and keeps non-empty run directories", async () => {
	const base = mkdtempSync(join(tmpdir(), "pi-exec-remove-log-"));
	const runDir = join(base, "pi-bash-keep");
	mkdirSync(runDir);
	const log = join(runDir, "output.log");
	const artifact = join(runDir, "artifact.txt");
	writeFileSync(log, "out");
	writeFileSync(join(runDir, "exit"), "0");
	writeFileSync(join(runDir, "exit.tmp"), "0");
	writeFileSync(artifact, "keep");

	await removeLog(undefined, log);
	assert.equal(existsSync(log), false);
	assert.equal(existsSync(join(runDir, "exit")), false);
	assert.equal(existsSync(join(runDir, "exit.tmp")), false);
	assert.equal(readFileSync(artifact, "utf8"), "keep");
	assert.equal(existsSync(runDir), true);

	const emptyRunDir = join(base, "pi-bash-empty");
	mkdirSync(emptyRunDir);
	const emptyLog = join(emptyRunDir, "output.log");
	writeFileSync(emptyLog, "out");
	await removeLog(undefined, emptyLog);
	assert.equal(existsSync(emptyRunDir), false);
});

test("launchLocal drains final output when an in-flight EOF read finishes after exit, and falls back to /tmp when TMPDIR is unset", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-local-regressions-"));

	const probe = childProcess.spawnSync(process.execPath, [
		"--input-type=module",
		"-e",
		`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const realRead = fs.read;
let delayed = false;
fs.read = function (fd, buf, off, len, pos, cb) {
	return realRead.call(fs, fd, buf, off, len, pos, (err, n, b) => {
		if (!err && n === 0 && !delayed) {
			delayed = true;
			setTimeout(() => cb(err, n, b), 200);
			return;
		}
		cb(err, n, b);
	});
};
syncBuiltinESMExports();
const { launch, removeLog } = await import(${JSON.stringify(new URL("../src/detached.ts", import.meta.url).href)});
let out = "", log;
const ended = await launch(undefined, {
	command: "sleep 0.1; printf final-output",
	cwd: ${JSON.stringify(cwd)},
	onStart: (d) => { log = d.log; },
	onData: (d) => { out += d.toString(); },
});
if (log) await removeLog(undefined, log);
process.stdout.write(JSON.stringify({ delayed, out, exitCode: ended.exitCode }));
`,
	], { encoding: "utf8" });
	assert.equal(probe.status, 0, probe.stderr);
	assert.deepEqual(JSON.parse(probe.stdout), { delayed: true, out: "final-output", exitCode: 0 });

	const env = { ...process.env, TMP: join(cwd, "missing-tmp") };
	delete env.TMPDIR;
	delete env.TEMP;
	const chunks = [];
	let detached;
	try {
		const res = await launch(undefined, {
			command: "printf ok",
			cwd,
			env,
			onStart: (d) => { detached = d; },
			onData: (d) => chunks.push(d),
		});
		assert.equal(res.exitCode, 0);
		assert.equal(Buffer.concat(chunks).toString("utf8"), "ok");
		assert.ok(detached?.log.startsWith(`${realpathSync("/tmp")}/pi-bash-`));
	} finally {
		if (detached) await removeLog(undefined, detached.log);
	}
});
