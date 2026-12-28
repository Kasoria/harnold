import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { database, projectStore, type Project } from "./db.ts";
import { decryptSecret, encryptSecret } from "./secrets.ts";
import { eventHub } from "./events.ts";
import { settingsStore } from "./settings.ts";
import { t } from "./i18n.ts";
import { mcpOAuth, type McpOAuthStatus } from "./mcp-oauth.ts";
import { environmentStore } from "./environments.ts";
import { agentsHomeDirectory, claudeHomeDirectory, codexHomeDirectory, realPathOrSelf } from "./agent-folders.ts";
import { agentExtensions, disabledSkillNames, splitFrontmatter } from "./agent-extensions.ts";

// ---------------------------------------------------------------- MCP servers

database.exec(`
  CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    transport TEXT NOT NULL,
    command TEXT NOT NULL DEFAULT '',
    args TEXT NOT NULL DEFAULT '[]',
    url TEXT NOT NULL DEFAULT '',
    secrets TEXT NOT NULL DEFAULT '',
    auto_allow INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
`);

const mcpServerColumns = new Set((database.prepare("PRAGMA table_info(mcp_servers)").all() as { name: string }[]).map((column) => column.name));
if (!mcpServerColumns.has("oauth")) database.exec("ALTER TABLE mcp_servers ADD COLUMN oauth TEXT NOT NULL DEFAULT ''");
if (!mcpServerColumns.has("environment_id")) database.exec("ALTER TABLE mcp_servers ADD COLUMN environment_id TEXT NOT NULL DEFAULT ''");

const reservedServerNames = new Set(["harnold", "harnold_memory", "harnold_media", "harnold_questions"]);

export const mcpServerInputSchema = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,40}$/, "Name: nur Buchstaben, Ziffern, _ und - (max. 40)")
    .refine((serverName) => !reservedServerNames.has(serverName), "Name ist reserviert"),
  /** workspace = all projects; environment = all projects of `environmentId`; project = only `projectId`. */
  scope: z.enum(["workspace", "environment", "project"]),
  projectId: z.string().nullable(),
  environmentId: z.string().nullish().transform((environmentId) => environmentId ?? null),
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.string(),
  args: z.array(z.string()),
  url: z.string(),
  /** Values are secret; an empty value keeps the stored one. `${NAME}` is filled from the project's environment at start. */
  env: z.record(z.string(), z.string()),
  headers: z.record(z.string(), z.string()),
  autoAllow: z.boolean(),
  enabled: z.boolean(),
});
export type McpServerInput = z.infer<typeof mcpServerInputSchema>;

export type McpServer = Omit<McpServerInput, "env" | "headers"> & {
  id: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  createdAt: number;
};

/** `needsAuth`: the server wants a sign-in (HTTP 401) – the UI then offers "Verbinden". */
export type McpServerTestResult = { ok: boolean; testedAt: number; tools: { name: string; description: string }[]; error?: string; needsAuth?: boolean };

/**
 * Client-facing: secret values replaced by their keys only. `envReferences`/`headerReferences` show values that are
 * nothing but an environment reference (`${STRIPE_API_KEY}`, `Bearer ${TOKEN}`) – they contain no secret.
 */
export type PublicMcpServer = Omit<McpServer, "env" | "headers"> & {
  envKeys: string[];
  headerKeys: string[];
  envReferences: Record<string, string>;
  headerReferences: Record<string, string>;
  lastTest: McpServerTestResult | null;
  oauth: McpOAuthStatus;
};

type Row = Record<string, unknown>;
type StoredSecrets = { env: Record<string, string>; headers: Record<string, string> };

const mapServer = (row: Row): McpServer => {
  const storedSecrets: StoredSecrets = row.secrets ? JSON.parse(decryptSecret(String(row.secrets))) : { env: {}, headers: {} };
  return {
    id: String(row.id),
    name: String(row.name),
    scope: String(row.scope) as McpServer["scope"],
    projectId: row.project_id ? String(row.project_id) : null,
    environmentId: row.environment_id ? String(row.environment_id) : null,
    transport: String(row.transport) as McpServer["transport"],
    command: String(row.command),
    args: JSON.parse(String(row.args)),
    url: String(row.url),
    env: storedSecrets.env,
    headers: storedSecrets.headers,
    autoAllow: Boolean(row.auto_allow),
    enabled: Boolean(row.enabled),
    createdAt: Number(row.created_at),
  };
};

