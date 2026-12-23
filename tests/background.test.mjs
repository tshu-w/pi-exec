import "./isolated.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { initAgentDir, waitUntil, withEnv } from "./helpers.mjs";

initAgentDir("pi-exec-background-home-", { "pi-exec": { backgroundAfterSecs: 1 } });
const { pi, textOf, createSession, callTool, notifications, isBusy } = await import("./pi.mjs");

async function withSession(prefix, fn, eventBus) {
	const cwd = mkdtempSync(join(tmpdir(), prefix));
	const session = await createSession({ cwd, eventBus, tools: ["bash"] });
	try {
		return await fn({ cwd, session });
	} finally {
		session.dispose();
	}
}

test("a long command moves to the background, and its notification follows Pi's bash result", async () => {
	await withSession("pi-exec-background-", async ({ session }) => {
		const { description } = session.getAllTools().find((tool) => tool.name === "bash");
		assert.match(description, /Optionally provide a timeout in seconds\. Without one, a command still running after 1 seconds moves to the background\. When a background command ends, you receive a notification with the result\.$/);
		const moved = await callTool(session, "bash", { command: "sleep 1.5; seq 1 3000; exit 1" });
		const { pgid, fullOutputPath } = moved.details;
		assert.match(fullOutputPath, /\/pi-bash-[^/]+\/output\.log$/);
		assert.equal(statSync(dirname(fullOutputPath)).mode & 0o777, 0o700);
		assert.equal(textOf(moved.content), `Command moved to the background (process group ${pgid}). Full output: ${fullOutputPath}`);
		assert.equal(moved.structuredContent, undefined);

		const [message] = await notifications(session, 1);
		const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => i + from).join("\n");
		assert.match(textOf(message.content), new RegExp(`^<bash-result pgid="${pgid}" status="failed">\nCommand: sleep 1.5; seq 1 3000; exit 1\nWall time [\\d.]+ seconds\nOutput:\n\n`));
		assert.ok(textOf(message.content).endsWith(`\n\n${range(1, 666)}\n\n[... 1000 lines (4.6KB) omitted ...]\n\n${range(1667, 3000)}\n\n[Showing lines 1-666 and 1667-3000 of 3000. Full output: ${fullOutputPath}]\n\nCommand exited with code 1\n</bash-result>`));
		// A command moved past its time limit is one the model awaits.
		assert.deepEqual(Object.keys(message.details).sort(), ["awaited", "command", "fullOutputPath", "id", "pgid", "seconds", "status", "truncation"]);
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
		await withEnv({ TMPDIR: fgTmp }, async () => {
			const quick = await callTool(session, "bash", { command: "echo $PI_SESSION_ID" });
			assert.equal(textOf(quick.content), `${session.sessionManager.getSessionId()}\n`);
			await waitUntil(() => readdirSync(fgTmp).length === 0, { timeoutMs: 1000, intervalMs: 20 });
			assert.deepEqual(readdirSync(fgTmp), []);
		});

		// A command leads its own session, so it cannot take Pi's terminal.
		const leader = await callTool(session, "bash", { command: "ps -o stat= -p $(ps -o pgid= -p $$)" });
		assert.match(textOf(leader.content), /s/);

		const id = "parent/1";
		const nested = session.getToolDefinition("bash").execute(id, { command: "true", background: true }, undefined, undefined, session.extensionRunner.createToolContext(id));
		await assert.rejects(nested, /^Error: `background` is not available in nested tool calls\.$/);
	});
});

test("a command with a timeout stays in the foreground past backgroundAfterSecs", async () => {
	await withSession("pi-exec-timeout-", async ({ session }) => {
		const result = await callTool(session, "bash", { command: "sleep 1.5; echo done", timeout: 10 });
		assert.equal(textOf(result.content).trim(), "done");
		assert.equal(result.details?.pgid, undefined);
	});
});

test("leaving the session stops background commands, and the next start reports them once", async () => {
	const eventBus = pi.createEventBus();
	await withSession("pi-exec-background-", async ({ cwd, session }) => {
		assert.equal(isBusy(eventBus), false);
		const pidFile = join(cwd, "pid");
		const { details: { pgid, fullOutputPath } } = await callTool(session, "bash", { command: `echo $$ > ${pidFile}; exec sleep 300`, background: true });
		await waitUntil(() => existsSync(pidFile), { intervalMs: 100 });
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.equal(isBusy(eventBus), true);
		await session.extensionRunner.emit({ type: "session_shutdown" });
		assert.equal(isBusy(eventBus), false);
		const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
		await waitUntil(() => !alive(), { intervalMs: 100 });
		assert.equal(alive(), false);
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(session.messages.filter((message) => message.customType === "bash-result").length, 0);

		for (let i = 0; i < 2; i++) await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		const reports = session.messages.filter((message) => message.customType === "bash-result");
		assert.equal(reports.length, 1);
		assert.equal(textOf(reports[0].content), `<bash-result pgid="${pgid}" status="unknown">\nCommand: echo $$ > ${pidFile}; exec sleep 300\nOutcome unknown after restart; the command may still be running. Check before retrying.\nFull output: ${fullOutputPath}\n</bash-result>`);
		assert.equal(session.isStreaming, false);
	}, eventBus);
});

