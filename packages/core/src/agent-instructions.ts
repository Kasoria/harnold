import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeHomeDirectory, codexHomeDirectory, isInsideFolder, realPathOrSelf, repositoryFolders } from "./agent-folders.ts";
import { splitFrontmatter } from "./agent-extensions.ts";
import { transcriptFolderName } from "./agent-homes.ts";
import type { AgentBackendId } from "./agent-backend-settings.ts";

/**
 * Instruction files (CLAUDE.md, AGENTS.md, rules) for every agent program: each loads some of them itself,
 * Harnold adds the rest to the system prompt – so all programs follow the same instructions, none twice.
 */
type InstructionFile = {
  file: string;
  kind: "claude" | "agents" | "agents-override" | "claude-rule";
  scope: "project" | "user";
};

const maxFileCharacters = 32_000;
const maxTotalCharacters = 80_000;
const maxImportDepth = 4;

const readText = (file: string): string | null => {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
};

const markdownBelow = (directory: string): string[] => {
  try {
    return fs.readdirSync(directory, { recursive: true, encoding: "utf8" }).filter((entry) => entry.endsWith(".md")).sort().map((entry) => path.join(directory, entry));
  } catch {
    return [];
  }
};

/** Project folders from the outermost parent down to the working directory (the home folder itself is "user"). */
function instructionFolders(workingDirectory: string): string[] {
  const folders: string[] = [];
  for (let folder = path.resolve(workingDirectory); folder !== os.homedir() && path.dirname(folder) !== folder; folder = path.dirname(folder)) folders.unshift(folder);
  return folders;
}

/** AGENTS.override.md replaces AGENTS.md in the same folder (Codex' rule). */
function agentsFileOf(folder: string, scope: InstructionFile["scope"]): InstructionFile[] {
  const override = path.join(folder, "AGENTS.override.md");
  return fs.existsSync(override) ? [{ file: override, kind: "agents-override", scope }] : [{ file: path.join(folder, "AGENTS.md"), kind: "agents", scope }];
}

function instructionFiles(workingDirectory: string): InstructionFile[] {
  const claudeHome = claudeHomeDirectory();
  const userFiles: InstructionFile[] = [
    { file: path.join(claudeHome, "CLAUDE.md"), kind: "claude", scope: "user" },
    ...markdownBelow(path.join(claudeHome, "rules")).map((file): InstructionFile => ({ file, kind: "claude-rule", scope: "user" })),
    ...agentsFileOf(codexHomeDirectory(), "user"),
  ];
  const projectFiles = instructionFolders(workingDirectory).flatMap((folder): InstructionFile[] => [
    { file: path.join(folder, "CLAUDE.md"), kind: "claude", scope: "project" },
    { file: path.join(folder, ".claude", "CLAUDE.md"), kind: "claude", scope: "project" },
    { file: path.join(folder, "CLAUDE.local.md"), kind: "claude", scope: "project" },
    ...markdownBelow(path.join(folder, ".claude", "rules")).map((file): InstructionFile => ({ file, kind: "claude-rule", scope: "project" })),
    ...agentsFileOf(folder, "project"),
    { file: path.join(folder, ".claude", "AGENTS.md"), kind: "agents", scope: "project" },
  ]);
  return [...userFiles, ...projectFiles];
}

/** Whether the program reads this file itself. */
function loadedByProgram(instructionFile: InstructionFile, backendId: AgentBackendId, repository: string[]): boolean {
  const { kind, scope, file } = instructionFile;
  const isCodexHomeFile = scope === "user" && path.dirname(file) === codexHomeDirectory();
  // Claude Code is set to read CLAUDE.md and AGENTS.md together (see the Claude backend).
  if (backendId === "claude-code") return !isCodexHomeFile && kind !== "agents-override";
  if (backendId === "codex") return isCodexHomeFile || (scope === "project" && (kind === "agents" || kind === "agents-override") && repository.includes(path.dirname(file)));
  return false;
}

/** `@path` references outside code, resolved like Claude Code does (relative to the file, `~` = home). */
function importsOf(content: string, file: string): string[] {
  const withoutCode = content.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  return [...withoutCode.matchAll(/(?:^|\s)@((?:~\/|\.{0,2}\/)?[\w.\-/]+\.\w+)/g)].map((match) => {
    const reference = match[1];
    return path.resolve(path.dirname(file), reference.startsWith("~/") ? path.join(os.homedir(), reference.slice(2)) : reference);
  });
}

export type InstructionContext = {
  backendId: AgentBackendId;
  workingDirectory: string;
  /** Set for members in the sandbox: project files must stay inside these folders. */
  confinedTo?: string[];
  /** Claude config dir of this project (auto memory). */
  claudeConfigDirectory?: string;
};

