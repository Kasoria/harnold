import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import { settingsStore } from "./settings.ts";
import type { Project } from "./db.ts";
import { agentExtensions } from "./agent-extensions.ts";
import type { AgentBackendId } from "./agent-backend-settings.ts";

export type AgentCommand = { name: string; description: string; argumentHint: string };

/** Harnold handles these itself or they only make sense in a terminal. */
const hiddenCommandNames = new Set(["clear", "model", "exit", "quit", "statusline", "terminal-setup", "vim", "theme", "config", "login", "logout", "doctor", "ide", "resume", "help", "upgrade", "bug", "feedback", "release-notes", "permissions", "hooks", "keybindings-help", "fast"]);

/** Built-ins of the agent that work over the SDK, used until the agent reported its own list. */
const knownAgentCommands: AgentCommand[] = [
  { name: "compact", description: "Verlauf zusammenfassen, Kontext sparen", argumentHint: "[Fokus]" },
  { name: "context", description: "Kontextverbrauch anzeigen", argumentHint: "" },
  { name: "init", description: "CLAUDE.md für das Projekt anlegen", argumentHint: "" },
  { name: "review", description: "Code-Review der Änderungen", argumentHint: "" },
  { name: "security-review", description: "Sicherheits-Review der Änderungen", argumentHint: "" },
];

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
    // Claude Code has built-ins of its own (/compact …); the others get the shared commands and skills.
    if (backendId !== "claude-code") return [...new Map(sharedCommands(project).map((command) => [command.name, command])).values()];
    const reported = settingsStore.read<AgentCommand[]>(cacheKey(project.id), []);
    const germanDescriptions = new Map(knownAgentCommands.map((command) => [command.name, command.description]));
    const merged = new Map<string, AgentCommand>();
    for (const command of [...knownAgentCommands, ...(reported.length ? reported : sharedCommands(project))]) {
      if (hiddenCommandNames.has(command.name)) continue;
      merged.set(command.name, { ...command, description: germanDescriptions.get(command.name) ?? command.description });
    }
    return [...merged.values()];
  },
};
