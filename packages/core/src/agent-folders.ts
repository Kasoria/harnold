import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Where skills, commands and instructions live on disk. `.agents/` is the provider-neutral home (the open
 * Agent Skills layout); `.claude/` and `.codex/` are read as well, so every agent program sees the same set.
 */
export type SkillProvider = "agents" | "claude" | "codex";
export type SkillRootScope = "project" | "user";
export type SkillRoot = { directory: string; provider: SkillProvider; scope: SkillRootScope };

export const claudeHomeDirectory = () => process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
export const codexHomeDirectory = () => process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
export const agentsHomeDirectory = () => path.join(os.homedir(), ".agents");

/** The working directory and its parents up to the repository root (just the directory itself without a repository). */
export function repositoryFolders(workingDirectory: string): string[] {
  if (!workingDirectory) return [];
  const folders: string[] = [];
  for (let folder = path.resolve(workingDirectory); ; folder = path.dirname(folder)) {
    folders.push(folder);
    if (fs.existsSync(path.join(folder, ".git"))) return folders;
    if (folder === os.homedir() || path.dirname(folder) === folder) return folders.slice(0, 1);
  }
}

/** Skill folders, most specific first (the first skill of a name wins). */
export function skillRoots(workingDirectory: string): SkillRoot[] {
  const projectRoots = repositoryFolders(workingDirectory).flatMap((folder) =>
    (["agents", "claude", "codex"] as const).map((provider): SkillRoot => ({ directory: path.join(folder, `.${provider}`, "skills"), provider, scope: "project" })),
  );
  return [
    ...projectRoots,
    { directory: path.join(agentsHomeDirectory(), "skills"), provider: "agents", scope: "user" },
    { directory: path.join(claudeHomeDirectory(), "skills"), provider: "claude", scope: "user" },
    { directory: path.join(codexHomeDirectory(), "skills"), provider: "codex", scope: "user" },
  ];
}

export const realPathOrSelf = (filePath: string): string => {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
};

export const isInsideFolder = (candidate: string, folder: string) => candidate === folder || candidate.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);
