import type { Project } from "../db.ts";
import { environmentStore } from "../environments.ts";
import { mcpServerStore } from "../integrations.ts";
import { t } from "../i18n.ts";
import { AccessDeniedError, agentActors, ownerStore, requireSession, type Access, type ResourceType } from "./access.ts";
import { requireEnvironmentUse } from "./policy.ts";

/**
 * Harnold's own tools act with the rights of the person the agent works for (see agentActors). Every tool has
 * a check here; a tool without one is admin-only. List tools filter their output themselves (`toolAccess`).
 */
type ToolInput = Record<string, unknown>;
type ToolCheck = (access: Access, input: ToolInput, context: { project: Project; sessionId: string }) => void;

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const allowed: ToolCheck = () => undefined;
const admin: ToolCheck = (access) => access.requireAdmin();
const projectOf = (input: ToolInput, project: Project) => text(input.projectId) ?? project.id;
const environmentOfProject = (projectId: string) => environmentStore.forProject(projectId)?.id ?? null;

const memoryWrite: ToolCheck = (access, input, { project }) => {
  const scope = text(input.scope) ?? "project";
  if (scope === "workspace") return access.requireAdmin();
  access.require("project", project.id, "use");
  if (scope === "environment") {
    const environmentId = environmentOfProject(project.id);
    if (environmentId) access.require("environment", environmentId, "manage");
  }
};

const mcpServerManage = (access: Access, server: { scope: string; projectId: string | null; environmentId: string | null }) => {
  if (server.scope === "workspace") return access.requireAdmin();
  if (server.scope === "environment") return server.environmentId ? access.require("environment", server.environmentId, "manage") : access.requireAdmin();
  return server.projectId ? access.require("project", server.projectId, "manage") : access.requireAdmin();
};
const existingMcpServer: ToolCheck = (access, input) => {
  const server = mcpServerStore.get(text(input.serverId) ?? "");
  if (server) mcpServerManage(access, server);
};

const designSystemTarget = (access: Access, input: ToolInput, context: { project: Project; sessionId: string }, targetKey: "target" | "linkTo") => {
  const target = text(input[targetKey]) ?? "project";
  if (target === "none") return;
  if (target === "session") requireSession(access, text(input.targetId) ?? context.sessionId, "manage");
  else access.require("project", text(input.targetId) ?? context.project.id, "use");
};

const skillWrite: ToolCheck = (access, input, { project }) => (text(input.scope) === "project" ? access.require("project", project.id, "manage") : access.requireAdmin());

