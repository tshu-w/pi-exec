import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { grep } from "../src/grep.ts";

const target = { backend: "ssh", host: "unused.invalid" };
const byteChunks = (text) => Array.from(Buffer.from(text), (byte) => Buffer.from([byte]));

function mockOutput(t, { stdout = "", stderr = "", code = 0 }) {
	t.mock.method(childProcess, "spawn", () => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		queueMicrotask(() => {
			for (const chunk of byteChunks(stdout)) child.stdout.emit("data", chunk);
			for (const chunk of byteChunks(stderr)) child.stderr.emit("data", chunk);
			child.emit("close", code);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
}

const match = (path, line, text) => JSON.stringify({ type: "match", data: { path: { text: path }, line_number: line, lines: { text: `${text}\n` } } });

test("grep preserves UTF-8 when stdout splits every byte", async (t) => {
	mockOutput(t, { stdout: `d\n${match("/work/中文.ts", 1, "你好 café")}\n${match("/work/😀.ts", 2, "世界")}` });
	const result = await grep(target, "/work", { pattern: "x" });
	assert.equal(result.content[0].text, "中文.ts:1: 你好 café\n😀.ts:2: 世界");
});

test("grep preserves UTF-8 in errors when stderr splits every byte", async (t) => {
	mockOutput(t, { stdout: "d\n", stderr: "rg: 正则表达式错误\n", code: 2 });
	await assert.rejects(grep(target, "/work", { pattern: "(" }), { message: "rg: 正则表达式错误" });
});

test("grep rejects pre-aborted signal without spawning", async (t) => {
	const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("should not spawn"); });
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(grep(target, "/work", { pattern: "x" }, controller.signal), { message: "Operation aborted" });
	assert.equal(spawn.mock.callCount(), 0);
});
