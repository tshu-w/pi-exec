import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { type AgentToolResult, type BashOperations, createBashToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type ExtensionToolContext, formatSize, truncateTail, type TruncationResult } from "@earendil-works/pi-coding-agent";
import { type Detached, type Ended, launch, type LaunchOptions, removeLog, stop, watch } from "./detached.ts";
import { formatTarget, type Target } from "./target.ts";

export const MESSAGE_TYPE = "bash-result";
const MAX_TIMER_MS = 2 ** 31 - 1, RECONNECT_MS = 2000, RECONNECT_MAX_MS = 60_000, LOST_AFTER_MS = 5 * 60_000, STOP_WAIT_MS = 2000, START_WAIT_MS = 15_000;
const MOVED = "pi-exec:moved", ENVIRONMENT_CHANGED = "pi-exec:environment-changed";

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
	const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
	const timer = setTimeout(done, ms).unref();
	signal?.addEventListener("abort", done, { once: true });
});

const HEAD_LINES = Math.floor(DEFAULT_MAX_LINES / 3), HEAD_BYTES = Math.floor(DEFAULT_MAX_BYTES / 3);
const TAIL_LINES = DEFAULT_MAX_LINES - HEAD_LINES, TAIL_BYTES = DEFAULT_MAX_BYTES - HEAD_BYTES;
type Line = { text: string; bytes: number };
const DROPPED: Line = { text: "", bytes: 0 };
type Formatted = { text: string; truncation?: TruncationResult };

const clipStart = (text: string, bytes: number) => {
	const buf = Buffer.from(text);
	let start = Math.max(0, buf.length - bytes);
	while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
	return buf.subarray(start).toString();
};
const joinLines = (lines: Line[], open: boolean) => `${lines.map((l) => l.text).join("\n")}${lines.length && !open ? "\n" : ""}`;

/** A command's output with `\r` progress overwrites collapsed, keeping its first lines and a rolling tail in bounded memory. */
export class Output {
	private decoder = new TextDecoder(); private cr = false;
	private head: Line[] = []; private headBytes = 0; private headBy?: "lines" | "bytes";
	private lines: Line[] = []; private first = 0; private linesBytes = 0;
	private open = ""; private openBytes = 0; private completed = 0; private completedBytes = 0;
	private cached?: TruncationResult;

	append(data: Buffer): void { this.add(this.decoder.decode(data, { stream: true })); }
	finish(): void { this.add(this.decoder.decode()); this.cr = false; }

	/** The last lines within Pi's limits, as Pi's `bash` shows them while a command runs. */
	snapshot(): TruncationResult { return (this.cached ??= this.tailView().t); }

	/** The first 1/3 and last 2/3 within Pi's limits, with Pi's truncation notice. */
	format(fullOutputPath: string, emptyText = "(no output)"): Formatted {
		const totalLines = this.completed + (this.open ? 1 : 0), totalBytes = this.completedBytes + this.openBytes;
		if (totalLines <= DEFAULT_MAX_LINES && totalBytes <= DEFAULT_MAX_BYTES) return { text: joinLines(this.retained(), !!this.open) || emptyText };
		const h = this.head.length;
		if (!h) return this.formatTail(fullOutputPath, emptyText);
		// Head, tail, and the newlines after them stay within Pi's byte limit, so a truncated output always omits something.
		const rest = this.rest(), budget = Math.min(TAIL_BYTES, DEFAULT_MAX_BYTES - this.headBytes - 2);
		let n = 0, bytes = 0, tailBy: "lines" | "bytes" = "lines", blank = true, partial: string | undefined;
		for (let i = rest.length - 1; i >= 0 && n < TAIL_LINES; i--) {
			const line = rest[i]!, next = bytes + (n ? 1 : 0) + line.bytes;
			if (next > budget) {
				// As Pi's truncateTail: a line too long for the tail keeps its end when only blank lines follow it.
				const room = budget - bytes - (n ? 1 : 0);
				if (!n || (blank && room > 0 && /\S/.test(line.text))) partial = clipStart(line.text, room);
				tailBy = "bytes"; break;
			}
			n++; bytes = next; blank &&= !/\S/.test(line.text);
		}
		const partialBytes = partial === undefined ? 0 : Buffer.byteLength(partial), partialLine = totalLines - n, long = rest[rest.length - 1 - n];
		const shown = n + (partial === undefined ? 0 : 1), tailStart = totalLines - shown + 1, omitted = tailStart - 1 - h;
		const keptBytes = this.headBytes + 1 + bytes + (partial === undefined ? 0 : partialBytes + (n ? 1 : 0));
		const omittedBytes = formatSize(totalBytes - keptBytes - (this.open ? 0 : 1));
		const lines = `${omitted} ${omitted === 1 ? "line" : "lines"}`;
		const marker = partial === undefined ? `${lines} (${omittedBytes})` : `${omitted ? `${lines} and ` : ""}the start of line ${partialLine} (${omittedBytes})`;
		const tail = rest.slice(rest.length - n).map((l) => l.text);
		if (partial !== undefined) tail.unshift(partial);
		const content = `${this.head.map((l) => l.text).join("\n")}\n\n[... ${marker} omitted ...]\n\n${tail.join("\n")}`;
		const truncatedBy = partial !== undefined || this.headBy === "bytes" || tailBy === "bytes" ? "bytes" : "lines";
		const truncation: TruncationResult = { content, truncated: true, truncatedBy, totalLines, totalBytes, outputLines: h + shown, outputBytes: keptBytes, lastLinePartial: partial !== undefined, firstLineExceedsLimit: false, maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES };
		const notice = partial !== undefined ? `Showing lines 1-${h} and the last ${formatSize(partialBytes)} of line ${partialLine} (line is ${formatSize(long!.bytes)})`
			: `Showing lines 1-${h} and ${tailStart}-${totalLines} of ${totalLines}${truncatedBy === "bytes" ? ` (${formatSize(DEFAULT_MAX_BYTES)} limit)` : ""}`;
		return { text: `${content}\n\n[${notice}. Full output: ${fullOutputPath}]`, truncation };
	}

