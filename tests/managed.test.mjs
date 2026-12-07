import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
