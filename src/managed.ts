// Pi's managed `rg` and `fd` (utils/tools-manager.ts, MIT, © Mario Zechner) for the environment, as pi-domo's: those of
// its PATH, else Pi's own there, in `bin/` of Pi's agent directory. This machine downloads one as Pi does, for that
// system and architecture, keeps it where pi-domo keeps its, and puts it there through the environment, so that an
// environment without the internet gets it too; offline (`PI_OFFLINE`), it gets none.
import { spawnSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { exec, run, shellQuote } from "./exec.ts";
import type { Target } from "./target.ts";

const NETWORK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

// As Pi's TOOLS.
const TOOLS = {
	rg: { name: "ripgrep", repo: "BurntSushi/ripgrep", binary: "rg", system: ["rg"], tagPrefix: "", asset: (version: string, target: string) => `ripgrep-${version}-${target}` },
	fd: { name: "fd", repo: "sharkdp/fd", binary: "fd", system: ["fd", "fdfind"], tagPrefix: "v", asset: (version: string, target: string) => `fd-v${version}-${target}` },
};
export type Tool = keyof typeof TOOLS;

/** As Pi's errors where it gets none. */
export const UNAVAILABLE: Record<Tool, string> = {
	rg: "ripgrep (rg) is not available and could not be downloaded",
	fd: "fd is not available and could not be downloaded",
};

/** As Pi's `isOfflineModeEnabled`, of this machine. */
const offline = () => ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.toLowerCase() ?? "");

/** Where pi-domo keeps the downloaded tools: its data directory's `tools/`. */
const toolsDir = () => process.env.PI_DOMO_HOME
	? join(resolve(process.env.PI_DOMO_HOME, "data"), "tools")
	: join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "pi-domo", "tools");

/** As Pi's `getReleaseTarget`, for an environment's `uname -s` and `uname -m`. */
function releaseTarget(system: string, machine: string) {
	const plat = system === "Darwin" ? "darwin" : system === "Linux" ? "linux" : system.toLowerCase();
	const arch = ["x86_64", "amd64"].includes(machine) ? "x64" : ["aarch64", "arm64"].includes(machine) ? "arm64" : machine;
	const archStr = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
	const release = archStr && (plat === "darwin" ? `${archStr}-apple-darwin.tar.gz` : plat === "linux" ? `${archStr}-unknown-linux-musl.tar.gz` : undefined);
	return { plat, arch, release };
}

/**
 * What the environment has: the tool in its PATH, else Pi's in its agent directory's `bin/`, with that directory and the
 * system; one command, run each call, so that an environment made again gets it again.
 */
export function probe(tool: Tool): string {
	const { binary, system } = TOOLS[tool];
	return [
		'd="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"; case "$d" in "~"|"~/"*) d="$HOME${d#\\~}";; esac',
		`p=$(${system.map((name) => `command -v ${name}`).join(" || ")}) || p=`,
		`[ -n "$p" ] || { [ -x "$d/bin/${binary}" ] && p="$d/bin/${binary}"; }`,
		'printf "%s\\n%s\\n%s\\n%s\\n%s\\n" "$p" "$d/bin" "$(uname -s)" "$(uname -m)" "$(uname -o 2>/dev/null || echo -)"',
	].join("; ");
}

