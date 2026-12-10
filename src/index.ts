import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	getAgentDir,
	getShellConfig,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createUserBashOperations, executeBash } from "./bash.ts";
import { loadContextFiles } from "./context.ts";
import { exec, reach, run, shellQuote } from "./exec.ts";
import { createEditOperations, createFindOperations, createLsOperations, createReadOperations, createWriteOperations } from "./files.ts";
import { grep } from "./grep.ts";
import { type BashResultDetails, type JobRecord, Jobs, MESSAGE_TYPE, titleOf } from "./jobs.ts";
import { registerJobsUi, renderBashResult } from "./ui.ts";
import {
	type Environment,
	expandHome,
	formatAddress,
	formatEnvironment,
	formatTarget,
	parseEnvironment,
	sameTarget,
	USAGE,
} from "./target.ts";

const ENTRY_TYPE = "env-state";
const JOB_ENTRY_TYPE = "bash-job";
const LOST_RESULT = "Outcome unknown after restart; the command may still be running. Check before retrying.";
const SETTINGS_KEY = "pi-exec";
const DEFAULT_BACKGROUND_AFTER_SECS = 120;
const ENV_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];

type PersistedState = { environment: string; home: string } | { environment: null; error?: string };

type EnvState =
	| { kind: "local" }
	| { kind: "remote"; env: Environment }
	| { kind: "unavailable"; error: string };

const LOCAL: EnvState = { kind: "local" };

function assertNever(value: never): never {
	throw new Error(`Unexpected state: ${JSON.stringify(value)}`);
}

type SessionEntry = { type: string; customType?: string; data?: unknown; details?: unknown };

async function resolveEnvironment(spec: string): Promise<Environment> {
	const { target, path: cwd } = parseEnvironment(spec);
	const script = `${cwd ? `cd ${shellQuote(cwd)}` : "cd"} && printf '%s\\n%s' "$HOME" "$(pwd)"`;
	// Bounded probe: an unreachable environment must not hang /env or session start.
	const [home, resolved] = (await exec(target, script, { timeoutMs: 15_000 })).toString().split("\n");
	return { target, cwd: resolved, home };
}

function serialize(state: EnvState): PersistedState {
	switch (state.kind) {
		case "remote": return { environment: formatEnvironment(state.env), home: state.env.home };
		case "unavailable": return { environment: null, error: state.error };
		case "local": return { environment: null };
		default: return assertNever(state);
	}
}

function deserialize(data: unknown): Environment | null {
	const record = data as Partial<{ environment: string | null; home: string }> | undefined;
	if (!record?.environment || typeof record.home !== "string") return null;
	try {
		const { target, path: cwd } = parseEnvironment(record.environment);
		return cwd ? { target, cwd, home: record.home } : null;
	} catch {
		return null;
	}
}

function unavailableMessage(spec: string, reason: string): string {
	return `Execution environment ${spec} is unavailable.\n${reason.trim().replace(/^/gm, "  ")}\nUse /env to select a working environment, or /env off to run locally.`;
}

function findPersisted(entries: SessionEntry[]): { found: boolean; state: EnvState } {
	const entry = entries.filter((item) => item.type === "custom" && item.customType === ENTRY_TYPE).pop();
	if (!entry) return { found: false, state: LOCAL };
	const env = deserialize(entry.data);
	if (env) return { found: true, state: { kind: "remote", env } };
	const record = entry.data as { environment?: unknown; error?: unknown } | undefined;
	if (typeof record?.error === "string") return { found: true, state: { kind: "unavailable", error: record.error } };
	if (record?.environment !== undefined && record.environment !== null) {
		const spec = typeof record.environment === "string" ? record.environment : String(record.environment);
		return { found: true, state: { kind: "unavailable", error: unavailableMessage(spec, `Invalid environment: ${spec}. Use ${USAGE}.`) } };
	}
	return { found: true, state: LOCAL };
}

function parseJobRecord(data: unknown): JobRecord | null {
	if (typeof data !== "object" || data === null) return null;
	const event = "event" in data ? data.event : undefined;
	const pgid = "pgid" in data ? data.pgid : undefined;
	const log = "log" in data ? data.log : undefined;
	if (typeof pgid !== "number" || typeof log !== "string") return null;
	const id = "id" in data && typeof data.id === "string" ? data.id : log;
	if (event === "ended") return { event: "ended", id, pgid, log };
	if (event === "started" && "command" in data && typeof data.command === "string") {
		const hasEnvironment = "environment" in data && data.environment !== undefined;
		const environment = hasEnvironment ? (typeof data.environment === "string" ? data.environment : "") : undefined;
		return { event: "started", id, pgid, log, command: data.command, ...(hasEnvironment && { environment }) };
	}
	return null;
}

