// Adapted from Pi's tools manager (utils/tools-manager.ts, MIT License, © Mario Zechner).
import { spawnSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { exec, raceAbort, run, shellQuote } from "./exec.ts";
import type { Target } from "./target.ts";

const TOOLS = {
	rg: { repo: "BurntSushi/ripgrep", binary: "rg", system: ["rg"], tagPrefix: "", asset: (v: string, t: string) => `ripgrep-${v}-${t}` },
	fd: { repo: "sharkdp/fd", binary: "fd", system: ["fd", "fdfind"], tagPrefix: "v", asset: (v: string, t: string) => `fd-v${v}-${t}` },
};
export type Tool = keyof typeof TOOLS;
export const UNAVAILABLE: Record<Tool, string> = { rg: "ripgrep (rg) is not available and could not be downloaded", fd: "fd is not available and could not be downloaded" };

const offline = () => ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.toLowerCase() ?? "");
const toolsDir = () => process.env.PI_DOMO_HOME ? join(resolve(process.env.PI_DOMO_HOME, "data"), "tools") : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "pi-domo", "tools");

function releaseTarget(system: string, machine: string) {
	const plat = system === "Darwin" ? "darwin" : system === "Linux" ? "linux" : system.toLowerCase();
	const arch = ["x86_64", "amd64"].includes(machine) ? "x64" : ["aarch64", "arm64"].includes(machine) ? "arm64" : machine;
	const archStr = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
	return { plat, arch, release: archStr && (plat === "darwin" ? `${archStr}-apple-darwin.tar.gz` : plat === "linux" ? `${archStr}-unknown-linux-musl.tar.gz` : undefined) };
}

export const probe = (tool: Tool) => [
	'd="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"; case "$d" in "~"|"~/"*) d="$HOME${d#\\~}";; esac',
	`p=$(${TOOLS[tool].system.map((n) => `command -v ${n}`).join(" || ")}) || p=`,
	`[ -n "$p" ] || { [ -x "$d/bin/${TOOLS[tool].binary}" ] && p="$d/bin/${TOOLS[tool].binary}"; }`,
	'printf "%s\\n%s\\n%s\\n%s\\n%s\\n" "$p" "$d/bin" "$(uname -s)" "$(uname -m)" "$(uname -o 2>/dev/null || echo -)"',
].join("; ");

const downloads = new Map<string, Promise<string>>();
function download(tool: Tool, plat: string, arch: string, release: string): Promise<string> {
	const key = `${tool}\0${plat}-${arch}`;
	let found = downloads.get(key);
	if (!found) {
		found = (async () => {
			const cfg = TOOLS[tool], dir = join(toolsDir(), `${plat}-${arch}`), dest = join(dir, cfg.binary);
			if (existsSync(dest)) return dest;
			let version = "10.3.0";
			if (!(tool === "fd" && plat === "darwin" && arch === "x64")) {
				const r = await fetch(`https://github.com/${cfg.repo}/releases/latest`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
				await r.body?.cancel().catch(() => {});
				const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
				const tag = loc?.includes("/releases/tag/") ? new URL(loc, "https://github.com").pathname.split("/").pop() : undefined;
				if (!tag) throw new Error(`Failed to resolve latest ${cfg.repo} release`);
				version = decodeURIComponent(tag).replace(/^v/, "");
			}
			const asset = cfg.asset(version, release);
			mkdirSync(dir, { recursive: true });
			const work = mkdtempSync(join(dir, `extract_tmp_${cfg.binary}_`));
			try {
				const res = await fetch(`https://github.com/${cfg.repo}/releases/download/${cfg.tagPrefix}${version}/${asset}`, { signal: AbortSignal.timeout(120_000) });
				if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
				await pipeline(Readable.fromWeb(res.body as never), createWriteStream(join(work, asset)));
				const tar = spawnSync("tar", ["xzf", join(work, asset), "-C", work], { stdio: "pipe" });
				if (tar.error || tar.status !== 0) throw new Error(`Failed to extract ${asset}`);
				const findBin = (at: string): string | undefined => {
					for (const e of readdirSync(at, { withFileTypes: true })) {
						if (e.isFile() && e.name === cfg.binary) return join(at, e.name);
						const hit = e.isDirectory() ? findBin(join(at, e.name)) : undefined;
						if (hit) return hit;
					}
				};
				const bin = findBin(work);
				if (!bin) throw new Error(`Binary ${cfg.binary} not found in archive`);
				chmodSync(bin, 0o755); renameSync(bin, dest);
				return dest;
			} finally { rmSync(work, { recursive: true, force: true }); }
		})();
		found.catch(() => downloads.delete(key));
		downloads.set(key, found);
	}
	return found;
}

export async function ensureRemoteTool(target: Target, tool: Tool, signal?: AbortSignal): Promise<string> {
	const [path = "", dir = "", system = "", machine = "", os = ""] = (await exec(target, probe(tool), { signal })).toString().split("\n");
	if (path) return path;
	const { plat, arch, release } = releaseTarget(system, machine);
	if (offline() || os === "Android" || !release) throw new Error(UNAVAILABLE[tool]);
	if (signal?.aborted) throw new Error("Operation cancelled.");
	let local: string;
	try {
		local = await raceAbort(download(tool, plat, arch, release), signal, "Operation cancelled.");
		if (signal?.aborted) throw new Error("Operation cancelled.");
	} catch (error) { if (signal?.aborted) throw new Error("Operation cancelled."); throw new Error(UNAVAILABLE[tool], { cause: error }); }
	const { binary } = TOOLS[tool], temp = `${dir}/.${binary}-${process.pid}-${Date.now()}`;
	const placed = await run(target, `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(temp)} && chmod 755 ${shellQuote(temp)} && mv -f ${shellQuote(temp)} ${shellQuote(`${dir}/${binary}`)} || { rm -f ${shellQuote(temp)}; exit 1; }`, { signal, input: readFileSync(local) });
	if (placed !== 0) throw new Error(UNAVAILABLE[tool], { cause: new Error(`Cannot install ${binary} in ${dir}`) });
	return `${dir}/${binary}`;
}
