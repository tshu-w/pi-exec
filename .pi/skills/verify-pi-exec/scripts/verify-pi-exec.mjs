#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "../../../..");
const EXTENSION_PATH = join(REPO_ROOT, "src/index.ts");
const MARKER_FILE = ".verify-pi-exec-run";
const DEFAULT_WIDTH = 100;
const DEFAULT_ROWS = 30;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isSafePgid = (pgid) => Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid && pgid !== process.ppid;

function parseArgs(argv) {
	const [cmd, ...rest] = argv;
	const flags = {};
	for (let i = 0; i < rest.length; i++) {
		const token = rest[i];
		if (!token.startsWith("--")) continue;
		const key = token.slice(2);
		const next = rest[i + 1];
		if (next === undefined || next.startsWith("--")) flags[key] = true;
		else { flags[key] = next; i++; }
	}
	return { cmd, flags };
}

function readJson(filePath, fallback = null) {
	try { return JSON.parse(readFileSync(filePath, "utf8")); } catch { return fallback; }
}

function psGroup(pgid) {
	if (!Number.isInteger(pgid) || pgid <= 1) throw new Error(`Invalid pgid: ${pgid}`);
	const out = execFileSync("ps", ["-axo", "pid=,pgid=,stat=,comm="], { encoding: "utf8" });
	const members = [];
	for (const line of out.split("\n")) {
		const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
		if (!m) continue;
		const p = Number(m[1]), g = Number(m[2]);
		if (g === pgid) members.push({ pid: p, pgid: g, stat: m[3], comm: m[4] });
	}
	return { pgid, alive: members.length > 0, members };
}

function rpcCall(socketPath, op, args = {}, timeoutMs = 30_000) {
	return new Promise((resolvePromise, rejectPromise) => {
		const sock = net.createConnection(socketPath);
		let buf = "", settled = false;
		const timer = setTimeout(() => {
			if (!settled) { settled = true; sock.destroy(); rejectPromise(new Error(`RPC timeout (${op})`)); }
		}, timeoutMs);
		sock.on("error", (err) => {
			if (!settled) { settled = true; clearTimeout(timer); rejectPromise(err); }
		});
		sock.on("connect", () => sock.write(`${JSON.stringify({ op, args })}\n`));
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const idx = buf.indexOf("\n");
			if (idx === -1) return;
			settled = true;
			clearTimeout(timer);
			sock.end();
			try {
				const res = JSON.parse(buf.slice(0, idx));
				if (res.ok) resolvePromise(res.data);
				else rejectPromise(new Error(res.error || "RPC error"));
			} catch (e) { rejectPromise(e); }
		});
	});
}

function decodeKey(key) {
	const table = {
		enter: "\r",
		escape: "\x1b",
		esc: "\x1b",
		"ctrl+c": "\x03",
		"ctrl+o": "\x0f",
		up: "\x1b[A",
		down: "\x1b[B",
		backspace: "\x7f",
		tab: "\t",
	};
	return table[key.toLowerCase()] ?? key;
}

