import type { Context, MiddlewareHandler } from "hono";
import { t } from "../i18n.ts";
import { environmentStore } from "../environments.ts";
import { AccessDeniedError, accessForUser, fullAccess, requireSession, type Access, type AccessLevel, type ResourceType, type SessionAccess } from "./access.ts";
import { runForRequestUser } from "../sandbox.ts";
import type { AuthEnv, Principal } from "./routes.ts";

/**
 * Who may call which API route. Every data route needs a rule; a route without one is admin-only (deny by
 * default for members). Rules check what the URL says (resource ids); routes that take the target from the
 * body (e.g. a new task's project) check that themselves with `context.get("access")`.
 */
type RuleContext = { access: Access; params: Record<string, string>; query: (name: string) => string | undefined };
type Check = (ruleContext: RuleContext) => void;
type Rule = { method: string; pattern: RegExp; parameterNames: string[]; check: Check | "skip" };

export function accessForPrincipal(principal: Principal | undefined): Access {
  if (!principal || principal.kind === "open" || principal.kind === "token") return fullAccess;
  return accessForUser(principal.user.id);
}

// ---------------------------------------------------------------- checks

const anyone: Check = () => undefined;
const admin: Check = ({ access }) => access.requireAdmin();
const resource =
  (resourceType: ResourceType, parameterName: string, level: AccessLevel): Check =>
  ({ access, params }) =>
    access.require(resourceType, params[parameterName], level);
const project = (level: AccessLevel) => resource("project", "projectId", level);
const session =
  (needed: SessionAccess): Check =>
  ({ access, params }) =>
    void requireSession(access, params.sessionId, needed);
/** Shell, Git and agent runs in a project use its environment's accounts: that needs "use" on the environment too. */
const projectWithEnvironment =
  (level: AccessLevel): Check =>
  (ruleContext) => {
    project(level)(ruleContext);
    requireEnvironmentUse(ruleContext.access, ruleContext.params.projectId);
  };
/** Only when the query names a project. */
const optionalProject =
  (level: AccessLevel): Check =>
  ({ access, query }) => {
    const projectId = query("projectId");
    if (projectId) access.require("project", projectId, level);
  };

export function requireEnvironmentUse(access: Access, projectId: string): void {
  const environment = environmentStore.forProject(projectId);
  if (environment && !access.can("environment", environment.id, "use")) {
    throw new AccessDeniedError(t("Für die Umgebung „{0}“ dieses Projekts fehlt dir die Freigabe. Frag einen Admin.", environment.name));
  }
}

// ---------------------------------------------------------------- rules (first match wins)

