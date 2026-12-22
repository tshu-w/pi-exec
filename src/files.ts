import { posix } from "node:path";
import type { EditOperations, FindOperations, LsOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { createLineSplitter, exec, run, shellQuote } from "./exec.ts";
import { ensureRemoteTool } from "./managed.ts";
import type { Target } from "./target.ts";

type Ops = { target: Target; signal?: AbortSignal };
type Kind = "d" | "f" | null;

const detectImage = (b: Buffer): string | null =>
	b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a ? "image/png"
		: b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? "image/jpeg"
		: b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 ? "image/gif"
		: b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 ? "image/webp" : null;

const kindOfRemote = (ops: Ops, p: string) => exec(ops.target, `q=${shellQuote(p)}; if [ -d "$q" ]; then echo d; elif [ -e "$q" ]; then echo f; fi`, { signal: ops.signal }).then((b) => (b.toString().trim() || null) as Kind);
const catFile = ({ target, signal }: Ops, p: string) => exec(target, `cat -- ${shellQuote(p)}`, { signal });

async function access({ target, signal }: Ops, p: string, ...tests: string[]): Promise<void> {
	const q = shellQuote(p);
	let stderr = "";
	// Missing: ENOENT only when the nearest existing parent is a folder one can search, as Node reports it.
	const missing = `d=${q}; while :; do case $d in */*) d=\${d%/*}; [ -n "$d" ] || d=/ ;; *) d=. ;; esac; [ -e "$d" ] && break; done; [ -d "$d" ] || exit 5; [ -x "$d" ] || exit 4; exit 3`;
	const code = await run(target, `[ -e ${q} ] || { ${missing}; }; ${tests.map((t) => `[ ${t} ${q} ] || exit 4`).join("; ")}`, { signal, onStderrText: (t) => void (stderr += t) });
	// With their codes, as Node's: Pi tries a path's other spellings only after ENOENT.
	if (code === 3) throw Object.assign(new Error(`ENOENT: no such file or directory, access '${p}'`), { code: "ENOENT" });
	if (code === 4) throw Object.assign(new Error(`EACCES: permission denied, access '${p}'`), { code: "EACCES" });
	if (code === 5) throw Object.assign(new Error(`ENOTDIR: not a directory, access '${p}'`), { code: "ENOTDIR" });
	if (code !== 0) throw new Error(stderr.trim() || `${target.backend} exited with code ${code}`);
}

export function createReadOperations(ops: Ops): ReadOperations {
	const files = new Map<string, Promise<Buffer>>();
	const readFile = (p: string) => files.get(p) ?? (files.set(p, catFile(ops, p)), files.get(p)!);
	return { readFile, access: (p) => access(ops, p, "-r"), detectImageMimeType: async (p) => detectImage(await readFile(p)) };
}

export const createWriteOperations = ({ target, signal }: Ops): WriteOperations => ({
	writeFile: async (p, content) => {
		const n = Buffer.byteLength(content);
		const script =
			`set -eu; target=${shellQuote(p)}; n=0; ` +
			`while [ -L "$target" ] && [ "$n" -lt 40 ]; do n=$((n + 1)); link=$(readlink "$target" && printf x); link=\${link%x}; link=\${link%?}; ` +
			`case "$link" in /*) target=$link;; *) case "$target" in */*) target=\${target%/*}/$link;; *) target=$link;; esac;; esac; done; ` +
			`if [ -L "$target" ]; then printf 'ELOOP: too many symbolic links encountered, open %s\\n' "$target" >&2; exit 1; fi; ` +
			`if [ -d "$target" ]; then printf 'EISDIR: illegal operation on a directory, open %s\\n' "$target" >&2; exit 1; fi; ` +
			`tmp=$(mktemp "\${target}.XXXXXX"); trap 'rm -f "$tmp"' EXIT HUP INT TERM; cat > "$tmp"; actual=$(wc -c < "$tmp"); ` +
			`if [ "$actual" -ne ${n} ]; then printf 'incomplete write: expected ${n} bytes, received %s bytes\\n' "$actual" >&2; exit 1; fi; ` +
			`if [ -e "$target" ]; then mode=$(stat -c %a "$target" 2>/dev/null || stat -f %Lp "$target"); chmod "$mode" "$tmp"; else chmod =rw "$tmp"; fi; mv "$tmp" "$target"; trap - EXIT`;
		await exec(target, script, { signal, input: content });
	},
	mkdir: async (p) => { await exec(target, `mkdir -p -- ${shellQuote(p)}`, { signal }); },
});

export const createEditOperations = (ops: Ops): EditOperations => ({ readFile: (p) => catFile(ops, p), access: (p) => access(ops, p, "-r", "-w"), writeFile: createWriteOperations(ops).writeFile });

export function createLsOperations(ops: Ops): LsOperations {
	const kinds = new Map<string, Kind>();
	const kindOf = async (p: string) => (kinds.has(p) ? kinds.get(p)! : (kinds.set(p, await kindOfRemote(ops, p)), kinds.get(p)!));
	return {
		exists: async (p) => (await kindOf(p)) !== null,
		stat: async (p) => { const k = await kindOf(p); if (!k) throw new Error(`ENOENT: no such file or directory, stat '${p}'`); return { isDirectory: () => k === "d" }; },
		readdir: async (p) => {
			const script = `cd -- ${shellQuote(p)} || exit 1; for f in .* *; do case "$f" in .|..) continue;; esac; if [ -d "$f" ]; then printf 'd%s\\0' "$f"; elif [ -e "$f" ] || [ -L "$f" ]; then printf 'f%s\\0' "$f"; fi; done`;
			const names: string[] = [];
			for (const item of (await exec(ops.target, script, { signal: ops.signal })).toString().split("\0")) {
				if (!item) continue;
				const name = item.slice(1);
				kinds.set(posix.join(p, name), item[0] as Kind);
				names.push(name);
			}
			return names;
		},
	};
}

export const createFindOperations = (ops: Ops): FindOperations => ({
	exists: async (p) => (await kindOfRemote(ops, p)) !== null,
	glob: async (pattern, root, { limit }) => {
		const { target, signal } = ops;
		if (signal?.aborted) throw new Error("Operation aborted");
		const fd = await ensureRemoteTool(target, "fd", signal);
		let eff = pattern.replace(/^(?:\.\/)+/, "");
		const isPath = eff.includes("/"), args = ["--glob", "--max-results", String(limit), ...(isPath ? ["--full-path"] : [])];
		if (isPath && !posix.isAbsolute(eff)) {
			const ic = eff === eff.toLowerCase();
			eff = `${root.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&")}/${eff}`;
			if (ic) args.push("--ignore-case");
		}
		const script = `d=${shellQuote(root)}; git=--no-require-git; while :; do if [ -e "$d/.git" ]; then git=; break; fi; [ "$d" = / ] && break; d=$(dirname -- "$d"); done; exec ${shellQuote(fd)} --color=never --hidden $git ${[...args, "--", eff, root].map(shellQuote).join(" ")}`;
		const results: string[] = [], stop = new AbortController(), onAbort = () => stop.abort();
		const lines = createLineSplitter((l) => {
			const r = l.trim();
			if (r) results.push(r);
			if (results.length >= limit) stop.abort();
		}, () => results.length >= limit || stop.signal.aborted);
		signal?.addEventListener("abort", onAbort, { once: true });
		let stderr = "";
		try {
			const code = await run(target, script, { signal: stop.signal, onStdoutText: lines.push, onStderrText: (t) => void (stderr += t) });
			lines.flush();
			if (code !== 0 && !results.length) throw new Error(stderr.trim() || `fd exited with code ${code}`);
		} catch (err) {
			if (signal?.aborted || results.length < limit) throw err;
		} finally { signal?.removeEventListener("abort", onAbort); }
		return results;
	},
});
