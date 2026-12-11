import { DEFAULT_MAX_BYTES, DynamicBorder, type ExtensionAPI, type ExtensionContext, formatSize, getSelectListTheme, type KeybindingsManager, keyHint, keyText, type Theme, ToolExecutionComponent, truncateToVisualLines } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Container, type Focusable, fuzzyFilter, Input, type SelectItem, SelectList, Spacer, Text, TruncatedText, type TUI, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type BashResultDetails, jobResult, type Jobs, MESSAGE_TYPE, type StartedJob, titleOf } from "./jobs.ts";

const WIDGET_KEY = "pi-exec";
type ToolResult = Parameters<ToolExecutionComponent["updateResult"]>[0];
type BashDefinition = ConstructorParameters<typeof ToolExecutionComponent>[4];
type TimerState = { startedAt?: number; endedAt?: number; interval?: ReturnType<typeof setInterval> };

const timerOf = (tool: ToolExecutionComponent) => (tool as unknown as { rendererState: TimerState }).rendererState;
const addAll = (parent: { addChild(c: Component): void }, ...children: Component[]) => { for (const c of children) parent.addChild(c); };
const formatDuration = (ms: number) => {
	const s = ms / 1000;
	if (s < 60) return `${s.toFixed(1)}s`;
	const total = Math.floor(s), m = Math.floor(total / 60);
	return m < 60 ? `${m}m ${total % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m ${total % 60}s`;
};

export function renderBashResult<F extends (...args: any[]) => Component>(base: F): F {
	return ((result: any, options: any, theme: Theme, context: any) => {
		const details = result.details as { pgid?: number; fullOutputPath?: string } | undefined;
		if (options.isPartial || details?.pgid === undefined) return base(result, options, theme, context);
		const state = context.state as TimerState;
		clearInterval(state.interval); state.interval = undefined;
		const text = result.content.find((p: { type: string; text?: string }) => p.type === "text")?.text ?? "";
		return new Text(`\n${theme.fg("muted", `${text.startsWith("Command started") ? "Started" : "Moved to the background"} · ${details.fullOutputPath}`)}`, 0, 0);
	}) as F;
}

