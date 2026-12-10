import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { formatAddress, formatTarget, type Target } from "./target.ts";

const TERMINATION_GRACE_MS = 250;
/** How long one attempt to reach an environment may take, and how long its failure answers for it. */
const REACH_MS = 20_000;
const AGAIN_MS = 10_000;

export type RunOptions = {
	signal?: AbortSignal;
	timeoutMs?: number;
	input?: string | Buffer;
	/** Runs it without reaching the environment first, as a stop does, which should go wherever it can. */
	unreached?: boolean;
	/** Environment of a local script. */
	env?: NodeJS.ProcessEnv;
	onStdout?: (data: Buffer) => void;
	onStderr?: (data: Buffer) => void;
	onStdoutText?: (text: string) => void;
	onStderrText?: (text: string) => void;
};

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function command(target: Target | undefined, script: string, input: boolean): [string, string[]] {
	if (!target) return ["sh", ["-c", script]];
	if (target.backend === "ssh") return ["ssh", ["--", formatAddress(target), `sh -c ${shellQuote(script)}`]];
	const args = ["exec", ...(input ? ["-i"] : []), ...(target.user ? ["-u", target.user] : []), target.host, "sh", "-c", script];
	return ["docker", args];
}

type Reach = { up?: true; attempt?: Promise<void>; failure?: { error: Error; until: number } };
const reaches = new Map<string, Reach>();

const failed = (state: Reach, error: Error) => {
	state.up = undefined;
	state.failure = { error, until: Date.now() + AGAIN_MS };
};

/** An environment that could not be reached, and why: ssh's own words, or `timed out`. */
export class Unreachable extends Error {
	readonly reason: string;
	constructor(reason: string) {
		super(`Failed to reach execution environment: ${reason}`);
		this.reason = reason;
	}
}

const stateOf = (key: string) => {
	let state = reaches.get(key);
	if (!state) reaches.set(key, (state = {}));
	return state;
};

/**
 * Resolves once the environment answered: at once when it did since it last failed to, else after one attempt, which
 * all callers share and which takes at most `REACH_MS`. A failure answers for the environment for `AGAIN_MS` after it.
 */
export async function reach(target: Target, signal?: AbortSignal): Promise<void> {
	const key = formatTarget(target);
	const state = stateOf(key);
	if (state.failure && Date.now() < state.failure.until) throw state.failure.error;
	if (state.up) return;
	if (!state.attempt) {
		const attempt = (async () => {
			let stderr = "";
			try {
				const code = await spawnScript(target, "true", { timeoutMs: REACH_MS, onStderrText: (text) => void (stderr += text) });
				if (code !== 0) throw new Unreachable(stderr.trim() || `${target.backend} exited with code ${code}`);
				state.up = true;
				state.failure = undefined;
			} catch (error) {
				const timedOut = error instanceof Error && error.message === `Timed out after ${REACH_MS}ms`;
				failed(state, error instanceof Unreachable ? error : new Unreachable(timedOut ? "timed out" : error instanceof Error ? error.message : String(error)));
				throw state.failure!.error;
			} finally {
				state.attempt = undefined;
			}
		})();
		attempt.catch(() => {});
		state.attempt = attempt;
	}
	if (!signal) return state.attempt;
	if (signal.aborted) throw new Error("aborted");
	let onAbort = () => {};
	try {
		await Promise.race([state.attempt, new Promise<never>((_, reject) => {
			onAbort = () => reject(new Error("aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
		})]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

/**
 * Runs a shell script in the environment, or locally without a target, and resolves with its exit
 * code. Abort and timeout stop the local client only; callers stop processes in the environment
 * themselves. The environment is reached first (`reach`); ssh's own failure, exit status 255, is its failure, which
 * the call fails with.
 */
export async function run(target: Target | undefined, script: string, options: RunOptions = {}): Promise<number | null> {
	if (options.signal?.aborted) throw new Error("aborted");
	if (!target) return spawnScript(target, script, options);
	// In the same tick when it answered.
	const state = reaches.get(formatTarget(target));
	if (!options.unreached && (!state?.up || state.failure)) await reach(target, options.signal);
	let stderr = "";
	const code = await spawnScript(target, script, target.backend !== "ssh" ? options : {
		...options,
		onStderrText: (text) => {
			stderr += text;
			options.onStderrText?.(text);
		},
	});
	if (target.backend === "ssh" && code === 255) {
		const error = new Unreachable(stderr.trim() || "ssh exited with code 255");
		failed(stateOf(formatTarget(target)), error);
		throw error;
	}
	return code;
}

function spawnScript(target: Target | undefined, script: string, options: RunOptions): Promise<number | null> {
	if (options.signal?.aborted) return Promise.reject(new Error("aborted"));

	return new Promise((resolve, reject) => {
		const [file, args] = command(target, script, options.input !== undefined);
		const child = spawn(file, args, { stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: options.env });
		let settled = false;
		let stopError: Error | undefined;
		let timeoutTimer: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;

		const stdoutDecoder = options.onStdoutText ? new StringDecoder("utf8") : undefined;
		const stderrDecoder = options.onStderrText ? new StringDecoder("utf8") : undefined;
		const flush = () => {
			if (stdoutDecoder) {
				const tail = stdoutDecoder.end();
				if (tail) options.onStdoutText!(tail);
			}
			if (stderrDecoder) {
				const tail = stderrDecoder.end();
				if (tail) options.onStderrText!(tail);
			}
		};

		const settle = (error: Error | undefined, code?: number | null) => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else {
				try {
					flush();
				} catch (flushError) {
					reject(flushError);
					return;
				}
				resolve(code ?? null);
			}
		};
		const stop = (error: Error) => {
			if (settled || stopError) return;
			stopError = error;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => {
				child.kill("SIGKILL");
				settle(stopError);
			}, TERMINATION_GRACE_MS);
		};
		const onAbort = () => stop(new Error("aborted"));

		child.stdout!.on("data", (data: Buffer) => {
			options.onStdout?.(data);
			if (stdoutDecoder) {
				const text = stdoutDecoder.write(data);
				if (text) options.onStdoutText!(text);
			}
		});
		child.stderr!.on("data", (data: Buffer) => {
			options.onStderr?.(data);
			if (stderrDecoder) {
				const text = stderrDecoder.write(data);
				if (text) options.onStderrText!(text);
			}
		});
		child.on("error", (error) => settle(stopError ?? error));
		child.on("close", (code) => settle(stopError, code));
		options.signal?.addEventListener("abort", onAbort, { once: true });

		if (options.input !== undefined && child.stdin) {
			child.stdin.on("error", (error: NodeJS.ErrnoException) => {
				if (error.code !== "EPIPE") stop(error);
			});
			child.stdin.end(options.input);
		}
		if (options.timeoutMs) {
			timeoutTimer = setTimeout(() => stop(new Error(`Timed out after ${options.timeoutMs}ms`)), options.timeoutMs);
		}
	});
}

/** Runs a script and returns its stdout; a non-zero exit fails with its stderr. */
export async function exec(target: Target | undefined, script: string, options: Omit<RunOptions, "onStdout" | "onStderr"> = {}): Promise<Buffer> {
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	const code = await run(target, script, {
		...options,
		onStdout: (data) => stdout.push(data),
		onStderr: (data) => stderr.push(data),
	});
	if (code !== 0) throw new Error(Buffer.concat(stderr).toString().trim() || `${target?.backend ?? "sh"} exited with code ${code}`);
	return Buffer.concat(stdout);
}
