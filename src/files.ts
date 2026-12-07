import { posix } from "node:path";
import type { EditOperations, FindOperations, LsOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { exec, run, shellQuote } from "./exec.ts";
import { ensureRemoteTool } from "./managed.ts";
import type { Target } from "./target.ts";

type Ops = { target: Target; signal?: AbortSignal };

function detectImage(buffer: Buffer): string | null {
	if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
	if (buffer.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
	if (buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
	return null;
}

async function access({ target, signal }: Ops, path: string, ...tests: string[]): Promise<void> {
	const quoted = shellQuote(path);
	const script = `[ -e ${quoted} ] || exit 3; ${tests.map((test) => `[ ${test} ${quoted} ] || exit 4`).join("; ")}`;
	let stderr = "";
	const code = await run(target, script, { signal, onStderrText: (text) => { stderr += text; } });
	if (code === 3) throw new Error(`ENOENT: no such file or directory, access '${path}'`);
	if (code === 4) throw new Error(`EACCES: permission denied, access '${path}'`);
	if (code !== 0) throw new Error(stderr.trim() || `${target.backend} exited with code ${code}`);
}

export function createReadOperations({ target, signal }: Ops): ReadOperations {
	// read detects the image type and then reads the same file: one transfer serves both.
	const files = new Map<string, Promise<Buffer>>();
	const readFile = (path: string) => {
		let file = files.get(path);
		if (!file) {
			file = exec(target, `cat -- ${shellQuote(path)}`, { signal });
			files.set(path, file);
		}
		return file;
	};
	return {
		readFile,
		access: (path) => access({ target, signal }, path, "-r"),
		detectImageMimeType: async (path) => detectImage(await readFile(path)),
	};
}

export function createWriteOperations({ target, signal }: Ops): WriteOperations {
	return {
		writeFile: async (path, content) => {
			const expectedBytes = Buffer.byteLength(content);
			const script =
				`set -eu; target=${shellQuote(path)}; ` +
				`n=0; while [ -L "$target" ] && [ "$n" -lt 40 ]; do n=$((n + 1)); ` +
				`link=$(readlink "$target" && printf x); link=\${link%x}; link=\${link%?}; ` +
				`case "$link" in /*) target=$link;; *) case "$target" in */*) target=\${target%/*}/$link;; *) target=$link;; esac;; esac; done; ` +
				`if [ -L "$target" ]; then printf 'ELOOP: too many symbolic links encountered, open %s\\n' "$target" >&2; exit 1; fi; ` +
				`if [ -d "$target" ]; then printf 'EISDIR: illegal operation on a directory, open %s\\n' "$target" >&2; exit 1; fi; ` +
				`tmp=$(mktemp "\${target}.XXXXXX"); ` +
				`trap 'rm -f "$tmp"' EXIT HUP INT TERM; cat > "$tmp"; ` +
				`actual=$(wc -c < "$tmp"); ` +
				`if [ "$actual" -ne ${expectedBytes} ]; then ` +
				`printf 'incomplete write: expected ${expectedBytes} bytes, received %s bytes\\n' "$actual" >&2; exit 1; fi; ` +
				`if [ -e "$target" ]; then ` +
				`mode=$(stat -c %a "$target" 2>/dev/null || stat -f %Lp "$target"); chmod "$mode" "$tmp"; ` +
				`else chmod =rw "$tmp"; fi; mv "$tmp" "$target"; trap - EXIT`;
			await exec(target, script, { signal, input: content });
		},
		mkdir: async (path) => {
			await exec(target, `mkdir -p -- ${shellQuote(path)}`, { signal });
		},
	};
}

export function createEditOperations(ops: Ops): EditOperations {
	const write = createWriteOperations(ops);
	return {
		readFile: (path) => exec(ops.target, `cat -- ${shellQuote(path)}`, { signal: ops.signal }),
		access: (path) => access(ops, path, "-r", "-w"),
		writeFile: write.writeFile,
	};
}

type Kind = "d" | "f" | null;

function kindScript(path: string): string {
	const quoted = shellQuote(path);
	return `if [ -d ${quoted} ]; then echo d; elif [ -e ${quoted} ]; then echo f; fi`;
}

function stat(kind: Kind, path: string) {
	if (!kind) throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
	return { isDirectory: () => kind === "d" };
}

export function createLsOperations({ target, signal }: Ops): LsOperations {
	// ls stats every entry; listing the directory records their kinds in one call.
	const kinds = new Map<string, Kind>();
	const kindOf = async (path: string): Promise<Kind> => {
		if (!kinds.has(path)) kinds.set(path, ((await exec(target, kindScript(path), { signal })).toString().trim() || null) as Kind);
		return kinds.get(path)!;
	};
	return {
		exists: async (path) => (await kindOf(path)) !== null,
		stat: async (path) => stat(await kindOf(path), path),
		readdir: async (path) => {
			const script =
				`cd -- ${shellQuote(path)} || exit 1; for f in .* *; do ` +
				`case "$f" in .|..) continue;; esac; ` +
				`if [ -d "$f" ]; then printf 'd%s\\0' "$f"; elif [ -e "$f" ] || [ -L "$f" ]; then printf 'f%s\\0' "$f"; fi; done`;
			const output = (await exec(target, script, { signal })).toString();
			const names: string[] = [];
			for (const item of output.split("\0")) {
				if (!item) continue;
				const name = item.slice(1);
				kinds.set(posix.join(path, name), item[0] as Kind);
				names.push(name);
			}
			return names;
		},
	};
}

/** Pi's fd arguments after `--hidden` and `--no-require-git`, for a search of `root` that stops at `limit` results. */
function fdArgs(pattern: string, root: string, limit: number): string[] {
	let effective = pattern.replace(/^(?:\.\/)+/, "");
	const isPath = effective.includes("/");
	const args = ["--glob", "--max-results", String(limit)];
	if (isPath) args.push("--full-path");
	if (isPath && !posix.isAbsolute(effective)) {
		// fd matches the absolute path, so the pattern is prefixed with the glob-escaped root; smart case is the pattern's.
		const ignoreCase = effective === effective.toLowerCase();
		effective = `${root.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&")}/${effective}`;
		if (ignoreCase) args.push("--ignore-case");
	}
	return [...args, "--", effective, root];
}

/**
 * Pi's find in the environment: fd there, its own or Pi's managed one (./managed.ts), with Pi's arguments, as Pi runs it
 * on its own machine; without one, Pi's error.
 */
export function createFindOperations({ target, signal }: Ops): FindOperations {
	return {
		exists: async (path) => (await exec(target, kindScript(path), { signal })).toString().trim() !== "",
		glob: async (pattern, root, { limit }) => {
			if (signal?.aborted) throw new Error("Operation aborted");
			const fd = await ensureRemoteTool(target, "fd", signal);
			// As Pi: outside a git repository, fd needs --no-require-git to read .gitignore.
			const script =
				`d=${shellQuote(root)}; git=--no-require-git; ` +
				`while :; do if [ -e "$d/.git" ]; then git=; break; fi; [ "$d" = / ] && break; d=$(dirname -- "$d"); done; ` +
				`exec ${shellQuote(fd)} --color=never --hidden $git ${fdArgs(pattern, root, limit).map(shellQuote).join(" ")}`;
			const results: string[] = [];
			const take = (line: string) => {
				const result = line.replace(/\r$/, "").trim();
				if (result) results.push(result);
			};
			const stop = new AbortController();
			const onAbort = () => stop.abort();
			signal?.addEventListener("abort", onAbort, { once: true });
			let rest = "";
			let stderr = "";
			try {
				const code = await run(target, script, {
					signal: stop.signal,
					onStdoutText: (text) => {
						const items = (rest + text).split("\n");
						rest = items.pop()!;
						for (const item of items) {
							if (results.length >= limit) break;
							take(item);
						}
						if (results.length >= limit) stop.abort();
					},
					onStderrText: (text) => {
						stderr += text;
					},
				});
				if (rest && results.length < limit) take(rest);
				// As Pi: an error only without results.
				if (code !== 0 && !results.length) throw new Error(stderr.trim() || `fd exited with code ${code}`);
			} catch (error) {
				if (signal?.aborted || results.length < limit) throw error;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
			return results;
		},
	};
}
