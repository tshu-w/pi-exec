import "./isolated.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-exec-background-home-"));
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ "pi-exec": { backgroundAfterSecs: 1 } }));
const { pi, ai, textOf, createSession, callTool, notifications } = await import("./pi.mjs");

const start = (cwd, eventBus) => createSession({
	eventBus,
	cwd,
	route: () => ai.fauxAssistantMessage("ok"),
	sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")),
	tools: ["bash"],
});

test("a long command moves to the background, and its notification follows Pi's bash result", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-background-"));
	const session = await start(cwd);
	try {
		const { description } = session.getAllTools().find((tool) => tool.name === "bash");
		assert.match(description, /Optionally provide a timeout in seconds\. Without one, a command still running after 1 seconds moves to the background\. When a background command ends, you receive a notification with the result\.$/);
		const moved = await callTool(session, "bash", { command: "sleep 1.5; seq 1 3000; exit 1" });
		const { pgid, fullOutputPath } = moved.details;
		assert.match(fullOutputPath, /\/pi-bash-[^/]+\/output\.log$/);
		assert.equal(statSync(dirname(fullOutputPath)).mode & 0o777, 0o700);
		assert.equal(textOf(moved.content), `Command moved to the background (process group ${pgid}). Full output: ${fullOutputPath}`);
		assert.equal(moved.structuredContent, undefined);

		const [message] = await notifications(session, 1);
		const lines = Array.from({ length: 2000 }, (_, i) => i + 1001).join("\n");
		assert.match(textOf(message.content), new RegExp(`^<bash-result pgid="${pgid}" status="failed">\nCommand: sleep 1.5; seq 1 3000; exit 1\nWall time [\\d.]+ seconds\nOutput:\n\n`));
		assert.ok(textOf(message.content).endsWith(`\n\n${lines}\n\n[Showing lines 1001-3000 of 3000. Full output: ${fullOutputPath}]\n\nCommand exited with code 1\n</bash-result>`));
		assert.deepEqual(Object.keys(message.details).sort(), ["command", "fullOutputPath", "id", "pgid", "seconds", "status", "truncation"]);
		assert.equal(readFileSync(fullOutputPath, "utf8").split("\n").length, 3001);

		const started = await callTool(session, "bash", { command: "printf 'one\\ntwo'", background: true });
		assert.match(textOf(started.content), /^Command started \(process group \d+\)\. Full output: .+\.log$/);
		const [, done] = await notifications(session, 2);
		assert.match(textOf(done.content), /status="succeeded">\nCommand: printf 'one\\ntwo'\nWall time [\d.]+ seconds\nOutput:\n\none\ntwo\n<\/bash-result>$/);
		assert.equal(done.details.fullOutputPath, undefined);

		await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		assert.equal((await notifications(session, 2)).length, 2);

		// A foreground command does not leave its log or directory behind.
		const fgTmp = mkdtempSync(join(tmpdir(), "pi-exec-fg-tmp-"));
		const prevTmp = process.env.TMPDIR;
		process.env.TMPDIR = fgTmp;
		try {
			const quick = await callTool(session, "bash", { command: "echo $PI_SESSION_ID" });
			assert.equal(textOf(quick.content), `${session.sessionManager.getSessionId()}\n`);
			for (let i = 0; i < 50 && readdirSync(fgTmp).length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.deepEqual(readdirSync(fgTmp), []);
		} finally {
			if (prevTmp === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prevTmp;
		}

		// A command leads its own session, so it cannot take Pi's terminal.
		const leader = await callTool(session, "bash", { command: "ps -o stat= -p $(ps -o pgid= -p $$)" });
		assert.match(textOf(leader.content), /s/);

		const id = "parent/1";
		const nested = session.getToolDefinition("bash").execute(id, { command: "true", background: true }, undefined, undefined, session.extensionRunner.createToolContext(id));
		await assert.rejects(nested, /^Error: `background` is not available in nested tool calls\.$/);
	} finally {
		session.dispose();
	}
});

test("a command with a timeout stays in the foreground past backgroundAfterSecs", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-timeout-"));
	const session = await start(cwd);
	try {
		const result = await callTool(session, "bash", { command: "sleep 1.5; echo done", timeout: 10 });
		assert.equal(textOf(result.content).trim(), "done");
		assert.equal(result.details?.pgid, undefined);
	} finally {
		session.dispose();
	}
});

test("leaving the session stops background commands, and the next start reports them once", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-background-"));
	const eventBus = pi.createEventBus();
	const busy = () => {
		const query = { busy: false };
		eventBus.emit("session:busy", query);
		return query.busy;
	};
	const session = await start(cwd, eventBus);
	assert.equal(busy(), false);
	const pidFile = join(cwd, "pid");
	const { details: { pgid, fullOutputPath } } = await callTool(session, "bash", { command: `echo $$ > ${pidFile}; exec sleep 300`, background: true });
	for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 100));
	const pid = Number(readFileSync(pidFile, "utf8"));
	assert.equal(busy(), true);
	await session.extensionRunner.emit({ type: "session_shutdown" });
	assert.equal(busy(), false);
	const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
	for (let i = 0; i < 50 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(alive(), false);
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(session.messages.filter((message) => message.customType === "bash-result").length, 0);

	for (let i = 0; i < 2; i++) await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	const reports = session.messages.filter((message) => message.customType === "bash-result");
	assert.equal(reports.length, 1);
	assert.equal(textOf(reports[0].content), `<bash-result pgid="${pgid}" status="unknown">\nCommand: echo $$ > ${pidFile}; exec sleep 300\nOutcome unknown after restart; the command may still be running. Check before retrying.\nFull output: ${fullOutputPath}\n</bash-result>`);
	assert.equal(session.isStreaming, false);
	session.dispose();
});

