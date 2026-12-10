import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-exec-unreachable-home-"));
// Short, so that a foreground command whose stop has not settled could move to the background meanwhile.
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ "pi-exec": { backgroundAfterSecs: 2 } }));
const bin = mkdtempSync(join(tmpdir(), "pi-exec-ssh-"));
const down = join(bin, "down");
const calls = join(bin, "calls");
// ssh runs the script on this machine; while `down` says `fail`, it waits a second and fails as ssh does, and while it
// says `hang`, it never answers; `slow` fails after 3 seconds. Each test has a host of its own, as what is known of one lasts for the process.
writeFileSync(join(bin, "ssh"), `#!/bin/sh
echo "$2" >> ${calls}
case "$(cat ${down} 2>/dev/null)" in
hang) exec sleep 3600 ;;
fail) sleep 1; echo "ssh: connect to host $2 port 22: Operation timed out" >&2; exit 255 ;;
slow) sleep 3; echo "ssh: connect to host $2 port 22: Operation timed out" >&2; exit 255 ;;
esac
[ "$1" = "--" ] && shift
exec sh -c "$2"
`);
chmodSync(join(bin, "ssh"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
const { pi, ai, textOf, createSession, callTool } = await import("./pi.mjs");
const { reach, run } = await import("../src/exec.ts");

const attempts = (host) => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((line) => line === host).length : 0);
const setDown = (mode) => (mode ? writeFileSync(down, mode) : rmSync(down, { force: true }));
const realSetTimeout = setTimeout;
const realDelay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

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
async function open(host, tools = ["read", "bash", "write"]) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-exec-unreachable-")));
	const manager = pi.SessionManager.create(cwd, join(cwd, "sessions"));
	manager.appendCustomEntry("env-state", { environment: `ssh:${host}:${cwd}`, home: cwd });
	const session = await createSession({
		cwd,
		sessionManager: manager,
		route: () => ai.fauxAssistantMessage("ok"),
		tools,
		extensions: [observer],
	});
	return { cwd, session };
}

const lastTurn = () => globalThis.piExecTurns.at(-1);

/** The session's first background command notification. */
async function notification(session) {
	for (let i = 0; i < 100; i++) {
		const found = session.messages.find((item) => item.customType === "bash-result");
		if (found) return found;
		await realDelay(100);
	}
	throw new Error("no notification");
}

test("an environment that cannot be reached is tried once: the turn goes on, its tools fail at once with ssh's reason, and the system prompt stays as it was", async (t) => {
	setDown("fail");
	t.after(() => setDown());
	const { session } = await open("far-once");
	try {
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
	} finally {
		session.dispose();
	}
});

test("one attempt at a time, of at most 20 s, whose failure answers for the environment for 10 s", async () => {
	setDown("hang");
	const target = { backend: "ssh", host: "far-hang" };
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		const failure = { message: "Failed to reach execution environment: timed out" };
		const first = reach(target);
		const second = run(target, "true");
		for (let i = 0; i < 100 && attempts("far-hang") === 0; i++) await realDelay(20);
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
	t.after(() => setDown());
	const { cwd, session } = await open("far-context");
	writeFileSync(join(cwd, "AGENTS.md"), "Remote project rule 7f3a.");
	try {
		await session.prompt("first");
		assert.match(lastTurn().context, /Remote project rule 7f3a\./);
		assert.match(lastTurn().env, /^Execution environment: ssh:far-context\. /);
		setDown("fail");
		await session.prompt("second");
		assert.match(lastTurn().context, /Remote project rule 7f3a\./);
		assert.match(lastTurn().env, /^Execution environment: ssh:far-context\. /);
		await assert.rejects(callTool(session, "read", { path: "a.txt" }), { message: "Failed to reach execution environment: ssh: connect to host far-context port 22: Operation timed out" });
	} finally {
		session.dispose();
	}
});

test("a foreground command whose stop does not reach the environment may still run, and its call says so, not moving to the background while the stop settles", async (t) => {
	t.after(() => setDown());
	const { session } = await open("far-abort", ["bash"]);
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
		if (pgid) process.kill(-pgid, "SIGKILL");
		session.dispose();
	}
});

test("a background command whose stop does not reach the environment ends as unknown, as it may still run, also when its watcher ended first", async (t) => {
	t.after(() => setDown());
	const { cwd, session } = await open("far-background", ["bash"]);
	let pgid;
	try {
		({ details: { pgid } } = await callTool(session, "bash", { command: "sleep 60", background: true }));
		// Ends the watcher, as a dropped connection does; [c] keeps pkill from matching itself.
		execFileSync("pkill", ["-f", `^sh -c [c]d '${cwd}'`]);
		setDown("slow");
		await session.prompt("/env off");
		const message = await notification(session);
		assert.match(textOf(message.content), new RegExp(`^<bash-result pgid="${pgid}" status="unknown">\\nCommand: sleep 60\\nWall time [\\d.]+ seconds\\nOutput:\\n\\nThe command may still be running \\(process group ${pgid}\\)\\. Check before retrying\\. Full output: \\S+\\n</bash-result>$`));
		process.kill(-pgid, 0);
	} finally {
		if (pgid) process.kill(-pgid, "SIGKILL");
		session.dispose();
	}
});

test("a stop goes to an environment whose failure is still fresh, which may be back", async (t) => {
	t.after(() => setDown());
	const { session } = await open("far-back", ["bash", "read"]);
	let pgid;
	try {
		({ details: { pgid } } = await callTool(session, "bash", { command: "sleep 60", background: true }));
		setDown("fail");
		await assert.rejects(callTool(session, "read", { path: "a.txt" }), /Operation timed out/);
		setDown();
		await session.prompt("/env off");
		const message = await notification(session);
		assert.match(textOf(message.content), new RegExp(`^<bash-result pgid="${pgid}" status="cancelled">[\\s\\S]*Cancelled by the system: the environment changed\\.\\n</bash-result>$`));
		assert.throws(() => process.kill(-pgid, 0));
		pgid = undefined;
	} finally {
		if (pgid) process.kill(-pgid, "SIGKILL");
		session.dispose();
	}
});

test("a user ! command whose stop does not reach the environment says it may still run", async (t) => {
	t.after(() => setDown());
	const { cwd, session } = await open("far-user", ["bash"]);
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
		if (pgid) process.kill(-pgid, "SIGKILL");
		session.dispose();
	}
});
