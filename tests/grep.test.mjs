import "./isolated.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { grep } from "../src/grep.ts";

const target = { backend: "ssh", host: "unused.invalid" };
const byteChunks = (text) => Array.from(Buffer.from(text), (byte) => Buffer.from([byte]));

// The environment's answer to the managed tools' probe: rg in its PATH.
const PROBE = "/usr/bin/rg\n/root/.pi/agent/bin\nLinux\nx86_64\n-\n";

function mockOutput(t, { stdout = "", stdoutChunks = byteChunks(stdout), stderr = "", code = 0 }) {
	t.mock.method(childProcess, "spawn", (_file, args) => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		queueMicrotask(() => {
			// The answer to the check that the environment can be reached.
			if (args.at(-1) === "sh -c 'true'") return void child.emit("close", 0);
			if (String(args.at(-1)).includes("uname -s")) return void (child.stdout.emit("data", Buffer.from(PROBE)), child.emit("close", 0));
			for (const chunk of stdoutChunks) child.stdout.emit("data", chunk);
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

test("grep joins a fragmented record before processing other records in the same chunk", async (t) => {
	const first = match("/work/src/a.ts", 1, "one");
	const last = match("/work/src/b.ts", 3, "three");
	mockOutput(t, { stdoutChunks: ["d\n", first.slice(0, 10), first.slice(10, 20),
		`${first.slice(20)}\n${match("/work/src/a.ts", 2, "two")}\n${last.slice(0, 10)}`, last.slice(10)].map((text) => Buffer.from(text)) });
	const result = await grep(target, "/work", { pattern: "x" });
	assert.equal(result.content[0].text, "src/a.ts:1: one\nsrc/a.ts:2: two\nsrc/b.ts:3: three");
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
