import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const realSetTimeout = setTimeout;
export const realDelay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

export const byteChunks = (text) => Array.from(Buffer.from(text), (byte) => Buffer.from([byte]));

export function fakeChild(onKill = () => true) {
	const child = new EventEmitter();
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.kill = onKill;
	return child;
}

export function mockBuiltin(t, mod, method, impl) {
	const mocked = t.mock.method(mod, method, impl);
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	return mocked;
}

export const mockSpawn = (t, impl) => mockBuiltin(t, childProcess, "spawn", impl);

export function mockRemoteTool(t, { tool, stdout = "", stdoutChunks, stderr = "", code = 0, afterChunk, ignoreKill = false } = {}) {
	const probeOut = `/usr/bin/${tool}\n/root/.pi/agent/bin\nLinux\nx86_64\n-\n`;
	const chunks = stdoutChunks ?? byteChunks(stdout);
	const kills = [];
	const scripts = [];
	let emitted = 0;
	const spawn = mockSpawn(t, (_file, args) => {
		const script = String(args.at(-1));
		const isProbe = script.includes("uname -s");
		const isReach = script === "sh -c 'true'";
		if (!isProbe && !isReach) scripts.push(script);
		let killed = false;
		const child = fakeChild((signal) => {
			kills.push(signal);
			if (!ignoreKill) {
				killed = true;
				queueMicrotask(() => child.emit("close", null));
			}
			return true;
		});
		queueMicrotask(() => {
			if (isProbe) return void (child.stdout.emit("data", Buffer.from(probeOut)), child.emit("close", 0));
			if (isReach) return void child.emit("close", 0);
			for (const chunk of chunks) {
				if (killed) return;
				child.stdout.emit("data", chunk);
				emitted++;
				afterChunk?.(emitted);
			}
			for (const chunk of byteChunks(stderr)) child.stderr.emit("data", chunk);
			if (!killed) child.emit("close", ignoreKill && kills.length ? null : code);
		});
		return child;
	});
	return { kills, spawn, scripts, get emitted() { return emitted; } };
}

export async function withEnv(vars, fn) {
	const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
	for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	try {
		return await fn();
	} finally {
		for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	}
}

export async function waitUntil(pred, { timeoutMs = 5000, intervalMs = 50 } = {}) {
	const steps = Math.ceil(timeoutMs / intervalMs);
	for (let i = 0; i < steps && !pred(); i++) await realDelay(intervalMs);
	return Boolean(pred());
}

export function initAgentDir(prefix, settings) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	process.env.PI_CODING_AGENT_DIR = dir;
	if (settings) writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
	return dir;
}

/** Installs a fake `ssh` on PATH that runs scripts locally unless `setDown(mode)` puts it in refuse/fail/slow/hang mode. */
export function installFakeSsh() {
	const bin = mkdtempSync(join(tmpdir(), "pi-exec-ssh-"));
	const down = join(bin, "down");
	const calls = join(bin, "calls");
	writeFileSync(join(bin, "ssh"), `#!/bin/sh
echo "$2" >> ${calls}
case "$(cat ${down} 2>/dev/null)" in
hang) exec sleep 3600 ;;
refuse) echo "ssh: connect to host $2: Connection refused" >&2; exit 255 ;;
fail) sleep 1; echo "ssh: connect to host $2 port 22: Operation timed out" >&2; exit 255 ;;
slow) sleep 3; echo "ssh: connect to host $2 port 22: Operation timed out" >&2; exit 255 ;;
esac
[ "$1" = "--" ] && shift
exec sh -c "$2"
`);
	chmodSync(join(bin, "ssh"), 0o755);
	process.env.PATH = `${bin}:${process.env.PATH}`;
	return {
		setDown: (mode) => (mode ? writeFileSync(down, mode) : rmSync(down, { force: true })),
		attempts: (host) => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter((line) => line === host).length : 0),
	};
}
