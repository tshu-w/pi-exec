import "./isolated.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initAgentDir, installFakeSsh } from "./helpers.mjs";

initAgentDir("pi-exec-prefix-home-", { shellCommandPrefix: "PREFIXED=yes" });
installFakeSsh();
const { textOf, createSession, callTool } = await import("./pi.mjs");

test("shellCommandPrefix runs before bash commands in a remote environment too", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-exec-prefix-")));
	const session = await createSession({ cwd, flags: { env: `ssh:fake:${cwd}` }, tools: ["bash"] });
	try {
		assert.equal(textOf((await callTool(session, "bash", { command: "echo \"$PREFIXED\"" })).content).trim(), "yes");
	} finally {
		session.dispose();
	}
});
