import "./isolated.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launch } from "../src/detached.ts";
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
