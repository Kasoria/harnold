import type { MemoryScope } from "../types";

export type LinkSource = { path: string; root?: string; scope?: MemoryScope };
export type LinkTarget = { path: string; scope: MemoryScope } | { path: string; root: string };

const slash = (value: string) => value.replaceAll("\\", "/");
function relativeTo(file: string, root: string) {
  const prefix = slash(root).replace(/\/+$/, "") + "/";
  const matches = /^[a-z]:/i.test(prefix) ? file.toLowerCase().startsWith(prefix.toLowerCase()) : file.startsWith(prefix);
  return matches ? file.slice(prefix.length) : null;
}

export function resolveProjectLink(href: string, projectPath: string, source?: LinkSource, roots: string[] = []): LinkTarget | null {
  let file: string;
  try {
    file = slash(decodeURIComponent(href.split(/[?#]/)[0])).replace(/^\/(?=[a-z]:\/)/i, "");
  } catch {
    return null;
  }
  if (!file || file.includes("\0") || file.startsWith("//")) return null;
  const absolute = file.startsWith("/") || /^[a-z]:\//i.test(file);
  const root = absolute
    ? [projectPath, ...roots].sort((a, b) => b.length - a.length).find(candidate => relativeTo(file, candidate) !== null)
    : source?.root ?? projectPath;
  const explicitScope = file.match(/^\/memory\/(project|workspace|environment)\/(.+)$/);
  if (explicitScope) {
    if (explicitScope[2].split("/").includes("..")) return null;
    return { scope: explicitScope[1] as MemoryScope, path: explicitScope[2] };
  }
  if (absolute && !root && !/^\/(memory\/|HARNOLD\.md$)/.test(file)) return null;
  const relative = absolute ? (root ? relativeTo(file, root)! : file.slice(1)) : file.replace(/^@?\.\//, "").replace(/^@/, "");
  const useSource = source && !absolute && !relative.startsWith("memory/");
  const segments = useSource ? slash(source.path).split("/").slice(0, -1) : [];
  if (useSource && source.scope === "project" && source.path !== "HARNOLD.md") segments.unshift("memory");
  for (const part of relative.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!segments.length) return null;
      segments.pop();
    } else segments.push(part);
  }
  const path = segments.join("/");
  if (!path) return null;
  if (useSource && source.scope && source.scope !== "project") return { scope: source.scope, path };
  if (!root || root === projectPath) {
    if (path === "HARNOLD.md") return { scope: "project", path };
    if (path.startsWith("memory/") && (/\.md$/i.test(path) || !segments.at(-1)?.includes("."))) return { scope: "project", path: path.slice(7) };
  }
  return { root: root ?? projectPath, path };
}