	/** Pi's tail-only output, for when a first line too long for the head leaves it empty. */
	private formatTail(fullOutputPath: string, emptyText: string): Formatted {
		const { t, items } = this.tailView(), text = t.content || emptyText;
		if (!t.truncated) return { text };
		const start = t.totalLines - t.outputLines + 1;
		const nl = t.lastLinePartial ? t.content.indexOf("\n") : -1;
		const partialBytes = nl === -1 ? t.outputBytes : Buffer.byteLength(t.content.slice(0, nl));
		const notice = t.lastLinePartial ? `Showing last ${formatSize(partialBytes)} of line ${start} (line is ${formatSize(items[items.length - t.outputLines]!.bytes)})`
			: t.truncatedBy === "lines" ? `Showing lines ${start}-${t.totalLines} of ${t.totalLines}`
			: `Showing lines ${start}-${t.totalLines} of ${t.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit)`;
		return { text: `${text}\n\n[${notice}. Full output: ${fullOutputPath}]`, truncation: t };
	}

	private tailView(): { t: TruncationResult; items: Line[] } {
		const items = this.retained(), tail = truncateTail(joinLines(items, !!this.open), { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
		const totalLines = this.completed + (this.open ? 1 : 0), totalBytes = this.completedBytes + this.openBytes;
		const truncated = totalLines > DEFAULT_MAX_LINES || totalBytes > DEFAULT_MAX_BYTES;
		return { items, t: { ...tail, truncated, truncatedBy: truncated ? (tail.truncatedBy ?? (totalBytes > DEFAULT_MAX_BYTES ? "bytes" : "lines")) : null, totalLines, totalBytes, maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES } };
	}

	/** Kept lines after the head, with the open line. */
	private rest(): Line[] { const rest = this.lines.slice(this.first); if (this.open) rest.push({ text: this.open, bytes: this.openBytes }); return rest; }
	/** Every kept line, the head included while no line after it was dropped. */
	private retained(): Line[] { return this.first ? this.rest() : [...this.head, ...this.rest()]; }

	private add(text: string): void {
		if (this.cr) { text = `\r${text}`; this.cr = false; }
		if (!text) return;
		this.cached = undefined;
		let end = text.length;
		while (end > 0 && text.charCodeAt(end - 1) === 13) end--;
		if (end < text.length) { this.cr = true; text = text.slice(0, end); }
		let i = 0;
		for (const m of text.matchAll(/\r*\n|\r+/g)) {
			this.write(text.slice(i, m.index));
			if (m[0].endsWith("\n")) this.endLine();
			else { this.open = ""; this.openBytes = 0; }
			i = m.index + m[0].length;
		}
		this.write(text.slice(i));
	}

	private write(s: string): void {
		if (!s) return;
		this.open += s; this.openBytes += Buffer.byteLength(s);
		if (this.open.length > DEFAULT_MAX_BYTES * 2) this.open = clipStart(this.open, DEFAULT_MAX_BYTES + 4);
	}

	private endLine(): void {
		const line = { text: this.open, bytes: this.openBytes };
		this.open = ""; this.openBytes = 0; this.completed++; this.completedBytes += line.bytes + 1;
		if (!this.headBy) {
			const bytes = this.headBytes + (this.head.length ? 1 : 0) + line.bytes;
			if (this.head.length < HEAD_LINES && bytes <= HEAD_BYTES) { this.head.push(line); this.headBytes = bytes; return; }
			this.headBy = this.head.length < HEAD_LINES ? "bytes" : "lines";
		}
		this.lines.push(line); this.linesBytes += line.bytes + 1;
		while (this.lines.length - this.first > 1 && (this.lines.length - this.first > DEFAULT_MAX_LINES + 1 || this.linesBytes - this.lines[this.first]!.bytes - 1 > DEFAULT_MAX_BYTES)) { this.linesBytes -= this.lines[this.first]!.bytes + 1; this.lines[this.first++] = DROPPED; }
		if (this.first > 4096) { this.lines = this.lines.slice(this.first); this.first = 0; }
	}
}

const STATUS = /(?:^|\n\n)(Command (?:aborted|exited with code -?\d+|timed out after [^\n]*|terminated without an exit code))$/;
const appendStatus = (text: string, status?: string) => (!status ? text : `${text ? `${text}\n\n` : ""}${status}`);
const stillRunning = ({ pgid, log }: Detached) => `The command may still be running (process group ${pgid}). Check before retrying. Full output: ${log}`;
const ENDINGS = { aborted: "Cancelled by the user.", environment: "Cancelled by the system: the environment changed." };

export type JobStatus = "running" | "succeeded" | "failed" | "cancelled" | "unknown";
export type StopReason = "aborted" | "timeout" | "environment" | "session" | "withdrawn";
export type BashResultDetails = { id: string; pgid: number; command: string; status: Exclude<JobStatus, "running">; seconds: number; awaited?: boolean; truncation?: TruncationResult; fullOutputPath?: string };
export type JobRecord = { id: string; pgid: number; log: string } & ({ event: "started"; command: string; environment?: string } | { event: "ended" });
export type Job = {
	readonly id: string; readonly tail: Output; readonly startedAt: number; readonly client: AbortController; readonly target: Target | undefined; readonly command: string; readonly timeout?: number;
	detached?: Detached; endedAt?: number; status: JobStatus; ending?: string; exitCode?: number | null; reason?: StopReason; background: boolean;
	/** Moved to the background past its time limit, so the model awaits its result; not one started there on purpose. */
	awaited?: boolean;
	/** Its awaiting turn was stopped: it ends without a result, whatever else stops it. */
	withdrawn?: boolean;
	/** Its timeout is the default one, as the model gave none. */
	readonly defaultLimit?: boolean;
	started: Promise<Detached>; ended: Promise<void>; onData?: (d: Buffer) => void; offset: number; timer?: NodeJS.Timeout; cancelStart: (e: Error) => void;
	cancelledAtStart: boolean; stopping?: Promise<void>; unconfirmed: boolean;
};
export type StartedJob = Job & { detached: Detached };

export const titleOf = (cmd: string) => { const nl = cmd.indexOf("\n"); return nl === -1 ? cmd : `${cmd.slice(0, nl)} …`; };
export const jobResult = (job: Job) => { const out = job.tail.format(job.detached?.log ?? "", job.reason && job.reason !== "session" ? "" : "(no output)"); return { ...out, text: appendStatus(out.text, job.ending) }; };

const isStarted = (job: Job): job is StartedJob => job.detached !== undefined;
const keyOf = (t?: Target) => (t ? formatTarget(t) : "local");
type JobListener = (change: "status" | "output", job: Job) => void;

export class Jobs {
	private running = new Set<Job>(); private background: StartedJob[] = []; private listeners = new Set<JobListener>(); private closing = false;
	private notify: (text: string, details: BashResultDetails) => void; private record: (record: JobRecord) => void;

	constructor(notify: (text: string, details: BashResultDetails) => void, record: (record: JobRecord) => void) { this.notify = notify; this.record = record; }

	/** `timeout` in seconds; a `defaultLimit` one, given for a command without a timeout, keeps no process alive. */
	start(target: Target | undefined, options: Omit<LaunchOptions, "onStart" | "onData" | "signal">, timeout?: number, defaultLimit = false): Job {
		let onStart!: (d: Detached) => void, cancelStart!: (e: Error) => void;
		const started = new Promise<Detached>((res, rej) => { onStart = res; cancelStart = rej; });
		const job: Job = { id: randomUUID(), tail: new Output(), startedAt: Date.now(), client: new AbortController(), target, command: options.command, timeout, defaultLimit, status: "running", background: false, started, ended: Promise.resolve(), offset: 0, cancelStart, cancelledAtStart: false, unconfirmed: false };
		this.running.add(job);
		const onData = (d: Buffer) => { job.offset += d.length; job.tail.append(d); job.onData?.(d); if (job.background) this.changed("output", job); };
		const failStart = (e: unknown) => { clearTimeout(job.timer); this.running.delete(job); job.cancelStart(e instanceof Error ? e : new Error(String(e))); };
		job.ended = launch(target, { ...options, signal: job.client.signal, onData, onStart: (detached) => { const s = Object.assign(job, { detached }); if (job.reason) void this.kill(s); onStart(detached); } })
			.catch((e: unknown) => (isStarted(job) ? this.reattach(job, onData) : Promise.reject(e)))
			.then(async (ended) => { if (!isStarted(job)) return failStart(new Error("Command ended before starting")); if (job.stopping) await job.stopping; this.finish(job, ended); }, failStart);
		// Counted from the launch, connecting included. Node fires a longer timer at once, so one past its range waits for
		// the range's end. A process waiting on an explicit timeout stays alive for it, as before there was a default one.
		if (timeout !== undefined) {
			job.timer = setTimeout(() => void this.stop(job, "timeout"), Math.min(timeout * 1000, MAX_TIMER_MS));
			if (defaultLimit) job.timer.unref();
		}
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

	async moveToBackground(job: StartedJob, awaited = false): Promise<void> {
		const { pgid, log } = job.detached;
		try {
			this.record({ event: "started", id: job.id, pgid, log, command: job.command, ...(job.target && { environment: formatTarget(job.target) }) });
		} catch (err) {
			job.onData = undefined;
			await this.stop(job, "aborted").catch(() => { job.unconfirmed = true; });
			await job.ended.catch(() => { job.unconfirmed = true; });
			throw err;
		}
		job.onData = undefined; job.background = true; job.awaited = awaited; this.background.push(job);
		this.changed("status", job);
	}

	runningBackgroundCount() { let n = 0; for (const j of this.background) if (j.status === "running") n++; return n; }
	stopAwaited(ids: string[]) { for (const j of this.background) if (j.awaited && ids.includes(j.id) && j.status === "running") { j.withdrawn = true; void this.stop(j, "withdrawn"); } }
	runningAwaitedIds() { return this.background.filter((j) => j.status === "running" && j.awaited).map((j) => j.id); }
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
		else if (job.reason === "timeout") [job.status, job.ending] = ["failed", job.defaultLimit ? `Command timed out after the default ${job.timeout} seconds; set a longer timeout if it needs more time` : `Command timed out after ${job.timeout} seconds`];
		else if (job.reason === "session" || job.reason === "withdrawn") job.status = "cancelled";
		else if (job.reason) [job.status, job.ending] = ["cancelled", ENDINGS[job.reason]];
		else if (lost) [job.status, job.ending] = ["failed", "Command lost because the environment became unreachable"];
		else if (exitCode === null) [job.status, job.ending] = ["failed", "Command terminated without an exit code"];
		else { job.status = exitCode === 0 ? "succeeded" : "failed"; if (exitCode !== 0) job.ending = `Command exited with code ${exitCode}`; }
		if (!job.background) return;
		this.changed("status", job);
		// One that its awaiting turn was stopped for reports to no one, but is recorded as ended, also while closing.
		if (job.withdrawn) return this.record({ event: "ended", id: job.id, pgid: job.detached.pgid, log: job.detached.log });
		if (this.closing || job.reason === "session") return;
		const { text, truncation } = jobResult(job), seconds = Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 100) / 10;
		const details: BashResultDetails = { id: job.id, pgid: job.detached.pgid, command: job.command, status: job.status, seconds, ...(job.awaited && { awaited: true }), ...(truncation && { truncation, fullOutputPath: job.detached.log }) };
		this.notify(`<${MESSAGE_TYPE} pgid="${details.pgid}" status="${details.status}">\nCommand: ${titleOf(job.command)}\nWall time ${seconds.toFixed(1)} seconds\nOutput:\n\n${text}\n</${MESSAGE_TYPE}>`, details);
	}
}

type BashOptions = { shell?: string[]; moveAfterMs?: number; defaultLimit?: boolean; onJob?: (job: Job) => void };
type ToolResult = AgentToolResult<any> & { structuredContent?: any; isError?: boolean };
const reasonErr = (j: Job, timeout?: number) => j.reason === "aborted" ? new Error("aborted") : j.reason === "timeout" ? new Error(`timeout:${timeout}`) : j.reason === "environment" ? new Error(ENVIRONMENT_CHANGED) : undefined;

const createBashOps = (jobs: Jobs, target: Target | undefined, opts: BashOptions = {}): BashOperations => ({
	exec: async (command, cwd, { onData, signal, timeout, env }) => {
		if (signal?.aborted) throw new Error("aborted");
		const exports = target ? Object.fromEntries(Object.entries(env ?? {}).filter((e): e is [string, string] => e[0].startsWith("PI_") && e[1] !== undefined)) : undefined;
		const job = jobs.start(target, { command, cwd, exports, env: target ? undefined : env, shell: opts.shell }, timeout, opts.defaultLimit);
		job.onData = onData; opts.onJob?.(job);
		const onAbort = () => { if (!job.background) void jobs.stop(job, "aborted"); };
		signal?.addEventListener("abort", onAbort, { once: true });
		let timer: NodeJS.Timeout | undefined;
		try {
			await job.started.catch((err: unknown) => { throw reasonErr(job, timeout) ?? (err instanceof Error && err.message === "nocwd" ? new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`) : err); });
			const shouldMove = opts.moveAfterMs === 0 || (await (opts.moveAfterMs !== undefined ? Promise.race([job.ended, new Promise<"moved">((res) => { timer = setTimeout(() => res("moved"), opts.moveAfterMs); })]) : job.ended)) === "moved";
			if (shouldMove && job.status === "running" && isStarted(job)) {
				if (job.reason) await job.ended;
				else { await jobs.moveToBackground(job, opts.moveAfterMs !== 0); throw new Error(MOVED); }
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
	let job: Job | undefined, localPath: string | undefined, truncated = false;
	const tool = createBashToolDefinition(cwd, { commandPrefix: options.commandPrefix, operations: createBashOps(jobs, target, { ...options, onJob: (j) => (job = j) }) });
	const relocate = (t: string) => (localPath && job?.detached ? t.replaceAll(localPath, job.detached.log) : t);
	const withOutput = (log: string, status?: string) => {
		const out = job!.tail.format(log, status && /^Command (aborted|timed out)/.test(status) ? "" : "(no output)");
		truncated = !!out.truncation;
		return { text: appendStatus(out.text, status), truncation: out.truncation };
	};
	try {
		const res = await tool.execute(id, { command: params.command, timeout: params.timeout }, signal, (p: ToolResult) => {
			localPath = p.details?.fullOutputPath ?? localPath;
			if (localPath && job?.detached) p.details.fullOutputPath = job.detached.log;
			onUpdate?.(p);
		}, ctx) as ToolResult;
		localPath = res.details?.fullOutputPath ?? localPath;
		if (!job?.detached) return res;
		const { log } = job.detached, block = res.content.find((b) => b.type === "text"), status = res.isError ? block?.text.match(STATUS) : undefined;
		if (block && (!res.isError || status)) {
			const { text, truncation } = withOutput(log, status?.[1]);
			block.text = text;
			res.details = truncation ? { truncation, fullOutputPath: log } : undefined;
		} else for (const b of res.content) if (b.type === "text" && b.text) b.text = relocate(b.text);
		if (!localPath && !truncated) void removeLog(target, log);
		if (res.structuredContent?.full_output_path) res.structuredContent.full_output_path = log;
		return res;
	} catch (err) {
		if (!(err instanceof Error) || !job) throw err;
		const still = (job.unconfirmed || job.status === "running") && job.detached ? stillRunning(job.detached) : undefined;
		if (err.message === ENVIRONMENT_CHANGED) {
			const { text, truncation } = job.tail.format(job.detached?.log ?? "", "");
			if (!truncation && job.detached && !still) void removeLog(target, job.detached.log);
			throw new Error(appendStatus(appendStatus(text, ENDINGS.environment), still));
		}
		if (!job.detached) throw err;
		const { pgid, log } = job.detached;
		if (err.message === MOVED) return { content: [{ type: "text", text: `${options.started ? "Command started" : "Command moved to the background"} (process group ${pgid}). Full output: ${log}` }], details: { pgid, fullOutputPath: log } };
		const status = err.message.match(STATUS), message = status ? withOutput(log, status[1]).text : relocate(err.message);
		if (still) throw new Error(appendStatus(message, still));
		if (!localPath && !truncated) { const clean = removeLog(target, log); if (!target) await clean; }
		throw new Error(message);
	} finally { if (localPath) await rm(localPath, { force: true }); }
}
