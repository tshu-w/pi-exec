import "./isolated.mjs";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-exec-prefix-home-"));
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ shellCommandPrefix: "PREFIXED=yes" }));
// An SSH host that is this machine.
const bin = mkdtempSync(join(tmpdir(), "pi-exec-ssh-"));
writeFileSync(join(bin, "ssh"), `#!/bin/sh\n[ "$1" = "--" ] && shift\nexec sh -c "$2"\n`);
chmodSync(join(bin, "ssh"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
const { pi, ai, textOf, createSession, callTool } = await import("./pi.mjs");

test("shellCommandPrefix runs before bash commands in a remote environment too", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-exec-prefix-")));
	const session = await createSession({
		cwd,
		route: () => ai.fauxAssistantMessage("ok"),
		flags: { env: `ssh:fake:${cwd}` },
		sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")),
		tools: ["bash"],
	});
	try {
		assert.equal(textOf((await callTool(session, "bash", { command: "echo \"$PREFIXED\"" })).content).trim(), "yes");
	} finally {
		session.dispose();
	}
});
