import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, fstatSync, mkdtempSync, openSync, read, realpathSync, statSync, watch as fsWatch } from "node:fs";
import { rmdir, unlink } from "node:fs/promises";
import { constants } from "node:os";
import { isAbsolute, join } from "node:path";
import { run, shellQuote } from "./exec.ts";
import type { Target } from "./target.ts";

export type Detached = { pgid: number; log: string };
export type Ended = { exitCode: number | null; lost?: true };
export type LaunchOptions = { command: string; cwd: string; exports?: Record<string, string>; env?: NodeJS.ProcessEnv; shell?: string[]; signal?: AbortSignal; onStart: (d: Detached) => void; onData: (d: Buffer) => void };

const isRunLog = (log: string) => /\/pi-bash-[^/]+\/output\.log$/.test(log);
const statusPath = (log: string) => isRunLog(log) ? log.replace(/\/output\.log$/, "/exit") : log.replace(/\.log$/, ".exit");
const DEFAULT_LOCAL_SHELL = existsSync("/bin/bash") ? ["/bin/bash", "-c"] : ["sh", "-c"];
const WATCH =
	`n=0 d=100\nwhile :; do\n` +
	`  if [ -f "$status" ] || ! kill -0 "$pgid" 2>/dev/null || { [ -r "/proc/$pgid/stat" ] && [ "$(cut -d' ' -f3 "/proc/$pgid/stat" 2>/dev/null)" = Z ]; }; then end=1; else end=; fi\n` +
	`  size=$(wc -c <"$log" 2>/dev/null) || size=$off\n` +
	`  if [ $((size)) -gt "$off" ]; then tail -c +$((off + 1)) "$log" | head -c $((size - off)); off=$((size)); d=100; fi\n` +
	`  [ -n "$end" ] && break\n` +
	`  if [ "$n" -lt 20 ]; then n=$((n + 1)); sleep 0.01; else sleep $((d / 1000)).$((d % 1000 / 100)); d=$((d * 2 > 1000 ? 1000 : d * 2)); fi\n` +
	`done\ncode=$(cat "$status" 2>/dev/null)\nprintf 'end %s\\n' "$code" >&2\n`;

const resolveCwd = (raw: string): string => {
	if (!raw) throw new Error("nocwd");
	const parts: string[] = [];
	for (const p of (isAbsolute(raw) ? raw : `${process.cwd()}/${raw}`).split("/")) {
		if (!p || p === ".") continue;
		if (p === "..") { if (!statSync(`/${parts.join("/")}`).isDirectory()) throw new Error("nocwd"); parts.pop(); }
		else parts.push(p);
	}
	const cwd = `/${parts.join("/")}`;
	if (!statSync(cwd).isDirectory()) throw new Error("nocwd");
	return cwd;
};

