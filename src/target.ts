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
// The environment's home for `~`: Pi's own normalizePath takes the local path syntax and decodes file:// URLs, which
// would change remote paths. A leading `@` stays, as Pi 1.11 keeps it.
export const expandHome = (p: string, home: string) => (p === "~" ? home : p.startsWith("~/") ? `${home}${p.slice(1)}` : p);