function sshHosts(): string[] {
	try {
		const content = fs.readFileSync(path.join(os.homedir(), ".ssh", "config"), "utf-8");
		const hosts = new Set<string>();
		for (const line of content.split(/\r?\n/)) {
			const match = line.trim().match(/^Host\s+(.+)$/i);
			if (!match) continue;
			for (const host of match[1].split(/\s+/)) if (host && !/[*?!]/.test(host)) hosts.add(host);
		}
		return [...hosts].sort();
	} catch {
		return [];
	}
}

function runningContainers(): string[] {
	try {
		return execFileSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf-8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })
			.split("\n")
			.filter(Boolean)
			.sort();
	} catch {
		return [];
	}
}

function formatList(items: string[]): string {
	if (items.length <= 2) return items.join(" and ");
	return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

export default function (pi: ExtensionAPI) {
	pi.registerFlag("env", { description: `Execution environment: ${USAGE}`, type: "string" });

	const initialCwd = process.cwd();
	const jobs = new Jobs((text, details) => pi.sendMessage<BashResultDetails>(
		{ customType: MESSAGE_TYPE, content: text, display: true, details },
		{ deliverAs: "steer", triggerTurn: true },
	), (record) => pi.appendEntry<JobRecord>(JOB_ENTRY_TYPE, record));
	// Answered so that an idle session is not shut down while commands run.
	pi.events.on("session:busy", (query) => {
		if (jobs.list().some((job) => job.status === "running")) (query as { busy: boolean }).busy = true;
	});
	let backgroundAfterSecs = DEFAULT_BACKGROUND_AFTER_SECS;
	let shellPath: string | undefined;
	let shellCommandPrefix: string | undefined;
	let envState: EnvState = LOCAL;
	let sessionId: string | undefined;
	/** The project context files last read in each environment and directory, for a turn that cannot read them. */
	const contexts = new Map<string, Array<{ path: string; content: string }>>();
	// An Agent that pi-agents creates runs in this environment, and its `cwd` is a path there.
	pi.events.on("agent:spawn", (data) => {
		const child = data as { spawnerId: string; disown: boolean; cwd?: string; entries: { customType: string; data: unknown }[]; error?: string };
		if (child.spawnerId !== sessionId || envState.kind === "local") return;
		if (child.disown) {
			child.error = "An Agent in an execution environment cannot disown an Agent.";
			return;
		}
		switch (envState.kind) {
			case "unavailable":
				child.entries.push({ customType: ENTRY_TYPE, data: serialize(envState) });
				return;
			case "remote": {
				const env = child.cwd !== undefined
					? { ...envState.env, cwd: path.posix.resolve(envState.env.cwd, expandHome(child.cwd, envState.env.home)) }
					: envState.env;
				child.entries.push({ customType: ENTRY_TYPE, data: serialize({ kind: "remote", env }) });
				child.cwd = undefined;
				return;
			}
			default:
				return assertNever(envState);
		}
	});

	const current = (): Environment | null => {
		switch (envState.kind) {
			case "local": return null;
			case "remote": return envState.env;
			case "unavailable": throw new Error(envState.error);
			default: return assertNever(envState);
		}
	};

	const toolList = () => formatList([...ENV_TOOLS.filter((name) => pi.getActiveTools().includes(name)), "user ! commands"]);

	const updateStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (envState.kind !== "remote") return ctx.ui.setStatus("env", undefined);
		const { env } = envState;
		const label = env.target.backend === "ssh" ? "SSH" : "Docker";
		ctx.ui.setStatus("env", ctx.ui.theme.fg("accent", `${label}: ${formatAddress(env.target)}:${env.cwd}`));
	};

	/** Switches the environment and stops the commands started in the one left. */
	const setState = (next: EnvState, ctx: ExtensionContext) => {
		const previous = envState.kind === "remote" ? envState.env.target : undefined;
		const nextTarget = next.kind === "remote" ? next.env.target : undefined;
		envState = next;
		if (!sameTarget(previous, nextTarget)) jobs.stopOutside(nextTarget);
		updateStatus(ctx);
	};

	const persist = (ctx: ExtensionContext) => {
		const saved = findPersisted(ctx.sessionManager.getBranch() as SessionEntry[]);
		const same = saved.found && JSON.stringify(serialize(saved.state)) === JSON.stringify(serialize(envState));
		if (!same) pi.appendEntry(ENTRY_TYPE, serialize(envState));
	};

	// Without a UI too, where Pi's does nothing and a command run as a tool call, as by pi-control's commands, returns it.
	const notify = (ctx: ExtensionContext, message: string, type: "info" | "error" = "info") => ctx.ui.notify(message, type);

	const announceEnabled = (ctx: ExtensionContext, env: Environment) => {
		notify(ctx, `Execution environment enabled: ${formatEnvironment(env)} (disable: /env off)`);
	};

	const restore = (ctx: ExtensionContext) => {
		const saved = findPersisted(ctx.sessionManager.getBranch() as SessionEntry[]);
		setState(saved.state, ctx);
	};

	/** Reports the background commands of the branch without a notification in the session, in one notification without a turn. */
	const reportLost = async (ctx: ExtensionContext) => {
		const lost = new Map<string, JobRecord & { event: "started" }>();
		for (const entry of ctx.sessionManager.getBranch() as SessionEntry[]) {
			if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE && typeof entry.details === "object" && entry.details !== null) {
				const id = "id" in entry.details && typeof entry.details.id === "string" ? entry.details.id : undefined;
				if (id) {
					lost.delete(id);
				} else {
					const pgid = "pgid" in entry.details && typeof entry.details.pgid === "number" ? entry.details.pgid : undefined;
					const command = "command" in entry.details && typeof entry.details.command === "string" ? entry.details.command : undefined;
					for (const [key, record] of lost) {
						if (record.pgid !== pgid || record.command !== command) continue;
						lost.delete(key);
						break;
					}
				}
			}
			if (entry.type !== "custom" || entry.customType !== JOB_ENTRY_TYPE) continue;
			const record = parseJobRecord(entry.data);
			if (!record) continue;
			if (record.event === "started") lost.set(record.id, record);
			else lost.delete(record.id);
		}
		if (lost.size === 0) return;
		const results = await Promise.all([...lost.values()].map(async ({ pgid, log, command, environment }) => {
			let kept = false;
			try {
				const target = environment !== undefined ? parseEnvironment(environment).target : undefined;
				kept = await run(target, `test -f ${shellQuote(log)}`, { signal: AbortSignal.timeout(10_000) }).then((code) => code === 0, () => false);
			} catch {}
			return `<${MESSAGE_TYPE} pgid="${pgid}" status="unknown">\nCommand: ${titleOf(command)}\n${LOST_RESULT}${kept ? `\nFull output: ${log}` : ""}\n</${MESSAGE_TYPE}>`;
		}));
		pi.sendMessage({ customType: MESSAGE_TYPE, content: results.join("\n\n"), display: true }, { deliverAs: "steer", triggerTurn: false });
		for (const { id, pgid, log } of lost.values()) pi.appendEntry<JobRecord>(JOB_ENTRY_TYPE, { event: "ended", id, pgid, log });
	};

	const base = {
		read: createReadToolDefinition(initialCwd),
		write: createWriteToolDefinition(initialCwd),
		edit: createEditToolDefinition(initialCwd),
		bash: createBashToolDefinition(initialCwd),
		grep: createGrepToolDefinition(initialCwd),
		find: createFindToolDefinition(initialCwd),
		ls: createLsToolDefinition(initialCwd),
	};

	const withPath = <T extends { path?: string }>(params: T, env: Environment): T =>
		params.path === undefined ? params : { ...params, path: expandHome(params.path, env.home) };

	pi.registerTool({
		...base.read,
		async execute(id, params, signal, onUpdate, ctx) {
			const env = current();
			if (!env) return createReadToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
			const tool = createReadToolDefinition(env.cwd, { operations: createReadOperations({ target: env.target, signal }) });
			return tool.execute(id, withPath(params, env), signal, onUpdate, { ...ctx, cwd: env.cwd });
		},
	});

	pi.registerTool({
		...base.write,
		async execute(id, params, signal, onUpdate, ctx) {
			const env = current();
			if (!env) return createWriteToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
			const tool = createWriteToolDefinition(env.cwd, { operations: createWriteOperations({ target: env.target, signal }) });
			return tool.execute(id, withPath(params, env), signal, onUpdate, { ...ctx, cwd: env.cwd });
		},
	});

	pi.registerTool({
		...base.edit,
		async execute(id, params, signal, onUpdate, ctx) {
			const env = current();
			if (!env) return createEditToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
			const tool = createEditToolDefinition(env.cwd, { operations: createEditOperations({ target: env.target, signal }) });
			return tool.execute(id, withPath(params, env), signal, onUpdate, { ...ctx, cwd: env.cwd });
		},
	});

	const describeBash = () => `${base.bash.description.replace("Optionally provide a timeout in seconds.", `$& Without one, a command still running after ${backgroundAfterSecs} seconds moves to the background.`)} When a background command ends, you receive a notification with the result.`;
	const bash = {
		...base.bash,
		description: describeBash(),
		parameters: Type.Object({
			...base.bash.parameters.properties,
			background: Type.Optional(Type.Boolean({ description: "Whether to return at once and run the command in the background (default: false)" })),
		}),
		async execute(id: string, params: { command: string; timeout?: number; background?: boolean }, signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionToolContext) {
			const env = current();
			// Pi numbers the calls another tool makes `<calling id>/<n>`.
			const nested = id.includes("/");
			if (params.background && nested) throw new Error("`background` is not available in nested tool calls.");
			// A command with a timeout stays in the foreground until it ends or times out.
			const moveAfterMs = params.background ? 0 : nested || params.timeout !== undefined ? undefined : backgroundAfterSecs * 1000;
			const options = { moveAfterMs, started: params.background, commandPrefix: shellCommandPrefix, ...(!env && { shell: localShell() }) };
			return executeBash(jobs, env?.target, env?.cwd ?? ctx.cwd, options, [id, params, signal, onUpdate, env ? { ...ctx, cwd: env.cwd } : ctx]);
		},
		renderResult: renderBashResult(base.bash.renderResult!),
	};
	pi.registerTool(bash);
	const ui = registerJobsUi(pi, jobs, bash);

	const localShell = () => {
		const { shell, args } = getShellConfig(shellPath);
		return [shell, ...args];
	};

	pi.registerTool({
		...base.grep,
		defaultActive: false,
		async execute(id, params, signal, onUpdate, ctx) {
			const env = current();
			if (!env) return createGrepToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
			const searchPath = path.posix.resolve(env.cwd, expandHome((params.path || ".").replace(/^@/, "") || ".", env.home));
			return grep(env.target, searchPath, params, signal, env.cwd);
		},
	});

	pi.registerTool({
		...base.find,
		defaultActive: false,
		async execute(id, params, signal, onUpdate, ctx) {
			const env = current();
			if (!env) return createFindToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
			const tool = createFindToolDefinition(env.cwd, { operations: createFindOperations({ target: env.target, signal }) });
			const result = await tool.execute(id, withPath(params, env), signal, onUpdate, { ...ctx, cwd: env.cwd });
			// Pi's notice of the limit for operations lacks the hint its own fd gives.
			const limit = result.details?.resultLimitReached;
			const [part] = result.content;
			if (limit && part?.type === "text") {
				const end = part.text.lastIndexOf(`\n\n[${limit} results limit reached`) + `\n\n[${limit} results limit reached`.length;
				part.text = `${part.text.slice(0, end)}. Use limit=${limit * 2} for more, or refine pattern${part.text.slice(end)}`;
			}
			return result;
		},
	});

	pi.registerTool({
		...base.ls,
		defaultActive: false,
		async execute(id, params, signal, onUpdate, ctx) {
			const env = current();
			if (!env) return createLsToolDefinition(ctx.cwd).execute(id, params, signal, onUpdate, ctx);
			const tool = createLsToolDefinition(env.cwd, { operations: createLsOperations({ target: env.target, signal }) });
			return tool.execute(id, withPath(params, env), signal, onUpdate, { ...ctx, cwd: env.cwd });
		},
	});

	pi.registerCommand("env", {
		description: "Show or switch the execution environment. Use `/env off` to return to local execution.",
		getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
			const trimmed = prefix.trim();
			const items: AutocompleteItem[] = [{ value: "off", label: "off", description: "Return to local execution" }];
			if (envState.kind === "remote") items.push({ value: formatEnvironment(envState.env), label: formatTarget(envState.env.target), description: `Current environment (${envState.env.cwd})` });
			if ("docker:".startsWith(trimmed) || trimmed.startsWith("docker:")) {
				for (const name of runningContainers()) items.push({ value: `docker:${name}`, label: `docker:${name}`, description: "Running container" });
			}
			if ("ssh:".startsWith(trimmed) || trimmed.startsWith("ssh:")) {
				for (const host of sshHosts()) items.push({ value: `ssh:${host}`, label: `ssh:${host}`, description: "Host from ~/.ssh/config" });
			}
			const unique = items.filter((item, index) => items.findIndex((other) => other.value === item.value) === index);
			const filtered = unique.filter((item) => !trimmed || item.value.startsWith(trimmed));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const spec = args?.trim() ?? "";
			if (!spec) {
				switch (envState.kind) {
					case "remote": notify(ctx, `Execution environment: ${formatEnvironment(envState.env)} (disable: /env off)`); break;
					case "unavailable": notify(ctx, envState.error); break;
					case "local": notify(ctx, `Execution environment: off. Enable with /env ${USAGE}.`); break;
					default: assertNever(envState);
				}
				return;
			}
			// Not while a turn works, whose tools would go on in the other environment, unless the model runs it as a tool call,
			// as through pi-control's commands, which run in order with the message's other calls: the tools after it go there.
			const busy = () => !ctx.isIdle() && !(ctx as { toolCallId?: string }).toolCallId && (notify(ctx, "Wait for the current response to finish before switching the execution environment.", "error"), true);
			if (busy()) return;
			if (spec === "off") {
				if (envState.kind === "local") return;
				setState(LOCAL, ctx);
				persist(ctx);
				notify(ctx, "Execution environment disabled. Tools now execute locally.");
				return;
			}
			let env: Environment;
			try {
				env = await resolveEnvironment(spec);
			} catch (error) {
				notify(ctx, `Failed to enable execution environment: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			// Looked at again, as a turn may have started while the environment was reached.
			if (busy()) return;
			setState({ kind: "remote", env }, ctx);
			persist(ctx);
			// As the system prompt says it, which this turn still has as it was.
			notify(ctx, `Execution environment enabled: ${formatEnvironment(env)}. ${toolList()} now execute there.`);
		},
	});

	pi.on("session_start", async (event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
		const settings = SettingsManager.create(ctx.cwd, getAgentDir());
		shellPath = settings.getShellPath();
		shellCommandPrefix = settings.getShellCommandPrefix();
		const seconds = (settings.getSettings() as Record<string, any>)[SETTINGS_KEY]?.backgroundAfterSecs;
		const valid = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0;
		backgroundAfterSecs = valid ? seconds : DEFAULT_BACKGROUND_AFTER_SECS;
		// The description names the setting's seconds.
		if (bash.description !== describeBash()) {
			bash.description = describeBash();
			pi.registerTool(bash);
		}
		jobs.open();
		ui.start(ctx);
		await reportLost(ctx);
		const flag = pi.getFlag("env");
		const persisted = findPersisted(ctx.sessionManager.getBranch() as SessionEntry[]);
		if (typeof flag === "string" && flag.trim() && (event.reason === "startup" || event.reason === "new" || !persisted.found)) {
			try {
				const env = await resolveEnvironment(flag);
				setState({ kind: "remote", env }, ctx);
				persist(ctx);
				if (event.reason === "startup") announceEnabled(ctx, env);
				return;
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const message = unavailableMessage(flag, reason);
				setState({ kind: "unavailable", error: message }, ctx);
				persist(ctx);
				notify(ctx, message, "error");
				return;
			}
		}
		restore(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => restore(ctx));

	pi.on("session_shutdown", async () => {
		envState = LOCAL;
		ui.stop();
		await jobs.shutdown();
	});

	pi.on("user_bash", () => {
		const env = current();
		if (!env) return;
		const ops = createUserBashOperations(jobs, env.target);
		return { operations: { exec: (command, _cwd, options) => ops.exec(command, env.cwd, options) } };
	});

	pi.on("before_agent_start", async (event) => {
		if (envState.kind !== "remote") return;
		const { env } = envState;
		const options = event.systemPromptOptions;
		options.cwd = env.cwd;
		const key = formatEnvironment(env);
		const agentDir = path.resolve(getAgentDir());
		const global = options.contextFiles.filter((file) => path.dirname(file.path) === agentDir);
		let project = contexts.get(key) ?? [];
		let reason: string | undefined;
		try {
			await reach(env.target);
			project = await loadContextFiles(env.target, env.cwd);
			contexts.set(key, project);
		} catch {
			// Whether it failed as the environment did, which `reach` then answers with at once.
			reason = await reach(env.target).then(() => undefined, (error) => error instanceof Error ? error.message : String(error));
		}
		options.sections.env = reason === undefined
			? `Execution environment: ${formatTarget(env.target)}. ${toolList()} execute there; other tools run locally.\n/env off switches them back to local execution.`
			: `Execution environment: ${formatTarget(env.target)}, which cannot be reached now: ${reason}\n${toolList()} execute there and fail until it can be reached; other tools run locally.\n/env off switches them back to local execution.`;
		options.contextFiles = [...global, ...project];
	});
}