test("reportLost matches jobs by id when pgid and command collide", async () => {
	await withSession("pi-exec-background-", async ({ cwd, session }) => {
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
	});
});

test("oversized single line ending with newline keeps tail bytes and valid line range", async () => {
	await withSession("pi-exec-oversized-line-", async ({ session }) => {
		await callTool(session, "bash", { command: `perl -e 'print "a" x 210000, "\\n"'`, background: true });
		const [message] = await notifications(session, 1);
		const output = textOf(message.content);
		assert.ok(output.includes(`\n\n${"a".repeat(50 * 1024)}\n\n`));
		assert.match(output, /\[Showing last 50\.0KB of line 1 \(line is 205\.1KB\)\. Full output: .+\]\n<\/bash-result>$/);
		assert.equal(message.details.truncation.totalLines, 1);
		assert.equal(message.details.truncation.outputLines, 1);
		assert.equal(message.details.truncation.lastLinePartial, true);
	});
});

test("oversized line followed by whitespace line reports the truncated line number and byte length", async () => {
	await withSession("pi-exec-oversized-blank-", async ({ session }) => {
		const partialBeforeBlank = pi.truncateTail(`${"a".repeat(pi.DEFAULT_MAX_BYTES + 1)}\n \n`, { maxLines: pi.DEFAULT_MAX_LINES, maxBytes: pi.DEFAULT_MAX_BYTES }).lastLinePartial;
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
	});
});

test("persist failure during auto-background keeps log already published by progress update", async () => {
	await withSession("pi-exec-persist-fail-", async ({ session }) => {
		let publishedLog;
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
	});
});

test("a command moved to the background past its time limit is awaited; one started there on purpose is not", async () => {
	const eventBus = pi.createEventBus();
	const query = () => { const q = { busy: false, awaited: false, awaitedJobs: [] }; eventBus.emit("session:busy", q); return { busy: q.busy, awaited: q.awaited, jobs: q.awaitedJobs.length }; };
	await withSession("pi-exec-awaited-", async ({ cwd, session }) => {
		const started = await callTool(session, "bash", { command: "sleep 30", background: true });
		assert.deepEqual(query(), { busy: true, awaited: false, jobs: 0 });
		const marker = join(cwd, "done");
		const moved = await callTool(session, "bash", { command: `sleep 2; touch ${marker}` });
		assert.match(textOf(moved.content), /^Command moved to the background/);
		assert.deepEqual(query(), { busy: true, awaited: true, jobs: 1 });
		await waitUntil(() => session.messages.some((m) => m.customType === "bash-result"), { intervalMs: 100 });
		assert.deepEqual(query(), { busy: true, awaited: false, jobs: 0 });
		await session.extensionRunner.emit({ type: "session_shutdown" });
		assert.deepEqual(query(), { busy: false, awaited: false, jobs: 0 });
	}, eventBus);
});

test("a command whose awaiting turn was stopped ends without a result", async () => {
	const eventBus = pi.createEventBus();
	const ids = () => { const q = { busy: false, awaitedJobs: [] }; eventBus.emit("session:busy", q); return q.awaitedJobs; };
	await withSession("pi-exec-withdrawn-", async ({ session }) => {
		const moved = await callTool(session, "bash", { command: "sleep 30" });
		assert.match(textOf(moved.content), /^Command moved to the background/);
		const [id] = ids();
		eventBus.emit("session:stop-awaited", { ids: [id] });
		await waitUntil(() => ids().length === 0, { intervalMs: 100 });
		await new Promise((resolve) => setTimeout(resolve, 500));
		// Nor after a reload: it is recorded as ended, not lost.
		await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(session.messages.filter((m) => m.customType === "bash-result").length, 0);
	}, eventBus);
});

test("a command withdrawn as its session closes is recorded as ended, not lost", async () => {
	const eventBus = pi.createEventBus();
	const ids = () => { const q = { busy: false, awaitedJobs: [] }; eventBus.emit("session:busy", q); return q.awaitedJobs; };
	await withSession("pi-exec-withdrawn-closing-", async ({ session }) => {
		await callTool(session, "bash", { command: "sleep 30" });
		eventBus.emit("session:stop-awaited", { ids: ids() });
		await session.extensionRunner.emit({ type: "session_shutdown" });
		await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(session.messages.filter((m) => m.customType === "bash-result").length, 0);
	}, eventBus);
});
