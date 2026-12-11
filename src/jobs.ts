import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { type AgentToolResult, type BashOperations, createBashToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type ExtensionToolContext, formatSize, truncateTail, type TruncationResult } from "@earendil-works/pi-coding-agent";
import { type Detached, type Ended, launch, type LaunchOptions, removeLog, stop, watch } from "./detached.ts";
import { formatTarget, type Target } from "./target.ts";

export const MESSAGE_TYPE = "bash-result";
const RECONNECT_MS = 2000, RECONNECT_MAX_MS = 60_000, LOST_AFTER_MS = 5 * 60_000, STOP_WAIT_MS = 2000, START_WAIT_MS = 15_000;
const MOVED = "pi-exec:moved", ENVIRONMENT_CHANGED = "pi-exec:environment-changed", TAIL_WINDOW = DEFAULT_MAX_BYTES * 2;

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
	const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
	const timer = setTimeout(done, ms).unref();
	signal?.addEventListener("abort", done, { once: true });
});

export class Tail {
	private decoder = new TextDecoder();
	private text = ""; private bytes = 0; private startsAtLine = true;
	private totalBytes = 0; private completedLines = 0; private openLine = false; private openHasContent = false;
	private cached?: TruncationResult;
	lastLineBytes = 0; lastNonBlankLineBytes = 0;

	append(data: Buffer): void { this.add(this.decoder.decode(data, { stream: true })); }
	finish(): void { this.add(this.decoder.decode()); }

