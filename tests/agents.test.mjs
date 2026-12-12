import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initAgentDir } from "./helpers.mjs";

initAgentDir("pi-exec-agents-home-");
const { pi, createSession } = await import("./pi.mjs");

async function withAgentSession(prefix, envState, fn) {
	const cwd = mkdtempSync(join(tmpdir(), prefix));
	const sessionManager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	sessionManager.appendCustomEntry("env-state", envState);
	const eventBus = pi.createEventBus();
	const session = await createSession({ cwd, eventBus, sessionManager });
	const child = (disown, childCwd) => {
		const event = { id: "child", spawnerId: session.sessionManager.getSessionId(), disown, cwd: childCwd, entries: [] };
		eventBus.emit("agent:spawn", event);
		return event;
	};
	try {
		await fn({ session, child });
	} finally {
		session.dispose();
		rmSync(cwd, { recursive: true, force: true });
	}
}

test("an Agent's Session inherits the environment, with cwd resolved there, and cannot be disowned", async () => {
	await withAgentSession("pi-exec-agents-", { environment: "docker:box:/work", home: "/root" }, async ({ session, child }) => {
		assert.deepEqual(child(false, "src"), { id: "child", spawnerId: session.sessionManager.getSessionId(), disown: false, cwd: undefined, entries: [{ customType: "env-state", data: { environment: "docker:box:/work/src", home: "/root" } }] });
		assert.equal(child(true).error, "An Agent in an execution environment cannot disown an Agent.");
		await session.prompt("/env off");
		assert.deepEqual(child(false, "src"), { id: "child", spawnerId: session.sessionManager.getSessionId(), disown: false, cwd: "src", entries: [] });
	});
});

test("an unavailable environment rejects disowned Agents until explicitly disabled", async () => {
	const failure = { environment: null, error: "Execution environment is unavailable." };
	await withAgentSession("pi-exec-agents-failure-", failure, async ({ session, child }) => {
		assert.deepEqual(child(false).entries, [{ customType: "env-state", data: failure }]);
		assert.equal(child(true).error, "An Agent in an execution environment cannot disown an Agent.");
		await session.prompt("/env off");
		assert.equal(child(true).error, undefined);
	});
});
