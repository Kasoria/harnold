import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { claudeHomeDirectory, codexHomeDirectory, isInsideFolder, realPathOrSelf, repositoryFolders, skillRoots, type SkillRoot } from "./agent-folders.ts";
import { pluginStore } from "./plugins.ts";
import { settingsStore } from "./settings.ts";
import { linkPath } from "./platform.ts";
import type { AgentBackendId } from "./agent-backend-settings.ts";

/**
 * Skills, slash commands and plugin MCP servers in the common format (SKILL.md, commands/*.md, .claude-plugin).
 * One set for every agent program: what a program doesn't load itself, Harnold hands to it.
 */
export type ExtensionSkill = {
  name: string;
  description: string;
  directory: string;
  file: string;
  /** Every folder the skill was found in (plugin skills: none); decides which program loads it on its own. */
  foundIn: SkillRoot[];
  plugin: boolean;
};
export type ExtensionCommand = { name: string; description: string; argumentHint: string; file: string; source: "claude" | "codex" | "plugin" };

export type ExtensionLocation = {
  workingDirectory: string;
  /**
   * Set for members working in the sandbox: files of the project must stay inside these folders (Harnold reads
   * them outside the sandbox, so a link must not lead anywhere else).
   */
  confinedTo?: string[];
};

export function splitFrontmatter(markdown: string): { fields: Record<string, string>; body: string } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const fields: Record<string, string> = {};
  let currentKey: string | null = null;
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const keyMatch = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      fields[currentKey] = keyMatch[2].replace(/^["']|["']$/g, "").replace(/\\"/g, '"').replace(/^[>|]-?$/, "");
    } else if (currentKey && /^\s+/.test(line)) fields[currentKey] = `${fields[currentKey]} ${line.trim()}`.trim();
  }
  return { fields, body: match ? markdown.slice(match[0].length) : markdown };
}

const readHead = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8").slice(0, 8_000);
  } catch {
    return "";
  }
};

const subdirectories = (directory: string) => {
  try {
    return fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name);
  } catch {
    return [];
  }
};

const markdownFiles = (directory: string) => {
  try {
    return fs.readdirSync(directory).filter((fileName) => fileName.endsWith(".md"));
  } catch {
    return [];
  }
};

const allowedFor = (location: ExtensionLocation, file: string) => !location.confinedTo || location.confinedTo.some((folder) => isInsideFolder(realPathOrSelf(file), realPathOrSelf(folder)));

function skillsIn(skillsRoot: string, namePrefix = ""): Omit<ExtensionSkill, "foundIn" | "plugin">[] {
  return subdirectories(skillsRoot).flatMap((directoryName) => {
    const file = path.join(skillsRoot, directoryName, "SKILL.md");
    if (directoryName.startsWith(".") || !fs.existsSync(file)) return [];
    const { fields } = splitFrontmatter(readHead(file));
    return [{ name: `${namePrefix}${fields.name || directoryName}`, description: fields.description ?? "", directory: path.dirname(file), file }];
  });
}

function commandsIn(commandsRoot: string, source: ExtensionCommand["source"], namePrefix = ""): ExtensionCommand[] {
  return markdownFiles(commandsRoot).map((fileName) => {
    const file = path.join(commandsRoot, fileName);
    const { fields, body } = splitFrontmatter(readHead(file));
    return { name: `${namePrefix}${fileName.replace(/\.md$/, "")}`, description: fields.description || body.trim().split("\n")[0]?.slice(0, 120) || "", argumentHint: fields["argument-hint"] ?? "", file, source };
  });
}

const enabledPlugins = () => pluginStore.list().filter((plugin) => plugin.enabled);
export const disabledSkillNames = () => new Set(settingsStore.read<string[]>("skills.disabled", []));

