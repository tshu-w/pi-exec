// Adapted from Pi's grep tool (core/tools/grep.ts, MIT License, © Mario Zechner).
import { posix } from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, type GrepToolDetails, truncateHead, truncateLine } from "@earendil-works/pi-coding-agent";
import { createLineSplitter, run, shellQuote } from "./exec.ts";
import { ensureRemoteTool } from "./managed.ts";
import type { Target } from "./target.ts";

export type GrepParams = { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number };
const decode = (d?: { text?: string; bytes?: string }) => d?.text ?? (d?.bytes ? Buffer.from(d.bytes, "base64").toString("utf-8") : "");
const stripEol = (s: string) => { let e = s.length; if (e > 0 && s.charCodeAt(e - 1) === 10) e--; if (e > 0 && s.charCodeAt(e - 1) === 13) e--; return e === s.length ? s : s.slice(0, e); };

export async function grep(target: Target, searchPath: string, params: GrepParams, signal?: AbortSignal, cwd = "/") {
	if (signal?.aborted) throw new Error("Operation aborted");
	const context = params.context && params.context > 0 ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER) : 0;
	const limit = Math.max(1, Math.floor(params.limit ?? 100));
	const glob = params.glob?.replace(/^(!?)(?:\.\/)+/, "$1");
	const rg = [
		await ensureRemoteTool(target, "rg", signal), "--no-config", "--json", "--line-number", "--color=never", "--hidden",
		...(params.ignoreCase ? ["--ignore-case"] : []), ...(params.literal ? ["--fixed-strings"] : []),
		...(glob ? ["--glob", glob] : []), ...(context ? ["--context", String(context)] : []), "--", params.pattern,
	];
	const q = shellQuote(searchPath);
	const script = `if [ -d ${q} ]; then echo d; cd -- ${q} || exit 1; t=.; elif [ -e ${q} ]; then echo f; cd -- ${shellQuote(cwd)} 2>/dev/null; t=${q}; else exit 91; fi; exec ${rg.map(shellQuote).join(" ")} "$t"`;

	let header: string | undefined, lastFile: string | undefined, cachedFile: string | undefined, cachedPath = "", cachedPathBytes = 0, stderr = "";
	let outputBytes = 0, outputLineCount = 0, matchCount = 0, trailingContextEnd = 0;
	let matchLimitReached = false, linesTruncated = false, limitHit = false;
	const lines: string[] = [], stop = new AbortController(), onAbort = () => stop.abort();
	signal?.addEventListener("abort", onAbort, { once: true });

	const push = (file: string, line: number, text: string, match: boolean) => {
		lastFile = file;
		if (file !== cachedFile) {
			cachedFile = file;
			const rel = header === "d" ? posix.relative(searchPath, posix.resolve(searchPath, file)) : "";
			cachedPath = rel && !rel.startsWith("..") ? rel : posix.basename(file);
			cachedPathBytes = Buffer.byteLength(cachedPath, "utf-8");
		}
		const clean = stripEol(text);
		let trunc = clean;
		if (clean.length > 500) { const t = truncateLine(clean); trunc = t.text; if (t.wasTruncated) linesTruncated = true; }
		if (outputBytes - 1 <= DEFAULT_MAX_BYTES) {
			const formatted = match ? `${cachedPath}:${line}: ${trunc}` : `${cachedPath}-${line}- ${trunc}`;
			lines.push(formatted);
			outputBytes += Buffer.byteLength(formatted, "utf-8") + 1;
		} else {
			outputBytes += cachedPathBytes + String(line).length + 4 + Buffer.byteLength(trunc, "utf-8");
		}
		outputLineCount++;
	};
	const splitter = createLineSplitter((line) => {
		if (header === undefined) return void (header = line);
		if (line.startsWith('{"type":"b') || line.startsWith('{"type":"e') || line.startsWith('{"type":"s')) return;
		let ev;
		try { ev = JSON.parse(line); } catch { return; }
		if (ev.type !== "match" && ev.type !== "context") return;
		const file = decode(ev.data?.path);
		if (!file || typeof ev.data?.line_number !== "number") return;
		const ln = ev.data.line_number, text = decode(ev.data?.lines), isMatch = ev.type === "match";
		if (!limitHit) { push(file, ln, text, isMatch); if (isMatch && ++matchCount >= limit) [limitHit, trailingContextEnd] = [true, ln + context]; return; }
		const inWindow = file === lastFile && ln <= trailingContextEnd;
		if (inWindow) push(file, ln, text, false);
		if (isMatch) matchLimitReached = true;
		if (matchLimitReached && !(inWindow && ln < trailingContextEnd)) stop.abort();
	}, () => stop.signal.aborted);

	let code: number | null;
	try {
		code = await run(target, script, { signal: stop.signal, onStdoutText: splitter.push, onStderrText: (t) => void (stderr += t) });
		splitter.flush();
	} catch (error) {
		if (signal?.aborted || !matchLimitReached) throw signal?.aborted ? new Error("Operation aborted") : error;
		code = 0;
	} finally { signal?.removeEventListener("abort", onAbort); }

	if (code === 91) throw new Error(`Path not found: ${searchPath}`);
	if (code !== 0 && code !== 1) throw new Error(stderr.trim() || `ripgrep exited with code ${code}`);
	if (matchCount === 0) return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };

	const truncation = truncateHead(lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	const details: GrepToolDetails = {}, notices: string[] = [];
	if (matchLimitReached) { notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`); details.matchLimitReached = limit; }
	if (truncation.truncated) { notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`); details.truncation = { ...truncation, totalLines: outputLineCount, totalBytes: outputBytes - 1 }; }
	if (linesTruncated) { notices.push("Some lines truncated to 500 chars. Use read tool to see full lines"); details.linesTruncated = true; }
	return {
		content: [{ type: "text" as const, text: notices.length ? `${truncation.content}\n\n[${notices.join(". ")}]` : truncation.content }],
		details: Object.keys(details).length ? details : undefined,
	};
}
