import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initAgentDir } from "./helpers.mjs";

// How long a command waits in the foreground and how long it may run are separate: every command moves to the
// background after backgroundAfterSecs, and one without a timeout stops after defaultTimeoutSecs.
initAgentDir("pi-exec-limits-home-", { "pi-exec": { backgroundAfterSecs: 1, defaultTimeoutSecs: 3 } });
const { textOf, createSession, callTool, notifications } = await import("./pi.mjs");

async function withSession(prefix, fn) {
	const cwd = mkdtempSync(join(tmpdir(), prefix));
	const session = await createSession({ cwd, tools: ["bash"] });
	try {
		return await fn({ cwd, session });
	} finally {
		session.dispose();
	}
}

const DEFAULT_LIMIT = "Command timed out after the default 3 seconds; set a longer timeout if it needs more time";

test("the bash tool tells the model both limits", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		const tool = session.getAllTools().find((t) => t.name === "bash");
		assert.match(tool.description, /Optionally provide a timeout in seconds\. Without one, a command is stopped after 3 seconds\. A command still running after 1 seconds moves to the background\. When a background command ends, you receive a notification with the result\.$/);
		assert.equal(tool.parameters.properties.timeout.description, "Timeout in seconds (default: 3)");
	});
});

test("a command with a timeout longer than backgroundAfterSecs moves to the background and ends there", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		const moved = await callTool(session, "bash", { command: "sleep 1.5; echo done", timeout: 10 });
		assert.match(textOf(moved.content), /^Command moved to the background \(process group \d+\)\./);
		const [message] = await notifications(session, 1);
		assert.match(textOf(message.content), /status="succeeded">[^]*\n\ndone\n+<\/bash-result>$/);
		assert.equal(message.details.awaited, true);
	});
});

test("a timeout counts from the command's start, also after it moved", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		await callTool(session, "bash", { command: "sleep 10", timeout: 2 });
		const [message] = await notifications(session, 1);
		assert.match(textOf(message.content), /status="failed">[^]*Command timed out after 2 seconds\n<\/bash-result>$/);
		assert.ok(message.details.seconds < 3, `ended after ${message.details.seconds} s`);
	});
});

test("a timeout shorter than backgroundAfterSecs still ends the command in the foreground", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		await assert.rejects(callTool(session, "bash", { command: "sleep 5", timeout: 0.5 }), /timed out after 0\.5 seconds/);
	});
});

test("a command without a timeout stops at the default limit, started or moved to the background, and says why", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		await callTool(session, "bash", { command: "sleep 30", background: true });
		await callTool(session, "bash", { command: "sleep 31" });
		const messages = await notifications(session, 2);
		for (const message of messages) {
			assert.match(textOf(message.content), new RegExp(`status="failed">[^]*\\n${DEFAULT_LIMIT}\\n</bash-result>$`));
			assert.ok(message.details.seconds >= 2.9 && message.details.seconds < 5, `ended after ${message.details.seconds} s`);
		}
	});
});

test("an explicit timeout outlasts the default limit", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		await callTool(session, "bash", { command: "sleep 4; echo kept", background: true, timeout: 10 });
		const [message] = await notifications(session, 1);
		assert.match(textOf(message.content), /status="succeeded">[^]*\n\nkept\n+<\/bash-result>$/);
	});
});

test("a nested command, which stays in the foreground, stops at the default limit too", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		const id = "parent/1";
		const run = session.getToolDefinition("bash").execute(id, { command: "sleep 30" }, undefined, undefined, session.extensionRunner.createToolContext(id));
		await assert.rejects(run, /timed out after 3 seconds/);
	});
});

test("settings read again at session start change what the tool says and what it does", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		const file = join(process.env.PI_CODING_AGENT_DIR, "settings.json"), saved = readFileSync(file, "utf8");
		try {
			writeFileSync(file, JSON.stringify({ "pi-exec": { backgroundAfterSecs: 1, defaultTimeoutSecs: 2 } }));
			await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
			const tool = session.getAllTools().find((t) => t.name === "bash");
			assert.match(tool.description, /Without one, a command is stopped after 2 seconds\./);
			assert.equal(session.getToolDefinition("bash").parameters.properties.timeout.description, "Timeout in seconds (default: 2)");
			await callTool(session, "bash", { command: "sleep 30", background: true });
			const [message] = await notifications(session, 1);
			assert.match(textOf(message.content), /Command timed out after the default 2 seconds; set a longer timeout if it needs more time/);
		} finally { writeFileSync(file, saved); }
	});
});

test("a timeout beyond what a timer can wait is refused before the command starts", async () => {
	await withSession("pi-exec-limits-", async ({ session }) => {
		await assert.rejects(callTool(session, "bash", { command: "touch started", timeout: 3_000_000 }), /^Error: `timeout` must be at most 2147483 seconds\.$/);
	});
});
