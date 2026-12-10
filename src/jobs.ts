import { randomUUID } from "node:crypto";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateTail, type TruncationResult } from "@earendil-works/pi-coding-agent";
import { type Detached, type Ended, launch, type LaunchOptions, removeLog, stop, watch } from "./detached.ts";
import { formatTarget, type Target } from "./target.ts";

export const MESSAGE_TYPE = "bash-result";
/** The first wait before watching a command again after its connection failed; it doubles up to `RECONNECT_MAX_MS`. */
const RECONNECT_MS = 2000;
const RECONNECT_MAX_MS = 60_000;
const LOST_AFTER_MS = 5 * 60_000;
const STOP_WAIT_MS = 2000;
const START_WAIT_MS = 15_000;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
	const done = () => {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
		resolve();
	};
	const timer = setTimeout(done, ms).unref();
	signal.addEventListener("abort", done, { once: true });
});

/**
 * The tail of a command's output and its totals, kept and truncated as Pi's bash tool keeps its
 * output (Pi's OutputAccumulator, which Pi does not export).
 */
export class Tail {
	private decoder = new TextDecoder();
	private text = "";
	private bytes = 0;
	private startsAtLine = true;
	private totalBytes = 0;
	private completedLines = 0;
	private openLine = false;
	lastLineBytes = 0;

	append(data: Buffer): void {
		this.add(this.decoder.decode(data, { stream: true }));
	}

	finish(): void {
		this.add(this.decoder.decode());
	}

