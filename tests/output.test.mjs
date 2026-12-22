import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { initAgentDir, installFakeSsh } from "./helpers.mjs";

initAgentDir("pi-exec-output-home-");
installFakeSsh();
const { textOf, createSession, callTool } = await import("./pi.mjs");
const { VERSION } = await import("@earendil-works/pi-coding-agent");
const [major, minor] = VERSION.split(".").map(Number);
// Pi 1.11.0 and later.
const newPi = major > 1 || (major === 1 && minor >= 11);
const { Output } = await import("../src/jobs.ts");

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => i + from).join("\n");
const output = (...chunks) => { const o = new Output(); for (const c of chunks) o.append(Buffer.from(c)); o.finish(); return o; };
/** A grayscale PNG of `width` by `height` pixels. */
const png = (width, height) => {
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]), len = Buffer.alloc(4), crc = Buffer.alloc(4);
		len.writeUInt32BE(data.length); crc.writeUInt32BE(zlib.crc32(body));
		return Buffer.concat([len, body, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8;
	const rows = Buffer.alloc((width + 1) * height, 0x80);
	for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
};

async function withSession(t, remote, fn) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-exec-output-")));
	const session = await createSession({ cwd, tools: ["bash", "edit", "read"], ...(remote && { flags: { env: `ssh:fake:${cwd}` } }) });
	t.after(() => session.dispose());
	return fn({ cwd, session });
}

test("output collapses \\r progress overwrites and keeps \\r\\n line endings, also across chunks", () => {
	assert.equal(output("a\rb\r\nc\r\ndone 50%\rdone 100%\n").format("/log").text, "b\nc\ndone 100%\n");
	assert.equal(output("x\r", "\nab\r", "cd").format("/log").text, "x\ncd");
	assert.equal(output("kept\r").format("/log").text, "kept");
	assert.equal(output("a\r\r\nb\n").format("/log").text, "a\nb\n");
	assert.equal(output("").format("/log").text, "(no output)");
});

test("output truncated by lines keeps the first 1/3 and the last 2/3", () => {
	const { text, truncation } = output(`${range(1, 3000)}\n`).format("/log");
	assert.equal(text, `${range(1, 666)}\n\n[... 1000 lines (4.6KB) omitted ...]\n\n${range(1667, 3000)}\n\n[Showing lines 1-666 and 1667-3000 of 3000. Full output: /log]`);
	assert.equal(truncation.truncatedBy, "lines");
	assert.equal(truncation.outputLines, 2000);
	assert.equal(truncation.totalLines, 3000);
	assert.equal(output(`${range(1, 2001)}\n`).format("/log").text.includes("\n\n[... 1 line (4B) omitted ...]\n\n"), true);
	assert.equal(output(`${range(1, 2000)}\n`).format("/log").truncation, undefined);
});

test("output truncated by bytes cuts on line boundaries within 1/3 and 2/3 of 50KB", () => {
	const line = "x".repeat(99), lines = (n) => Array(n).fill(line).join("\n");
	const { text, truncation } = output(`${lines(1000)}\n`).format("/log");
	assert.equal(text, `${lines(170)}\n\n[... 489 lines (47.8KB) omitted ...]\n\n${lines(341)}\n\n[Showing lines 1-170 and 660-1000 of 1000 (50.0KB limit). Full output: /log]`);
	assert.equal(truncation.truncatedBy, "bytes");
});

test("output whose long line leaves no complete head line shows the end of that line, as Pi does", () => {
	const { text, truncation } = output(`${"a".repeat(210_000)}\n`).format("/log");
	assert.equal(text, `${"a".repeat(50 * 1024)}\n\n[Showing last 50.0KB of line 1 (line is 205.1KB). Full output: /log]`);
	assert.equal(truncation.lastLinePartial, true);
});