	snapshot(): TruncationResult {
		if (this.cached) return this.cached;
		const nl = this.startsAtLine ? -1 : this.text.indexOf("\n");
		const after = nl === -1 ? this.text : this.text.slice(nl + 1);
		const tail = truncateTail(after.trim() ? after : this.text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
		const totalLines = this.completedLines + (this.openLine ? 1 : 0);
		const truncated = totalLines > DEFAULT_MAX_LINES || this.totalBytes > DEFAULT_MAX_BYTES;
		return (this.cached = { ...tail, truncated, truncatedBy: truncated ? (tail.truncatedBy ?? (this.totalBytes > DEFAULT_MAX_BYTES ? "bytes" : "lines")) : null, totalLines, totalBytes: this.totalBytes, maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	}

	private add(text: string): void {
		if (!text) return;
		this.cached = undefined;
		const bytes = Buffer.byteLength(text);
		this.totalBytes += bytes; this.text += text; this.bytes += bytes;
		if (this.bytes > TAIL_WINDOW * 2) {
			const buf = Buffer.from(this.text);
			let start = buf.length - TAIL_WINDOW;
			while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
			this.startsAtLine = buf[start - 1] === 0x0a;
			this.text = buf.subarray(start).toString();
			this.bytes = Buffer.byteLength(this.text);
		}
		const pos = text.indexOf("\n");
		if (pos === -1) {
			const openBytes = (this.openLine ? this.lastLineBytes : 0) + bytes;
			this.openHasContent = (this.openLine && this.openHasContent) || /\S/.test(text);
			this.openLine = true; this.lastLineBytes = openBytes;
			if (this.openHasContent) this.lastNonBlankLineBytes = openBytes;
			return;
		}
		const prevBytes = this.openLine ? this.lastLineBytes : 0, prevHasContent = this.openLine && this.openHasContent;
		let nlCount = 1, lastNl = pos, next: number;
		while ((next = text.indexOf("\n", lastNl + 1)) !== -1) { lastNl = next; nlCount++; }
		this.completedLines += nlCount;
		const rest = text.slice(lastNl + 1);
		let foundNonBlank = false;
		if (rest) {
			this.lastLineBytes = Buffer.byteLength(rest); this.openLine = true; this.openHasContent = /\S/.test(rest);
			if (this.openHasContent) { this.lastNonBlankLineBytes = this.lastLineBytes; foundNonBlank = true; }
		} else { this.openLine = false; this.openHasContent = false; }
		if (!rest || !foundNonBlank) {
			for (let end = lastNl; ;) {
				const start = end > 0 ? text.lastIndexOf("\n", end - 1) : -1, seg = text.slice(start + 1, end);
				const lineBytes = (start === -1 ? prevBytes : 0) + Buffer.byteLength(seg);
				if (!rest && end === lastNl) this.lastLineBytes = lineBytes;
				if (!foundNonBlank && ((start === -1 && prevHasContent) || /\S/.test(seg))) { this.lastNonBlankLineBytes = lineBytes; foundNonBlank = true; }
				if (foundNonBlank || start === -1) break;
				end = start;
			}
		}
	}
}

function formatOutput(tail: Tail, fullOutputPath: string, emptyText = "(no output)"): { text: string; truncation?: TruncationResult } {
	const t = tail.snapshot(), text = t.content || emptyText;
	if (!t.truncated) return { text };
	const start = t.totalLines - t.outputLines + 1;
	const nl = t.lastLinePartial ? t.content.indexOf("\n") : -1;
	const partialBytes = nl === -1 ? t.outputBytes : Buffer.byteLength(t.content.slice(0, nl));
	const lineBytes = t.outputLines > 1 ? tail.lastNonBlankLineBytes : tail.lastLineBytes;
	const notice = t.lastLinePartial ? `Showing last ${formatSize(partialBytes)} of line ${start} (line is ${formatSize(lineBytes)})`
		: t.truncatedBy === "lines" ? `Showing lines ${start}-${t.totalLines} of ${t.totalLines}`
		: `Showing lines ${start}-${t.totalLines} of ${t.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
	return { text: `${text}\n\n[${notice}. Full output: ${fullOutputPath}]`, truncation: t };
}

const appendStatus = (text: string, status?: string) => (!status ? text : `${text ? `${text}\n\n` : ""}${status}`);
const stillRunning = ({ pgid, log }: Detached) => `The command may still be running (process group ${pgid}). Check before retrying. Full output: ${log}`;
const ENDINGS = { aborted: "Cancelled by the user.", environment: "Cancelled by the system: the environment changed." };

export type JobStatus = "running" | "succeeded" | "failed" | "cancelled" | "unknown";
export type StopReason = "aborted" | "timeout" | "environment" | "session";
export type BashResultDetails = { id: string; pgid: number; command: string; status: Exclude<JobStatus, "running">; seconds: number; truncation?: TruncationResult; fullOutputPath?: string };
export type JobRecord = { id: string; pgid: number; log: string } & ({ event: "started"; command: string; environment?: string } | { event: "ended" });
export type Job = {
	readonly id: string; readonly tail: Tail; readonly startedAt: number; readonly client: AbortController; readonly target: Target | undefined; readonly command: string; readonly timeout?: number;
	detached?: Detached; endedAt?: number; status: JobStatus; ending?: string; exitCode?: number | null; reason?: StopReason; background: boolean;
	started: Promise<Detached>; ended: Promise<void>; onData?: (d: Buffer) => void; offset: number; timer?: NodeJS.Timeout; cancelStart: (e: Error) => void;
	cancelledAtStart: boolean; stopping?: Promise<void>; unconfirmed: boolean;
};
export type StartedJob = Job & { detached: Detached };

export const titleOf = (cmd: string) => { const nl = cmd.indexOf("\n"); return nl === -1 ? cmd : `${cmd.slice(0, nl)} …`; };
export const jobResult = (job: Job) => { const out = formatOutput(job.tail, job.detached?.log ?? "", job.reason && job.reason !== "session" ? "" : "(no output)"); return { ...out, text: appendStatus(out.text, job.ending) }; };

const isStarted = (job: Job): job is StartedJob => job.detached !== undefined;
const keyOf = (t?: Target) => (t ? formatTarget(t) : "local");
type JobListener = (change: "status" | "output", job: Job) => void;

export class Jobs {
	private running = new Set<Job>(); private background: StartedJob[] = []; private listeners = new Set<JobListener>(); private closing = false;
	private notify: (text: string, details: BashResultDetails) => void; private record: (record: JobRecord) => void;

	constructor(notify: (text: string, details: BashResultDetails) => void, record: (record: JobRecord) => void) { this.notify = notify; this.record = record; }

	start(target: Target | undefined, options: Omit<LaunchOptions, "onStart" | "onData" | "signal">, timeout?: number): Job {
		let onStart!: (d: Detached) => void, cancelStart!: (e: Error) => void;
		const started = new Promise<Detached>((res, rej) => { onStart = res; cancelStart = rej; });
		const job: Job = { id: randomUUID(), tail: new Tail(), startedAt: Date.now(), client: new AbortController(), target, command: options.command, timeout, status: "running", background: false, started, ended: Promise.resolve(), offset: 0, cancelStart, cancelledAtStart: false, unconfirmed: false };
		this.running.add(job);
		const onData = (d: Buffer) => { job.offset += d.length; job.tail.append(d); job.onData?.(d); if (job.background) this.changed("output", job); };
		const failStart = (e: unknown) => { clearTimeout(job.timer); this.running.delete(job); job.cancelStart(e instanceof Error ? e : new Error(String(e))); };
		job.ended = launch(target, { ...options, signal: job.client.signal, onData, onStart: (detached) => { const s = Object.assign(job, { detached }); if (job.reason) void this.kill(s); onStart(detached); } })
			.catch((e: unknown) => (isStarted(job) ? this.reattach(job, onData) : Promise.reject(e)))
			.then(async (ended) => { if (!isStarted(job)) return failStart(new Error("Command ended before starting")); if (job.stopping) await job.stopping; this.finish(job, ended); }, failStart);
		if (timeout !== undefined) job.timer = setTimeout(() => void this.stop(job, "timeout"), timeout * 1000);
		return job;
	}

	async stop(job: Job, reason: StopReason): Promise<void> {
		if (job.status !== "running" || job.reason) return;
		job.reason = reason;
		if (isStarted(job)) return this.kill(job);
		job.cancelledAtStart = true; job.cancelStart(new Error(reason));
		setTimeout(() => job.client.abort(), START_WAIT_MS).unref();
	}

	open() { this.closing = false; }
	stopOutside(target?: Target) { for (const j of this.running) if (keyOf(j.target) !== keyOf(target)) void this.stop(j, "environment"); }

	async shutdown(): Promise<void> {
		this.closing = true;
		const jobs = [...this.running];
		await Promise.allSettled(jobs.map((j) => this.stop(j, "session")));
		const ended = Promise.allSettled(jobs.map((j) => j.ended));
		await Promise.race([ended, pause(STOP_WAIT_MS)]);
		for (const j of jobs) j.client.abort();
		await Promise.race([ended, pause(STOP_WAIT_MS)]);
		this.background = [];
	}

	async moveToBackground(job: StartedJob): Promise<void> {
		const { pgid, log } = job.detached;
		try {
			this.record({ event: "started", id: job.id, pgid, log, command: job.command, ...(job.target && { environment: formatTarget(job.target) }) });
		} catch (err) {
			job.onData = undefined;
			await this.stop(job, "aborted").catch(() => { job.unconfirmed = true; });
			await job.ended.catch(() => { job.unconfirmed = true; });
			throw err;
		}
		job.onData = undefined; job.background = true; this.background.push(job);
		this.changed("status", job);
	}

	runningBackgroundCount() { let n = 0; for (const j of this.background) if (j.status === "running") n++; return n; }
	list() { return [...this.background].sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt); }
	onChange(fn: JobListener) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
	private changed(change: "status" | "output", job: Job) { for (const fn of this.listeners) fn(change, job); }
	private kill(job: StartedJob) { return (job.stopping = (async () => { if (!(await stop(job.target, [job.detached.pgid]).catch(() => false))) job.unconfirmed = true; setTimeout(() => job.client.abort(), STOP_WAIT_MS).unref(); })()); }

	private async reattach(job: StartedJob, onData: (d: Buffer) => void): Promise<Ended> {
		let wait = RECONNECT_MS, lostAt = Date.now();
		for (;;) {
			if (job.reason || job.client.signal.aborted) return { exitCode: null };
			lostAt = Math.min(lostAt, Date.now());
			const deadline = lostAt + LOST_AFTER_MS;
			if (Date.now() >= deadline) return { exitCode: null, lost: true };
			await pause(Math.min(wait, deadline - Date.now()), job.client.signal);
			wait = Math.min(wait * 2, RECONNECT_MAX_MS);
			if (job.reason || job.client.signal.aborted || Date.now() >= deadline) continue;
			const attempt = new AbortController(), timer = setTimeout(() => attempt.abort(), deadline - Date.now()).unref();
			try {
				return await watch(job.target, job.detached, job.offset, { signal: AbortSignal.any([job.client.signal, attempt.signal]), onData, onConnect: () => { clearTimeout(timer); wait = RECONNECT_MS; lostAt = Infinity; } });
			} catch {} finally { clearTimeout(timer); }
		}
	}

	private finish(job: StartedJob, { exitCode, lost }: Ended) {
		clearTimeout(job.timer); this.running.delete(job); job.tail.finish(); job.endedAt = Date.now(); job.exitCode = exitCode;
		if (job.cancelledAtStart && !job.unconfirmed) void removeLog(job.target, job.detached.log);
		if (job.unconfirmed && job.reason !== "session") [job.status, job.ending] = ["unknown", stillRunning(job.detached)];
		else if (job.reason === "timeout") [job.status, job.ending] = ["failed", `Command timed out after ${job.timeout} seconds`];
		else if (job.reason === "session") job.status = "cancelled";
		else if (job.reason) [job.status, job.ending] = ["cancelled", ENDINGS[job.reason]];
		else if (lost) [job.status, job.ending] = ["failed", "Command lost because the environment became unreachable"];
		else if (exitCode === null) [job.status, job.ending] = ["failed", "Command terminated without an exit code"];
		else { job.status = exitCode === 0 ? "succeeded" : "failed"; if (exitCode !== 0) job.ending = `Command exited with code ${exitCode}`; }
		if (!job.background) return;
		this.changed("status", job);
		if (this.closing || job.reason === "session") return;
		const { text, truncation } = jobResult(job), seconds = Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 100) / 10;
		const details: BashResultDetails = { id: job.id, pgid: job.detached.pgid, command: job.command, status: job.status, seconds, ...(truncation && { truncation, fullOutputPath: job.detached.log }) };
		this.notify(`<${MESSAGE_TYPE} pgid="${details.pgid}" status="${details.status}">\nCommand: ${titleOf(job.command)}\nWall time ${seconds.toFixed(1)} seconds\nOutput:\n\n${text}\n</${MESSAGE_TYPE}>`, details);
	}
}

type BashOptions = { shell?: string[]; moveAfterMs?: number; onJob?: (job: Job) => void };
type ToolResult = AgentToolResult<any> & { structuredContent?: any; isError?: boolean };
const reasonErr = (j: Job, timeout?: number) => j.reason === "aborted" ? new Error("aborted") : j.reason === "timeout" ? new Error(`timeout:${timeout}`) : j.reason === "environment" ? new Error(ENVIRONMENT_CHANGED) : undefined;

const createBashOps = (jobs: Jobs, target: Target | undefined, opts: BashOptions = {}): BashOperations => ({
	exec: async (command, cwd, { onData, signal, timeout, env }) => {
		if (signal?.aborted) throw new Error("aborted");
		const exports = target ? Object.fromEntries(Object.entries(env ?? {}).filter((e): e is [string, string] => e[0].startsWith("PI_") && e[1] !== undefined)) : undefined;
		const job = jobs.start(target, { command, cwd, exports, env: target ? undefined : env, shell: opts.shell }, timeout);
		job.onData = onData; opts.onJob?.(job);
		const onAbort = () => { if (!job.background) void jobs.stop(job, "aborted"); };
		signal?.addEventListener("abort", onAbort, { once: true });
		let timer: NodeJS.Timeout | undefined;
		try {
			await job.started.catch((err: unknown) => { throw reasonErr(job, timeout) ?? (err instanceof Error && err.message === "nocwd" ? new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`) : err); });
			const shouldMove = opts.moveAfterMs === 0 || (await (opts.moveAfterMs !== undefined ? Promise.race([job.ended, new Promise<"moved">((res) => { timer = setTimeout(() => res("moved"), opts.moveAfterMs); })]) : job.ended)) === "moved";
			if (shouldMove && job.status === "running" && isStarted(job)) {
				if (job.reason) await job.ended;
				else { await jobs.moveToBackground(job); throw new Error(MOVED); }
			}
		} finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); job.onData = undefined; }
		const re = reasonErr(job, timeout);
		if (re) throw re;
		return { exitCode: job.exitCode ?? null };
	},
});