const ruleTable: [string, string, Check | "skip"][] = [
  // Login, own account, invitation links: checked in auth/routes.ts.
  ["*", "/api/auth/*", "skip"],
  ["*", "/api/account", "skip"],
  ["*", "/api/account/*", "skip"],
  ["*", "/api/invitations/open/*", "skip"],
  ["*", "/api/users", admin],
  ["*", "/api/users/*", admin],
  ["*", "/api/invitations", admin],
  ["*", "/api/invitations/*", admin],
  ["GET", "/oauth/mcp/callback", "skip"],
  ["*", "/mcp/*", "skip"],

  // Rights: shares are checked per resource in the route; directory = names for the share dialog.
  ["*", "/api/shares", anyone],
  ["GET", "/api/directory", anyone],
  ["*", "/api/groups", admin],
  ["*", "/api/groups/*", admin],
  ["GET", "/api/audit", admin],

  ["GET", "/api/update-check", anyone],

  // Projects
  ["GET", "/api/projects", anyone],
  ["POST", "/api/projects", anyone],
  ["PATCH", "/api/projects/:projectId", project("manage")],
  ["DELETE", "/api/projects/:projectId", project("manage")],
  ["PUT", "/api/projects/:projectId/environment", project("manage")],
  ["GET", "/api/projects/:projectId/terminals", project("use")],
  ["POST", "/api/projects/:projectId/terminals", projectWithEnvironment("use")],
  ["POST", "/api/projects/:projectId/git/*", projectWithEnvironment("use")],
  ["GET", "/api/projects/:projectId/*", project("view")],
  ["PUT", "/api/projects/:projectId/file", project("use")],
  ["PUT", "/api/projects/:projectId/canvas", project("use")],
  ["POST", "/api/projects/:projectId/sessions", project("use")],
  ["POST", "/api/projects/:projectId/attachments", project("use")],
  ["POST", "/api/projects/:projectId/images", project("use")],
  ["GET", "/preview/:projectId/*", project("view")],
  ["DELETE", "/api/terminals/:terminalId", anyone], // route checks the terminal's project
  ["GET", "/ws/terminals/:terminalId", anyone], // route checks the terminal's project

  // Sessions
  ["POST", "/api/quick-chats", anyone],
  ["GET", "/api/sessions/:sessionId/*", session("read")],
  ["DELETE", "/api/sessions/:sessionId", session("manage")],
  ["PATCH", "/api/sessions/:sessionId", session("manage")],
  ["PUT", "/api/sessions/:sessionId/sharing", session("manage")],
  ["POST", "/api/sessions/:sessionId/worktree", session("manage")],
  ["POST", "/api/sessions/:sessionId/worktree/apply", session("manage")],
  ["DELETE", "/api/sessions/:sessionId/worktree", session("manage")],
  ["POST", "/api/sessions/:sessionId/*", session("write")],
  ["DELETE", "/api/sessions/:sessionId/queue/:queuedMessageId", session("write")],
  ["GET", "/api/today", anyone],
  ["POST", "/api/secret-input/:requestId", anyone], // route checks the request's session
  ["POST", "/api/permissions/:requestId", anyone], // route checks the request's session

  // Team agents
  ["GET", "/api/team", anyone],
  ["POST", "/api/team", anyone], // route: manage on the environment (or admin without one)
  ["PUT", "/api/team/:agentId", resource("agent", "agentId", "manage")],
  ["DELETE", "/api/team/:agentId", resource("agent", "agentId", "manage")],

  // Tasks
  ["GET", "/api/tasks", anyone],
  ["POST", "/api/tasks", anyone], // route: use on the project
  ["PUT", "/api/tasks/:taskId", resource("task", "taskId", "manage")],
  ["DELETE", "/api/tasks/:taskId", resource("task", "taskId", "manage")],
  ["POST", "/api/tasks/:taskId/run", resource("task", "taskId", "use")],
  ["GET", "/api/tasks/:taskId/runs", resource("task", "taskId", "view")],
  ["DELETE", "/api/tasks/:taskId/runs", resource("task", "taskId", "manage")],
  ["DELETE", "/api/task-runs/:runId", anyone], // route checks the run's task

  // Channels, mailboxes
  ["GET", "/api/channels", anyone],
  ["POST", "/api/channels", anyone], // route: use on the project
  ["PUT", "/api/channels/:channelId", resource("channel", "channelId", "manage")],
  ["DELETE", "/api/channels/:channelId", resource("channel", "channelId", "manage")],
  ["GET", "/api/mail", anyone],
  ["POST", "/api/mail", anyone], // route: use on the project / agent
  ["PUT", "/api/mail/:inboxId", resource("mail_inbox", "inboxId", "manage")],
  ["DELETE", "/api/mail/:inboxId", resource("mail_inbox", "inboxId", "manage")],
  ["GET", "/api/mail/:inboxId/activity", resource("mail_inbox", "inboxId", "view")],
  ["POST", "/api/mail/:inboxId/actions/:actionId/approve", resource("mail_inbox", "inboxId", "use")],
  ["POST", "/api/mail/:inboxId/poll", resource("mail_inbox", "inboxId", "use")],

  // Design systems
  ["GET", "/api/design-systems", anyone],
  ["POST", "/api/design-systems", anyone], // route checks link targets
  ["GET", "/api/design-systems/:designSystemId", resource("design_system", "designSystemId", "view")],
  ["PUT", "/api/design-systems/:designSystemId/links", resource("design_system", "designSystemId", "use")], // + route checks targets
  ["PUT", "/api/design-systems/:designSystemId", resource("design_system", "designSystemId", "manage")],
  ["PUT", "/api/design-systems/:designSystemId/tokens", resource("design_system", "designSystemId", "manage")],
  ["DELETE", "/api/design-systems/:designSystemId", resource("design_system", "designSystemId", "manage")],
  ["GET", "/design-systems/:designSystemId/*", anyone], // route: view on the system or a project linked to it

  // Environments
  ["GET", "/api/environments", anyone],
  ["GET", "/api/environment-providers", anyone],
  ["POST", "/api/environments", anyone],
  ["PUT", "/api/environments/:environmentId", resource("environment", "environmentId", "manage")],
  ["PATCH", "/api/environments/:environmentId", resource("environment", "environmentId", "manage")],
  ["DELETE", "/api/environments/:environmentId", resource("environment", "environmentId", "manage")],
  ["POST", "/api/environments/:environmentId/check", resource("environment", "environmentId", "use")],

  // Memory and files (routes check the level: workspace / environment / project)
  ["GET", "/api/folders", optionalProject("view")],
  ["GET", "/api/memory/notes", optionalProject("view")],
  ["GET", "/api/memory/search", optionalProject("view")],
  ["GET", "/api/memory/files", optionalProject("view")],
  ["*", "/api/memory/note", anyone],
  ["*", "/api/memory/files", anyone],
  ["GET", "/api/memory/files/raw", anyone],
  ["GET", "/api/files", anyone],
  ["GET", "/api/files/raw", anyone],
  ["POST", "/api/files/delete", anyone],
  ["POST", "/api/files/to-memory", anyone],

  // Integrations (routes check the server's scope)
  ["GET", "/api/mcp-servers", anyone],
  ["POST", "/api/mcp-servers", anyone],
  ["PUT", "/api/mcp-servers/:serverId", anyone],
  ["DELETE", "/api/mcp-servers/:serverId", anyone],
  ["POST", "/api/mcp-servers/:serverId/test", anyone],
  ["*", "/api/mcp-servers/:serverId/oauth", anyone],
  ["GET", "/api/skills", optionalProject("view")],
  ["GET", "/api/skills/file", optionalProject("view")],
  ["POST", "/api/skills", anyone],
  ["PUT", "/api/skills/file", anyone],
  ["GET", "/api/plugins", anyone],

  // Workspace settings: everyone reads (the UI needs defaults), admins change.
  ["GET", "/api/settings/*", anyone],
  ["GET", "/api/agent-roles", anyone],
  ["GET", "/api/agent-backends", anyone],
  ["GET", "/api/codex/status", anyone],
  ["GET", "/api/providers", anyone],
  ["GET", "/api/claude/status", anyone],
  ["GET", "/api/limits", anyone],
  ["*", "/api/claude/login", anyone], // route: environment manage, else admin
  ["*", "/api/claude/login/*", anyone],
  ["POST", "/api/claude/logout", anyone],
  ["POST", "/api/voice/*", anyone],
  ["GET", "/api/dev-servers", anyone],
  ["POST", "/api/dev-servers/:port/open", anyone],

  ["GET", "/ws", anyone],
];

