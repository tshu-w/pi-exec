import { createRequire } from "node:module";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
export type Backend = "docker" | "ssh";
export type Target = { backend: Backend; user?: string; host: string };
export type Environment = { target: Target; cwd: string; home: string };
export const USAGE = "docker:[user@]container[:/path] or ssh:[user@]host[:/path]";

export function parseEnvironment(spec: string): { target: Target; path?: string } {
	const m = spec.trim().match(/^(docker|ssh):(?:([^\s@:/\x00-\x1f\x7f-][^\s@:/\x00-\x1f\x7f]*)@)?([^\s@:/\x00-\x1f\x7f-][^\s@:/\x00-\x1f\x7f]*)(?::(.*))?$/);
	if (!m) throw new Error(`Invalid environment: ${spec}. Use ${USAGE}.`);
	return { target: { backend: m[1] as Backend, user: m[2], host: m[3] }, path: m[4] || undefined };
}

export const formatAddress = (t: Target) => (t.user ? `${t.user}@${t.host}` : t.host);
export const formatTarget = (t: Target) => `${t.backend}:${formatAddress(t)}`;
export const formatEnvironment = (e: Environment) => `${formatTarget(e.target)}:${e.cwd}`;
export const sameTarget = (a?: Target, b?: Target) => !!a && !!b && formatTarget(a) === formatTarget(b);
// Pi's own path normalization (dist/utils/paths.js), with the environment's home for `~`.
const { normalizePath } = createRequire(import.meta.url)(join(getPackageDir(), "dist/utils/paths.js")) as { normalizePath(input: string, options?: { homeDir?: string }): string };
export const expandHome = (p: string, home: string) => normalizePath(p, { homeDir: home });
