import "./isolated.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { initAgentDir, installFakeSsh, realDelay } from "./helpers.mjs";

initAgentDir("pi-exec-reconnect-home-");
const { setDown } = installFakeSsh();
const { pi, textOf, createSession, callTool, isBusy } = await import("./pi.mjs");

for (const mode of ["refuse", "hang"]) {
	test(`a command whose environment stays unreachable (${mode}) ends as failed after 5 minutes`, async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-exec-reconnect-")));
		const eventBus = pi.createEventBus();
		const session = await createSession({ cwd, eventBus, flags: { env: `ssh:fake:${cwd}` }, tools: ["bash"] });
		const { details: { pgid } } = await callTool(session, "bash", { command: "sleep 600", background: true });
		try {
			mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
			setDown(mode);
			// Ends the watcher, as a dropped connection does; [c] keeps pkill from matching itself.
			execFileSync("pkill", ["-f", `^sh -c [c]d '${cwd}'`]);
			const reported = () => session.messages.filter((message) => message.customType === "bash-result");
			for (let elapsed = 0; reported().length === 0 && elapsed <= 400_000; elapsed += 5000) {
				await realDelay(30);
				if (elapsed === 200_000) assert.equal(isBusy(eventBus), true);
				mock.timers.tick(5000);
			}
			const [message] = reported();
			assert.match(textOf(message.content), new RegExp(`^<bash-result pgid="${pgid}" status="failed">\\nCommand: sleep 600\\nWall time [\\d.]+ seconds\\nOutput:\\n\\n\\(no output\\)\\n\\nCommand lost because the environment became unreachable\\n</bash-result>$`));
			assert.ok(message.details.seconds >= 300 && message.details.seconds < 310);
			assert.equal(isBusy(eventBus), false);
		} finally {
			mock.timers.reset();
			setDown();
			if (pgid > 0) process.kill(-pgid);
			session.dispose();
		}
	});
}