const compileRule = ([method, path, check]: [string, string, Check | "skip"]): Rule => {
  const parameterNames: string[] = [];
  const source = path
    .split("/")
    .map((segment) => {
      if (segment === "*") return "(?:/.*)?";
      if (segment.startsWith(":")) {
        parameterNames.push(segment.slice(1));
        return "/([^/]+)";
      }
      return segment ? `/${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` : "";
    })
    .join("");
  return { method, pattern: new RegExp(`^${source}/?$`), parameterNames, check };
};
const rules = ruleTable.map(compileRule);

const isDataPath = (requestPath: string) => /^\/(api|ws|preview|design-systems|mcp)(\/|$)/.test(requestPath);

/** Runs after authMiddleware: sets `access` and applies the rule of the route. */
export const accessMiddleware: MiddlewareHandler<AuthEnv> = async (context, nextHandler) => {
  const access = accessForPrincipal(context.get("principal"));
  context.set("access", access);
  // Git and terminals started by this request run in the sandbox when it comes from a member.
  const next = () => runForRequestUser(access.full ? null : access.userId, nextHandler);
  const requestPath = context.req.path;
  if (access.full || context.req.method === "OPTIONS" || !isDataPath(requestPath)) return next();
  const method = context.req.method === "HEAD" ? "GET" : context.req.method;
  const rule = rules.find((candidate) => (candidate.method === "*" || candidate.method === method) && candidate.pattern.test(requestPath));
  if (rule?.check === "skip") return next();
  // Not signed in at all: the auth middleware already answered public routes.
  if (!context.get("principal")) return context.json({ error: t("Nicht angemeldet") }, 401);
  try {
    if (!rule) access.requireAdmin();
    else {
      const match = rule.pattern.exec(requestPath)!;
      const params = Object.fromEntries(rule.parameterNames.map((name, index) => [name, decodeURIComponent(match[index + 1] ?? "")]));
      rule.check({ access, params, query: (name) => context.req.query(name) });
    }
  } catch (accessError) {
    if (accessError instanceof AccessDeniedError) return context.json({ error: accessError.message }, 403);
    throw accessError;
  }
  return next();
};

export const accessErrorResponse = (requestError: unknown, context: Context): Response | null =>
  requestError instanceof AccessDeniedError ? context.json({ error: requestError.message }, 403) : null;
