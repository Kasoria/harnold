import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { codexHomeDirectory, repositoryFolders } from "./agent-folders.ts";
import type { AgentBackendId } from "./agent-backend-settings.ts";

/**
 * MCP servers set up in Claude Code or Codex themselves (not in Harnold). Each program loads its own; the others
 * get them from here, so switching the program keeps the tools. Servers configured in Harnold win over both.
 */
type ExternalServers = Record<string, McpServerConfig>;
type Variables = Record<string, string | undefined>;
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const stringRecord = (value: unknown): Record<string, string> =>
  isObject(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/** Server names end up in tool names and config keys. */
export const safeServerName = (serverName: string) => serverName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);

const readJson = (filePath: string): Json => {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/** `${NAME}` and `${NAME:-fallback}` as Claude Code expands them. */
const expand = (text: string, variables: Variables) => text.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_reference, name: string, fallback?: string) => variables[name] ?? fallback ?? "");
const expandRecord = (record: Record<string, string>, variables: Variables) => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, expand(value, variables)]));

function claudeServer(entry: unknown, variables: Variables): McpServerConfig | null {
  if (!isObject(entry)) return null;
  if (typeof entry.command === "string") {
    return { type: "stdio", command: expand(entry.command, variables), args: stringList(entry.args).map((argument) => expand(argument, variables)), env: expandRecord(stringRecord(entry.env), variables) };
  }
  if (typeof entry.url === "string" && (entry.type === "http" || entry.type === "sse")) {
    return { type: entry.type, url: expand(entry.url, variables), headers: expandRecord(stringRecord(entry.headers), variables) };
  }
  return null;
}

/** User and project servers of Claude Code (`.claude.json`, plus `.mcp.json` servers the user approved there). */
export function claudeConfigServers(claudeConfigDirectory: string | undefined, workingDirectory: string, projectPath: string, variables: Variables): ExternalServers {
  const configFile = claudeConfigDirectory ? path.join(claudeConfigDirectory, ".claude.json") : path.join(os.homedir(), ".claude.json");
  const config = readJson(configFile);
  const projects = isObject(config.projects) ? config.projects : {};
  const projectSettings = (projects[projectPath] ?? projects[workingDirectory]) as Json | undefined;
  const disabled = new Set([...stringList(projectSettings?.disabledMcpServers), ...stringList(projectSettings?.disabledMcpjsonServers)]);
  // A repository's .mcp.json starts programs: only what the user approved in Claude Code.
  const approved = new Set(stringList(projectSettings?.enabledMcpjsonServers));
  const projectFile: Json = {};
  for (const folder of repositoryFolders(workingDirectory).reverse()) {
    const servers = readJson(path.join(folder, ".mcp.json")).mcpServers;
    if (isObject(servers)) Object.assign(projectFile, servers);
  }
  const approvedProjectFile = Object.fromEntries(Object.entries(projectFile).filter(([name]) => approved.has(name) || projectSettings?.enableAllProjectMcpServers === true));
  const entries: Json = { ...(isObject(config.mcpServers) ? config.mcpServers : {}), ...approvedProjectFile, ...(isObject(projectSettings?.mcpServers) ? projectSettings.mcpServers : {}) };
  return Object.fromEntries(
    Object.entries(entries).flatMap(([name, entry]) => {
      const server = disabled.has(name) ? null : claudeServer(entry, variables);
      return server ? [[safeServerName(name), server]] : [];
    }),
  );
}

export type CodexConfig = {
  /** Every server name in config.toml (Harnold must not reuse one of them in Codex' own config). */
  serverNames: string[];
  /** Servers other programs can start too (stdio, or a remote one without Codex' own OAuth login). */
  servers: ExternalServers;
  /** Those without approval rules of their own: in Codex too they ask through Harnold (Codex itself would just refuse). */
  askThroughHarnold: string[];
  developerInstructions: string;
  skillRules: Json[];
};

export function readCodexConfig(codexDirectory = codexHomeDirectory(), variables: Variables = process.env): CodexConfig {
  const result: CodexConfig = { serverNames: [], servers: {}, askThroughHarnold: [], developerInstructions: "", skillRules: [] };
  let config: Json;
  try {
    config = parseToml(fs.readFileSync(path.join(codexDirectory, "config.toml"), "utf8")) as Json;
  } catch {
    return result;
  }
  if (typeof config.developer_instructions === "string") result.developerInstructions = config.developer_instructions;
  const skills = isObject(config.skills) ? config.skills.config : undefined;
  if (Array.isArray(skills)) result.skillRules = skills.filter(isObject);
  for (const [name, entry] of Object.entries(isObject(config.mcp_servers) ? config.mcp_servers : {})) {
    result.serverNames.push(name);
    // Tool allow/deny lists can't be handed to other programs; such a server stays Codex-only.
    if (!isObject(entry) || entry.enabled === false || entry.enabled_tools || entry.disabled_tools) continue;
    // A remote server without its own credentials may use Codex' OAuth login, and `cwd` can't be handed over: both stay with Codex.
    const movable = typeof entry.command === "string" ? !entry.cwd : Boolean(entry.http_headers || entry.env_http_headers || entry.bearer_token_env_var);
    if (movable && !entry.default_tools_approval_mode && !entry.tools && safeServerName(name) === name) result.askThroughHarnold.push(name);
    if (typeof entry.command === "string") {
      const forwarded = Object.fromEntries(stringList(entry.env_vars).map((variableName) => [variableName, variables[variableName] ?? ""]));
      result.servers[safeServerName(name)] = { type: "stdio", command: entry.command, args: stringList(entry.args), env: { ...forwarded, ...stringRecord(entry.env) } };
    } else if (typeof entry.url === "string") {
      const headers = stringRecord(entry.http_headers);
      for (const [header, variableName] of Object.entries(stringRecord(entry.env_http_headers))) headers[header] = variables[variableName] ?? "";
      if (typeof entry.bearer_token_env_var === "string") headers.Authorization = `Bearer ${variables[entry.bearer_token_env_var] ?? ""}`;
      result.servers[safeServerName(name)] = { type: "http", url: entry.url, headers };
    }
  }
  return result;
}

export type ExternalMcpOptions = {
  backendId: AgentBackendId;
  workingDirectory: string;
  projectPath: string;
  /** Environment of the turn (variables referenced by the configs). */
  variables: Variables;
  /** Claude config dir of the project's account; undefined = the default one. */
  claudeConfigDirectory?: string;
  /** Members in the sandbox never get the owner's personal servers. */
  sandboxed: boolean;
};

/** Servers of the *other* programs that this one has to be given. */
export function externalMcpServers(options: ExternalMcpOptions): ExternalServers {
  if (options.sandboxed) return {};
  const fromClaude = claudeConfigServers(options.claudeConfigDirectory, options.workingDirectory, options.projectPath, options.variables);
  const codexConfig = readCodexConfig(options.variables.CODEX_HOME || codexHomeDirectory(), options.variables);
  const without = (servers: ExternalServers, ownNames: string[]) => Object.fromEntries(Object.entries(servers).filter(([name]) => !ownNames.includes(name)));
  if (options.backendId === "claude-code") return without(codexConfig.servers, Object.keys(fromClaude));
  if (options.backendId === "codex") {
    const ownServers = Object.fromEntries(Object.entries(codexConfig.servers).filter(([name]) => codexConfig.askThroughHarnold.includes(name)));
    return { ...without(fromClaude, codexConfig.serverNames.map(safeServerName)), ...ownServers };
  }
  return { ...codexConfig.servers, ...fromClaude };
}
