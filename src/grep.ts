// Pi's grep in the environment: ripgrep there, its own or Pi's managed one (./managed.ts), as Pi runs it on its own
// machine; without one, Pi's error. The arguments, output, and limits follow Pi's grep tool (core/tools/grep.ts, MIT,
// © Mario Zechner).
import { posix } from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, type GrepToolDetails, truncateHead, truncateLine } from "@earendil-works/pi-coding-agent";
import { run, shellQuote } from "./exec.ts";
import { ensureRemoteTool } from "./managed.ts";
import type { Target } from "./target.ts";

const DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;
const NOT_FOUND = 91;

export type GrepParams = {
	pattern: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	context?: number;
	limit?: number;
};

const decode = (data: { text?: string; bytes?: string } | undefined) =>
	data?.text ?? (data?.bytes ? Buffer.from(data.bytes, "base64").toString("utf-8") : "");

/** Searches `searchPath` in the environment, from `cwd` when it is a file, and formats the matches as Pi's grep. */
export async function grep(target: Target, searchPath: string, params: GrepParams, signal?: AbortSignal, cwd = "/") {
	if (signal?.aborted) throw new Error("Operation aborted");
	const context = params.context && params.context > 0 ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER) : 0;
	const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT));
	const glob = params.glob?.replace(/^(!?)(?:\.\/)+/, "$1");
	const rg = [await ensureRemoteTool(target, "rg", signal), "--no-config", "--json", "--line-number", "--color=never", "--hidden"];
	if (params.ignoreCase) rg.push("--ignore-case");
	if (params.literal) rg.push("--fixed-strings");
	if (glob) rg.push("--glob", glob);
	if (context) rg.push("--context", String(context));
	rg.push("--", params.pattern);
	// As Pi: a directory is searched as `.` from inside it, so the glob is rooted there.
	const quoted = shellQuote(searchPath);
	const script =
		`if [ -d ${quoted} ]; then echo d; cd -- ${quoted} || exit 1; t=.; ` +
		`elif [ -e ${quoted} ]; then echo f; cd -- ${shellQuote(cwd)} 2>/dev/null; t=${quoted}; else exit ${NOT_FOUND}; fi; ` +
		`exec ${rg.map(shellQuote).join(" ")} "$t"`;

	/** `d` for a directory, `f` for a file: the script's first line. */
	let header: string | undefined;
	const fragments: string[] = [];
	let stderr = "";
	const lines: string[] = [];
	let outputBytes = 0;
	let outputLineCount = 0;
	let matchCount = 0;
	let matchLimitReached = false;
	let linesTruncated = false;
	let lastFile: string | undefined;
	let limitHit = false;
	let trailingContextEnd = 0;
	const stop = new AbortController();
	const onAbort = () => stop.abort();
	signal?.addEventListener("abort", onAbort, { once: true });

	const formatPath = (file: string) => {
		if (header === "d") {
			const relative = posix.relative(searchPath, posix.resolve(searchPath, file));
			if (relative && !relative.startsWith("..")) return relative;
		}
		return posix.basename(file);
	};
	const push = (file: string, line: number, text: string, match: boolean) => {
		lastFile = file;
		const { text: truncated, wasTruncated } = truncateLine(text.replace(/\r?\n?$/, ""));
		if (wasTruncated) linesTruncated = true;
		const formatted = match ? `${formatPath(file)}:${line}: ${truncated}` : `${formatPath(file)}-${line}- ${truncated}`;
		if (outputBytes - 1 <= DEFAULT_MAX_BYTES) lines.push(formatted);
		outputBytes += Buffer.byteLength(formatted, "utf-8") + 1;
		outputLineCount++;
	};
	// As Pi: past the limit, keep the last match's trailing context, and report the limit only once another match shows it.
	const take = (file: string, line: number, text: string, match: boolean) => {
		if (!limitHit) {
			push(file, line, text, match);
			if (!match) return;
			matchCount++;
			if (matchCount >= limit) [limitHit, trailingContextEnd] = [true, line + context];
			return;
		}
		const inWindow = file === lastFile && line <= trailingContextEnd;
		if (inWindow) push(file, line, text, false);
		if (match) matchLimitReached = true;
		if (matchLimitReached && !(inWindow && line < trailingContextEnd)) stop.abort();
	};
	const onLine = (line: string) => {
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		if (event.type !== "match" && event.type !== "context") return;
		const file = decode(event.data?.path);
		if (file && typeof event.data?.line_number === "number") take(file, event.data.line_number, decode(event.data?.lines), event.type === "match");
	};

	let code: number | null;
	try {
		code = await run(target, script, {
			signal: stop.signal,
			onStdoutText: (text) => {
				const items = text.split("\n");
				const tail = items.pop()!;
				if (items.length && fragments.length) {
					fragments.push(items[0]);
					items[0] = fragments.join("");
					fragments.length = 0;
				}
				if (tail) fragments.push(tail);
				for (const item of items) {
					if (stop.signal.aborted) break;
					if (header === undefined) header = item;
					else onLine(item);
				}
			},
			onStderrText: (text) => {
				stderr += text;
			},
		});
		if (fragments.length && !stop.signal.aborted) onLine(fragments.join(""));
	} catch (error) {
		if (signal?.aborted || !matchLimitReached) throw signal?.aborted ? new Error("Operation aborted") : error;
		code = 0;
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}

	if (code === NOT_FOUND) throw new Error(`Path not found: ${searchPath}`);
	if (code !== 0 && code !== 1) throw new Error(stderr.trim() || `ripgrep exited with code ${code}`);
	if (matchCount === 0) return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };

	const truncation = truncateHead(lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	let output = truncation.content;
	const details: GrepToolDetails = {};
	const notices: string[] = [];
	if (matchLimitReached) {
		notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
		details.matchLimitReached = limit;
	}
	if (truncation.truncated) {
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
		details.truncation = { ...truncation, totalLines: outputLineCount, totalBytes: outputBytes - 1 };
	}
	if (linesTruncated) {
		notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
		details.linesTruncated = true;
	}
	if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
	return {
		content: [{ type: "text" as const, text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}
