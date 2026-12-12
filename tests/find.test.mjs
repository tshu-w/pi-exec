import "./isolated.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFindOperations } from "../src/files.ts";
import { mockRemoteTool, mockSpawn } from "./helpers.mjs";

const target = { backend: "ssh", host: "unused.invalid" };
const root = "/work";
const mockFd = (t, opts) => mockRemoteTool(t, { tool: "fd", ...opts });

test("find runs the environment's fd with Pi's arguments and keeps UTF-8 when stdout splits every byte", async (t) => {
	const mock = mockFd(t, { stdout: "/work/src/中文.ts\n/work/src/café.ts\n/work/src/😀.ts\n/work/src/\n" });
	assert.deepEqual(await createFindOperations({ target }).glob("src/*.ts", root, { limit: 20 }), [
		"/work/src/中文.ts", "/work/src/café.ts", "/work/src/😀.ts", "/work/src/",
	]);
	for (const part of ["/usr/bin/fd", "--color=never --hidden $git", "--glob", "--max-results", "--full-path", "--ignore-case", "/work/src/*.ts"]) assert.ok(mock.scripts[0].includes(part), part);
});

test("find decodes the final unterminated path", async (t) => {
	mockFd(t, { stdout: "/work/中文.ts\n/work/😀.ts" });
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 20 }), ["/work/中文.ts", "/work/😀.ts"]);
});

test("find stops at the match limit, including when more paths arrive in the same chunk", async (t) => {
	const bytes = Buffer.from("/work/中文.ts\n/work/second.ts\n");
	const split = Buffer.byteLength("/work/") + 1;
	const mock = mockFd(t, { stdoutChunks: [bytes.subarray(0, split), bytes.subarray(split), Buffer.from("/work/third.ts\n")] });
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 1 }), ["/work/中文.ts"]);
	assert.deepEqual(mock.kills, ["SIGTERM"]);
	assert.equal(mock.emitted, 2);
});

test("find ignores buffered chunks emitted after the match limit is reached", async (t) => {
	mockFd(t, {
		stdoutChunks: ["/work/first.ts\n", "/work/second.ts", "\n"].map((s) => Buffer.from(s)),
		ignoreKill: true,
	});
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 1 }), ["/work/first.ts"]);
});

test("find propagates external cancellation even with a partial UTF-8 path buffered", async (t) => {
	const controller = new AbortController();
	const mock = mockFd(t, {
		stdoutChunks: [Buffer.from("/work/ok.ts\n"), Buffer.from("/work/中").subarray(0, 8), Buffer.from("ignored.ts\n")],
		afterChunk: (count) => { if (count === 2) controller.abort(); },
	});
	await assert.rejects(createFindOperations({ target, signal: controller.signal }).glob("*.ts", root, { limit: 20 }), /aborted/);
	assert.deepEqual(mock.kills, ["SIGTERM"]);
	assert.equal(mock.emitted, 2);
});

test("find reports fd's failure only without results, as Pi", async (t) => {
	mockFd(t, { stdout: "/work/中文.ts\n", code: 7 });
	assert.deepEqual(await createFindOperations({ target }).glob("*.ts", root, { limit: 20 }), ["/work/中文.ts"]);
	t.mock.restoreAll();
	mockFd(t, { stdoutChunks: [], code: 7 });
	await assert.rejects(createFindOperations({ target }).glob("*.ts", root, { limit: 20 }), /fd exited with code 7/);
});

test("find rejects pre-aborted signal without spawning", async (t) => {
	const spawn = mockSpawn(t, () => { throw new Error("should not spawn"); });
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(createFindOperations({ target, signal: controller.signal }).glob("*.ts", root, { limit: 20 }), { message: "Operation aborted" });
	assert.equal(spawn.mock.callCount(), 0);
});