const lastTestResults = new Map<string, McpServerTestResult>();

const variableReferencePattern = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const pureReferencePattern = /^(?:Bearer\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const referencesOnly = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).filter(([, value]) => pureReferencePattern.test(value.trim())));

export function toPublicMcpServer(server: McpServer): PublicMcpServer {
  const { env, headers, ...rest } = server;
  return {
    ...rest,
    envKeys: Object.keys(env),
    headerKeys: Object.keys(headers),
    envReferences: referencesOnly(env),
    headerReferences: referencesOnly(headers),
    lastTest: lastTestResults.get(server.id) ?? null,
    oauth: mcpOAuth.status(server.id),
  };
}

/** Names of `${NAME}` references in a server's command, args, url, env and headers. */
export function referencedVariables(server: McpServer): string[] {
  const texts = [server.command, ...server.args, server.url, ...Object.values(server.env), ...Object.values(server.headers)];
  return [...new Set(texts.flatMap((text) => [...text.matchAll(variableReferencePattern)].map((match) => match[1])))];
}

/** Fills `${NAME}` from the environment's variables/accounts; values never get stored in the server config. */
function resolveVariables(server: McpServer, variables: Record<string, string>): McpServer {
  const fill = (text: string) => text.replace(variableReferencePattern, (_reference, variableName: string) => variables[variableName] ?? "");
  const fillAll = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, fill(value)]));
  return { ...server, command: fill(server.command), args: server.args.map(fill), url: fill(server.url), env: fillAll(server.env), headers: fillAll(server.headers) };
}

/** Variables a server sees when tested: its environment (or its project's); workspace servers have none. */
function testVariablesFor(server: McpServer): Record<string, string> {
  if (server.scope === "environment" && server.environmentId) return environmentStore.variablesForEnvironment(server.environmentId);
  if (server.scope === "project" && server.projectId) return environmentStore.variablesForProject(server.projectId);
  return {};
}

/** Keeps stored values for keys submitted empty; drops keys no longer listed. */
function mergeSecretValues(submitted: Record<string, string>, stored: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(submitted)
      .map(([secretKey, secretValue]) => [secretKey.trim(), secretValue || stored[secretKey.trim()] || ""] as const)
      .filter(([secretKey]) => secretKey),
  );
}

