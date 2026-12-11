import "./isolated.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureRemoteTool } from "../src/managed.ts";

const target = { backend: "ssh", host: "unused.invalid" };
const realSpawn = childProcess.spawn;

/** An environment that is this machine with its own HOME and a PATH of `tools` only, as `sh` and the commands the probe and the install use. */
function environment(t, { tools = [], env = {} } = {}) {
	const home = mkdtempSync(join(tmpdir(), "pi-exec-managed-home-"));
	const bin = mkdtempSync(join(tmpdir(), "pi-exec-managed-bin-"));
	for (const name of ["sh", "uname", "mkdir", "cat", "chmod", "mv", "rm", ...tools]) {
		const found = childProcess.execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
		symlinkSync(found, join(bin, name));
	}
	t.mock.method(childProcess, "spawn", (_file, args, options) => realSpawn("sh", ["-c", args.at(-1)], { ...options, env: { PATH: bin, HOME: home, ...env } }));
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	return home;
}

/** This machine's cache of the downloaded tools, with `rg` for its own system, so that nothing is downloaded. */
function cache(t) {
	const domo = mkdtempSync(join(tmpdir(), "pi-exec-managed-domo-"));
	const plat = process.platform === "darwin" ? "darwin" : "linux";
	const arch = process.arch === "arm64" ? "arm64" : "x64";
	mkdirSync(join(domo, "data", "tools", `${plat}-${arch}`), { recursive: true });
	writeFileSync(join(domo, "data", "tools", `${plat}-${arch}`, "rg"), "#!/bin/sh\necho managed rg\n");
	const saved = { PI_DOMO_HOME: process.env.PI_DOMO_HOME, PI_OFFLINE: process.env.PI_OFFLINE };
	process.env.PI_DOMO_HOME = domo;
	delete process.env.PI_OFFLINE;
	t.after(() => {
		for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : (process.env[name] = value);
	});
}

test("the environment's own rg is used as it is", async (t) => {
	environment(t, { tools: ["rg"] });
	assert.match(await ensureRemoteTool(target, "rg"), /\/rg$/);
});

test("without one, this machine's copy goes into Pi's agent directory there, whole, and is found there next time", async (t) => {
	cache(t);
	const home = environment(t);
	const installed = join(home, ".pi", "agent", "bin", "rg");
	assert.equal(await ensureRemoteTool(target, "rg"), installed);
	assert.equal(readFileSync(installed, "utf8"), "#!/bin/sh\necho managed rg\n");
	assert.equal(statSync(installed).mode & 0o777, 0o755);
	chmodSync(installed, 0o755);
	assert.equal(await ensureRemoteTool(target, "rg"), installed);
});

test("PI_CODING_AGENT_DIR there names the agent directory", async (t) => {
	cache(t);
	const home = environment(t, { env: { PI_CODING_AGENT_DIR: "~/agent" } });
	assert.equal(await ensureRemoteTool(target, "rg"), join(home, "agent", "bin", "rg"));
});

test("offline, none is put there, and Pi's error says so", async (t) => {
	cache(t);
	process.env.PI_OFFLINE = "1";
	const home = environment(t);
	await assert.rejects(ensureRemoteTool(target, "rg"), { message: "ripgrep (rg) is not available and could not be downloaded" });
	await assert.rejects(ensureRemoteTool(target, "fd"), { message: "fd is not available and could not be downloaded" });
	assert.equal(existsSync(join(home, ".pi")), false);
});

for (const [system, os] of [["FreeBSD\nx86_64", "-"], ["Linux\nriscv64", "GNU/Linux"], ["Linux\naarch64", "Android"]]) {
	test(`no download for ${system.replace("\n", " ")} (${os}), as Pi`, async (t) => {
		cache(t);
		t.mock.method(childProcess, "spawn", () => {
			const child = new EventEmitter();
			child.stdout = new EventEmitter();
			child.stderr = new EventEmitter();
			child.kill = () => true;
			queueMicrotask(() => {
				child.stdout.emit("data", Buffer.from(`\n/home/u/.pi/agent/bin\n${system}\n${os}\n`));
				child.emit("close", 0);
			});
			return child;
		});
		syncBuiltinESMExports();
		t.after(() => {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		});
		await assert.rejects(ensureRemoteTool(target, "rg"), { message: "ripgrep (rg) is not available and could not be downloaded" });
	});
}