/** All skills, including switched-off ones; the first folder that has a name wins. */
function allSkills(location: ExtensionLocation): ExtensionSkill[] {
  const byName = new Map<string, ExtensionSkill>();
  for (const root of skillRoots(location.workingDirectory)) {
    for (const skill of skillsIn(root.directory)) {
      if (root.scope === "project" && !allowedFor(location, skill.file)) continue;
      const known = byName.get(skill.name);
      if (known) known.foundIn.push(root);
      else byName.set(skill.name, { ...skill, foundIn: [root], plugin: false });
    }
  }
  for (const plugin of enabledPlugins()) {
    for (const skill of skillsIn(path.join(plugin.path, "skills"), `${plugin.name}:`)) {
      if (!byName.has(skill.name)) byName.set(skill.name, { ...skill, foundIn: [], plugin: true });
    }
  }
  return [...byName.values()];
}

/** Whether the program finds this skill on its own (then Harnold must not hand it over a second time). */
function loadedByProgram(skill: ExtensionSkill, backendId: AgentBackendId, sandboxed: boolean): boolean {
  if (backendId === "claude-code") return skill.plugin || skill.foundIn.some((root) => root.provider === "claude");
  // Codex reads `.agents/skills` up to the repository root and its own home – a member's process has a private home.
  if (backendId === "codex") return skill.foundIn.some((root) => (root.scope === "project" ? root.provider === "agents" : !sandboxed && root.provider !== "claude"));
  return false;
}