function validateServerInput(serverInput: McpServerInput, existingId?: string): void {
  if (serverInput.scope === "project" && !(serverInput.projectId && projectStore.get(serverInput.projectId))) throw new Error(t("Projekt fehlt"));
  if (serverInput.scope === "environment" && !(serverInput.environmentId && environmentStore.list().some((environment) => environment.id === serverInput.environmentId)))
    throw new Error(t("Umgebung fehlt"));
  if (serverInput.transport === "stdio" && !serverInput.command.trim()) throw new Error(t("Befehl fehlt"));
  if (serverInput.transport !== "stdio" && !/^https?:\/\//.test(serverInput.url.trim())) throw new Error(t("URL muss mit http(s):// beginnen"));
  const duplicate = mcpServerStore
    .list()
    .find(
      (server) =>
        server.id !== existingId &&
        server.name === serverInput.name &&
        server.scope === serverInput.scope &&
        (serverInput.scope === "workspace" ||
          (serverInput.scope === "project" && server.projectId === serverInput.projectId) ||
          (serverInput.scope === "environment" && server.environmentId === serverInput.environmentId)),
    );
  if (duplicate) throw new Error(t("Name „{0}“ ist bereits vergeben", serverInput.name));
}

export const mcpServerStore = {
  list(): McpServer[] {
    return (database.prepare("SELECT * FROM mcp_servers ORDER BY created_at").all() as Row[]).map(mapServer);
  },
  get(serverId: string): McpServer | undefined {
    const row = database.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(serverId) as Row | undefined;
    return row ? mapServer(row) : undefined;
  },
  save(serverInput: McpServerInput, serverId?: string): McpServer {
    validateServerInput(serverInput, serverId);
    const existingServer = serverId ? mcpServerStore.get(serverId) : undefined;
    if (serverId && !existingServer) throw new Error(t("Server nicht gefunden"));
    const storedSecrets: StoredSecrets = {
      env: mergeSecretValues(serverInput.env, existingServer?.env ?? {}),
      headers: mergeSecretValues(serverInput.headers, existingServer?.headers ?? {}),
    };
    const id = serverId ?? randomUUID();
    database
      .prepare(
        `INSERT INTO mcp_servers (id, name, scope, project_id, environment_id, transport, command, args, url, secrets, auto_allow, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, scope = excluded.scope, project_id = excluded.project_id, environment_id = excluded.environment_id, transport = excluded.transport,
           command = excluded.command, args = excluded.args, url = excluded.url, secrets = excluded.secrets, auto_allow = excluded.auto_allow, enabled = excluded.enabled`,
      )
      .run(
        id,
        serverInput.name,
        serverInput.scope,
        serverInput.scope === "project" ? (serverInput.projectId ?? "") : "",
        serverInput.scope === "environment" ? (serverInput.environmentId ?? "") : "",
        serverInput.transport,
        serverInput.command.trim(),
        JSON.stringify(serverInput.args.filter((argument) => argument !== "")),
        serverInput.url.trim(),
        encryptSecret(JSON.stringify(storedSecrets)),
        serverInput.autoAllow ? 1 : 0,
        serverInput.enabled ? 1 : 0,
        existingServer?.createdAt ?? Date.now(),
      );
    // Tokens belong to one server address.
    if (existingServer && (existingServer.url !== serverInput.url.trim() || existingServer.transport !== serverInput.transport)) mcpOAuth.disconnect(id);
    lastTestResults.delete(id);
    eventHub.publish({ type: "integrations_changed" });
    return mcpServerStore.get(id)!;
  },
  /** Only the on/off switch; definition and secrets stay. */
  setEnabled(serverId: string, enabled: boolean): McpServer {
    if (!mcpServerStore.get(serverId)) throw new Error(t("Server nicht gefunden"));
    database.prepare("UPDATE mcp_servers SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, serverId);
    eventHub.publish({ type: "integrations_changed" });
    return mcpServerStore.get(serverId)!;
  },
  remove(serverId: string): void {
    database.prepare("DELETE FROM mcp_servers WHERE id = ?").run(serverId);
    lastTestResults.delete(serverId);
    eventHub.publish({ type: "integrations_changed" });
  },

  /** Removes the servers bound to a deleted environment. */
  removeForEnvironment(environmentId: string): void {
    for (const server of mcpServerStore.list().filter((candidate) => candidate.scope === "environment" && candidate.environmentId === environmentId)) mcpServerStore.remove(server.id);
  },

  /**
   * Servers active in a project. Same name: project before environment before workspace – the most specific entry
   * decides, so a disabled project entry switches an environment/workspace server off for this project.
   */
  activeFor(projectId: string): McpServer[] {
    const environmentId = environmentStore.environmentIdForProject(projectId);
    const precedence = { workspace: 0, environment: 1, project: 2 } as const;
    const appliesHere = (server: McpServer) =>
      server.scope === "workspace" ||
      (server.scope === "environment" && Boolean(environmentId) && server.environmentId === environmentId) ||
      (server.scope === "project" && server.projectId === projectId);
    const serversByName = new Map<string, McpServer>();
    for (const server of mcpServerStore.list().filter(appliesHere)) {
      const current = serversByName.get(server.name);
      if (!current || precedence[server.scope] > precedence[current.scope]) serversByName.set(server.name, server);
    }
    return [...serversByName.values()].filter((server) => server.enabled);
  },
};

/** Remote servers get the OAuth sign-in as `Authorization` header; a header set by hand wins. */
async function remoteHeaders(server: McpServer): Promise<Record<string, string>> {
  const accessToken = await mcpOAuth.accessToken(server);
  const hasManualAuthorization = Object.keys(server.headers).some((headerName) => headerName.toLowerCase() === "authorization");
  return accessToken && !hasManualAuthorization ? { Authorization: `Bearer ${accessToken}`, ...server.headers } : server.headers;
}

async function toAgentConfig(server: McpServer): Promise<McpServerConfig> {
  if (server.transport === "stdio") return { type: "stdio", command: server.command, args: server.args, env: server.env };
  return { type: server.transport, url: server.url, headers: await remoteHeaders(server) };
}

/** Options fragment for `query()`: MCP servers and the tools allowed without asking. */
export async function agentIntegrationOptions(project: Project): Promise<{ mcpServers: Record<string, McpServerConfig>; allowedTools: string[]; skills: string[] | "all" }> {
  const activeServers = mcpServerStore.activeFor(project.id);
  const environmentVariables = environmentStore.variablesForProject(project.id);
  return {
    mcpServers: Object.fromEntries(await Promise.all(activeServers.map(async (server) => [server.name, await toAgentConfig(resolveVariables(server, environmentVariables))] as const))),
    allowedTools: activeServers.filter((server) => server.autoAllow).map((server) => `mcp__${server.name}`),
    skills: skillOptionFor(project),
  };
}

/** Connects once, lists the tools, disconnects. */
export async function testMcpServer(storedServer: McpServer): Promise<McpServerTestResult> {
  const testVariables = testVariablesFor(storedServer);
  const missingVariables = referencedVariables(storedServer).filter((variableName) => !testVariables[variableName]);
  const server = resolveVariables(storedServer, testVariables);
  const project = server.projectId ? projectStore.get(server.projectId) : undefined;
  let transport: Transport;
  if (server.transport === "stdio") {
    const inheritedEnvironment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    transport = new StdioClientTransport({
      command: server.command,
      args: server.args,
      env: { ...inheritedEnvironment, ...server.env },
      cwd: project?.path ?? os.homedir(),
      stderr: "pipe",
    });
  } else {
    const requestInit = { headers: await remoteHeaders(server) };
    transport = server.transport === "http" ? new StreamableHTTPClientTransport(new URL(server.url), { requestInit }) : new SSEClientTransport(new URL(server.url), { requestInit });
  }
  const client = new Client({ name: "harnold", version: "0.1.0" });
  let timeoutTimer: NodeJS.Timeout | undefined;
  let testResult: McpServerTestResult;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutTimer = setTimeout(() => reject(new Error(t("Zeitüberschreitung (30 s)"))), 30_000);
    });
    await Promise.race([client.connect(transport), timeout]);
    const toolList = await Promise.race([client.listTools(), timeout]);
    testResult = {
      ok: true,
      testedAt: Date.now(),
      tools: toolList.tools.map((listedTool) => ({ name: listedTool.name, description: (listedTool.description ?? "").split("\n")[0].slice(0, 200) })),
    };
  } catch (testError) {
    const errorMessage = [
      testError instanceof Error ? testError.message : String(testError),
      missingVariables.length ? t("Ohne Wert in der Umgebung: {0}", missingVariables.join(", ")) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const needsAuth = server.transport !== "stdio" && (testError instanceof UnauthorizedError || (testError as { code?: unknown }).code === 401 || /\b401\b|unauthori[sz]ed|invalid_token/i.test(errorMessage));
    testResult = {
      ok: false,
      testedAt: Date.now(),
      tools: [],
      error: needsAuth ? t("Der Server verlangt eine Anmeldung. Klicke auf „Verbinden“.") : errorMessage,
      needsAuth,
    };
  } finally {
    clearTimeout(timeoutTimer);
    await client.close().catch(() => undefined);
  }
  lastTestResults.set(server.id, testResult);
  eventHub.publish({ type: "integrations_changed" });
  return testResult;
}

