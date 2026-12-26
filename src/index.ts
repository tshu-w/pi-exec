import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, formatSize, getAgentDir, getShellConfig, SettingsManager, truncateHead } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { exec, run, shellQuote, Unreachable } from "./exec.ts";
import { createEditOperations, createFindOperations, createLsOperations, createReadOperations, createWriteOperations } from "./files.ts";
import { grep } from "./grep.ts";
import { type BashResultDetails, createUserBashOperations, executeBash, type JobRecord, Jobs, MESSAGE_TYPE, titleOf } from "./jobs.ts";
import { type Environment, expandHome, formatAddress, formatEnvironment, formatTarget, parseEnvironment, sameTarget, type Target, USAGE } from "./target.ts";
import { registerJobsUi, renderBashResult } from "./ui.ts";

const ENTRY_TYPE = "env-state", JOB_ENTRY_TYPE = "bash-job", DEFAULT_BG_SECS = 120, DEFAULT_TIMEOUT_SECS = 3600, MAX_TIMEOUT_SECS = 2_147_483, DIFF_MAX_LINES = 200, DIFF_MAX_BYTES = 10 * 1024;
const LOST_RESULT = "Outcome unknown after restart; the command may still be running. Check before retrying.";
const ENV_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];
const CONTEXT_FILES = "AGENTS.override.md AGENTS.md AGENTS.MD CLAUDE.md CLAUDE.MD";

type EnvState = Environment | string | null;
type SessionEntry = { type: string; customType?: string; data?: unknown; details?: unknown };

