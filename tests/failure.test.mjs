import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