async function runDaemon(runDir) {
	const pi = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const tuiPkg = await import("@earendil-works/pi-tui");

	pi.initTheme();
	const theme = globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")];
	const keybindings = new tuiPkg.KeybindingsManager({
		...tuiPkg.TUI_KEYBINDINGS,
		"app.interrupt": { defaultKeys: "escape" },
		"app.clear": { defaultKeys: "ctrl+c" },
		"app.tools.expand": { defaultKeys: "ctrl+o" },
	});
	tuiPkg.setKeybindings(keybindings);

	const cwd = join(runDir, "cwd");
	const agentDir = join(runDir, "agent");
	const sessionsDir = join(runDir, "sessions");
	const socketPath = join(runDir, "ctrl.sock");
	const trackedPath = join(runDir, "tracked-pgids.json");
	const trackedPgids = new Set();
	const saveTracked = () => writeFileSync(trackedPath, JSON.stringify([...trackedPgids]));
	saveTracked();

	const uiNotifications = [];
	const statuses = {};
	const widgets = new Map();
	let activeCustom = null;
	let pendingCommand = null;

	const virtualTui = {
		terminal: { rows: DEFAULT_ROWS, columns: DEFAULT_WIDTH },
		requestRender() {},
	};

	const renderLines = (comp, width = DEFAULT_WIDTH) => {
		if (!comp) return [];
		return comp.render(width).map((l) => tuiPkg.stripTerminalSequences(l).trimEnd());
	};

	const renderWidget = (width = DEFAULT_WIDTH) => {
		const entry = widgets.get("pi-exec");
		if (!entry) return null;
		if (Array.isArray(entry)) return entry.join("\n");
		const comp = entry(virtualTui, theme);
		const text = renderLines(comp, width).join("\n").trim();
		comp.dispose?.();
		return text || null;
	};

	const uiContext = {
		theme,
		notify(message, type = "info") { uiNotifications.push({ message, type, at: Date.now() }); },
		setStatus(key, text) {
			if (text === undefined) delete statuses[key];
			else statuses[key] = tuiPkg.stripTerminalSequences(text);
		},
		setWidget(key, content) {
			if (content === undefined) widgets.delete(key);
			else widgets.set(key, content);
		},
		async custom(factory, options = {}) {
			return new Promise((resolveCustom, rejectCustom) => {
				const finish = (value) => {
					if (activeCustom && activeCustom.resolve === finish) {
						try { activeCustom.component.dispose?.(); } catch {}
						activeCustom = null;
					}
					resolveCustom(value);
				};
				Promise.resolve(factory(virtualTui, theme, keybindings, finish)).then((component) => {
					if ("focused" in component) component.focused = true;
					activeCustom = { component, resolve: finish, overlay: Boolean(options.overlay) };
				}, rejectCustom);
			});
		},
		onTerminalInput: () => () => {},
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		editor: async () => undefined,
		setWorkingMessage() {},
		setWorkingVisible() {},
		setWorkingIndicator() {},
		setHiddenThinkingLabel() {},
		setFooter() {},
		setHeader() {},
		setTitle() {},
		pasteToEditor() {},
		setEditorText() {},
		getEditorText: () => "",
		setToolsExpanded() {},
		getToolsExpanded: () => false,
	};

	const eventBus = pi.createEventBus();
	const faux = ai.fauxProvider({ provider: "faux", models: [{ id: "verify-model" }], tokensPerSecond: 0 });
	faux.setResponses(Array.from({ length: 200 }, () => () => ai.fauxAssistantMessage("ok")));
	const modelRuntime = await pi.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null });
	modelRuntime.registerNativeProvider(faux.provider);
	const settingsManager = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	const resourceLoader = new pi.DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		additionalExtensionPaths: [EXTENSION_PATH],
		eventBus,
	});
	await resourceLoader.reload();

	const { session } = await pi.createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		modelRuntime,
		model: faux.getModel(),
		sessionManager: pi.SessionManager.create(cwd, sessionsDir),
		tools: ["bash"],
	});
	await session.bindExtensions({ uiContext, mode: "interactive" });

	const textOf = (content) => typeof content === "string"
		? content
		: content.filter((b) => b.type === "text").map((b) => b.text).join("\n");

	const isSessionBusy = () => {
		const query = { busy: false };
		eventBus.emit("session:busy", query);
		return query.busy;
	};

	const bashResults = () => session.messages
		.filter((m) => m.role === "custom" && m.customType === "bash-result")
		.map((m) => {
			let rendered = null;
			const renderer = session.extensionRunner.getMessageRenderer("bash-result");
			if (renderer) {
				const comp = renderer(m, { expanded: false, outputPad: 0 }, theme);
				if (comp) rendered = renderLines(comp).join("\n");
			}
			return { text: textOf(m.content), details: m.details ?? null, rendered };
		});

	const snapshot = (width = DEFAULT_WIDTH) => ({
		modalOpen: Boolean(activeCustom),
		overlay: Boolean(activeCustom?.overlay),
		screen: activeCustom ? renderLines(activeCustom.component, width).join("\n") : null,
		widget: renderWidget(width),
		statuses: { ...statuses },
		uiNotifications: [...uiNotifications],
		sessionBusy: isSessionBusy(),
		bashResultCount: bashResults().length,
		trackedPgids: [...trackedPgids],
	});

	let shuttingDown = false;
	const shutdownAll = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		if (activeCustom) activeCustom.resolve(undefined);
		await session.extensionRunner.emit({ type: "session_shutdown" });
		session.dispose();
	};

	const handlers = {
		doctor() {
			const bashDef = session.getToolDefinition("bash");
			const commands = session.extensionRunner.getRegisteredCommands().map((c) => c.invocationName);
			return {
				ok: Boolean(bashDef && commands.includes("jobs") && commands.includes("env")),
				pid: process.pid,
				runDir,
				cwd,
				tmpDir: process.env.TMPDIR,
				agentDir,
				extensionPaths: session.extensionRunner.getExtensionPaths(),
				bashHasBackgroundParam: Boolean(bashDef?.parameters?.properties?.background),
				bashDescription: bashDef?.description ?? null,
				commands,
				sessionBusy: isSessionBusy(),
				widget: renderWidget(),
				trackedPgids: [...trackedPgids],
			};
		},
		state(args) {
			return snapshot(Number(args.width) || DEFAULT_WIDTH);
		},
		async bash(args) {
			const id = args.nested ? `parent/${Math.random().toString(36).slice(2)}` : `verify-${Math.random().toString(36).slice(2)}`;
			const ac = new AbortController();
			const abortTimer = args.abortAfterMs ? setTimeout(() => ac.abort(), Number(args.abortAfterMs)) : null;
			const params = { command: String(args.cmd) };
			if (args.background) params.background = true;
			if (args.timeout !== undefined) params.timeout = Number(args.timeout);
			let lastUpdate = null;
			try {
				const res = await session.getToolDefinition("bash").execute(
					id,
					params,
					ac.signal,
					(u) => { lastUpdate = u; },
					session.extensionRunner.createToolContext(id, ac.signal),
				);
				const pgid = res?.details?.pgid;
				if (isSafePgid(pgid)) { trackedPgids.add(pgid); saveTracked(); }
				return {
					ok: true,
					text: textOf(res.content),
					details: res.details ?? null,
					structuredContent: res.structuredContent ?? null,
					widget: renderWidget(),
					sessionBusy: isSessionBusy(),
				};
			} catch (err) {
				return {
					ok: false,
					error: err instanceof Error ? err.message : String(err),
					lastUpdateDetails: lastUpdate?.details ?? null,
					widget: renderWidget(),
					sessionBusy: isSessionBusy(),
				};
			} finally {
				if (abortTimer) clearTimeout(abortTimer);
			}
		},
		async waitNotifications(args) {
			const count = Number(args.count ?? 1);
			const timeoutMs = Number(args.timeoutMs ?? 20_000);
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				const found = bashResults();
				if (found.length >= count) return { count: found.length, notifications: found };
				if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} notifications (have ${found.length})`);
				await sleep(50);
			}
		},
		async jobsOpen(args) {
			const width = Number(args.width) || DEFAULT_WIDTH;
			if (activeCustom) return snapshot(width);
			const beforeNotes = uiNotifications.length;
			let settled = false;
			pendingCommand = session.prompt("/jobs").finally(() => { settled = true; });
			const deadline = Date.now() + 2000;
			while (!activeCustom && !settled && uiNotifications.length === beforeNotes && Date.now() < deadline) {
				await sleep(25);
			}
			await sleep(30);
			return snapshot(width);
		},
		jobsScreen(args) {
			return snapshot(Number(args.width) || DEFAULT_WIDTH);
		},
		async jobsKey(args) {
			const width = Number(args.width) || DEFAULT_WIDTH;
			if (!activeCustom) throw new Error("No active /jobs UI modal");
			const prev = activeCustom;
			const raw = decodeKey(String(args.key));
			for (const ch of raw.length > 1 && !raw.startsWith("\x1b") ? [...raw] : [raw]) {
				if (!activeCustom) break;
				activeCustom.component.handleInput(ch);
			}
			const waitMs = Number(args.waitMs ?? 150);
			const deadline = Date.now() + Math.max(waitMs, 50);
			while (activeCustom === prev && Date.now() < deadline) await sleep(25);
			if (activeCustom !== prev) {
				// Allow transition from selector list to job viewer overlay
				const t2 = Date.now() + 200;
				while (!activeCustom && Date.now() < t2) await sleep(20);
			}
			if (waitMs > 0) await sleep(Math.min(waitMs, 300));
			return snapshot(width);
		},
		async env(args) {
			const line = args.args ? `/env ${args.args}` : "/env";
			await session.prompt(line);
			return snapshot();
		},
		async reload() {
			await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
			return { ...snapshot(), notifications: bashResults() };
		},
		async shutdown() {
			if (activeCustom) activeCustom.resolve(undefined);
			await session.extensionRunner.emit({ type: "session_shutdown" });
			return snapshot();
		},
		async exit() {
			setImmediate(async () => {
				await shutdownAll();
				server.close();
				try { rmSync(socketPath, { force: true }); } catch {}
				process.exit(0);
			});
			return { exiting: true };
		},
	};

	try { rmSync(socketPath, { force: true }); } catch {}
	const server = net.createServer((sock) => {
		let buf = "";
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const idx = buf.indexOf("\n");
			if (idx === -1) return;
			const line = buf.slice(0, idx);
			buf = buf.slice(idx + 1);
			(async () => {
				try {
					const { op, args } = JSON.parse(line);
					const fn = handlers[op];
					if (!fn) throw new Error(`Unknown op: ${op}`);
					const data = await fn(args ?? {});
					sock.end(`${JSON.stringify({ ok: true, data })}\n`);
				} catch (err) {
					sock.end(`${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
				}
			})();
		});
	});

	for (const sig of ["SIGINT", "SIGTERM"]) {
		process.on(sig, () => {
			void shutdownAll().finally(() => {
				server.close();
				try { rmSync(socketPath, { force: true }); } catch {}
				process.exit(0);
			});
		});
	}

	await new Promise((res, rej) => {
		server.once("error", rej);
		server.listen(socketPath, res);
	});
}

