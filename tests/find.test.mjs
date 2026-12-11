import "./isolated.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { createFindOperations } from "../src/files.ts";

const target = { backend: "ssh", host: "unused.invalid" };
const root = "/work";
const byteChunks = (text) => Array.from(Buffer.from(text), (byte) => Buffer.from([byte]));
// The environment's answer to the managed tools' probe: fd in its PATH.
const PROBE = "/usr/bin/fd\n/root/.pi/agent/bin\nLinux\nx86_64\n-\n";

// Exercise the real find and run code, but never spawn a process. Emit exact byte boundaries
// instead of relying on OS pipe buffering or timing to split a UTF-8 character.
function mockStdout(t, chunks, { afterChunk, code = 0 } = {}) {
	const kills = [];
	const scripts = [];
	let emitted = 0;
	const spawn = t.mock.method(childProcess, "spawn", (_file, args) => {
		const script = String(args.at(-1));
		const probe = script.includes("uname -s");
		// The check that the environment can be reached.
		const reach = script === "sh -c 'true'";
		if (!probe && !reach) scripts.push(script);
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		let killed = false;
		child.kill = (signal) => {
			kills.push(signal);
			killed = true;
			queueMicrotask(() => child.emit("close", null));
			return true;
		};
		queueMicrotask(() => {
			if (probe) return void (child.stdout.emit("data", Buffer.from(PROBE)), child.emit("close", 0));
			if (reach) return void child.emit("close", 0);
			for (const chunk of chunks) {
				if (killed) return;
				child.stdout.emit("data", chunk);
				emitted++;
				afterChunk?.(emitted);
			}
			if (!killed) child.emit("close", code);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	return { kills, spawn, scripts, get emitted() { return emitted; } };
}

test("find runs the environment's fd with Pi's arguments and keeps UTF-8 when stdout splits every byte", async (t) => {
	const mock = mockStdout(t, byteChunks("/work/src/中文.ts\n/work/src/café.ts\n/work/src/😀.ts\n/work/src/\n"));
	assert.deepEqual(await createFindOperations({ target }).glob("src/*.ts", root, { limit: 20 }), [
		"/work/src/中文.ts", "/work/src/café.ts", "/work/src/😀.ts", "/work/src/",
	]);
	for (const part of ["/usr/bin/fd", "--color=never --hidden $git", "--glob", "--max-results", "--full-path", "--ignore-case", "/work/src/*.ts"]) assert.ok(mock.scripts[0].includes(part), part);
});

test("find decodes the final unterminated path", async (t) => {
	mockStdout(t, byteChunks("/work/中文.ts\n/work/😀.ts"));
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 20 }), ["/work/中文.ts", "/work/😀.ts"]);
});

test("find stops at the match limit, including when more paths arrive in the same chunk", async (t) => {
	const bytes = Buffer.from("/work/中文.ts\n/work/second.ts\n");
	const split = Buffer.byteLength("/work/") + 1;
	const mock = mockStdout(t, [bytes.subarray(0, split), bytes.subarray(split), Buffer.from("/work/third.ts\n")]);
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 1 }), ["/work/中文.ts"]);
	assert.deepEqual(mock.kills, ["SIGTERM"]);
	assert.equal(mock.emitted, 2);
});

test("find ignores buffered chunks emitted after the match limit is reached", async (t) => {
	t.mock.method(childProcess, "spawn", (_file, args) => {
		const script = String(args.at(-1));
		const probe = script.includes("uname -s");
		const reach = script === "sh -c 'true'";
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		queueMicrotask(() => {
			if (probe) return void (child.stdout.emit("data", Buffer.from(PROBE)), child.emit("close", 0));
			if (reach) return void child.emit("close", 0);
			child.stdout.emit("data", Buffer.from("/work/first.ts\n"));
			child.stdout.emit("data", Buffer.from("/work/second.ts"));
			child.stdout.emit("data", Buffer.from("\n"));
			child.emit("close", null);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 1 }), ["/work/first.ts"]);
});

test("find propagates external cancellation even with a partial UTF-8 path buffered", async (t) => {
	const controller = new AbortController();
	const mock = mockStdout(t, [Buffer.from("/work/ok.ts\n"), Buffer.from("/work/中").subarray(0, 8), Buffer.from("ignored.ts\n")], {
		afterChunk: (count) => { if (count === 2) controller.abort(); },
	});
	await assert.rejects(createFindOperations({ target, signal: controller.signal }).glob("*.ts", root, { limit: 20 }), /aborted/);
	assert.deepEqual(mock.kills, ["SIGTERM"]);
	assert.equal(mock.emitted, 2);
});

test("find reports fd's failure only without results, as Pi", async (t) => {
	mockStdout(t, byteChunks("/work/中文.ts\n"), { code: 7 });
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 20 }), ["/work/中文.ts"]);
	t.mock.restoreAll();
	mockStdout(t, [], { code: 7 });
	await assert.rejects(createFindOperations({ target }).glob("*.ts", root, { limit: 20 }), /fd exited with code 7/);
});

test("find rejects pre-aborted signal without spawning", async (t) => {
	const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("should not spawn"); });
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(createFindOperations({ target, signal: controller.signal }).glob("*.ts", root, { limit: 20 }), { message: "Operation aborted" });
	assert.equal(spawn.mock.callCount(), 0);
});