	snapshot(): TruncationResult {
		const firstNewline = this.startsAtLine ? -1 : this.text.indexOf("\n");
		const candidate = firstNewline === -1 ? this.text : this.text.slice(firstNewline + 1);
		const tail = truncateTail(candidate || this.text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
		const totalLines = this.completedLines + (this.openLine ? 1 : 0);
		const truncated = totalLines > DEFAULT_MAX_LINES || this.totalBytes > DEFAULT_MAX_BYTES;
		const truncatedBy = truncated ? (tail.truncatedBy ?? (this.totalBytes > DEFAULT_MAX_BYTES ? "bytes" : "lines")) : null;
		return { ...tail, truncated, truncatedBy, totalLines, totalBytes: this.totalBytes, maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES };
	}

	private add(text: string): void {
		if (!text) return;
		const bytes = Buffer.byteLength(text);
		this.totalBytes += bytes;
		this.text += text;
		this.bytes += bytes;
		const rolling = DEFAULT_MAX_BYTES * 2;
		if (this.bytes > rolling * 2) {
			const buffer = Buffer.from(this.text);
			let start = buffer.length - rolling;
			while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
			this.startsAtLine = buffer[start - 1] === 0x0a;
			this.text = buffer.subarray(start).toString();
			this.bytes = Buffer.byteLength(this.text);
		}
		const lastNewline = text.lastIndexOf("\n");
		if (lastNewline === -1) {
			this.lastLineBytes = (this.openLine ? this.lastLineBytes : 0) + bytes;
			this.openLine = true;
			return;
		}
		const lines = text.split("\n");
		this.completedLines += lines.length - 1;
		const rest = lines[lines.length - 1]!;
		if (rest.length > 0) {
			this.lastLineBytes = Buffer.byteLength(rest);
			this.openLine = true;
		} else {
			const finishedBytes = Buffer.byteLength(lines[lines.length - 2]!);
			this.lastLineBytes = lines.length === 2 && this.openLine ? this.lastLineBytes + finishedBytes : finishedBytes;
			this.openLine = false;
		}
	}
}

/** Output text with Pi's bash truncation notice, as Pi's bash tool formats its output. */
export function formatOutput(tail: Tail, fullOutputPath: string, emptyText = "(no output)"): { text: string; truncation?: TruncationResult } {
	const truncation = tail.snapshot();
	let text = truncation.content || emptyText;
	if (!truncation.truncated) return { text };
	const startLine = truncation.totalLines - truncation.outputLines + 1;
	const endLine = truncation.totalLines;
	if (truncation.lastLinePartial) {
		text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${formatSize(tail.lastLineBytes)}). Full output: ${fullOutputPath}]`;
	} else if (truncation.truncatedBy === "lines") {
		text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${fullOutputPath}]`;
	} else {
		text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${fullOutputPath}]`;
	}
	return { text, truncation };
}

export const appendStatus = (text: string, status: string | undefined) => !status ? text : `${text ? `${text}\n\n` : ""}${status}`;

// Unknown: of a command that may still run, after a restart or a stop that did not reach its environment.
export type JobStatus = "running" | "succeeded" | "failed" | "cancelled" | "unknown";

export type StopReason = "aborted" | "timeout" | "environment" | "session";

export type BashResultDetails = {
	id: string;
	pgid: number;
	command: string;
	status: Exclude<JobStatus, "running">;
	seconds: number;
	truncation?: TruncationResult;
	fullOutputPath?: string;
};

/** A background command's start, or the report of its end when a session ended before it did. */
export type JobRecord = { id: string; pgid: number; log: string } & ({ event: "started"; command: string; environment?: string } | { event: "ended" });

export function titleOf(command: string): string {
	const [first = "", ...rest] = command.split("\n");
	return rest.length > 0 ? `${first} …` : first;
}

export const ENDINGS: Record<Exclude<StopReason, "timeout" | "session">, string> = {
	aborted: "Cancelled by the user.",
	environment: "Cancelled by the system: the environment changed.",
};

/** The ending of a command whose stop did not reach its environment. */
export const stillRunning = ({ pgid, log }: Detached) => `The command may still be running (process group ${pgid}). Check before retrying. Full output: ${log}`;

export class Job {
	readonly id = randomUUID();
	detached?: Detached;
	readonly tail = new Tail();
	readonly startedAt = Date.now();
	endedAt?: number;
	status: JobStatus = "running";
	/** The last line of its result; none when it succeeded. */
	ending?: string;
	exitCode?: number | null;
	reason?: StopReason;
	background = false;
	/** Resolves when it started, or fails when it could not start. */
	started!: Promise<Detached>;
	/** Resolves when it ended or could not start. */
	ended!: Promise<void>;
	onData?: (data: Buffer) => void;
	/** The bytes of its log it has received. */
	offset = 0;
	readonly client = new AbortController();
	timer?: NodeJS.Timeout;
	/** Fails `started`. */
	cancelStart!: (error: Error) => void;
	/** Stopped while starting: no result reports its log. */
	cancelledAtStart = false;
	/** Its stop, until it settles; it ends once that did. */
	stopping?: Promise<void>;
	/** Its stop did not reach its environment: it may still run. */
	unconfirmed = false;

	constructor(readonly target: Target | undefined, readonly command: string, readonly timeout?: number) {}

	get title(): string {
		return titleOf(this.command);
	}

	/** Its wall time, rounded to tenths of a second. */
	get seconds(): number {
		return Math.round(((this.endedAt ?? Date.now()) - this.startedAt) / 100) / 10;
	}

	result(): { text: string; truncation?: TruncationResult } {
		const empty = this.reason && this.reason !== "session" ? "" : "(no output)";
		const output = formatOutput(this.tail, this.detached?.log ?? "", empty);
		return { ...output, text: appendStatus(output.text, this.ending) };
	}
}

export type StartedJob = Job & { detached: Detached };

export function isStarted(job: Job): job is StartedJob {
	return job.detached !== undefined;
}

const keyOf = (target: Target | undefined) => target ? formatTarget(target) : "local";

type JobChange = "status" | "output";
type JobListener = (change: JobChange, job: Job) => void;

export class Jobs {
	private running = new Set<Job>();
	private background: StartedJob[] = [];
	private listeners = new Set<JobListener>();
	private closing = false;

	constructor(private notify: (text: string, details: BashResultDetails) => void, private record: (record: JobRecord) => void) {}

	/** Starts a command; `timeout` in seconds stops it. */
	start(target: Target | undefined, options: Omit<LaunchOptions, "onStart" | "onData" | "signal">, timeout?: number): Job {
		const job = new Job(target, options.command, timeout);
		this.running.add(job);
		const onData = (data: Buffer) => {
			job.offset += data.length;
			job.tail.append(data);
			job.onData?.(data);
			if (job.background) this.changed("output", job);
		};
		let onStart!: (detached: Detached) => void;
		job.started = new Promise((resolve, reject) => {
			onStart = resolve;
			job.cancelStart = reject;
		});
		const failStart = (error: unknown) => {
			clearTimeout(job.timer);
			this.running.delete(job);
			job.cancelStart(error instanceof Error ? error : new Error(String(error)));
		};
		job.ended = launch(target, {
			...options,
			signal: job.client.signal,
			onData,
			onStart: (detached) => {
				const started = Object.assign(job, { detached });
				onStart(detached);
				if (job.reason) void this.kill(started);
			},
		})
			.catch((error: unknown) => isStarted(job) ? this.reattach(job, onData) : Promise.reject(error))
			.then(async (ended) => {
				if (!isStarted(job)) return failStart(new Error("Command ended before starting"));
				if (job.stopping) await job.stopping;
				this.finish(job, ended);
			}, failStart);
		if (timeout !== undefined) job.timer = setTimeout(() => void this.stop(job, "timeout"), timeout * 1000);
		return job;
	}

	async stop(job: Job, reason: StopReason): Promise<void> {
		if (job.status !== "running" || job.reason) return;
		job.reason = reason;
		if (isStarted(job)) return this.kill(job);
		// Still starting: its caller returns now, a start that arrives later is stopped, and the
		// client gives up after a while.
		job.cancelledAtStart = true;
		job.cancelStart(new Error(reason));
		setTimeout(() => job.client.abort(), START_WAIT_MS).unref();
	}

	/** Lets the session's background commands notify again after an earlier session ended. */
	open(): void {
		this.closing = false;
	}

	/** Stops the commands in environments other than `target`. */
	stopOutside(target: Target | undefined): void {
		for (const job of this.running) if (keyOf(job.target) !== keyOf(target)) void this.stop(job, "environment");
	}

	/** Stops every command; none notifies from now on. Watchers that do not see their command end give up. */
	async shutdown(): Promise<void> {
		this.closing = true;
		const jobs = [...this.running];
		await Promise.allSettled(jobs.map((job) => this.stop(job, "session")));
		const ended = Promise.allSettled(jobs.map((job) => job.ended));
		await Promise.race([ended, delay(STOP_WAIT_MS)]);
		for (const job of jobs) job.client.abort();
		await Promise.race([ended, delay(STOP_WAIT_MS)]);
		this.background = [];
	}

	/** Moves a running command to the background. */
	moveToBackground(job: StartedJob): void {
		job.onData = undefined;
		job.background = true;
		this.background.push(job);
		const { pgid, log } = job.detached;
		this.record({ event: "started", id: job.id, pgid, log, command: job.command, ...(job.target && { environment: formatTarget(job.target) }) });
		this.changed("status", job);
	}

	/** The background commands of the session, running ones first, then newest first. */
	list(): StartedJob[] {
		return [...this.background].sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);
	}

	/** Calls `listener` when a background command starts, has output, or ends. */
	onChange(listener: JobListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(change: JobChange, job: Job): void {
		for (const listener of this.listeners) listener(change, job);
	}

	private kill(job: StartedJob): Promise<void> {
		job.stopping = (async () => {
			if (!(await stop(job.target, [job.detached.pgid]))) job.unconfirmed = true;
			// A watcher whose connection hangs gives up.
			setTimeout(() => job.client.abort(), STOP_WAIT_MS).unref();
		})();
		return job.stopping;
	}

	/** Watches a command again after its connection failed, until it ends or its environment stays unreachable for `LOST_AFTER_MS`. */
	private async reattach(job: StartedJob, onData: (data: Buffer) => void): Promise<Ended> {
		let wait = RECONNECT_MS;
		let lostAt = Date.now();
		for (;;) {
			if (job.reason || job.client.signal.aborted) return { exitCode: null };
			lostAt = Math.min(lostAt, Date.now());
			const deadline = lostAt + LOST_AFTER_MS;
			if (Date.now() >= deadline) return { exitCode: null, lost: true };
			await pause(Math.min(wait, deadline - Date.now()), job.client.signal);
			wait = Math.min(wait * 2, RECONNECT_MAX_MS);
			if (job.reason || job.client.signal.aborted || Date.now() >= deadline) continue;
			const attempt = new AbortController();
			const timer = setTimeout(() => attempt.abort(), deadline - Date.now()).unref();
			const onConnect = () => {
				clearTimeout(timer);
				wait = RECONNECT_MS;
				lostAt = Infinity;
			};
			try {
				return await watch(job.target, job.detached, job.offset, { signal: AbortSignal.any([job.client.signal, attempt.signal]), onData, onConnect });
			} catch {
			} finally {
				clearTimeout(timer);
			}
		}
	}

	private finish(job: StartedJob, { exitCode, lost }: Ended): void {
		clearTimeout(job.timer);
		this.running.delete(job);
		job.tail.finish();
		job.endedAt = Date.now();
		job.exitCode = exitCode;
		if (job.cancelledAtStart && !job.unconfirmed) void removeLog(job.target, job.detached.log);
		if (job.unconfirmed && job.reason !== "session") {
			job.status = "unknown";
			job.ending = stillRunning(job.detached);
		} else if (job.reason === "timeout") {
			job.status = "failed";
			job.ending = `Command timed out after ${job.timeout} seconds`;
		} else if (job.reason === "session") {
			job.status = "cancelled";
		} else if (job.reason) {
			job.status = "cancelled";
			job.ending = ENDINGS[job.reason];
		} else if (lost) {
			job.status = "failed";
			job.ending = "Command lost because the environment became unreachable";
		} else if (exitCode === null) {
			job.status = "failed";
			job.ending = "Command terminated without an exit code";
		} else {
			job.status = exitCode === 0 ? "succeeded" : "failed";
			if (exitCode !== 0) job.ending = `Command exited with code ${exitCode}`;
		}
		if (!job.background) return;
		this.changed("status", job);
		if (this.closing || job.reason === "session") return;
		const { text, truncation } = job.result();
		const details: BashResultDetails = {
			id: job.id,
			pgid: job.detached.pgid,
			command: job.command,
			status: job.status,
			seconds: job.seconds,
			...(truncation && { truncation, fullOutputPath: job.detached.log }),
		};
		this.notify(
			`<${MESSAGE_TYPE} pgid="${details.pgid}" status="${details.status}">\nCommand: ${job.title}\nWall time ${details.seconds.toFixed(1)} seconds\nOutput:\n\n${text}\n</${MESSAGE_TYPE}>`,
			details,
		);
	}
}