export const agentExtensions = {
  /** Enabled skills of the project, the user and the plugins (plugin skills as `plugin:skill`). */
  skills(location: ExtensionLocation): ExtensionSkill[] {
    const disabledNames = disabledSkillNames();
    return allSkills(location).filter((skill) => skill.plugin || !disabledNames.has(skill.name));
  },

  /** Skills Harnold has to announce to this program. */
  skillsMissingIn(backendId: AgentBackendId, location: ExtensionLocation): ExtensionSkill[] {
    return agentExtensions.skills(location).filter((skill) => !loadedByProgram(skill, backendId, Boolean(location.confinedTo)));
  },

  commands(location: ExtensionLocation): ExtensionCommand[] {
    const commands = [
      ...repositoryFolders(location.workingDirectory)
        .flatMap((folder) => commandsIn(path.join(folder, ".claude", "commands"), "claude"))
        .filter((command) => allowedFor(location, command.file)),
      ...commandsIn(path.join(claudeHomeDirectory(), "commands"), "claude"),
      ...commandsIn(path.join(codexHomeDirectory(), "prompts"), "codex"),
      ...enabledPlugins().flatMap((plugin) => commandsIn(path.join(plugin.path, "commands"), "plugin", `${plugin.name}:`)),
    ];
    return [...new Map(commands.reverse().map((command) => [command.name, command])).values()].reverse();
  },

  /** MCP servers that enabled plugins bring along (`.mcp.json`), named `plugin_server`. */
  pluginMcpServers(): Record<string, McpServerConfig> {
    const servers: Record<string, McpServerConfig> = {};
    for (const plugin of enabledPlugins()) {
      const raw = readHead(path.join(plugin.path, ".mcp.json")) || readHead(path.join(plugin.path, ".claude-plugin", ".mcp.json"));
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw.split("${CLAUDE_PLUGIN_ROOT}").join(plugin.path)) as { mcpServers?: Record<string, McpServerConfig> } & Record<string, McpServerConfig>;
        for (const [serverName, serverConfig] of Object.entries(parsed.mcpServers ?? parsed)) {
          if (serverConfig && typeof serverConfig === "object") servers[`${plugin.name}_${serverName}`.replace(/[^a-zA-Z0-9_-]/g, "_")] = serverConfig;
        }
      } catch {
        // A broken .mcp.json only costs that plugin's servers.
      }
    }
    return servers;
  },

  /** Folders a skill may read from (its own files, scripts, references). */
  readableRoots(location: ExtensionLocation): string[] {
    return [...new Set([...agentExtensions.skills(location).map((skill) => realPathOrSelf(skill.directory)), ...enabledPlugins().map((plugin) => plugin.path)])];
  },

  /** Full instructions of a skill (frontmatter removed). */
  readSkill(skill: ExtensionSkill): string {
    const { body } = splitFrontmatter(fs.readFileSync(skill.file, "utf8"));
    return body.split("${CLAUDE_SKILL_DIR}").join(skill.directory).split("${CLAUDE_PLUGIN_ROOT}").join(path.resolve(skill.directory, "..", ".."));
  },

  /** A skill as a message: its instructions with the folder its files are relative to. */
  skillText(skill: ExtensionSkill): string {
    return `Skill „${skill.name}“ (Basisverzeichnis: ${skill.directory}):\n\n${agentExtensions.readSkill(skill)}`;
  },

  /** A command's prompt with its arguments filled in ($ARGUMENTS, $1 …). */
  expandCommand(command: ExtensionCommand, argumentText: string): string {
    const { body } = splitFrontmatter(fs.readFileSync(command.file, "utf8"));
    const positional = argumentText.trim() ? argumentText.trim().split(/\s+/) : [];
    const expanded = body.replace(/\$ARGUMENTS/g, argumentText.trim()).replace(/\$(\d)/g, (_match, index: string) => positional[Number(index) - 1] ?? "");
    return expanded.includes(argumentText.trim()) || !argumentText.trim() ? expanded : `${expanded}\n\n${argumentText.trim()}`;
  },

  /** "/name args" → the command's prompt or the skill's instructions; anything else stays as typed. */
  expandSlashCommand(promptText: string, location: ExtensionLocation): string {
    const match = promptText.match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return promptText;
    const [, name, argumentText = ""] = match;
    const command = agentExtensions.commands(location).find((candidate) => candidate.name === name);
    if (command) return agentExtensions.expandCommand(command, argumentText);
    const skill = agentExtensions.skills(location).find((candidate) => candidate.name === name);
    if (skill) return `${agentExtensions.skillText(skill)}${argumentText.trim() ? `\n\n---\n\n${argumentText.trim()}` : ""}`;
    return promptText;
  },

  /**
   * Claude Code loads skills and commands of added folders (`<folder>/.claude/…`): a folder of links with what it
   * would not find itself. Returns null when there is nothing to add.
   */
  claudeBridge(dataDirectory: string, location: ExtensionLocation): string | null {
    const links = new Map<string, string>();
    for (const skill of agentExtensions.skillsMissingIn("claude-code", location)) {
      links.set(path.join(".claude", "skills", skill.name.replace(/[^\w.-]/g, "-")), realPathOrSelf(skill.directory));
    }
    for (const command of agentExtensions.commands(location)) {
      if (command.source === "codex") links.set(path.join(".claude", "commands", `${command.name}.md`), realPathOrSelf(command.file));
    }
    const identity = `${location.workingDirectory}|${location.confinedTo ? "sandbox" : ""}`;
    const bridgeDirectory = path.join(dataDirectory, "agent-bridge", createHash("sha256").update(identity).digest("hex").slice(0, 24));
    for (const kind of ["skills", "commands"]) {
      const folder = path.join(bridgeDirectory, ".claude", kind);
      for (const entryName of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
        const relativePath = path.join(".claude", kind, entryName);
        const entryPath = path.join(bridgeDirectory, relativePath);
        const target = links.get(relativePath);
        if (target && realPathOrSelf(entryPath) === target) links.delete(relativePath);
        else fs.rmSync(entryPath, { recursive: true, force: true });
      }
    }
    for (const [relativePath, target] of links) {
      const entryPath = path.join(bridgeDirectory, relativePath);
      fs.mkdirSync(path.dirname(entryPath), { recursive: true });
      try {
        linkPath(target, entryPath);
      } catch {
        /* one skill less rather than no turn */
      }
    }
    const hasEntries = ["skills", "commands"].some((kind) => {
      const folder = path.join(bridgeDirectory, ".claude", kind);
      return fs.existsSync(folder) && fs.readdirSync(folder).length > 0;
    });
    return hasEntries ? bridgeDirectory : null;
  },
};