test("reportLost matches jobs by id when pgid and command collide", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-background-"));
	const session = await start(cwd);
	try {
		const logA = join(cwd, "a.log");
		const logB = join(cwd, "b.log");
		writeFileSync(logA, "still here");
		session.sessionManager.appendCustomEntry("bash-job", { event: "started", id: "job-a", pgid: 42, log: logA, command: "sleep 300" });
		session.sessionManager.appendCustomEntry("bash-job", { event: "started", id: "job-b", pgid: 42, log: logB, command: "sleep 300" });
		session.sessionManager.appendCustomMessageEntry("bash-result", "<bash-result pgid=\"42\" status=\"completed\">\nCommand: sleep 300\nWall time 0.1 seconds\nOutput:\n\n(no output)\n</bash-result>", true, {
			id: "job-b",
			pgid: 42,
			command: "sleep 300",
			status: "completed",
			seconds: 0.1,
		});
		await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		const reports = session.messages.filter((message) => message.customType === "bash-result" && !message.details);
		assert.equal(reports.length, 1);
		assert.equal(textOf(reports[0].content), `<bash-result pgid="42" status="unknown">\nCommand: sleep 300\nOutcome unknown after restart; the command may still be running. Check before retrying.\nFull output: ${logA}\n</bash-result>`);
	} finally {
		session.dispose();
	}
});

test("oversized single line ending with newline keeps tail bytes and valid line range", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-oversized-line-"));
	const session = await start(cwd);
	try {
		await callTool(session, "bash", { command: `perl -e 'print "a" x 210000, "\\n"'`, background: true });
		const [message] = await notifications(session, 1);
		const output = textOf(message.content);
		assert.ok(output.includes(`\n\n${"a".repeat(50 * 1024)}\n\n`));
		assert.match(output, /\[Showing last 50\.0KB of line 1 \(line is 205\.1KB\)\. Full output: .+\]\n<\/bash-result>$/);
		assert.equal(message.details.truncation.totalLines, 1);
		assert.equal(message.details.truncation.outputLines, 1);
		assert.equal(message.details.truncation.lastLinePartial, true);
	} finally {
		session.dispose();
	}
});

test("oversized line followed by whitespace line reports the truncated line number and byte length", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-oversized-blank-"));
	const session = await start(cwd);
	const partialBeforeBlank = pi.truncateTail(`${"a".repeat(pi.DEFAULT_MAX_BYTES + 1)}\n \n`, { maxLines: pi.DEFAULT_MAX_LINES, maxBytes: pi.DEFAULT_MAX_BYTES }).lastLinePartial;
	try {
		await callTool(session, "bash", { command: `perl -e 'print "a" x 210000, "\\n \\n"'`, background: true });
		const [message] = await notifications(session, 1);
		const output = textOf(message.content);
		assert.equal(message.details.truncation.totalLines, 2);
		if (partialBeforeBlank) {
			assert.ok(output.includes(`\n\n${"a".repeat(50 * 1024 - 2)}\n \n\n`));
			assert.match(output, /\[Showing last 50\.0KB of line 1 \(line is 205\.1KB\)\. Full output: .+\]\n<\/bash-result>$/);
			assert.equal(message.details.truncation.outputLines, 2);
			assert.equal(message.details.truncation.lastLinePartial, true);

			await callTool(session, "bash", { command: `perl -e 'print "a" x 210000, "\\n", " " x 50175, "\\n"'`, background: true });
			const [, largeBlank] = await notifications(session, 2);
			const largeOut = textOf(largeBlank.content);
			assert.ok(largeOut.includes(`\n\n${"a".repeat(1024)}\n${" ".repeat(50175)}\n\n`));
			assert.match(largeOut, /\[Showing last 1\.0KB of line 1 \(line is 205\.1KB\)\. Full output: .+\]\n<\/bash-result>$/);
			assert.equal(largeBlank.details.truncation.outputLines, 2);
			assert.equal(largeBlank.details.truncation.lastLinePartial, true);
		} else {
			assert.match(output, /\[Showing lines 2-2 of 2 \(50\.0KB limit\)\. Full output: .+\]\n<\/bash-result>$/);
			assert.equal(message.details.truncation.outputLines, 1);
			assert.equal(message.details.truncation.lastLinePartial, false);
		}
	} finally {
		session.dispose();
	}
});

test("persist failure during auto-background keeps log already published by progress update", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-exec-persist-fail-"));
	const session = await start(cwd);
	let publishedLog;
	try {
		const origAppend = session.sessionManager.appendCustomEntry.bind(session.sessionManager);
		session.sessionManager.appendCustomEntry = (type, data) => {
			if (type === "bash-job") throw new Error("persist failed");
			return origAppend(type, data);
		};
		const id = "persist-fail-1";
		const def = session.getToolDefinition("bash");
		await assert.rejects(
			def.execute(id, { command: `perl -e 'print "x" x 60000, "\\n"'; sleep 3` }, undefined, (update) => {
				if (update.details?.fullOutputPath) publishedLog = update.details.fullOutputPath;
			}, session.extensionRunner.createToolContext(id)),
			/persist failed/,
		);
		assert.ok(publishedLog);
		assert.equal(existsSync(publishedLog), true);
	} finally {
		session.dispose();
	}
});