test("output whose last line exceeds the tail's budget keeps the head and the end of that line", () => {
	const short = Array.from({ length: 300 }, (_, i) => `${i} ${"x".repeat(36)}`).join("\n"), head = `header\n${short}`;
	const { text, truncation } = output(`${head}\n${"é".repeat(20_000)}`).format("/log");
	const end = "é".repeat(Math.floor((50 * 1024 - Math.floor(50 * 1024 / 3)) / 2));
	assert.ok(Buffer.byteLength(head) + 1 + Buffer.byteLength(end) <= 50 * 1024);
	assert.match(text, /^header\n0 x+\n/);
	assert.ok(text.includes(`${short}\n\n[... the start of line 302 (`));
	assert.ok(text.endsWith(`omitted ...]\n\n${end}\n\n[Showing lines 1-301 and the last 33.3KB of line 302 (line is 39.1KB). Full output: /log]`));
	assert.equal(truncation.truncated, true);
	assert.equal(truncation.lastLinePartial, true);
});

test("output keeps the end of a long line that only blank lines follow, as Pi's truncateTail does", () => {
	const { text, truncation } = output(`header\n${"x".repeat(60_000)}\n\n`).format("/log");
	assert.equal(text, `header\n\n[... the start of line 2 (25.3KB) omitted ...]\n\n${"x".repeat(34_133)}\n\n\n[Showing lines 1-1 and the last 33.3KB of line 2 (line is 58.6KB). Full output: /log]`);
	assert.equal(truncation.outputLines, 3);
	assert.equal(truncation.lastLinePartial, true);
});

test("output just over 50KB in two lines that fit the head and tail budgets is still truncated within 50KB", () => {
	const head = "h".repeat(17_066), tail = "t".repeat(34_134);
	const { text, truncation } = output(`${head}\n${tail}`).format("/log");
	assert.equal(truncation.truncated, true);
	assert.ok(text.startsWith(`${head}\n\n[... the start of line 2 (`));
	assert.match(text, /\n\n\[Showing lines 1-1 and the last 33\.3KB of line 2 \(line is 33\.3KB\)\. Full output: \/log\]$/);
	assert.ok(truncation.outputBytes <= truncation.maxBytes);
	assert.ok(head.length + 1 + text.match(/\n\n(t+)\n\n/)[1].length <= 50 * 1024);
});

test("output trims a long run of \\r in one chunk in linear time", () => {
	const started = performance.now();
	assert.equal(output(`${"\r".repeat(64 * 1024)}x\r`).format("/log").text, "x");
	assert.ok(performance.now() - started < 1000);
});

test("output keeps bounded memory while streaming", () => {
	const o = new Output();
	for (let i = 0; i < 2000; i++) o.append(Buffer.from(`${"y".repeat(1000)}\n`));
	o.finish();
	assert.ok(JSON.stringify(o).length < 4 * 50 * 1024);
	assert.match(o.format("/log").text, /\[Showing lines 1-17 and 1967-2000 of 2000 \(50\.0KB limit\)\. Full output: \/log\]$/);
});

