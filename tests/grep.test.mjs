import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { grep } from "../src/grep.ts";
import { plainPath } from "./plain-path.mjs";

const target = { backend: "ssh", host: "unused.invalid" };
const byteChunks = (text) => Array.from(Buffer.from(text), (byte) => Buffer.from([byte]));

function mockOutput(t, { stdout = "", stdoutChunks = byteChunks(stdout), stderr = "", code = 0 }) {
	t.mock.method(childProcess, "spawn", () => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		queueMicrotask(() => {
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
	mockOutput(t, { stdout: `d\nrg\n${match("/work/中文.ts", 1, "你好 café")}\n${match("/work/😀.ts", 2, "世界")}` });
	const result = await grep(target, "/work", { pattern: "x" });
	assert.equal(result.content[0].text, "中文.ts:1: 你好 café\n😀.ts:2: 世界");
});

test("grep joins a fragmented record before processing other records in the same chunk", async (t) => {
	const first = match("/work/src/a.ts", 1, "one");
	const last = match("/work/src/b.ts", 3, "three");
	mockOutput(t, { stdoutChunks: ["d\nrg\n", first.slice(0, 10), first.slice(10, 20),
		`${first.slice(20)}\n${match("/work/src/a.ts", 2, "two")}\n${last.slice(0, 10)}`, last.slice(10)].map((text) => Buffer.from(text)) });
	const result = await grep(target, "/work", { pattern: "x" });
	assert.equal(result.content[0].text, "src/a.ts:1: one\nsrc/a.ts:2: two\nsrc/b.ts:3: three");
});

test("grep preserves UTF-8 in errors when stderr splits every byte", async (t) => {
	mockOutput(t, { stdout: "d\nrg\n", stderr: "rg: 正则表达式错误\n", code: 2 });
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

test("grep without rg searches with grep and gives Pi's output", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-exec-grep-"));
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src", "a.ts"), `one\nneedle 1\ntwo\nneedle ${"x".repeat(600)}\nthree\nneedle 3\n`);
	const realSpawn = childProcess.spawn;
	const PATH = plainPath();
	t.mock.method(childProcess, "spawn", (_file, args, options) => realSpawn("sh", ["-c", args[args.length - 1]], { ...options, env: { ...process.env, PATH } }));
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const result = await grep(target, root, { pattern: "needle", glob: "*.ts", context: 1, limit: 2 });
	assert.equal(result.content[0].text, [
		"src/a.ts-1- one",
		"src/a.ts:2: needle 1",
		"src/a.ts-3- two",
		`src/a.ts:4: needle ${"x".repeat(493)}... [truncated]`,
		"src/a.ts-5- three",
		"",
		"[2 matches limit reached. Use limit=4 for more, or refine pattern. Some lines truncated to 500 chars. Use read tool to see full lines]",
	].join("\n"));
});

test("grep without rg searches the files rg would, and reads the glob as rg does", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-exec-grep-files-"));
	const write = (file, content) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), content);
	};
	for (const file of ["a.md", ".hidden.md", "sub/b.md", "sub/c.txt", "sub/deep/e.md", "ignored/d.md", "sub/nested/.git/x.md"]) write(file, `needle ${file}\n`);
	write(".gitignore", "ignored/\n");
	const realSpawn = childProcess.spawn;
	const PATH = plainPath();
	execFileSync("git", ["init", "-q"], { cwd: root, env: { PATH } });
	writeFileSync(join(root, ".git", "x.txt"), "needle .git/x.txt\n");
	t.mock.method(childProcess, "spawn", (_file, args, options) => realSpawn("sh", ["-c", args[args.length - 1]], { ...options, env: { ...process.env, PATH } }));
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const found = async (glob) => (await grep(target, root, { pattern: "needle", glob })).content[0].text.split("\n").map((line) => line.split(":")[0]).sort();
	// In a work tree, what git ignores goes; `.git` stays, but not a nested repository's.
	assert.deepEqual(await found(), [".git/x.txt", ".hidden.md", "a.md", "sub/b.md", "sub/c.txt", "sub/deep/e.md"]);
	assert.deepEqual(await found("*.md"), [".hidden.md", "a.md", "sub/b.md", "sub/deep/e.md"]);
	assert.deepEqual(await found("sub/*.md"), ["sub/b.md"]);
	assert.deepEqual(await found("!sub"), [".git/x.txt", ".hidden.md", "a.md"]);
	assert.deepEqual(await found("!*.md"), [".git/x.txt", "sub/c.txt"]);
	// Outside one, .gitignore has no effect.
	rmSync(join(root, ".git"), { recursive: true });
	assert.deepEqual(await found(), [".hidden.md", "a.md", "ignored/d.md", "sub/b.md", "sub/c.txt", "sub/deep/e.md"]);
});