const toolChecks: Record<string, ToolCheck> = {
  // Reading / own context (list tools filter by rights)
  overview: allowed,
  project_list: allowed,
  environment_list: allowed,
  design_system_list: allowed,
  task_list: allowed,
  channel_list: allowed,
  integration_list: allowed,
  settings_overview: allowed,
  plugin_list: allowed,
  team_list: allowed,
  team_ask: allowed, // checks the member's "use" itself
  generate_image: allowed,
  memory_search: allowed,
  memory_read: allowed,
  memory_list: allowed,
  memory_list_folders: allowed,
  session_list: (access, input, { project }) => access.require("project", projectOf(input, project), "view"),
  session_read: (access, input) => void requireSession(access, text(input.sessionId) ?? "", "read"),

  // Projects & sessions
  project_create: (access, input) => {
    if (text(input.path)) access.requireAdmin();
    if (text(input.environmentId)) access.require("environment", text(input.environmentId)!, "use");
  },
  project_update: (access, input, { project }) => access.require("project", projectOf(input, project), "manage"),
  project_delete: (access, input) => access.require("project", text(input.projectId) ?? "", "manage"),
  project_set_environment: (access, input, { project }) => {
    access.require("project", projectOf(input, project), "manage");
    if (text(input.environmentId)) access.require("environment", text(input.environmentId)!, "use");
  },
  session_rename: (access, input, { sessionId }) => void requireSession(access, text(input.sessionId) ?? sessionId, "manage"),
  session_move: (access, input, { sessionId }) => {
    requireSession(access, text(input.sessionId) ?? sessionId, "manage");
    access.require("project", text(input.projectId) ?? "", "use");
    requireEnvironmentUse(access, text(input.projectId) ?? "");
  },
  session_delete: (access, input) => void requireSession(access, text(input.sessionId) ?? "", "manage"),

  // Environments
  environment_import_current: admin, // reads the accounts signed in on the server
  environment_save: (access, input, { project }) => {
    const environmentId = text(input.environmentId);
    if (environmentId) access.require("environment", environmentId, "manage");
    const movedProjects = [...((input.addProjectIds as string[] | undefined) ?? []), ...((input.removeProjectIds as string[] | undefined) ?? []), ...(input.assignCurrentProject ? [project.id] : [])];
    for (const projectId of movedProjects) access.require("project", projectId, "manage");
  },
  environment_set_icon: (access, input) => access.require("environment", text(input.environmentId) ?? "", "manage"),
  environment_check: (access, input) => access.require("environment", text(input.environmentId) ?? "", "use"),
  environment_delete: (access, input) => access.require("environment", text(input.environmentId) ?? "", "manage"),
  secret_request: (access, input, { project }) => {
    if (text(input.scope) !== "environment") return access.require("project", project.id, "use");
    const environmentId = environmentOfProject(project.id);
    if (environmentId) access.require("environment", environmentId, "manage");
  },

  // Design systems
  design_system_get: (access, input) => {
    if (text(input.designSystemId)) access.require("design_system", text(input.designSystemId)!, "view");
  },
  design_system_create: (access, input, context) => designSystemTarget(access, input, context, "linkTo"),
  design_system_link: (access, input, context) => {
    access.require("design_system", text(input.designSystemId) ?? "", "use");
    designSystemTarget(access, input, context, "target");
  },
  design_system_write_tokens: (access, input) => access.require("design_system", text(input.designSystemId) ?? "", "manage"),
  design_system_write_file: (access, input) => access.require("design_system", text(input.designSystemId) ?? "", "manage"),
  design_system_delete: (access, input) => access.require("design_system", text(input.designSystemId) ?? "", "manage"),

  // Tasks
  task_save: (access, input, { project }) => {
    if (text(input.taskId)) access.require("task", text(input.taskId)!, "manage");
    if (input.directories !== undefined) access.requireAdmin(); // extra folders open the server's files
    const projectId = projectOf(input, project);
    access.require("project", projectId, "use");
    requireEnvironmentUse(access, projectId);
  },
  task_run: (access, input) => access.require("task", text(input.taskId) ?? "", "use"),
  task_delete: (access, input) => access.require("task", text(input.taskId) ?? "", "manage"),

  // Team
  team_save: (access, input) => {
    const agentId = text(input.agentId);
    if (agentId) access.require("agent", agentId, "manage");
    const environmentId = text(input.environmentId);
    if (environmentId) access.require("environment", environmentId, "manage");
    else if (!agentId) access.requireAdmin();
  },
  team_delete: (access, input) => access.require("agent", text(input.agentId) ?? "", "manage"),

  // Channels, mailboxes (the mail_* tools work on the mailbox bound to this run, which runs as its owner)
  channel_save: (access, input, { project }) => {
    if (text(input.channelId)) access.require("channel", text(input.channelId)!, "manage");
    if (text(input.scope) !== "workspace") {
      access.require("project", projectOf(input, project), "use");
      requireEnvironmentUse(access, projectOf(input, project));
    }
  },
  channel_delete: (access, input) => access.require("channel", text(input.channelId) ?? "", "manage"),
  mail_inbox_save: (access, input, { project }) => {
    if (text(input.inboxId)) access.require("mail_inbox", text(input.inboxId)!, "manage");
    if (text(input.scope) === "project") access.require("project", projectOf(input, project), "use");
  },
  mail_inbox_delete: (access, input) => access.require("mail_inbox", text(input.inboxId) ?? "", "manage"),
  mail_list_inboxes: allowed,
  mail_list_folders: allowed,
  mail_read_message: allowed,
  mail_record: allowed,
  mail_draft_reply: allowed,
  mail_send: allowed,
  mail_move: allowed,
  mail_flag: allowed,

  // Integrations and workspace settings
  mcp_server_save: (access, input, { project }) => {
    const existing = mcpServerStore.get(text(input.serverId) ?? "");
    if (existing) mcpServerManage(access, existing);
    const scope = text(input.scope) ?? existing?.scope ?? "workspace";
    if (scope === "workspace") access.requireAdmin();
    else if (scope === "environment") {
      const environmentId = text(input.environmentId) ?? existing?.environmentId ?? environmentOfProject(project.id);
      if (environmentId) access.require("environment", environmentId, "manage");
    } else access.require("project", project.id, "manage");
  },
  mcp_server_set_enabled: existingMcpServer,
  mcp_server_delete: existingMcpServer,
  skill_create: skillWrite,
  skill_delete: skillWrite,
  skill_set_enabled: admin,
  settings_update: admin,
  plugin_set_enabled: admin,
  plugin_add_folder: admin,
  plugin_remove_folder: admin,

  // Memory
  memory_write: memoryWrite,
  memory_delete: memoryWrite,
  memory_add_file: memoryWrite,
  memory_add_folder: admin, // a folder of the server
  memory_remove_folder: admin,
};

type GuardableTool = { name: string; handler: (input: never, extra: never) => Promise<unknown> };

/** Rights of the person the agent in this session works for. */
export const toolAccess = (sessionId: string): Access => agentActors.accessFor(sessionId);

/** Wraps every tool's handler with its check (denied = an error result the agent can explain). */
export function guardTools<Tool extends GuardableTool>(tools: Tool[], project: Project, sessionId: string): Tool[] {
  return tools.map((tool) => {
    const check = toolChecks[tool.name] ?? admin;
    const originalHandler = tool.handler as (input: ToolInput, extra: unknown) => Promise<unknown>;
    const guardedHandler = async (input: ToolInput, extra: unknown) => {
      const access = toolAccess(sessionId);
      if (!access.full) {
        try {
          check(access, input ?? {}, { project, sessionId });
        } catch (deniedError) {
          const message = deniedError instanceof AccessDeniedError ? deniedError.message : deniedError instanceof Error ? deniedError.message : String(deniedError);
          return { content: [{ type: "text", text: `${t("Nicht erlaubt")}: ${message}` }], isError: true };
        }
      }
      return originalHandler(input, extra);
    };
    return { ...tool, handler: guardedHandler as unknown as Tool["handler"] };
  });
}

/** A resource an agent creates belongs to the person it works for. */
export function claimForActor(sessionId: string, resourceType: ResourceType, resourceId: string): void {
  ownerStore.set(resourceType, resourceId, agentActors.userIdFor(sessionId));
}