/** The system prompt section with the instructions this program would otherwise miss ("" = nothing missing). */
export function instructionsFor(context: InstructionContext): string {
  const { backendId, workingDirectory, confinedTo } = context;
  if (!workingDirectory) return "";
  const repository = repositoryFolders(workingDirectory);
  const projectRoots = [...new Set([repository.at(-1) ?? workingDirectory, ...(confinedTo ?? [])])].map(realPathOrSelf);
  // Imports may not pull in arbitrary files of the server: project files stay in the project, user files in the home.
  const userRoots = (confinedTo ? [claudeHomeDirectory(), codexHomeDirectory()] : [os.homedir()]).map(realPathOrSelf);
  const files = instructionFiles(workingDirectory).filter((instructionFile) => fs.existsSync(instructionFile.file));

  const seenFiles = new Set<string>();
  const seenContents = new Set<string>();
  const own = files.filter((instructionFile) => loadedByProgram(instructionFile, backendId, repository));
  for (const instructionFile of own) {
    const content = readText(instructionFile.file);
    if (content === null) continue;
    seenFiles.add(realPathOrSelf(instructionFile.file));
    seenContents.add(content.trim());
    for (const imported of importsOf(content, instructionFile.file)) seenFiles.add(realPathOrSelf(imported));
  }

  const sections: string[] = [];
  const conditionalRules: string[] = [];
  let totalCharacters = 0;
  const include = (file: string, roots: string[], depth: number) => {
    const realPath = realPathOrSelf(file);
    if (seenFiles.has(realPath) || (confinedTo && !roots.some((root) => isInsideFolder(realPath, root)))) return;
    seenFiles.add(realPath);
    const content = readText(file);
    if (content === null || seenContents.has(content.trim())) return;
    seenContents.add(content.trim());
    const imports = depth < maxImportDepth ? importsOf(content, file) : [];
    // A file that only points to others adds nothing itself.
    const ownText = content.replace(/^\s*@\S+\s*$/gm, "").trim();
    if (ownText && totalCharacters < maxTotalCharacters) {
      const text = splitFrontmatter(content).body.trim().slice(0, Math.min(maxFileCharacters, maxTotalCharacters - totalCharacters));
      totalCharacters += text.length;
      sections.push(`### ${file}\n${text}`);
    }
    for (const imported of imports) {
      if (roots.some((root) => isInsideFolder(realPathOrSelf(imported), root))) include(imported, roots, depth + 1);
    }
  };

  for (const instructionFile of files) {
    if (loadedByProgram(instructionFile, backendId, repository)) continue;
    const roots = instructionFile.scope === "project" ? projectRoots : userRoots;
    if (instructionFile.kind === "claude-rule") {
      const paths = splitFrontmatter(readText(instructionFile.file) ?? "").fields.paths;
      if (paths !== undefined) {
        conditionalRules.push(`- ${instructionFile.file} (gilt für: ${paths.replace(/^-\s*/, "") || "siehe Datei"})`);
        continue;
      }
    }
    include(instructionFile.file, roots, 0);
  }

  const parts: string[] = [];
  if (sections.length) parts.push(`## Anweisungen des Nutzers und des Projekts\nBefolge diese Dateien wie selbst geladene Projektanweisungen. Spätere (tiefere) gehen früheren vor.\n\n${sections.join("\n\n")}`);
  if (conditionalRules.length) parts.push(`## Regeln für bestimmte Dateien\nLies die passende Regel, bevor du an solchen Dateien arbeitest:\n${conditionalRules.join("\n")}`);
  if (backendId !== "claude-code") {
    parts.push("Arbeitest du in einem Unterordner mit eigener CLAUDE.md oder AGENTS.md, lies diese zuerst.");
    const autoMemory = autoMemoryFor(context);
    if (autoMemory) parts.push(autoMemory);
  }
  return parts.join("\n\n");
}

/** What Claude Code remembered about this project on its own – shared with the other programs. */
function autoMemoryFor({ workingDirectory, confinedTo, claudeConfigDirectory }: InstructionContext): string {
  if (confinedTo) return "";
  const directory = path.join(claudeConfigDirectory ?? claudeHomeDirectory(), "projects", transcriptFolderName(realPathOrSelf(workingDirectory)), "memory");
  const index = readText(path.join(directory, "MEMORY.md"))?.trim();
  if (!index) return "";
  return `## Gemerktes zu diesem Projekt (aus früheren Unterhaltungen)\nDetails stehen in den verlinkten Dateien unter ${directory}. Neues merkst du dir mit Harnolds Gedächtnis-Werkzeugen.\n\n${index.split("\n").slice(0, 200).join("\n").slice(0, 12_000)}`;
}