function renderNotification(text: string, details: BashResultDetails, expanded: boolean, outputPad: number, theme: Theme): Component {
	let output = text.match(/\nOutput:\n\n([\s\S]*)\n<\/bash-result>$/)?.[1] ?? "", ending: string | undefined;
	if (details.status !== "succeeded" && details.status !== ("completed" as string)) {
		const idx = output.lastIndexOf("\n\n");
		ending = output.slice(idx === -1 ? 0 : idx + 2); output = idx === -1 ? "" : output.slice(0, idx);
	}
	const notice = output.lastIndexOf("\n\n[");
	if (details.truncation && details.fullOutputPath && notice !== -1 && output.slice(notice).includes(details.fullOutputPath)) output = output.slice(0, notice);
	const box = new Box(outputPad, 1, (l) => theme.bg("customMessageBg", l));
	box.addChild(new Text(theme.fg("toolTitle", theme.bold(`$ ${titleOf(details.command)}`)) + theme.fg("muted", `  ${details.status}  ${formatDuration(details.seconds * 1000)}`), 0, 0));
	const styled = output.trim() ? output.trim().split("\n").map((l) => theme.fg("toolOutput", l)).join("\n") : "";
	if (styled) {
		let cached: { width: number; lines: readonly string[] } | undefined;
		addAll(box, new Spacer(1), expanded ? new Text(styled, 0, 0) : {
			render(width) {
				if (cached?.width === width) return cached.lines;
				const p = truncateToVisualLines(styled, 5, width, 0, "end");
				const hint = theme.fg("muted", `... (${p.skippedCount} earlier lines,`) + ` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
				return (cached = { width, lines: p.skippedCount > 0 ? [truncateToWidth(hint, width, "..."), ...p.visualLines] : p.visualLines }).lines;
			},
			invalidate() { cached = undefined; },
		});
	}
	if (details.truncation?.truncated && details.fullOutputPath) {
		const t = details.truncation, shown = t.truncatedBy === "lines" ? `Truncated: showing ${t.outputLines} of ${t.totalLines} lines` : `Truncated: ${t.outputLines} lines shown (${formatSize(t.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`;
		addAll(box, new Spacer(1), new Text(theme.fg("warning", `[Full output: ${details.fullOutputPath}. ${shown}]`), 0, 0));
	}
	if (ending) addAll(box, new Spacer(1), new Text(theme.fg("toolOutput", ending), 0, 0));
	return box;
}

function createJobViewer(tui: TUI, theme: Theme, keys: KeybindingsManager, jobs: Jobs, job: StartedJob, def: BashDefinition, cwd: string, done: () => void): Component & Focusable & { dispose(): void } {
	const tool = new ToolExecutionComponent("bash", `job-${job.detached.pgid}`, { command: job.command }, { showImages: false }, def, tui, cwd);
	let expanded = false, scroll = 0, pending: NodeJS.Timeout | undefined;
	const sync = () => {
		const log = job.detached.log;
		if (job.status === "running") {
			const truncation = job.tail.snapshot();
			return tool.updateResult({ content: [{ type: "text", text: truncation.content }], details: { ...(truncation.truncated && { truncation }), fullOutputPath: log } } as ToolResult, true);
		}
		Object.assign(timerOf(tool), { endedAt: job.endedAt });
		const { text, truncation } = jobResult(job);
		tool.updateResult({ content: [{ type: "text", text }], details: { ...(truncation && { truncation }), fullOutputPath: log }, isError: job.status !== "succeeded" } as ToolResult, false);
	};
	Object.assign(timerOf(tool), { startedAt: job.startedAt }); tool.markExecutionStarted(); sync();
	const unsub = jobs.onChange((_, j) => { if (j === job) pending ??= setTimeout(() => { pending = undefined; sync(); tui.requestRender(); }, 100); });
	return {
		focused: false,
		handleInput(data: string) {
			if (keys.matches(data, "app.clear")) return done();
			const page = Math.max(1, tui.terminal.rows - 4), half = Math.ceil(page / 2);
			const delta = ([["tui.altScreen.pageUp", page], ["tui.altScreen.pageDown", -page], ["tui.altScreen.halfPageUp", half], ["tui.altScreen.halfPageDown", -half], ["tui.altScreen.lineUp", 1], ["tui.altScreen.lineDown", -1], ["tui.altScreen.top", Infinity], ["tui.altScreen.bottom", -Infinity]] as const).find(([a]) => keys.matches(data, a))?.[1];
			if (keys.matches(data, "app.interrupt")) void jobs.stop(job, "aborted");
			else if (keys.matches(data, "app.tools.expand")) tool.setExpanded((expanded = !expanded));
			else if (delta !== undefined) scroll = Math.max(0, scroll + delta);
			tui.requestRender();
		},
		handleMouse(e: TuiMouseEvent) { if (e.type !== "wheel" || !e.wheelDelta) return undefined; scroll = Math.max(0, scroll - e.wheelDelta); return { handled: true }; },
		render(width: number) {
			const hints = [...(job.status === "running" ? [keyHint("app.interrupt", "stop")] : []), theme.fg("accent", `${keyText("app.clear")} back`)].join("  ");
			const footer = truncateToWidth(" ".repeat(Math.max(0, width - visibleWidth(hints))) + hints, width);
			const border = new DynamicBorder().render(width), budget = Math.max(1, tui.terminal.rows - border.length - 2), lines = tool.render(width);
			scroll = Math.min(scroll, Math.max(0, lines.length - budget));
			const end = lines.length - scroll;
			return [...border, ...lines.slice(Math.max(0, end - budget), end), " ".repeat(width), footer];
		},
		invalidate: () => tool.invalidate(),
		dispose() { clearTimeout(pending); const t = timerOf(tool); clearInterval(t.interval); t.interval = undefined; unsub(); },
	};
}

function createListSelector(title: string, items: SelectItem[], theme: Theme, keys: KeybindingsManager, onSelect: (v: string) => void, onCancel: () => void): Component & Focusable {
	const root = new Container() as Container & Component & Focusable, input = new Input(), box = new Container();
	let focused = false, list!: SelectList;
	const build = (rows: SelectItem[]) => {
		list = new SelectList(rows, 10, { ...getSelectListTheme(), selectedPrefix: (t) => theme.fg("accent", t), selectedText: (t) => theme.fg("accent", t), description: (t) => theme.fg("muted", t) });
		list.onSelect = (i) => onSelect(i.value); list.onCancel = onCancel;
		box.clear(); box.addChild(list);
	};
	build(items);
	addAll(root, new DynamicBorder(), new Spacer(1), new Text(theme.fg("accent", theme.bold(title)), 1, 0), input, new Spacer(1), box, new DynamicBorder());
	Object.defineProperty(root, "focused", { get: () => focused, set: (v: boolean) => { focused = v; input.focused = v; } });
	root.handleInput = (data: string) => {
		if ((["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const).some((a) => keys.matches(data, a))) return list.handleInput(data);
		input.handleInput(data);
		const q = input.getValue();
		build(q ? fuzzyFilter(items, q, (i) => `${i.label} ${i.value}`) : items);
	};
	return root;
}

export function registerJobsUi(pi: ExtensionAPI, jobs: Jobs, definition: object) {
	let ctx: ExtensionContext | undefined, shown = 0;
	pi.registerMessageRenderer<BashResultDetails>(MESSAGE_TYPE, (msg, { expanded, outputPad }, theme) => {
		const text = typeof msg.content === "string" ? msg.content : msg.content.find((p) => p.type === "text")?.text;
		return msg.details && text !== undefined ? renderNotification(text, msg.details, expanded, outputPad, theme) : undefined;
	});
	const update = () => {
		if (!ctx?.hasUI) return;
		const running = jobs.runningBackgroundCount();
		if (running === shown) return;
		shown = running;
		ctx.ui.setWidget(WIDGET_KEY, running ? (_t, theme) => new TruncatedText(theme.fg("muted", `${running} ${running === 1 ? "command" : "commands"} running · /jobs to view`), 0, 0) : undefined);
	};
	jobs.onChange((c) => { if (c === "status") update(); });
	pi.registerCommand("jobs", {
		description: "View background bash commands",
		handler: async (_args, current) => {
			const list = jobs.list();
			if (!list.length) return current.ui.notify("No background commands.", "info");
			const items: SelectItem[] = list.map((j, i) => ({ value: String(i), label: `$ ${titleOf(j.command)}`, description: `${j.status}  ${formatDuration((j.endedAt ?? Date.now()) - j.startedAt)}` }));
			const idx = await current.ui.custom<string | undefined>((_t, theme, keys, done) => createListSelector("Background commands", items, theme, keys, done, () => done(undefined)));
			const job = idx === undefined ? undefined : list[Number(idx)];
			if (job) await current.ui.custom<void>((tui, theme, keys, done) => createJobViewer(tui, theme, keys, jobs, job, definition as BashDefinition, current.cwd, () => done()), { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "bottom-center" } });
		},
	});
	return {
		start(current: ExtensionContext) { ctx = current; shown = 0; update(); },
		stop() { if (ctx?.hasUI && shown > 0) ctx.ui.setWidget(WIDGET_KEY, undefined); shown = 0; ctx = undefined; },
	};
}
