import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { initAgentDir, installFakeSsh, realDelay, waitUntil } from "./helpers.mjs";

// Short, so that a foreground command whose stop has not settled could move to the background meanwhile.
initAgentDir("pi-exec-unreachable-home-", { "pi-exec": { backgroundAfterSecs: 2 } });
// Each test has a host of its own, as what is known of one lasts for the process.
const { setDown, attempts } = installFakeSsh();
const { pi, textOf, createSession, callTool, notifications } = await import("./pi.mjs");
const { reach, run } = await import("../src/exec.ts");

// The system prompt's environment section and context files of each turn, as Pi Exec leaves them.
const observer = join(mkdtempSync(join(tmpdir(), "pi-exec-observer-")), "observer.js");
writeFileSync(observer, `export default function (pi) {
	pi.on("before_agent_start", (event) => {
		const { sections, contextFiles } = event.systemPromptOptions;
		globalThis.piExecTurns.push({ env: sections.env, context: contextFiles.map((file) => file.content).join("\\n") });
	});
}
`);
globalThis.piExecTurns = [];

/** A session that was in `ssh:<host>:<cwd>`, as one opened again after a restart, with a model that answers `ok`. */
async function open(t, host, tools = ["read", "bash", "write"]) {
	t.after(() => setDown());
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-exec-unreachable-")));
	const sessionManager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	sessionManager.appendCustomEntry("env-state", { environment: `ssh:${host}:${cwd}`, home: cwd });
	const session = await createSession({ cwd, sessionManager, tools, extensions: [observer] });
	t.after(() => session.dispose());
	return { cwd, session };
}

const lastTurn = () => globalThis.piExecTurns.at(-1);

test("an environment that cannot be reached is tried once: the turn goes on, its tools fail at once with ssh's reason, and the system prompt stays as it was", async (t) => {
	setDown("fail");
	const { session } = await open(t, "far-once");
	await session.prompt("hello");
	assert.equal(textOf(session.messages.at(-1).content), "ok");
	const reason = "ssh: connect to host far-once port 22: Operation timed out";
	assert.equal(lastTurn().env, "Execution environment: ssh:far-once. read, write, bash, and user ! commands execute there; other tools run locally.\n/env off switches them back to local execution.");
	for (const [name, args] of [["read", { path: "a.txt" }], ["bash", { command: "true" }], ["write", { path: "b.txt", content: "x" }]]) {
		const started = Date.now();
		await assert.rejects(callTool(session, name, args), { message: `Failed to reach execution environment: ${reason}` });
		assert.ok(Date.now() - started < 500, `${name} took ${Date.now() - started} ms`);
	}
	assert.equal(attempts("far-once"), 1);
});

test("one attempt at a time, of at most 20 s, whose failure answers for the environment for 10 s", async () => {
	setDown("hang");
	const target = { backend: "ssh", host: "far-hang" };
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		const failure = { message: "Failed to reach execution environment: timed out" };
		const first = reach(target);
		const second = run(target, "true");
		await waitUntil(() => attempts("far-hang") > 0, { timeoutMs: 2000, intervalMs: 20 });
		await realDelay(100);
		assert.equal(attempts("far-hang"), 1);
		mock.timers.tick(20_000);
		mock.timers.tick(250);
		await assert.rejects(first, failure);
		await assert.rejects(second, failure);
		mock.timers.tick(9_000);
		await assert.rejects(run(target, "true"), failure);
		assert.equal(attempts("far-hang"), 1);
		mock.timers.tick(1_000);
		setDown();
		assert.equal(await run(target, "exit 3"), 3);
		assert.equal(attempts("far-hang"), 3);
	} finally {
		mock.timers.reset();
		setDown();
	}
});

test("a turn in an environment that went away keeps the project context last read there", async (t) => {
	const { cwd, session } = await open(t, "far-context");
	writeFileSync(join(cwd, "AGENTS.md"), "Remote project rule 7f3a.");
	await session.prompt("first");
	assert.match(lastTurn().context, /Remote project rule 7f3a\./);
	assert.match(lastTurn().env, /^Execution environment: ssh:far-context\. /);

	setDown("fail");
	await session.prompt("second");
	assert.match(lastTurn().context, /Remote project rule 7f3a\./);
	assert.match(lastTurn().env, /^Execution environment: ssh:far-context\. /);
	await assert.rejects(callTool(session, "read", { path: "a.txt" }), { message: "Failed to reach execution environment: ssh: connect to host far-context port 22: Operation timed out" });
});

