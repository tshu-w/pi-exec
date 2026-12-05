import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A PATH with the tools the scripts use but no rg or fd, as in an environment that has neither. */
export function plainPath() {
	const dir = mkdtempSync(join(tmpdir(), "pi-exec-path-"));
	for (const tool of ["dirname", "find", "git", "grep", "mktemp", "rm", "sh", "xargs"]) {
		symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(dir, tool));
	}
	return dir;
}