// ---------------------------------------------------------------- Skills (open SKILL.md format)

export type SkillScope = "user" | "project";
export type Skill = { name: string; description: string; scope: SkillScope; path: string; enabled: boolean };

const skillNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Folders of one scope; new skills go into the first one (`.agents/skills`, readable by every agent program). */
function skillsRootsOf(scope: SkillScope, project: Project | null): string[] {
  if (scope === "project" && !project) throw new Error(t("Projekt fehlt"));
  const base = (provider: "agents" | "claude" | "codex") =>
    scope === "project" ? path.join(project!.path, `.${provider}`) : { agents: agentsHomeDirectory, claude: claudeHomeDirectory, codex: codexHomeDirectory }[provider]();
  return (["agents", "claude", "codex"] as const).map((provider) => path.join(base(provider), "skills"));
}

function discoverSkills(scope: SkillScope, project: Project | null): Skill[] {
  const disabledNames = disabledSkillNames();
  const skillsByName = new Map<string, Skill>();
  for (const skillsRoot of skillsRootsOf(scope, project)) {
    let directoryEntries: fs.Dirent[];
    try {
      directoryEntries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of directoryEntries) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const skillFile = path.join(skillsRoot, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      const { fields } = splitFrontmatter(fs.readFileSync(skillFile, "utf8").slice(0, 8_000));
      const name = fields.name || entry.name;
      if (!skillsByName.has(name)) skillsByName.set(name, { name, description: fields.description ?? "", scope, path: entry.name, enabled: !disabledNames.has(name) });
    }
  }
  return [...skillsByName.values()];
}

