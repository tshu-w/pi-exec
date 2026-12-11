import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { formatAddress, formatTarget, type Target } from "./target.ts";

const GRACE_MS = 250, REACH_MS = 20_000, AGAIN_MS = 10_000;
export type RunOptions = {
	signal?: AbortSignal; timeoutMs?: number; input?: string | Buffer; unreached?: boolean; env?: NodeJS.ProcessEnv;
	onStdout?: (d: Buffer) => void; onStderr?: (d: Buffer) => void; onStdoutText?: (t: string) => void; onStderrText?: (t: string) => void;
};
export const shellQuote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

export class Unreachable extends Error {
	readonly reason: string;
	constructor(reason: string) { super(`Failed to reach execution environment: ${reason}`); this.reason = reason; }
}

export async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal, message = "aborted"): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) throw new Error(message);
	let onAbort!: () => void;
	try { return await Promise.race([promise, new Promise<never>((_, rej) => { onAbort = () => rej(new Error(message)); signal.addEventListener("abort", onAbort, { once: true }); })]); }
	finally { signal.removeEventListener("abort", onAbort); }
}

export function createLineSplitter(onLine: (line: string) => void, isStopped: () => boolean) {
	const fragments: string[] = [];
	return {
		push(text: string) {
			if (isStopped()) return;
			let start = 0, nl = text.indexOf("\n");
			if (nl === -1) { if (text) fragments.push(text); return; }
			if (fragments.length) {
				const line = fragments.length === 1 ? fragments[0]! + text.slice(0, nl) : (fragments.push(text.slice(0, nl)), fragments.join(""));
				fragments.length = 0; onLine(line); start = nl + 1;
			}
			while (!isStopped() && (nl = text.indexOf("\n", start)) !== -1) { onLine(text.slice(start, nl)); start = nl + 1; }
			if (!isStopped() && start < text.length) fragments.push(text.slice(start));
		},
		flush() { if (fragments.length && !isStopped()) onLine(fragments.length === 1 ? fragments[0]! : fragments.join("")); },
	};
}

type Reach = { up?: true; attempt?: Promise<void>; failure?: { error: Error; until: number } };
const reaches = new Map<string, Reach>();
const stateOf = (key: string) => reaches.get(key) ?? (reaches.set(key, {}), reaches.get(key)!);
const markFailed = (s: Reach, error: Error) => { s.up = undefined; s.failure = { error, until: Date.now() + AGAIN_MS }; };

export async function reach(target: Target, signal?: AbortSignal): Promise<void> {
	const state = stateOf(formatTarget(target));
	if (state.failure && Date.now() < state.failure.until) throw state.failure.error;
	if (state.up) return;
	if (!state.attempt) {
		state.attempt = (async () => {
			let stderr = "";
			try {
				const code = await spawnScript(target, "true", { timeoutMs: REACH_MS, onStderrText: (t) => void (stderr += t) });
				if (code !== 0) throw new Unreachable(stderr.trim() || `${target.backend} exited with code ${code}`);
				state.up = true; state.failure = undefined;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const error = err instanceof Unreachable ? err : new Unreachable(msg === `Timed out after ${REACH_MS}ms` ? "timed out" : msg);
				markFailed(state, error); throw error;
			} finally { state.attempt = undefined; }
		})();
		state.attempt.catch(() => {});
	}
	await raceAbort(state.attempt, signal);
}

export async function run(target: Target | undefined, script: string, options: RunOptions = {}): Promise<number | null> {
	if (options.signal?.aborted) throw new Error("aborted");
	if (!target) return spawnScript(target, script, options);
	const key = formatTarget(target), state = reaches.get(key);
	if (!options.unreached && (!state?.up || state.failure)) await reach(target, options.signal);
	const sshErr: Buffer[] | undefined = target.backend === "ssh" ? [] : undefined;
	const code = await spawnScript(target, script, !sshErr ? options : { ...options, onStderr: (d) => { sshErr.push(d); options.onStderr?.(d); } });
	if (sshErr && code === 255) { const error = new Unreachable(Buffer.concat(sshErr).toString().trim() || "ssh exited with code 255"); markFailed(stateOf(key), error); throw error; }
	return code;
}

const wire = (stream: Readable, onBuf?: (d: Buffer) => void, onText?: (t: string) => void) => {
	const dec = onText ? new StringDecoder("utf8") : undefined;
	stream.on("data", (d: Buffer) => { onBuf?.(d); const t = dec?.write(d); if (t) onText!(t); });
	return () => { const t = dec?.end(); if (t) onText!(t); };
};

function spawnScript(target: Target | undefined, script: string, options: RunOptions): Promise<number | null> {
	if (options.signal?.aborted) return Promise.reject(new Error("aborted"));
	return new Promise((resolve, reject) => {
		const [file, args]: [string, string[]] = !target ? ["sh", ["-c", script]]
			: target.backend === "ssh" ? ["ssh", ["--", formatAddress(target), `sh -c ${shellQuote(script)}`]]
			: ["docker", ["exec", ...(options.input !== undefined ? ["-i"] : []), ...(target.user ? ["-u", target.user] : []), target.host, "sh", "-c", script]];
		const child = spawn(file, args, { stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: options.env });
		let settled = false, stopError: Error | undefined, timeoutTimer: NodeJS.Timeout | undefined, killTimer: NodeJS.Timeout | undefined;
		const flushOut = wire(child.stdout!, options.onStdout, options.onStdoutText), flushErr = wire(child.stderr!, options.onStderr, options.onStderrText);
		const settle = (err?: Error, code?: number | null) => {
			if (settled) return;
			settled = true; clearTimeout(timeoutTimer); clearTimeout(killTimer); options.signal?.removeEventListener("abort", onAbort);
			if (err) return reject(err);
			try { flushOut(); flushErr(); } catch (e) { return reject(e); }
			resolve(code ?? null);
		};
		const stop = (err: Error) => { if (settled || stopError) return; stopError = err; child.kill("SIGTERM"); killTimer = setTimeout(() => { child.kill("SIGKILL"); settle(stopError); }, GRACE_MS); };
		const onAbort = () => stop(new Error("aborted"));
		child.on("error", (e) => settle(stopError ?? e)); child.on("close", (code) => settle(stopError, code));
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.input !== undefined && child.stdin) { child.stdin.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") stop(e); }); child.stdin.end(options.input); }
		if (options.timeoutMs) timeoutTimer = setTimeout(() => stop(new Error(`Timed out after ${options.timeoutMs}ms`)), options.timeoutMs);
	});
}

export async function exec(target: Target | undefined, script: string, options: Omit<RunOptions, "onStdout" | "onStderr"> = {}): Promise<Buffer> {
	const out: Buffer[] = [], err: Buffer[] = [];
	const code = await run(target, script, { ...options, onStdout: (d) => out.push(d), onStderr: (d) => err.push(d) });
	if (code !== 0) throw new Error(Buffer.concat(err).toString().trim() || `${target?.backend ?? "sh"} exited with code ${code}`);
	return Buffer.concat(out);
}