test("a foreground command whose stop does not reach the environment may still run, and its call says so, not moving to the background while the stop settles", async (t) => {
	const { session } = await open(t, "far-abort", ["bash"]);
	const controller = new AbortController();
	let pgid;
	try {
		const call = callTool(session, "bash", { command: "sleep 60" }, controller.signal);
		await realDelay(500);
		setDown("slow");
		controller.abort();
		const error = await call.then(() => assert.fail("not aborted"), (error) => error);
		const match = error.message.match(/^Command aborted\n\nThe command may still be running \(process group (\d+)\)\. Check before retrying\. Full output: (\S+)$/);
		assert.ok(match, error.message);
		pgid = Number(match[1]);
		process.kill(-pgid, 0);
		assert.ok(existsSync(match[2]));
	} finally {
		if (pgid > 0) process.kill(-pgid, "SIGKILL");
	}
});

test("a background command whose stop does not reach the environment ends as unknown, as it may still run, also when its watcher ended first", async (t) => {
	const { cwd, session } = await open(t, "far-background", ["bash"]);
	let pgid;
	try {
		({ details: { pgid } } = await callTool(session, "bash", { command: "sleep 60", background: true }));
		// Ends the watcher, as a dropped connection does; [c] keeps pkill from matching itself.
		execFileSync("pkill", ["-f", `^sh -c [c]d '${cwd}'`]);
		setDown("slow");
		await session.prompt("/env off");
		const [message] = await notifications(session, 1);
		assert.match(textOf(message.content), new RegExp(`^<bash-result pgid="${pgid}" status="unknown">\\nCommand: sleep 60\\nWall time [\\d.]+ seconds\\nOutput:\\n\\nThe command may still be running \\(process group ${pgid}\\)\\. Check before retrying\\. Full output: \\S+\\n</bash-result>$`));
		process.kill(-pgid, 0);
	} finally {
		if (pgid > 0) process.kill(-pgid, "SIGKILL");
	}
});

test("a stop goes to an environment whose failure is still fresh, which may be back", async (t) => {
	const { session } = await open(t, "far-back", ["bash", "read"]);
	let pgid;
	try {
		({ details: { pgid } } = await callTool(session, "bash", { command: "sleep 60", background: true }));
		setDown("fail");
		await assert.rejects(callTool(session, "read", { path: "a.txt" }), /Operation timed out/);
		setDown();
		await session.prompt("/env off");
		const [message] = await notifications(session, 1);
		assert.match(textOf(message.content), new RegExp(`^<bash-result pgid="${pgid}" status="cancelled">[\\s\\S]*Cancelled by the system: the environment changed\\.\\n</bash-result>$`));
		assert.throws(() => process.kill(-pgid, 0));
		pgid = undefined;
	} finally {
		if (pgid > 0) process.kill(-pgid, "SIGKILL");
	}
});

test("a user ! command whose stop does not reach the environment says it may still run", async (t) => {
	const { cwd, session } = await open(t, "far-user", ["bash"]);
	let pgid;
	try {
		// As Pi's interactive mode runs one.
		const command = "echo started; sleep 60";
		const { operations } = await session.extensionRunner.emitUserBash({ type: "user_bash", command, excludeFromContext: false, cwd });
		const call = session.executeBash(command, undefined, { operations });
		await realDelay(1000);
		setDown("fail");
		session.abortBash();
		const result = await call;
		assert.equal(result.cancelled, true);
		const match = result.output.match(/^started\n\nThe command may still be running \(process group (\d+)\)\. Check before retrying\. Full output: (\S+)\n$/);
		assert.ok(match, result.output);
		pgid = Number(match[1]);
		process.kill(-pgid, 0);
		assert.ok(existsSync(match[2]));
	} finally {
		if (pgid > 0) process.kill(-pgid, "SIGKILL");
	}
});
