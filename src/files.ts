import { posix } from "node:path";
import type { EditOperations, FindOperations, LsOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { exec, run, shellQuote } from "./exec.ts";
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

/** Converts a glob to a regex: `**` crosses directories and matches hidden files, like fd --hidden. */
export function globToRegExp(glob: string): RegExp {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const char = glob[i];
		if (char === "*" && glob[i + 1] === "*") {
			if (glob[i + 2] === "/") {
				source += "(?:.*/)?";
				i += 2;
			} else {
				source += ".*";
				i += 1;
			}
		} else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else if (char === "[") {
			const end = glob.indexOf("]", i + 1);
			if (end === -1) source += "\\[";
			else {
				source += `[${glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
				i = end;
			}
		} else if (char === "{") {
			const end = glob.indexOf("}", i + 1);
			if (end === -1) source += "\\{";
			else {
				source += `(?:${glob.slice(i + 1, end).split(",").map((part) => globToRegExp(part).source.slice(1, -1)).join("|")})`;
				i = end;
			}
		} else source += char.replace(/[.+^$()|\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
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
 * Pi's find in the environment: fd there with Pi's arguments, as Pi runs it on its own machine, else a listing matched
 * as fd matches. The listing marks directories with `/`, never lists `.git`, and, with git there, skips what fd skips:
 * .gitignore, `.git/info/exclude`, and the global excludes inside a work tree, and .gitignore up to `/` outside one.
 */
export function createFindOperations({ target, signal }: Ops): FindOperations {
	return {
		exists: async (path) => (await exec(target, kindScript(path), { signal })).toString().trim() !== "",
		glob: async (pattern, root, { limit }) => {
			if (signal?.aborted) throw new Error("Operation aborted");
			const quoted = shellQuote(root);
			const list =
				`find . -mindepth 1 \\( -name .git -prune -o -print0 \\) | xargs -0 sh -c ` +
				`'for f; do if [ -d "$f" ] && [ ! -L "$f" ]; then printf "%s/\\0" "$f"; else printf "%s\\0" "$f"; fi; done' _`;
			const check = "check-ignore --stdin -z -v -n --no-index";
			// The first line names the output: fd's lines, or the listing's NUL-terminated paths, or check-ignore's records.
			const script =
				`fd=$(command -v fd || command -v fdfind); ` +
				`if [ -n "$fd" ]; then d=${quoted}; git=--no-require-git; ` +
				`while :; do if [ -e "$d/.git" ]; then git=; break; fi; [ "$d" = / ] && break; d=$(dirname -- "$d"); done; ` +
				`echo fd; exec "$fd" --color=never --hidden $git ${fdArgs(pattern, root, limit).map(shellQuote).join(" ")}; fi; ` +
				`cd -- ${quoted} || exit 1; ` +
				`if ! command -v git >/dev/null 2>&1; then echo ls; ${list}; exit; fi; echo git; ` +
				`if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then ${list} | git ${check}; ` +
				`else g=$(mktemp -d) || exit 1; trap 'rm -rf "$g"' EXIT; trap 'exit 1' HUP INT TERM PIPE; ` +
				`git init -q "$g" && ${list} | git --git-dir="$g/.git" --work-tree=/ ${check}; fi; [ $? -le 1 ]`;

			// As fd's glob: `**` crosses directories, `*` matches dotfiles, and smart case folds ASCII letters only.
			const effective = pattern.replace(/^(?:\.\/)+/, "");
			const fullPath = effective.includes("/");
			const regex = globToRegExp(effective);
			const fold = effective === effective.toLowerCase() ? (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : (text: string) => text;
			const matches = (file: string) => {
				if (!effective) return true;
				const subject = file.replace(/\/$/, "");
				if (!fullPath) return regex.test(fold(posix.basename(subject)));
				return regex.test(fold(effective.startsWith("/") ? posix.join(root, subject) : subject));
			};

			let mode = "";
			let fields: string[] = [];
			const results: string[] = [];
			const take = (item: string) => {
				if (mode === "fd") {
					const result = item.replace(/\r$/, "").trim();
					if (result) results.push(result);
				} else if (mode === "ls") {
					const file = item.replace(/^\.\//, "");
					if (file && matches(file)) results.push(file);
				} else {
					// check-ignore -v -n gives source, line, pattern, and path; an empty source or a `!` pattern keeps the
					// path. Paths keep their `./`, so that git reads none as pathspec magic.
					fields.push(item);
					if (fields.length < 4) return;
					const [source, , rule, path] = fields;
					const file = path.replace(/^\.\//, "");
					fields = [];
					if ((!source || rule.startsWith("!")) && matches(file)) results.push(file);
				}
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
						rest += text;
						if (!mode) {
							const end = rest.indexOf("\n");
							if (end < 0) return;
							mode = rest.slice(0, end);
							rest = rest.slice(end + 1);
						}
						const items = rest.split(mode === "fd" ? "\n" : "\0");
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
				if (code !== 0 && !results.length) throw new Error(stderr.trim() || `${mode === "fd" ? "fd" : target.backend} exited with code ${code}`);
			} catch (error) {
				if (signal?.aborted || results.length < limit) throw error;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
			return results;
		},
	};
}