/** As Pi's `getLatestVersion`: the tag the latest release redirects to. */
async function latestVersion(repo: string): Promise<string> {
	const response = await fetch(`https://github.com/${repo}/releases/latest`, { redirect: "manual", signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
	await response.body?.cancel().catch(() => {});
	const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
	if (!location) throw new Error(`Failed to resolve latest ${repo} release: HTTP ${response.status} without redirect`);
	const tag = new URL(location, "https://github.com").pathname.split("/").pop();
	if (!tag || !location.includes("/releases/tag/")) throw new Error(`Failed to resolve latest ${repo} release: unexpected redirect to ${location}`);
	return decodeURIComponent(tag).replace(/^v/, "");
}

/** This machine's copy of a tool for a release target, downloaded as Pi's `downloadTool` downloads one. */
const downloads = new Map<string, Promise<string>>();
function download(tool: Tool, plat: string, arch: string, release: string): Promise<string> {
	const key = `${tool}\0${plat}-${arch}`;
	let found = downloads.get(key);
	if (!found) {
		found = (async () => {
			const config = TOOLS[tool];
			const dir = join(toolsDir(), `${plat}-${arch}`);
			const path = join(dir, config.binary);
			if (existsSync(path)) return path;
			// As Pi: fd is pinned on darwin/x64.
			const version = tool === "fd" && plat === "darwin" && arch === "x64" ? "10.3.0" : await latestVersion(config.repo);
			const asset = config.asset(version, release);
			const url = `https://github.com/${config.repo}/releases/download/${config.tagPrefix}${version}/${asset}`;
			mkdirSync(dir, { recursive: true });
			const work = mkdtempSync(join(dir, `extract_tmp_${config.binary}_`));
			try {
				const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
				if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}: ${url}`);
				if (!response.body) throw new Error("No response body");
				await pipeline(Readable.fromWeb(response.body as never), createWriteStream(join(work, asset)));
				const extracted = spawnSync("tar", ["xzf", join(work, asset), "-C", work], { stdio: "pipe" });
				if (extracted.error || extracted.status !== 0) throw new Error(`Failed to extract ${asset}: tar: ${extracted.error?.message ?? (extracted.stderr.toString().trim() || `exit status ${extracted.status}`)}`);
				const find = (at: string): string | undefined => {
					for (const entry of readdirSync(at, { withFileTypes: true })) {
						if (entry.isFile() && entry.name === config.binary) return join(at, entry.name);
						const inner = entry.isDirectory() ? find(join(at, entry.name)) : undefined;
						if (inner) return inner;
					}
				};
				const binary = find(work);
				if (!binary) throw new Error(`Binary not found in archive: expected ${config.binary} under ${work}`);
				chmodSync(binary, 0o755);
				renameSync(binary, path);
				return path;
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
		})();
		found.catch(() => downloads.delete(key));
		downloads.set(key, found);
	}
	return found;
}

/** The tool's path in the environment, as Pi's `ensureTool` gets one; where it gets none, Pi's error. */
export async function ensureRemoteTool(target: Target, tool: Tool, signal?: AbortSignal): Promise<string> {
	const [path = "", dir = "", system = "", machine = "", os = ""] = (await exec(target, probe(tool), { signal })).toString().split("\n");
	if (path) return path;
	// As Pi: none offline, on Android, whose Linux binaries do not run, or where no release exists.
	const { plat, arch, release } = releaseTarget(system, machine);
	if (offline() || os === "Android" || !release) throw new Error(UNAVAILABLE[tool]);
	const { binary } = TOOLS[tool];
	let local: string;
	let onAbort = () => {};
	try {
		// The caller stops waiting on abort; the shared download goes on for any other.
		const aborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(new Error("Operation cancelled."));
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		if (signal?.aborted) throw new Error("Operation cancelled.");
		local = await Promise.race([aborted, download(tool, plat, arch, release)]);
		if (signal?.aborted) throw new Error("Operation cancelled.");
	} catch (error) {
		if (signal?.aborted) throw new Error("Operation cancelled.");
		throw new Error(UNAVAILABLE[tool], { cause: error });
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
	// Into place there whole, as Pi moves the binary into place; nothing half written stays.
	const temp = `${dir}/.${binary}-${process.pid}-${Date.now()}`;
	const placed = await run(target, `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(temp)} && chmod 755 ${shellQuote(temp)} && mv -f ${shellQuote(temp)} ${shellQuote(`${dir}/${binary}`)} || { rm -f ${shellQuote(temp)}; exit 1; }`, { signal, input: readFileSync(local) });
	if (placed !== 0) throw new Error(UNAVAILABLE[tool], { cause: new Error(`Cannot install ${binary} in ${dir}`) });
	return `${dir}/${binary}`;
}