async function cmdLaunch(flags) {
	const runDir = resolve(String(flags["run-dir"] || ""));
	if (!flags["run-dir"]) throw new Error("--run-dir is required");
	const socketPath = join(runDir, "ctrl.sock");
	if (Buffer.byteLength(socketPath) > 100) throw new Error(`Socket path exceeds 100 bytes: ${socketPath}`);
	const bgAfter = Number(flags["bg-after"] ?? 1);
	if (!Number.isFinite(bgAfter) || bgAfter <= 0) throw new Error("--bg-after must be a positive number");

	for (const sub of ["home", "tmp", "agent", "cwd", "sessions", "config", "data", "state", "cache"]) {
		mkdirSync(join(runDir, sub), { recursive: true, mode: 0o700 });
	}
	writeFileSync(join(runDir, MARKER_FILE), "verify-pi-exec\n");
	writeFileSync(join(runDir, "agent/settings.json"), JSON.stringify({ "pi-exec": { backgroundAfterSecs: bgAfter } }, null, 2));

	const logPath = join(runDir, "daemon.log");
	const env = {
		PATH: process.env.PATH,
		LANG: process.env.LANG || "en_US.UTF-8",
		HOME: join(runDir, "home"),
		TMPDIR: join(runDir, "tmp"),
		PI_CODING_AGENT_DIR: join(runDir, "agent"),
		PI_OFFLINE: "1",
		XDG_CONFIG_HOME: join(runDir, "config"),
		XDG_DATA_HOME: join(runDir, "data"),
		XDG_STATE_HOME: join(runDir, "state"),
		XDG_CACHE_HOME: join(runDir, "cache"),
	};

	const child = spawn(process.execPath, [SCRIPT_PATH, "_daemon", "--run-dir", runDir], {
		cwd: join(runDir, "cwd"),
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
	child.unref();

	writeFileSync(join(runDir, "daemon.json"), JSON.stringify({
		pid: child.pid,
		socket: socketPath,
		runDir,
		cwd: join(runDir, "cwd"),
		tmpDir: join(runDir, "tmp"),
		agentDir: join(runDir, "agent"),
		bgAfter,
		extensionPath: EXTENSION_PATH,
		startedAt: new Date().toISOString(),
	}, null, 2));

	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		if (existsSync(socketPath)) {
			try {
				const doc = await rpcCall(socketPath, "doctor", {}, 3000);
				if (doc.ok) {
					if (stderr) writeFileSync(logPath, stderr);
					child.stdout.destroy();
					child.stderr.destroy();
					return doc;
				}
			} catch {}
		}
		if (child.exitCode !== null) throw new Error(`Daemon exited (${child.exitCode}): ${stderr.trim()}`);
		await sleep(50);
	}
	throw new Error(`Daemon failed to become ready: ${stderr.trim()}`);
}

async function cmdCleanup(flags) {
	const runDir = resolve(String(flags["run-dir"] || ""));
	if (!flags["run-dir"]) throw new Error("--run-dir is required");
	if (!existsSync(runDir)) return { cleaned: true, alreadyAbsent: true, runDir };
	if (!existsSync(join(runDir, MARKER_FILE))) {
		throw new Error(`Refusing to remove ${runDir}: missing ${MARKER_FILE}`);
	}

	const meta = readJson(join(runDir, "daemon.json"), {});
	const socketPath = meta?.socket || join(runDir, "ctrl.sock");
	if (existsSync(socketPath)) {
		try { await rpcCall(socketPath, "exit", {}, 3000); } catch {}
	}

	const daemonPid = meta?.pid;
	if (isSafePgid(daemonPid)) {
		const alive = () => { try { process.kill(daemonPid, 0); return true; } catch { return false; } };
		for (let i = 0; i < 30 && alive(); i++) await sleep(100);
		if (alive()) { try { process.kill(daemonPid, "SIGTERM"); } catch {} }
		for (let i = 0; i < 15 && alive(); i++) await sleep(100);
		if (alive()) { try { process.kill(daemonPid, "SIGKILL"); } catch {} }
	}

	const tracked = readJson(join(runDir, "tracked-pgids.json"), []);
	const stoppedPgids = [];
	for (const pgid of Array.isArray(tracked) ? tracked : []) {
		if (!isSafePgid(pgid)) continue;
		const check = () => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
		if (!check()) continue;
		try { process.kill(-pgid, "SIGTERM"); } catch {}
		for (let i = 0; i < 25 && check(); i++) await sleep(10);
		if (check()) { try { process.kill(-pgid, "SIGKILL"); } catch {} }
		stoppedPgids.push(pgid);
	}

	rmSync(runDir, { recursive: true, force: true });
	return { cleaned: true, runDir, stoppedPgids, removedRunDir: !existsSync(runDir) };
}

async function main() {
	const { cmd, flags } = parseArgs(process.argv.slice(2));
	if (cmd === "_daemon") return runDaemon(resolve(String(flags["run-dir"])));

	let out;
	if (cmd === "launch") out = await cmdLaunch(flags);
	else if (cmd === "cleanup") out = await cmdCleanup(flags);
	else if (cmd === "ps-group") out = psGroup(Number(flags.pgid));
	else {
		if (!flags["run-dir"]) throw new Error("--run-dir is required");
		const socketPath = join(resolve(String(flags["run-dir"])), "ctrl.sock");
		const map = {
			doctor: ["doctor", {}],
			state: ["state", { width: flags.width }],
			bash: ["bash", {
				cmd: flags.cmd,
				background: Boolean(flags.background),
				timeout: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
				nested: Boolean(flags.nested),
				abortAfterMs: flags["abort-after-ms"] !== undefined ? Number(flags["abort-after-ms"]) : undefined,
			}],
			"wait-notifications": ["waitNotifications", { count: flags.count, timeoutMs: flags["timeout-ms"] }],
			"jobs-open": ["jobsOpen", { width: flags.width }],
			"jobs-screen": ["jobsScreen", { width: flags.width }],
			"jobs-key": ["jobsKey", { key: flags.key, width: flags.width, waitMs: flags["wait-ms"] }],
			env: ["env", { args: typeof flags.args === "string" ? flags.args : "" }],
			reload: ["reload", {}],
			shutdown: ["shutdown", {}],
		};
		const spec = map[cmd];
		if (!spec) {
			throw new Error(`Usage: verify-pi-exec.mjs <launch|doctor|state|bash|wait-notifications|jobs-open|jobs-screen|jobs-key|env|ps-group|reload|shutdown|cleanup> [options]`);
		}
		out = await rpcCall(socketPath, spec[0], spec[1], Number(flags["timeout-ms"] ?? 30_000) + 5000);
	}

	const json = `${JSON.stringify(out, null, 2)}\n`;
	if (typeof flags.out === "string") {
		mkdirSync(dirname(resolve(flags.out)), { recursive: true });
		writeFileSync(resolve(flags.out), json);
	}
	process.stdout.write(json);
}

main().catch((err) => {
	process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
});