function skillOptionFor(project: Project): string[] | "all" {
  const disabledNames = disabledSkillNames();
  if (!disabledNames.size) return "all";
  // A list hides everything unlisted – so the skills of enabled plugins (`plugin:skill`) are listed too.
  return agentExtensions.skills({ workingDirectory: project.path }).map((skill) => skill.name);
}

/** The skill's file in the first folder that has it; a new one in the neutral folder. */
function resolveSkillFile(scope: SkillScope, project: Project | null, skillDirectory: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(skillDirectory) || skillDirectory.startsWith(".")) throw new Error(t("Ungültiger Skill-Name"));
  const candidates = skillsRootsOf(scope, project).map((skillsRoot) => path.join(skillsRoot, skillDirectory, "SKILL.md"));
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

export const skillStore = {
  list(project: Project | null): Skill[] {
    const skills = [...(project ? discoverSkills("project", project) : []), ...discoverSkills("user", null)];
    return skills.sort((first, second) => first.name.localeCompare(second.name));
  },
  read(scope: SkillScope, project: Project | null, skillDirectory: string): string {
    return fs.readFileSync(resolveSkillFile(scope, project, skillDirectory), "utf8");
  },
  write(scope: SkillScope, project: Project | null, skillDirectory: string, content: string): void {
    const skillFile = resolveSkillFile(scope, project, skillDirectory);
    fs.mkdirSync(path.dirname(skillFile), { recursive: true });
    fs.writeFileSync(skillFile, content.endsWith("\n") ? content : `${content}\n`);
    eventHub.publish({ type: "integrations_changed" });
  },
  create(scope: SkillScope, project: Project | null, name: string, description: string, instructions: string): void {
    if (!skillNamePattern.test(name)) throw new Error(t("Skill-Name: Kleinbuchstaben, Ziffern und -"));
    if (fs.existsSync(resolveSkillFile(scope, project, name))) throw new Error(t("Skill „{0}“ existiert bereits", name));
    const escapedDescription = description.replace(/\s+/g, " ").trim().replace(/"/g, '\\"');
    skillStore.write(scope, project, name, `---\nname: ${name}\ndescription: "${escapedDescription}"\n---\n\n${instructions.trim()}\n`);
  },
  setEnabled(skillName: string, enabled: boolean): void {
    const disabledNames = disabledSkillNames();
    if (enabled) disabledNames.delete(skillName);
    else disabledNames.add(skillName);
    settingsStore.write("skills.disabled", [...disabledNames]);
    eventHub.publish({ type: "integrations_changed" });
  },

  /** Removes the skill and the links to it in the other programs' folders (never a second, separate copy). */
  remove(scope: SkillScope, project: Project | null, name: string): void {
    const target = realPathOrSelf(path.dirname(resolveSkillFile(scope, project, name)));
    const copies = skillsRootsOf(scope, project)
      .map((skillsRoot) => path.join(skillsRoot, name))
      .filter((skillFolder) => fs.existsSync(skillFolder) && realPathOrSelf(skillFolder) === target);
    // Links first: removing the folder they point to would leave them unrecognisable.
    for (const skillFolder of copies.sort((first, second) => Number(!fs.lstatSync(first).isSymbolicLink()) - Number(!fs.lstatSync(second).isSymbolicLink()))) fs.rmSync(skillFolder, { recursive: true, force: true });
  },
};