for (const remote of [false, true]) {
	const where = remote ? "in an SSH environment" : "locally";

	test(`foreground bash keeps head and tail ${where}, with Pi's status lines and structuredContent`, async (t) => {
		await withSession(t, remote, async ({ session }) => {
			const { description } = session.getAllTools().find((tool) => tool.name === "bash");
			assert.match(description, /Output is truncated to 2000 lines or 50KB \(whichever is hit first\)\./);

			const res = await callTool(session, "bash", { command: "seq 1 3000" });
			const log = res.details.fullOutputPath;
			assert.match(log, /\/pi-bash-[^/]+\/output\.log$/);
			assert.equal(textOf(res.content), `${range(1, 666)}\n\n[... 1000 lines (4.6KB) omitted ...]\n\n${range(1667, 3000)}\n\n[Showing lines 1-666 and 1667-3000 of 3000. Full output: ${log}]`);
			assert.equal(res.details.truncation.outputLines, 2000);
			assert.equal(res.structuredContent.output, `${range(1, 3000)}\n`);
			assert.equal(readFileSync(log, "utf8"), `${range(1, 3000)}\n`);

			const failed = await callTool(session, "bash", { command: "seq 1 3000; exit 3" });
			assert.equal(failed.isError, true);
			assert.match(textOf(failed.content), /\n\n\[Showing lines 1-666 and 1667-3000 of 3000\. Full output: .+\]\n\nCommand exited with code 3$/);

			await assert.rejects(callTool(session, "bash", { command: "seq 1 3000; sleep 5", timeout: 1 }), (err) => {
				assert.match(err.message, /^1\n2\n[\s\S]*\n\n\[\.\.\. 1000 lines \(4\.6KB\) omitted \.\.\.\]\n\n[\s\S]*\n\n\[Showing lines 1-666 and 1667-3000 of 3000\. Full output: .+\]\n\nCommand timed out after 1 seconds$/);
				return true;
			});

			const progress = await callTool(session, "bash", { command: "printf 'step 1\\rstep 2\\r\\nok\\n'" });
			assert.equal(textOf(progress.content), "step 2\nok\n");
			assert.equal(progress.details, undefined);
		});
	});

	test(`edit appends its diff, up to 200 lines or 10KB, ${where}`, async (t) => {
		await withSession(t, remote, async ({ cwd, session }) => {
			const edit = async (name, before, oldText, newText) => {
				writeFileSync(join(cwd, name), before);
				return callTool(session, "edit", { path: name, edits: [{ oldText, newText }] });
			};
			const small = await edit("small.txt", "a\nb\nc\n", "b", "B");
			assert.equal(textOf(small.content), `Successfully replaced 1 block(s) in small.txt.\n\n${small.details.diff}`);

			const many = range(1, 300);
			const long = await edit("lines.txt", `${many}\n`, many, many.replaceAll("\n", "\nx"));
			const total = long.details.diff.split("\n").length;
			assert.ok(total > 200);
			assert.equal(textOf(long.content), `Successfully replaced 1 block(s) in lines.txt.\n\n${long.details.diff.split("\n").slice(0, 200).join("\n")}\n\n[Showing 200 of ${total} diff lines]`);

			const wide = Array.from({ length: 20 }, (_, i) => `${i}${"w".repeat(1000)}`).join("\n");
			const bytes = await edit("wide.txt", `${wide}\n`, wide, wide.toUpperCase());
			assert.match(textOf(bytes.content), /\n\n\[Showing \d+ of \d+ diff lines \(10\.0KB limit\)\]$/);

			const huge = "h".repeat(20_000);
			const omitted = await edit("huge.txt", `${huge}\n`, huge, "short");
			assert.equal(textOf(omitted.content), "Successfully replaced 1 block(s) in huge.txt.\n\n[Diff omitted (10.0KB limit)]");
			assert.equal(typeof omitted.details.diff, "string");
		});
	});

	test(`read returns an image as Pi's read does ${where}`, async (t) => {
		await withSession(t, remote, async ({ cwd, session }) => {
			writeFileSync(join(cwd, "dot.png"), png(1, 1));
			const res = await callTool(session, "read", { path: "dot.png" });
			// Pi names the file from 1.11.0.
			assert.equal(textOf(res.content), newPi ? "Read image file dot.png [image/png]" : "Read image file [image/png]");
			assert.ok(res.content.some((part) => part.type === "image"));
		});
	});

	test(`read finds a file by another spelling of its name, as Pi's read does ${where}`, { skip: !newPi && "Pi tries other spellings from 1.11.0" }, async (t) => {
		await withSession(t, remote, async ({ cwd, session }) => {
			// A macOS screenshot's name has a narrow no-break space before PM.
			writeFileSync(join(cwd, "Shot 1.02.03\u202FPM.txt"), "shot\n");
			assert.equal(textOf((await callTool(session, "read", { path: "Shot 1.02.03 PM.txt" })).content), "shot\n");
			// Under a file, a path is not missing: no other spelling is tried.
			await assert.rejects(callTool(session, "read", { path: "Shot 1.02.03 PM.txt/notes" }), /not a directory/i);
		});
	});
}

test("find gives the limit hint once locally", async (t) => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-exec-output-")));
	for (const name of ["a.txt", "b.txt"]) writeFileSync(join(cwd, name), "");
	const session = await createSession({ cwd, tools: ["find"] });
	t.after(() => session.dispose());
	const text = textOf((await callTool(session, "find", { pattern: "*.txt", limit: 1 })).content);
	assert.equal(text.split("Use limit=2 for more, or refine pattern").length, 2);
});