async function launchLocal(options: LaunchOptions): Promise<Ended> {
	if (options.signal?.aborted) throw new Error("aborted");
	let cwd: string;
	try { cwd = resolveCwd(options.cwd); } catch { throw new Error("nocwd"); }
	const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), PWD: cwd, ...options.exports };
	const rawTmp = env.TMPDIR || "/tmp";
	const runDir = mkdtempSync(join(realpathSync.native(isAbsolute(rawTmp) ? rawTmp : `${cwd.replace(/\/+$/, "")}/${rawTmp}`), "pi-bash-"));
	let logFd: number | undefined, readFd: number | undefined, spawned = false;
	try {
		chmodSync(runDir, 0o700);
		const log = join(runDir, "output.log");
		logFd = openSync(log, "w", 0o600);
		readFd = openSync(log, "r");
		const [file, ...args] = options.shell ?? DEFAULT_LOCAL_SHELL;
		const child = spawn(file!, [...args, options.command], { cwd, env, detached: true, stdio: ["ignore", logFd, logFd] });
		closeSync(logFd); logFd = undefined;
		const rfd = readFd; readFd = undefined;
		return await new Promise<Ended>((resolve, reject) => {
			let offset = 0, settled = false, reading = false, wantDrain = false, exited = false, exitLimit = Infinity, rfdOpen = true;
			let exitResult: Ended | undefined, watcher: ReturnType<typeof fsWatch> | undefined;
			const buf = Buffer.allocUnsafe(65536);
			const closeRead = () => { if (!reading && rfdOpen) { rfdOpen = false; try { closeSync(rfd); } catch {} } };
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true; clearInterval(poll); watcher?.close(); child.unref(); options.signal?.removeEventListener("abort", onAbort);
				closeRead();
				fn();
			};
			const pump = () => {
				if (settled) return;
				if (reading) { wantDrain = true; return; }
				const maxLen = Math.min(buf.length, exitLimit - offset);
				if (maxLen <= 0) { if (exited) finish(() => resolve(exitResult!)); return; }
				reading = true; wantDrain = false;
				read(rfd, buf, 0, maxLen, offset, (err, n) => {
					reading = false;
					if (settled) return closeRead();
					if (!err && n > 0) {
						offset += n;
						options.onData(Buffer.from(buf.subarray(0, n)));
						if (!settled) pump();
						return;
					}
					if (!err && wantDrain) pump();
					else if (exited) finish(() => resolve(exitResult!));
				});
			};
			try { watcher = fsWatch(log, pump); watcher.on("error", () => { watcher?.close(); watcher = undefined; }); } catch {}
			const poll = setInterval(pump, 50).unref();
			const onAbort = () => finish(() => reject(new Error("aborted")));
			options.signal?.addEventListener("abort", onAbort, { once: true });
			child.on("spawn", () => { spawned = true; if (!settled && child.pid) options.onStart({ pgid: child.pid, log }); });
			child.on("error", (err) => finish(() => reject(err)));
			child.on("exit", (code, sig) => {
				if (settled) return;
				clearInterval(poll); watcher?.close();
				try { exitLimit = fstatSync(rfd).size; } catch { exitLimit = offset; }
				exited = true;
				exitResult = { exitCode: code ?? (sig ? 128 + (constants.signals[sig] ?? 0) : null) };
				pump();
			});
		});
	} catch (err) {
		if (logFd !== undefined) try { closeSync(logFd); } catch {}
		if (readFd !== undefined) try { closeSync(readFd); } catch {}
		if (!spawned) void removeLog(undefined, join(runDir, "output.log"));
		throw err;
	}
}

async function follow(target: Target | undefined, script: string, options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; onData: (d: Buffer) => void; onStart?: (d: Detached) => void; onConnect?: () => void }, started?: Detached): Promise<Ended> {
	let stderr = "", connected = false;
	const code = await run(target, script, {
		env: options.env, signal: options.signal, onStdout: options.onData,
		onStderrText: (text) => {
			stderr += text;
			if (!connected && options.onConnect && /^watch$/m.test(stderr)) { connected = true; options.onConnect(); }
			if (!started) { const m = stderr.match(/^start (\d+) (.+)\n/m); if (m) options.onStart?.((started = { pgid: Number(m[1]), log: m[2]! })); }
		},
	});
	const end = stderr.match(/^end (\d*)\n/m);
	if (end) {
		if (started) void run(target, `rm -f ${shellQuote(statusPath(started.log))}`, { signal: AbortSignal.timeout(10_000) }).catch(() => {});
		return { exitCode: end[1] ? Number(end[1]) : null };
	}
	if (/^nocwd$/m.test(stderr)) throw new Error("nocwd");
	throw new Error(stderr.replace(/^start .*\n/m, "").trim() || `${target?.backend ?? "sh"} exited with code ${code}`);
}

