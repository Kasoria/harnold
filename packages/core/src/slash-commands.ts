import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { t } from "./i18n.ts";
import { settingsStore } from "./settings.ts";
import type { Project } from "./db.ts";
import { agentExtensions } from "./agent-extensions.ts";
import type { AgentBackendId } from "./agent-backend-settings.ts";

export type AgentCommand = { name: string; description: string; argumentHint: string };

/** Harnold handles these itself or they only make sense in a terminal. */
const hiddenCommandNames = new Set(["clear", "model", "exit", "quit", "statusline", "terminal-setup", "vim", "theme", "config", "login", "logout", "doctor", "ide", "resume", "help", "upgrade", "bug", "feedback", "release-notes", "permissions", "hooks", "keybindings-help", "fast"]);

/** Built-ins of the agent that work over the SDK, used until the agent reported its own list. */
const claudeCommands: AgentCommand[] = [
  { name: "compact", description: "Verlauf zusammenfassen, Kontext sparen", argumentHint: "[Fokus]" },
  { name: "context", description: "Kontextverbrauch anzeigen", argumentHint: "" },
  { name: "init", description: "CLAUDE.md für das Projekt anlegen", argumentHint: "" },
  { name: "review", description: "Code-Review der Änderungen", argumentHint: "" },
  { name: "security-review", description: "Sicherheits-Review der Änderungen", argumentHint: "" },
];

// Codex and the native agent compact without Claude's optional focus argument.
const compactCommand: AgentCommand = { name: "compact", description: "Verlauf zusammenfassen, Kontext sparen", argumentHint: "" };
const builtIns: Record<AgentBackendId, AgentCommand[]> = {
  "claude-code": claudeCommands,
  codex: [compactCommand],
  native: [compactCommand],
};

const cacheKey = (projectId: string) => `agentCommands.${projectId}`;

/** Commands and skills on disk – the same for every agent program. */
function sharedCommands(project: Project): AgentCommand[] {
  const location = { workingDirectory: project.path };
  return [
    ...agentExtensions.commands(location).map(({ name, description, argumentHint }) => ({ name, description, argumentHint })),
    ...agentExtensions.skills(location).map(({ name, description }) => ({ name, description, argumentHint: "" })),
  ];
}

export const agentCommands = {
  /** Stores what the agent reported (supportedCommands / commands_changed). */
  remember(projectId: string, reportedCommands: SlashCommand[], terminalOnlyNames: string[] = []): void {
    const terminalOnly = new Set(terminalOnlyNames);
    settingsStore.write(
      cacheKey(projectId),
      reportedCommands
        .filter((command) => !terminalOnly.has(command.name))
        .map((command) => ({ name: command.name, description: command.description, argumentHint: command.argumentHint ?? "" })),
    );
  },

  list(project: Project, backendId: AgentBackendId): AgentCommand[] {
    // Only expose commands handled by the adapter. CLI-only commands would be sent as prompts.
    const reported = backendId === "claude-code" ? settingsStore.read<AgentCommand[]>(cacheKey(project.id), []) : [];
    const merged = new Map<string, AgentCommand>();
    for (const command of builtIns[backendId]) {
      merged.set(command.name, { ...command, description: t(command.description) });
    }
    // Match expansion order: built-in, then command, then skill.
    for (const command of reported.length ? reported : sharedCommands(project)) {
      if (backendId === "claude-code" && hiddenCommandNames.has(command.name)) continue;
      const existing = merged.get(command.name);
      if (!existing) merged.set(command.name, command);
      else if (reported.length) merged.set(command.name, { ...command, description: existing.description });
    }
    return [...merged.values()];
  },
};