test("a caller that aborts while the tool is downloaded stops waiting, and the download goes on for another", async (t) => {
	cache(t);
	const home = environment(t);
	const archive = mkdtempSync(join(tmpdir(), "pi-exec-managed-archive-"));
	mkdirSync(join(archive, "fd-v10.0.0"));
	writeFileSync(join(archive, "fd-v10.0.0", "fd"), "#!/bin/sh\necho managed fd\n");
	childProcess.execFileSync("tar", ["czf", join(archive, "fd.tar.gz"), "-C", archive, "fd-v10.0.0"]);
	let release;
	const released = new Promise((resolve) => (release = resolve));
	t.after(() => release());
	const probes = [];
	const spawn = childProcess.spawn;
	t.mock.method(childProcess, "spawn", (...args) => {
		const child = spawn(...args);
		probes.push(new Promise((resolve) => child.on("close", resolve)));
		return child;
	});
	syncBuiltinESMExports();
	t.mock.method(globalThis, "fetch", async (url) => {
		await released;
		return String(url).endsWith("/releases/latest")
			? new Response(null, { status: 302, headers: { location: "https://github.com/sharkdp/fd/releases/tag/v10.0.0" } })
			: new Response(readFileSync(join(archive, "fd.tar.gz")));
	});
	const controller = new AbortController();
	const aborted = ensureRemoteTool(target, "fd", controller.signal);
	const other = ensureRemoteTool(target, "fd");
	// Both have probed the environment and wait on the one download.
	assert.equal(probes.length, 2);
	await Promise.all(probes);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(globalThis.fetch.mock.callCount(), 1);
	controller.abort();
	await assert.rejects(aborted, { message: "Operation cancelled." });
	release();
	assert.equal(await other, join(home, ".pi", "agent", "bin", "fd"));
	assert.equal(readFileSync(join(home, ".pi", "agent", "bin", "fd"), "utf8"), "#!/bin/sh\necho managed fd\n");
	// One download for both: the release (except for fd, pinned on darwin/x64) and the archive.
	assert.equal(globalThis.fetch.mock.callCount(), process.platform === "darwin" && process.arch === "x64" ? 1 : 2);
});

test("aborting after download resolves but before await resumes skips readFileSync and throws Operation cancelled.", async (t) => {
	cache(t);
	environment(t);
	const controller = new AbortController();
	const realRead = fs.readFileSync;
	let readCount = 0;
	t.mock.method(fs, "readFileSync", (...args) => {
		readCount++;
		return realRead(...args);
	});
	let probed = false;
	const envSpawn = childProcess.spawn;
	t.mock.method(childProcess, "spawn", (...args) => {
		const child = envSpawn(...args);
		if (String(args[1]?.at(-1)).includes("uname -s")) child.on("close", () => { probed = true; });
		return child;
	});
	syncBuiltinESMExports();
	const origRemove = controller.signal.removeEventListener.bind(controller.signal);
	controller.signal.removeEventListener = (...args) => {
		origRemove(...args);
		if (probed) controller.abort();
	};
	await assert.rejects(ensureRemoteTool(target, "rg", controller.signal), { message: "Operation cancelled." });
	assert.equal(readCount, 0);
});

test("aborting right after remote probe finishes throws Operation cancelled. without fetching", async (t) => {
	cache(t);
	t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
	const controller = new AbortController();
	const probeOut = process.platform === "darwin" ? "\n/home/u/.pi/agent/bin\nLinux\nx86_64\n-\n" : "\n/home/u/.pi/agent/bin\nDarwin\narm64\n-\n";
	let probeDone = false;
	t.mock.method(childProcess, "spawn", () => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => true;
		queueMicrotask(() => {
			child.stdout.emit("data", Buffer.from(probeOut));
			probeDone = true;
			child.emit("close", 0);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const origRemove = controller.signal.removeEventListener.bind(controller.signal);
	controller.signal.removeEventListener = (...args) => {
		origRemove(...args);
		if (probeDone) controller.abort();
	};
	await assert.rejects(ensureRemoteTool(target, "fd", controller.signal), { message: "Operation cancelled." });
	assert.equal(controller.signal.aborted, true);
	assert.equal(globalThis.fetch.mock.callCount(), 0);
});