export function launch(target: Target | undefined, options: LaunchOptions): Promise<Ended> {
	if (!target) return launchLocal(options);
	const exports = Object.entries(options.exports ?? {}).map(([k, v]) => `export ${k}=${shellQuote(v)}\n`).join("");
	const shell = options.shell ? `set -- ${options.shell.map(shellQuote).join(" ")}\n` : `if command -v bash >/dev/null 2>&1; then set -- bash -c; else set -- sh -c; fi\n`;
	const script =
		`cd ${shellQuote(options.cwd)} 2>/dev/null || { printf 'nocwd\\n' >&2; exit 1; }\n${exports}${shell}` +
		`if command -v setsid >/dev/null 2>&1; then group=setsid; else group='perl -MPOSIX -e POSIX::setsid;exec@ARGV'; fi\n` +
		`dir=\${TMPDIR:-/tmp}; run=$(mktemp -d "\${dir%/}/pi-bash-XXXXXX") && chmod 700 "$run" && log=$run/output.log || exit 1\n` +
		`$group sh -c 'c=$1 l=$2 s=$3; shift 3; "$@" "$c" </dev/null >"$l" 2>&1; printf %s "$?" >"$s.tmp" && mv "$s.tmp" "$s"' ` +
		`sh ${shellQuote(options.command)} "$log" "$run/exit" "$@" </dev/null >/dev/null 2>&1 &\nprintf 'start %s %s\\n' "$!" "$log" >&2\npgid=$! status=$run/exit off=0\n${WATCH}`;
	return follow(target, script, options);
}

export const watch = (target: Target | undefined, detached: Detached, offset: number, options: { signal?: AbortSignal; onData: (d: Buffer) => void; onConnect?: () => void }) =>
	follow(target, `printf 'watch\\n' >&2\npgid=${detached.pgid} log=${shellQuote(detached.log)} status=${shellQuote(statusPath(detached.log))} off=${offset}\n${WATCH}`, options, detached);

export async function stop(target: Target | undefined, pgids: number[]): Promise<boolean> {
	if (!pgids.length) return true;
	if (!target) {
		const killAll = (sig: NodeJS.Signals) => { let ok = true; for (const p of pgids) { try { process.kill(-p, sig); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ESRCH") ok = false; } } return ok; };
		const alive = () => pgids.some((p) => { try { process.kill(-p, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code !== "ESRCH"; } });
		killAll("SIGTERM");
		for (let i = 0; i < 25 && alive(); i++) await new Promise((r) => setTimeout(r, 10));
		return alive() ? killAll("SIGKILL") : true;
	}
	const groups = pgids.map((pgid) => `-${pgid}`).join(" ");
	const script =
		`LC_ALL=C; export LC_ALL\n` +
		`for g in ${groups}; do kill -TERM "$g" 2>/dev/null; done\n` +
		`sleep 0.25\n` +
		`rc=0\n` +
		`for g in ${groups}; do\n` +
		`  err=$(kill -KILL "$g" 2>&1) && continue\n` +
		`  if kill -0 "$g" 2>/dev/null; then rc=1\n` +
		`  else case "$err" in *"No such process"*|*"no such process"*|"") ;; *) rc=1 ;; esac\n` +
		`  fi\n` +
		`done\n` +
		`exit $rc`;
	return run(target, script, { signal: AbortSignal.timeout(10_000), unreached: true }).then((c) => c === 0, () => false);
}

export async function removeLog(target: Target | undefined, log: string): Promise<void> {
	const st = statusPath(log);
	if (!target) {
		if (!isRunLog(log)) { await unlink(log).catch(() => {}); return; }
		await Promise.all([log, st, `${st}.tmp`].map((p) => unlink(p).catch(() => {})));
		await rmdir(log.slice(0, -"/output.log".length)).catch(() => {});
		return;
	}
	await run(target, isRunLog(log) ? `rm -f ${shellQuote(log)} ${shellQuote(st)} ${shellQuote(`${st}.tmp`)} && rmdir ${shellQuote(log.slice(0, -"/output.log".length))}` : `rm -f ${shellQuote(log)}`, { signal: AbortSignal.timeout(10_000) }).catch(() => {});
}
