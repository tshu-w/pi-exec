// Pi's grep in the environment: ripgrep there, as Pi runs it on its own machine, else `grep` over the files rg would
// search: all files, `.git` too, without what git ignores in a work tree, filtered by the glob as rg reads it; it reads
// the pattern as a POSIX extended regular expression. The arguments, output, and limits follow Pi's grep tool
// (core/tools/grep.ts, MIT, © Mario Zechner).
import { posix } from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, type GrepToolDetails, truncateHead, truncateLine } from "@earendil-works/pi-coding-agent";
import { run, shellQuote } from "./exec.ts";
import { globToRegExp } from "./files.ts";
import type { Target } from "./target.ts";

const DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;
const NO_SEARCH = 90;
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

/**
 * The files of a listing that rg searches, relative to the search directory: its `.git`'s, ended by an empty name, then
 * the others, as check-ignore records in a work tree. `glob` is read as rg reads one: without `/` against a name at any
 * depth, else against the path from the search directory; a leading `!` leaves out what matches, directories with what
 * is in them.
 */
function searchable(listing: string, git: boolean, glob: string | undefined): string[] {
	const items = listing.split("\0");
	const end = items.indexOf("");
	const files = items.slice(0, end);
	const rest = items.slice(end + 1, -1);
	if (!git) files.push(...rest);
	// check-ignore -v -n gives source, line, pattern, and path; an empty source or a `!` pattern keeps the path.
	else for (let i = 0; i + 3 < rest.length; i += 4) if (!rest[i] || rest[i + 2]!.startsWith("!")) files.push(rest[i + 3]!);
	const negated = glob?.startsWith("!") ?? false;
	const body = glob?.slice(negated ? 1 : 0).replace(/^\//, "");
	const regex = body ? globToRegExp(body) : undefined;
	const matches = (path: string) => regex!.test(body!.includes("/") ? path : posix.basename(path));
	const kept = (path: string) => {
		if (!regex) return true;
		if (!negated) return matches(path);
		const parts = path.split("/");
		return !parts.some((_, i) => matches(parts.slice(0, i + 1).join("/")));
	};
	return files.map((file) => file.replace(/^\.\//, "")).filter(kept);
}

/** Searches `searchPath` in the environment, from `cwd` when it is a file, and formats the matches as Pi's grep. */
export async function grep(target: Target, searchPath: string, params: GrepParams, signal?: AbortSignal, cwd = "/") {
	if (signal?.aborted) throw new Error("Operation aborted");
	const context = params.context && params.context > 0 ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER) : 0;
	const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT));
	const glob = params.glob?.replace(/^(!?)(?:\.\/)+/, "$1");
	const rg = ["rg", "--no-config", "--json", "--line-number", "--color=never", "--hidden"];
	if (params.ignoreCase) rg.push("--ignore-case");
	if (params.literal) rg.push("--fixed-strings");
	if (glob) rg.push("--glob", glob);
	if (context) rg.push("--context", String(context));
	rg.push("--", params.pattern);
	const grep = ["-n", "-H", "-I", "--null", "--color=never"];
	if (params.ignoreCase) grep.push("-i");
	grep.push(params.literal ? "-F" : "-E");
	if (context) grep.push("-C", String(context));
	grep.push("-e", params.pattern, "--");
	const grepArgs = grep.map(shellQuote).join(" ");

	// As Pi: a directory is searched as `.` from inside it, so the glob is rooted there.
	const quoted = shellQuote(searchPath);
	const script =
		`if [ -d ${quoted} ]; then echo d; cd -- ${quoted} || exit 1; t=.; ` +
		`elif [ -e ${quoted} ]; then echo f; cd -- ${shellQuote(cwd)} 2>/dev/null; t=${quoted}; else exit ${NOT_FOUND}; fi; ` +
		`if command -v rg >/dev/null 2>&1; then echo rg; exec ${rg.map(shellQuote).join(" ")} "$t"; fi; ` +
		// BusyBox's grep has none of these options.
		`printf 'x\\n' | grep -n -H -I --null --color=never -E -e x >/dev/null 2>&1 || exit ${NO_SEARCH}; ` +
		`[ "$t" = . ] || { echo grep; exec grep ${grepArgs} "$t"; }; ` +
		`g=; if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then g=1; echo list-git; else echo list; fi; ` +
		// The files rg searches: the search directory's `.git`, ended by an empty name, then the others, nested repositories'
		// `.git` aside, as check-ignore records in a work tree, whose ignored files go; `./` keeps git from reading a path as
		// pathspec magic.
		`if [ -d .git ] && [ ! -L .git ]; then find ./.git -type f -print0; elif [ -f .git ]; then printf './.git\\0'; fi; printf '\\0'; ` +
		`files() { find . -mindepth 1 \\( -name .git -prune -o -type f -print0 \\) 2>/dev/null; }; ` +
		`if [ -n "$g" ]; then files | git check-ignore --stdin -z -v -n --no-index; [ $? -le 1 ] || exit 2; else files; fi; exit 0`;

	const header: string[] = [];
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
		if (header[0] === "d") {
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
		if (header[1] === "rg") {
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (event.type !== "match" && event.type !== "context") return;
			const file = decode(event.data?.path);
			if (file && typeof event.data?.line_number === "number") take(file, event.data.line_number, decode(event.data?.lines), event.type === "match");
			return;
		}
		// `path\0line:text` for a match, `path\0line-text` for context.
		const match = line.match(/^([^\0]*)\0(\d+)([:-])(.*)$/s);
		if (match) take(match[1], Number(match[2]), match[4], match[3] === ":");
	};

	/** Output before the two header lines end; then, for a listing, all of it. */
	let head = "";
	let listing = "";
	const search = async (script: string, input?: string) => {
		try {
			const code = await run(target, script, {
				signal: stop.signal,
				input,
				onStdoutText: (text) => {
					if (header.length < 2) {
						head += text;
						for (let end; header.length < 2 && (end = head.indexOf("\n")) >= 0; head = head.slice(end + 1)) header.push(head.slice(0, end));
						if (header.length < 2) return;
						[text, head] = [head, ""];
					}
					if (header[1]!.startsWith("list")) return void (listing += text);
					const items = text.split("\n");
					const tail = items.pop()!;
					if (items.length && fragments.length) {
						fragments.push(items[0]);
						items[0] = fragments.join("");
						fragments.length = 0;
					}
					if (tail) fragments.push(tail);
					for (const item of items) if (!stop.signal.aborted) onLine(item);
				},
				onStderrText: (text) => {
					stderr += text;
				},
			});
			if (fragments.length && !stop.signal.aborted) onLine(fragments.join(""));
			return code;
		} catch (error) {
			if (signal?.aborted || !matchLimitReached) throw signal?.aborted ? new Error("Operation aborted") : error;
			return 0;
		}
	};

	let code: number | null;
	try {
		code = await search(script);
		if (code === 0 && header[1]?.startsWith("list")) {
			const files = searchable(listing, header[1] === "list-git", glob);
			if (!files.length) return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };
			// Each file named, in groups as `xargs` makes them, a group's failure ending it.
			header[1] = "grep";
			code = await search(`cd -- ${quoted} || exit 1; exec xargs -0 sh -c 'grep "$@"; [ $? -le 1 ] || exit 255' sh ${grepArgs}`, files.map((file) => `./${file}\0`).join(""));
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}

	if (code === NO_SEARCH) throw new Error("Neither rg nor GNU or BSD grep is available in the execution environment. Use bash to search.");
	if (code === NOT_FOUND) throw new Error(`Path not found: ${searchPath}`);
	if (code !== 0 && code !== 1) throw new Error(stderr.trim() || `${header[1] === "grep" ? "grep" : "ripgrep"} exited with code ${code}`);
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