export function createUserBashOperations(jobs: Jobs, target: Target): BashOperations {
	let job: Job | undefined;
	const ops = createBashOps(jobs, target, { onJob: (j) => (job = j) });
	return {
		exec: async (command, cwd, options) => {
			let last: number | undefined;
			try { return await ops.exec(command, cwd, { ...options, onData: (d) => { if (d.length) last = d[d.length - 1]; options.onData(d); } }); }
			catch (err) {
				if (job?.unconfirmed && job.detached) options.onData(Buffer.from(`${last === undefined ? "" : last === 0x0a ? "\n" : "\n\n"}${stillRunning(job.detached)}\n`));
				throw err instanceof Error && err.message === ENVIRONMENT_CHANGED ? new Error("aborted") : err;
			} finally { if (job?.detached && !job.unconfirmed) void removeLog(target, job.detached.log); }
		},
	};
}

export async function executeBash(
	jobs: Jobs, target: Target | undefined, cwd: string, options: BashOptions & { started?: boolean; commandPrefix?: string },
	id: string, params: { command: string; timeout?: number }, signal: AbortSignal | undefined, onUpdate: ((r: any) => void) | undefined, ctx: ExtensionToolContext,
): Promise<ToolResult> {
	let job: Job | undefined, localPath: string | undefined;
	const tool = createBashToolDefinition(cwd, { commandPrefix: options.commandPrefix, operations: createBashOps(jobs, target, { ...options, onJob: (j) => (job = j) }) });
	const relocate = (t: string) => (localPath && job?.detached ? t.replaceAll(localPath, job.detached.log) : t);
	const discardLog = () => { if (job?.detached && !localPath) void removeLog(target, job.detached.log); };
	try {
		const res = await tool.execute(id, { command: params.command, timeout: params.timeout }, signal, (p: ToolResult) => {
			localPath = p.details?.fullOutputPath ?? localPath;
			if (localPath && job?.detached) p.details.fullOutputPath = job.detached.log;
			onUpdate?.(p);
		}, ctx) as ToolResult;
		localPath = res.details?.fullOutputPath ?? localPath; discardLog();
		if (localPath && job?.detached) {
			for (const b of res.content) if (b.type === "text" && b.text) b.text = relocate(b.text);
			res.details.fullOutputPath = job.detached.log;
			if (res.structuredContent?.full_output_path) res.structuredContent.full_output_path = job.detached.log;
		}
		return res;
	} catch (err) {
		if (!(err instanceof Error) || !job) throw err;
		const still = (job.unconfirmed || job.status === "running") && job.detached ? stillRunning(job.detached) : undefined;
		if (err.message === ENVIRONMENT_CHANGED) {
			const { text, truncation } = formatOutput(job.tail, job.detached?.log ?? "", "");
			if (!truncation && job.detached && !still) void removeLog(target, job.detached.log);
			throw new Error(appendStatus(appendStatus(text, ENDINGS.environment), still));
		}
		if (!job.detached) throw err;
		const { pgid, log } = job.detached;
		if (err.message === MOVED) return { content: [{ type: "text", text: `${options.started ? "Command started" : "Command moved to the background"} (process group ${pgid}). Full output: ${log}` }], details: { pgid, fullOutputPath: log } };
		if (still) throw new Error(appendStatus(relocate(err.message), still));
		if (!localPath) { const clean = removeLog(target, log); if (!target) await clean; }
		throw new Error(relocate(err.message));
	} finally { if (localPath) await rm(localPath, { force: true }); }
}