const isRemote = (s: EnvState): s is Environment => typeof s === "object" && s !== null;
const errorReason = (e: unknown) => (e instanceof Unreachable ? e.reason : e instanceof Error ? e.message : String(e));
const unavailableMsg = (spec: string, reason: string) => `Execution environment ${spec} is unavailable.\n${reason.trim().replace(/^/gm, "  ")}\nUse /env to select a working environment, or /env off to run locally.`;
const serialize = (s: EnvState) => typeof s === "string" ? { environment: null, error: s } : s ? { environment: formatEnvironment(s), home: s.home } : { environment: null };
const formatList = (items: string[]) => (items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`);

async function resolveEnvironment(spec: string): Promise<Environment> {
	const { target, path: cwd } = parseEnvironment(spec);
	const [home, resolved] = (await exec(target, `${cwd ? `cd ${shellQuote(cwd)}` : "cd"} && printf '%s\\n%s' "$HOME" "$(pwd)"`, { timeoutMs: 15_000 })).toString().split("\n");
	return { target, cwd: resolved, home };
}

function findPersisted(entries: SessionEntry[]): { found: boolean; state: EnvState } {
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = entries[i];
		if (item.type !== "custom" || item.customType !== ENTRY_TYPE) continue;
		const rec = item.data as { environment?: unknown; home?: unknown; error?: unknown } | undefined;
		if (typeof rec?.environment === "string" && typeof rec.home === "string") {
			try { const { target, path: cwd } = parseEnvironment(rec.environment); if (cwd) return { found: true, state: { target, cwd, home: rec.home } }; } catch {}
		}
		if (typeof rec?.error === "string") return { found: true, state: rec.error };
		if (rec?.environment !== undefined && rec.environment !== null) return { found: true, state: unavailableMsg(String(rec.environment), `Invalid environment: ${rec.environment}. Use ${USAGE}.`) };
		return { found: true, state: null };
	}
	return { found: false, state: null };
}

export default function (pi: ExtensionAPI) {
	pi.registerFlag("env", { description: `Execution environment: ${USAGE}`, type: "string" });
	const initialCwd = process.cwd(), contexts = new Map<string, Array<{ path: string; content: string }>>();
	const jobs = new Jobs(
		(content, details) => pi.sendMessage<BashResultDetails>({ customType: MESSAGE_TYPE, content, display: true, details }, { deliverAs: "steer", triggerTurn: true }),
		(record) => pi.appendEntry<JobRecord>(JOB_ENTRY_TYPE, record),
	);
	// Busy while any background command runs. Awaited while one the model waits on runs, moved there past its time limit;
	// `awaitedJobs` lists those, for a caller to tell ones its own turn awaits from earlier ones.
	pi.events.on("session:busy", (q) => {
		if (jobs.runningBackgroundCount() > 0) (q as { busy: boolean }).busy = true;
		const ids = jobs.runningAwaitedIds();
		if (ids.length) { (q as { awaited?: boolean }).awaited = true; (q as { awaitedJobs?: string[] }).awaitedJobs?.push(...ids); }
	});
	// A caller whose turn awaited these commands and was stopped: they end without a result.
	pi.events.on("session:stop-awaited", (q) => { const ids = (q as { ids?: unknown }).ids; if (Array.isArray(ids)) jobs.stopAwaited(ids.filter((id): id is string => typeof id === "string")); });

	let backgroundAfterSecs = DEFAULT_BG_SECS, defaultTimeoutSecs = DEFAULT_TIMEOUT_SECS, shellPath: string | undefined, shellCommandPrefix: string | undefined, sessionId: string | undefined, envState: EnvState = null;

	pi.events.on("agent:spawn", (data) => {
		const child = data as { spawnerId: string; disown: boolean; cwd?: string; entries: { customType: string; data: unknown }[]; error?: string };
		if (child.spawnerId !== sessionId || !envState) return;
		if (child.disown) return void (child.error = "An Agent in an execution environment cannot disown an Agent.");
		const env = isRemote(envState) && child.cwd !== undefined ? { ...envState, cwd: path.posix.resolve(envState.cwd, expandHome(child.cwd, envState.home)) } : envState;
		child.entries.push({ customType: ENTRY_TYPE, data: serialize(env) });
		if (isRemote(envState)) child.cwd = undefined;
	});

	const current = (): Environment | null => { if (typeof envState === "string") throw new Error(envState); return envState; };
	const toolList = () => formatList([...ENV_TOOLS.filter((n) => pi.getActiveTools().includes(n)), "user ! commands"]);
	const setState = (next: EnvState, ctx: ExtensionContext) => {
		const prev = isRemote(envState) ? envState.target : undefined, nextTarget = isRemote(next) ? next.target : undefined;
		envState = next;
		if (!sameTarget(prev, nextTarget)) jobs.stopOutside(nextTarget);
		if (ctx.hasUI) ctx.ui.setStatus("env", isRemote(next) ? ctx.ui.theme.fg("accent", `${next.target.backend === "ssh" ? "SSH" : "Docker"}: ${formatAddress(next.target)}:${next.cwd}`) : undefined);
	};
	const applyState = (next: EnvState, ctx: ExtensionContext) => {
		setState(next, ctx);
		const saved = findPersisted(ctx.sessionManager.getBranch() as SessionEntry[]);
		if (!saved.found || JSON.stringify(serialize(saved.state)) !== JSON.stringify(serialize(envState))) pi.appendEntry(ENTRY_TYPE, serialize(envState));
	};
	const restore = (ctx: ExtensionContext) => setState(findPersisted(ctx.sessionManager.getBranch() as SessionEntry[]).state, ctx);

	const reportLost = async (ctx: ExtensionContext) => {
		const lost = new Map<string, JobRecord & { event: "started" }>();
		for (const entry of ctx.sessionManager.getBranch() as SessionEntry[]) {
			if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE && typeof entry.details === "object" && entry.details !== null) {
				const d = entry.details as Record<string, unknown>;
				if (typeof d.id === "string") lost.delete(d.id);
				else for (const [k, r] of lost) if (r.pgid === d.pgid && r.command === d.command) { lost.delete(k); break; }
			}
			if (entry.type !== "custom" || entry.customType !== JOB_ENTRY_TYPE || typeof entry.data !== "object" || entry.data === null) continue;
			const d = entry.data as Record<string, unknown>;
			if (typeof d.pgid !== "number" || typeof d.log !== "string") continue;
			const id = typeof d.id === "string" ? d.id : d.log;
			if (d.event === "ended") lost.delete(id);
			else if (d.event === "started" && typeof d.command === "string") lost.set(id, { event: "started", id, pgid: d.pgid, log: d.log, command: d.command, ...(d.environment !== undefined && { environment: typeof d.environment === "string" ? d.environment : "" }) });
		}
		if (!lost.size) return;
		const results = await Promise.all([...lost.values()].map(async ({ pgid, log, command, environment }) => {
			let kept = false;
			try { kept = await run(environment !== undefined ? parseEnvironment(environment).target : undefined, `test -f ${shellQuote(log)}`, { signal: AbortSignal.timeout(10_000) }).then((c) => c === 0, () => false); } catch {}
			return `<${MESSAGE_TYPE} pgid="${pgid}" status="unknown">\nCommand: ${titleOf(command)}\n${LOST_RESULT}${kept ? `\nFull output: ${log}` : ""}\n</${MESSAGE_TYPE}>`;
		}));
		pi.sendMessage({ customType: MESSAGE_TYPE, content: results.join("\n\n"), display: true }, { deliverAs: "steer", triggerTurn: false });
		for (const { id, pgid, log } of lost.values()) pi.appendEntry<JobRecord>(JOB_ENTRY_TYPE, { event: "ended", id, pgid, log });
	};

	const fsTools: Array<[any, (o: { target: Target; signal?: AbortSignal }) => any, boolean?, ((r: any, params: any) => any)?]> = [
		[createReadToolDefinition, createReadOperations],
		[createWriteToolDefinition, createWriteOperations],
		[createEditToolDefinition, createEditOperations, undefined, (res) => {
			const diff = res.details?.diff, [part] = res.content;
			if (typeof diff !== "string" || !diff || part?.type !== "text") return res;
			const t = truncateHead(diff, { maxLines: DIFF_MAX_LINES, maxBytes: DIFF_MAX_BYTES }), limit = formatSize(DIFF_MAX_BYTES);
			part.text += !t.truncated ? `\n\n${diff}` : t.firstLineExceedsLimit || !t.outputLines ? `\n\n[Diff omitted (${limit} limit)]`
				: `\n\n${t.content}\n\n[Showing ${t.outputLines} of ${t.totalLines} diff lines${t.truncatedBy === "bytes" ? ` (${limit} limit)` : ""}]`;
			return res;
		}],
		[createLsToolDefinition, createLsOperations, false],
		[createFindToolDefinition, createFindOperations, false, (res) => {
			const limit = res.details?.resultLimitReached, [part] = res.content, m = `\n\n[${limit} results limit reached`;
			const end = part?.type === "text" ? part.text.lastIndexOf(m) : -1;
			if (limit && end !== -1 && !part.text.startsWith(". Use limit=", end + m.length)) part.text = `${part.text.slice(0, end + m.length)}. Use limit=${limit * 2} for more, or refine pattern${part.text.slice(end + m.length)}`;
			return res;
		}],
	];
	for (const [createDef, createOps, defaultActive, post] of fsTools) {
		pi.registerTool({
			...createDef(initialCwd), ...(defaultActive !== undefined && { defaultActive }),
			async execute(id: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionToolContext) {
				const env = current();
				const res = !env ? await createDef(ctx.cwd).execute(id, params, signal, onUpdate, ctx) : await createDef(env.cwd, { operations: createOps({ target: env.target, signal }) }).execute(id, params.path === undefined ? params : { ...params, path: expandHome(params.path, env.home) }, signal, onUpdate, { ...ctx, cwd: env.cwd });
				return post ? post(res, params) : res;
			},
		});
	}
	pi.registerTool({
		...createGrepToolDefinition(initialCwd), defaultActive: false,
		async execute(id, params, signal, onUpdate, ctx) {
			const env = current();
			return env ? grep(env.target, path.posix.resolve(env.cwd, expandHome(params.path || ".", env.home)), params, signal, env.cwd) : createGrepToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
		},
	});
	const baseBash = createBashToolDefinition(initialCwd);
	const describeBash = () => `${baseBash.description.replace("truncated to last ", "truncated to ").replace("Optionally provide a timeout in seconds.", `$& Without one, a command is stopped after ${defaultTimeoutSecs} seconds. A command still running after ${backgroundAfterSecs} seconds moves to the background.`)} When a background command ends, you receive a notification with the result.`;
	const bashParameters = () => Type.Object({
		...baseBash.parameters.properties,
		timeout: Type.Optional(Type.Number({ description: `Timeout in seconds (default: ${defaultTimeoutSecs})` })),
		background: Type.Optional(Type.Boolean({ description: "Whether to return at once and run the command in the background (default: false)" })),
	});
	const bash = {
		...baseBash, description: describeBash(), parameters: bashParameters(),
		async execute(id: string, params: { command: string; timeout?: number; background?: boolean }, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionToolContext) {
			const env = current(), nested = id.includes("/");
			if (params.background && nested) throw new Error("`background` is not available in nested tool calls.");
			if (params.timeout !== undefined && params.timeout > MAX_TIMEOUT_SECS) throw new Error(`\`timeout\` must be at most ${MAX_TIMEOUT_SECS} seconds.`);
			// Every command waits in the foreground for at most backgroundAfterSecs; its timeout only bounds how long it runs.
			const moveAfterMs = params.background ? 0 : nested ? undefined : backgroundAfterSecs * 1000;
			const defaultLimit = params.timeout === undefined, timeout = params.timeout ?? defaultTimeoutSecs;
			const { shell, args } = !env ? getShellConfig(shellPath) : { shell: "", args: [] };
			return executeBash(jobs, env?.target, env?.cwd ?? ctx.cwd, { moveAfterMs, defaultLimit, started: params.background, commandPrefix: shellCommandPrefix, ...(!env && { shell: [shell, ...args] }) }, id, { ...params, timeout }, signal, onUpdate, env ? { ...ctx, cwd: env.cwd } : ctx);
		},
		renderResult: renderBashResult(baseBash.renderResult!),
	};
	pi.registerTool(bash);
	const ui = registerJobsUi(pi, jobs, bash);

	pi.registerCommand("env", {
		description: "Show or switch the execution environment. Use `/env off` to return to local execution.",
		getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
			const trimmed = prefix.trim(), items: AutocompleteItem[] = [{ value: "off", label: "off", description: "Return to local execution" }];
			if (isRemote(envState)) items.push({ value: formatEnvironment(envState), label: formatTarget(envState.target), description: `Current environment (${envState.cwd})` });
			if ("docker:".startsWith(trimmed) || trimmed.startsWith("docker:")) { try { for (const n of execFileSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf-8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean).sort()) items.push({ value: `docker:${n}`, label: `docker:${n}`, description: "Running container" }); } catch {} }
			if ("ssh:".startsWith(trimmed) || trimmed.startsWith("ssh:")) { try { const hosts = new Set<string>(); for (const l of fs.readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf-8").split(/\r?\n/)) { const m = l.trim().match(/^Host\s+(.+)$/i); if (m) for (const h of m[1].split(/\s+/)) if (h && !/[*?!]/.test(h)) hosts.add(h); } for (const h of [...hosts].sort()) items.push({ value: `ssh:${h}`, label: `ssh:${h}`, description: "Host from ~/.ssh/config" }); } catch {} }
			const seen = new Set<string>(), filtered = items.filter((i) => (!trimmed || i.value.startsWith(trimmed)) && !seen.has(i.value) && (seen.add(i.value), true));
			return filtered.length ? filtered : null;
		},
		handler: async (args, ctx) => {
			const spec = args?.trim() ?? "";
			if (!spec) return ctx.ui.notify(isRemote(envState) ? `Execution environment: ${formatEnvironment(envState)} (disable: /env off)` : envState ?? `Execution environment: off. Enable with /env ${USAGE}.`, "info");
			const busy = () => !ctx.isIdle() && !(ctx as { toolCallId?: string }).toolCallId && (ctx.ui.notify("Wait for the current response to finish before switching the execution environment.", "error"), true);
			if (busy()) return;
			if (spec === "off") { if (envState) { applyState(null, ctx); ctx.ui.notify("Execution environment disabled. Tools now execute locally.", "info"); } return; }
			let env: Environment;
			try { env = await resolveEnvironment(spec); } catch (e) { return ctx.ui.notify(`Failed to enable execution environment: ${errorReason(e)}`, "error"); }
			if (busy()) return;
			applyState(env, ctx); ctx.ui.notify(`Execution environment enabled: ${formatEnvironment(env)}. ${toolList()} now execute there.`, "info");
		},
	});

	pi.on("session_start", async (event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
		const settings = SettingsManager.create(ctx.cwd, getAgentDir()), own = (settings.getSettings() as Record<string, any>)["pi-exec"];
		// Seconds Node's timers can wait.
		const positive = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_TIMEOUT_SECS ? v : fallback);
		shellPath = settings.getShellPath(); shellCommandPrefix = settings.getShellCommandPrefix();
		backgroundAfterSecs = positive(own?.backgroundAfterSecs, DEFAULT_BG_SECS); defaultTimeoutSecs = positive(own?.defaultTimeoutSecs, DEFAULT_TIMEOUT_SECS);
		if (bash.description !== describeBash()) { Object.assign(bash, { description: describeBash(), parameters: bashParameters() }); pi.registerTool(bash); }
		jobs.open(); ui.start(ctx); await reportLost(ctx);
		const flag = pi.getFlag("env"), persisted = findPersisted(ctx.sessionManager.getBranch() as SessionEntry[]);
		if (typeof flag === "string" && flag.trim() && (event.reason === "startup" || event.reason === "new" || !persisted.found)) {
			try {
				const env = await resolveEnvironment(flag);
				applyState(env, ctx);
				if (event.reason === "startup") ctx.ui.notify(`Execution environment enabled: ${formatEnvironment(env)} (disable: /env off)`, "info");
			} catch (e) { const msg = unavailableMsg(flag, errorReason(e)); applyState(msg, ctx); ctx.ui.notify(msg, "error"); }
			return;
		}
		restore(ctx);
	});

	pi.on("session_tree", async (_e, ctx) => restore(ctx));
	pi.on("session_shutdown", async () => { envState = null; ui.stop(); await jobs.shutdown(); });
	pi.on("user_bash", () => { const env = current(); if (!env) return; const ops = createUserBashOperations(jobs, env.target); return { operations: { exec: (cmd, _cwd, opts) => ops.exec(cmd, env.cwd, opts) } }; });
	pi.on("before_agent_start", async (event) => {
		if (!isRemote(envState)) return;
		const env = envState, options = event.systemPromptOptions, key = formatEnvironment(env), agentDir = path.resolve(getAgentDir());
		options.cwd = env.cwd;
		options.sections.env = `Execution environment: ${formatTarget(env.target)}. ${toolList()} execute there; other tools run locally.\n/env off switches them back to local execution.`;
		const global = options.contextFiles.filter((f) => path.dirname(f.path) === agentDir);
		const script = `d=${shellQuote(env.cwd)}; while :; do for n in ${CONTEXT_FILES}; do f="\${d%/}/$n"; if [ -f "$f" ] && [ -r "$f" ]; then printf '%s\\0' "$f"; cat -- "$f"; printf '\\0'; break; fi; done; [ "$d" = / ] && break; d=$(dirname -- "$d"); done`;
		const project = await exec(env.target, script, { timeoutMs: 15_000 }).then((buf) => {
			const parts = buf.toString().split("\0"), files: Array<{ path: string; content: string }> = [];
			for (let i = 0; i + 1 < parts.length; i += 2) files.unshift({ path: parts[i], content: parts[i + 1].replace(/^\uFEFF/, "") });
			contexts.set(key, files); return files;
		}, () => contexts.get(key) ?? []);
		options.contextFiles = [...global, ...project];
	});
}
