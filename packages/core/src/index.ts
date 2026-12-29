import { providerLimits } from "./provider-limits.ts";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { z } from "zod";
import { config } from "./config.ts";
import { cancelJob, exportedFile, readJob, revealExportedFile, startExport, startPush } from "./migration-job.ts";
import { listTransferFolders } from "./migration-export.ts";
import { completeUpload, createUpload, maximumReceivedChunkBytes, migrationProtocol, readUploadStatus, restartsItself, writeChunk } from "./migration-receive.ts";
import { imagePublished, latestRelease, requestUpdateInstall } from "./update-check.ts";
import { chatItemStore, projectStore, sessionStore } from "./db.ts";
import { eventHub } from "./events.ts";
import { agentRuntime } from "./agent.ts";
import { secretInput } from "./secret-input.ts";
import { sessionActions } from "./session-actions.ts";
import { agentCommands } from "./slash-commands.ts";
import { readFileTree, resolveInsideProject, unwatchProject, watchProject } from "./files.ts";
import { canvasDocumentSchema, readCanvas, writeCanvas } from "./canvas.ts";
import { nextRunOf, runTask, scheduleTask, startScheduler, taskStore, unscheduleTask } from "./tasks.ts";
import { browseFolders, folderStore } from "./folders.ts";
import { channelStore, toPublicChannel } from "./channels/store.ts";
import { channelManager } from "./channels/manager.ts";
import { mailActionStore, mailInboxFieldDefinitions, mailInboxInputSchema, mailInboxStore, mailMessageStore, type MailInbox } from "./mail/inbox.ts";
import { mailManager } from "./mail/manager.ts";
import { resolveDraft } from "./mail/tools.ts";
import { synthesize, transcribe, voiceConfig, voiceSecretKeys, voiceSettingsSchema } from "./voice.ts";
import { designSystemStore, importLegacyProjectDesignSystems, virtualDesignSystemsPrefix, watchDesignSystems } from "./design-system.ts";
import { environmentInputSchema, environmentStore } from "./environments.ts";
import { presentProviders } from "./environment-providers.ts";
import { discoverProviderModels, providerInputSchema, providerStore } from "./providers.ts";
import { agentBackends } from "./backends/index.ts";
import { agentBackendSettings, isAgentBackendId, normalizeBackendId } from "./agent-backend-settings.ts";
import { agentRoleSettings } from "./agent-roles.ts";
import { listCodexModels } from "./backends/codex-app-server.ts";
import { codexAuth, codexSettings, codexDefaultModel } from "./codex-auth.ts";
import { listDevServers, openDevServer, startPreviewProxy } from "./dev-servers.ts";
import { attachTerminal, closeProjectTerminals, closeTerminal, createTerminal, listTerminals, terminalAvailable, terminalProjectId, type TerminalClientMessage } from "./terminal.ts";
import { gitBranches, gitCommit, gitCreateBranch, gitDiff, gitDiscard, gitInit, gitLog, gitPull, gitPush, gitStage, gitStatus, gitSwitch, gitUnstage } from "./git.ts";
import { listProjectRoots, readRootDirectory, repositoryTopLevel, resolveInsideProjectRoot, resolveProjectRoot } from "./project-roots.ts";
import { applySessionWorktree, createSessionWorktree, removeSessionWorktree, sessionWorktreeStatus } from "./worktrees.ts";
import { harnoldMcp } from "./mcp-http.ts";
import { agentModelSettings, claudeAuth, claudeExecutable, claudeProfileForEnvironment, claudeSettingsSchema, defaultClaudeProfile } from "./claude-auth.ts";
import { claudeModels } from "./claude-models.ts";
import { agentRuntimes } from "./agent-runtimes.ts";
import { teamAgentInputSchema, teamStore } from "./agents.ts";
import { generateImages, imageConfig, imageRequestSchema, imageSecretKeys, imageSettingsSchema } from "./image-generation.ts";
import { mcpOAuth, oauthCallbackPage } from "./mcp-oauth.ts";
import { mcpServerInputSchema, mcpServerStore, skillStore, testMcpServer, toPublicMcpServer } from "./integrations.ts";
import { memoryConfig, memoryIndex, memoryNotes, memorySettingsSchema, startMemory } from "./memory.ts";
import { deleteExpiredQuickChats, quickChatProject, quickChatSettings, startQuickChatCleanup } from "./quick-chats.ts";
import { pluginStore } from "./plugins.ts";
import { discoverExternalMcpServers, importExternalMcpServer } from "./mcp-discovery.ts";
import { saveAttachment } from "./attachments.ts";
import { memoryFiles } from "./memory-files.ts";
import { createProjectRecord } from "./setup-tools.ts";
import { managedFiles, resolveManagedFile } from "./managed-files.ts";
import { languageSettings, parseLanguage, runWithLanguage, t } from "./i18n.ts";
import { expandHomePath } from "./platform.ts";
import { authErrorResponse, authMiddleware, registerAuthRoutes, type AuthEnv } from "./auth/routes.ts";
import { authSessionStore } from "./auth/store.ts";
import { accessChanges, accessForUser, AccessDeniedError, fullAccess, ownerStore, requireSession, shareStore, type Access, type AccessLevel, type ResourceType } from "./auth/access.ts";
import { accessErrorResponse, accessForPrincipal, accessMiddleware, requireEnvironmentUse } from "./auth/policy.ts";
import { registerRightsRoutes } from "./auth/rights-routes.ts";
import { canReceiveEvent } from "./auth/event-filter.ts";
import type { Context } from "hono";

const backendIdSchema = z.enum(["claude-code", "codex", "native"]);
const app = new Hono<AuthEnv>();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

const mimeTypesByExtension: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".csv": "text/csv; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

// Messages in the language of the app that sent the request.
app.use("*", (context, next) => runWithLanguage(parseLanguage(context.req.header("x-harnold-language")) ?? languageSettings.read(), next));

// --- Origin guard (browser attacks: DNS rebinding, cross-origin fetch/WebSocket) ---
// Browsers can be tricked into calling a localhost API from a remote page. Only browser requests
// that are same-origin (localhost family) may pass; non-browser clients (curl, agent programs,
// Node's fetch) send no Origin/Sec-Fetch-Site header and stay allowed – the access token remains
// the gate for those. This middleware also covers the /ws WebSocket handshake.
// A local Core is only reachable through a loopback name. DNS rebinding makes the browser talk to
// 127.0.0.1 while the Host header still says the attacker's domain – so the Host has to be checked too.
const isLoopbackHostname = (hostname: string) => hostname === "::1" || hostname === "localhost" || /^127\./.test(hostname);
const boundToLoopbackOnly = isLoopbackHostname(config.host.toLowerCase());

const originHostname = (origin: string): string | null => {
  try {
    return new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Server mode (HARNOLD_TOKEN set): the desktop app loads its UI from its own local Core (a loopback origin) and talks to this
 * remote Core, so those requests are cross-origin by design. Safe because every request needs the token explicitly
 * (Authorization header / ?token=, never cookies), and only loopback origins are let through. Without a token the strict
 * guard below applies.
 */
const isDesktopAppOrigin = (origin: string): boolean => {
  if (!config.accessToken) return false;
  const hostname = originHostname(origin);
  return hostname !== null && isLoopbackHostname(hostname);
};

const mcpOAuthCallbackPath = "/oauth/mcp/callback";

app.use("*", cors({
  origin: (origin) => (isDesktopAppOrigin(origin) ? origin : null),
  allowHeaders: ["authorization", "content-type", "x-harnold-language"],
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  maxAge: 600,
}));

function isTrustedBrowserRequest(context: { req: { header: (name: string) => string | undefined } }): boolean {
  const origin = context.req.header("origin");
  const fetchSite = context.req.header("sec-fetch-site");
  if (fetchSite === "cross-site") return Boolean(config.accessToken) && (!origin || isDesktopAppOrigin(origin));
  const hostHeader = (context.req.header("host") ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (boundToLoopbackOnly && hostHeader && !isLoopbackHostname(hostHeader)) return false;
  if (!origin) return true; // not sent by browsers for same-origin GETs and by non-browser clients
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  // Same origin as the request itself (also correct behind a reverse proxy in server mode).
  if (originUrl.host.toLowerCase() === (context.req.header("host") ?? "").toLowerCase()) return true;
  return isLoopbackHostname(originUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase());
}

app.use("*", async (context, next) => {
  // The OAuth provider redirects the browser here (cross-site by design); the one-time state is the secret.
  if (context.req.method === "GET" && context.req.path === mcpOAuthCallbackPath) return next();
  if (!isTrustedBrowserRequest(context)) return context.json({ error: t("Nicht autorisiert") }, 403);
  await next();
});

// --- Auth (only active when HARNOLD_TOKEN is set): access token, user sessions (cookie or device token) ---
app.use("*", authMiddleware);
// --- Rights (multi-user): every data route has a rule in auth/policy.ts; members only reach what is shared with them ---
app.use("*", accessMiddleware);

const accessOf = (context: Context<AuthEnv>): Access => context.get("access") ?? fullAccess;
/** Signed-in person sending the request; null for the access token / a local Core. */
const actingUserIdOf = (context: Context<AuthEnv>): string | null => {
  const principal = context.get("principal");
  return principal?.kind === "user" ? principal.user.id : null;
};
/** The creator of a new resource manages it. */
const claimOwnership = (context: Context<AuthEnv>, resourceType: ResourceType, resourceId: string) => ownerStore.set(resourceType, resourceId, actingUserIdOf(context));

/** New with every start: lets the UI notice a finished server update even when it missed the short outage. */
const serverInstanceId = crypto.randomUUID();
/** Passes the auth middleware only when signed in (or no login required). Used by older desktop apps and while updating. */
app.get("/api/auth/check", (context) => context.json({ ok: true, tokenRequired: Boolean(config.accessToken), instanceId: serverInstanceId }));
registerAuthRoutes(app);
registerRightsRoutes(app);

/** Closes a WebSocket as soon as the user session it was opened with ends (logout, revoked, account disabled). */
function closeWithAuthSession(principal: AuthEnv["Variables"]["principal"] | undefined, socket: { close: (code?: number, reason?: string) => void }): () => void {
  if (principal?.kind !== "user") return () => undefined;
  const authSessionId = principal.session.id;
  return authSessionStore.onEnd((endedSessionIds) => {
    if (endedSessionIds.includes(authSessionId)) socket.close(4401, "signed out");
  });
}

/** Server mode: tells the UI whether a newer release exists (and, for Docker, whether its image is already published). */
app.get("/api/update-check", async (context) => {
  // Never cached by the browser or a proxy: "Nach Updates suchen" must always see the current state.
  context.header("cache-control", "no-store");
  const deployment = process.env.HARNOLD_DEPLOYMENT ?? "local";
  try {
    const latest = await latestRelease(context.req.query("fresh") === "1");
    // Docker: a release is installable only once its image is in the registry (built a few minutes after the release).
    const imageReady = latest && deployment === "docker" ? await imagePublished(latest.version) : true;
    return context.json({ deployment, latest, imageReady, canInstall: Boolean(process.env.HARNOLD_UPDATER_URL) });
  } catch (checkError) {
    return context.json({ error: checkError instanceof Error ? checkError.message : String(checkError) }, 502);
  }
});

/** Docker server: the update sidecar pulls the new image and restarts this container. */
app.post("/api/update-install", async (context) => {
  try {
    await requestUpdateInstall();
    return context.json({ ok: true });
  } catch (installError) {
    return context.json({ error: installError instanceof Error ? installError.message : String(installError) }, 502);
  }
});

// --- Moving to another Harnold: push to a server, export to a file, import ---
const transferSelectionSchema = z
  .object({
    scope: z.enum(["workspace", "agents"]).default("workspace"),
    excludedFolders: z.array(z.string()).default([]),
    includeAgentConfiguration: z.boolean().default(true),
    includeAgentTranscripts: z.boolean().default(true),
  })
  .refine((selection) => selection.scope === "workspace" || selection.includeAgentConfiguration || selection.includeAgentTranscripts, { message: "empty selection" });

app.get("/api/migration/folders", async (context) => context.json(await listTransferFolders()));
app.post("/api/migration/push", async (context) => {
  const body = await context.req.json();
  const { serverUrl, token } = z.object({ serverUrl: z.string().min(1), token: z.string().default("") }).parse(body);
  return context.json(await startPush(serverUrl, token, transferSelectionSchema.parse(body)));
});
app.post("/api/migration/export", async (context) => context.json(startExport(transferSelectionSchema.parse(await context.req.json()))));
app.get("/api/migration/job", (context) => context.json(readJob()));
app.delete("/api/migration/job", (context) => context.json(cancelJob()));
app.post("/api/migration/export/reveal", (context) => {
  revealExportedFile();
  return context.json({ ok: true });
});
app.get("/api/migration/export/file", (context) => {
  const filePath = exportedFile();
  if (!filePath) return context.json({ error: t("Die Exportdatei gibt es nicht mehr.") }, 404);
  return new Response(Readable.toWeb(fs.createReadStream(filePath)) as ReadableStream, {
    headers: { "content-type": "application/gzip", "content-length": String(fs.statSync(filePath).size), "content-disposition": `attachment; filename="${path.basename(filePath)}"`, "cache-control": "no-store" },
  });
});

/** Another core may move here only if this one restarts by itself afterwards (Docker server). */
app.get("/api/migration/status", (context) => context.json({ ...migrationProtocol, canImport: restartsItself() }));
const unknownUpload = () => ({ error: t("Der Server kennt diese Übertragung nicht mehr. Starte sie erneut.") });

app.post("/api/migration/uploads", async (context) => {
  const { sizeBytes, unpackedBytes } = z.object({ sizeBytes: z.number().int().positive(), unpackedBytes: z.number().int().nonnegative().optional() }).parse(await context.req.json());
  return context.json(createUpload(sizeBytes, unpackedBytes));
});

app.put("/api/migration/uploads/:uploadId/chunk", async (context) => {
  const offset = z.coerce.number().int().nonnegative().parse(context.req.query("offset"));
  const declaredBytes = Number(context.req.header("content-length"));
  if (!(declaredBytes > 0 && declaredBytes <= maximumReceivedChunkBytes)) return context.json({ error: t("Ungültiges Archiv") }, 413);
  const chunk = Buffer.from(await context.req.arrayBuffer());
  // A connection cut off halfway: ask for the piece again.
  if (chunk.length !== declaredBytes) return context.json({ error: t("Kein Archiv übertragen") }, 408);
  const result = writeChunk(context.req.param("uploadId"), offset, chunk);
  return result ? context.json(result) : context.json(unknownUpload(), 404);
});

app.post("/api/migration/uploads/:uploadId/complete", (context) => {
  const uploadStatus = completeUpload(context.req.param("uploadId"));
  return uploadStatus ? context.json(uploadStatus) : context.json(unknownUpload(), 404);
});

app.get("/api/migration/uploads/:uploadId", (context) => {
  context.header("cache-control", "no-store");
  const uploadStatus = readUploadStatus(context.req.param("uploadId"));
  return uploadStatus ? context.json(uploadStatus) : context.json(unknownUpload(), 404);
});

/** Desktop apps up to 0.18 sent everything in one request, which large workspaces did not survive. */
app.post("/api/migration/import", (context) => context.json({ error: t("Diese Desktop-App ist zu alt für den Umzug. Aktualisiere sie zuerst.") }, 400));

// Errors: the full error goes to the log; the client gets the message with filesystem paths
// removed (a stack trace or an absolute path helps an attacker, not the user).
const redactPaths = (message: string): string => {
  // Absolute paths, and the home-relative form they turn into below, say nothing to the user.
  return message
    .split(os.homedir()).join("~")
    .replace(/(?:^|[\s("'`=])((?:~|\/)[\w.@+-]*(?:\/[\w.@+-]+)+)/g, (_match, pathLike: string) => (pathLike.includes("/node_modules/") ? " node_modules/…" : " …"))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
};

app.onError((requestError, context) => {
  const authResponse = authErrorResponse(requestError, context) ?? accessErrorResponse(requestError, context);
  if (authResponse) return authResponse;
  console.error("[api]", requestError);
  // Validation errors are about the request itself – field names are safe and useful.
  if (requestError instanceof z.ZodError) {
    const issues = requestError.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
    return context.json({ error: redactPaths(issues) }, 400);
  }
  return context.json({ error: redactPaths(requestError.message) || t("Unbekannter Fehler") }, 400);
});

const requireProject = (projectId: string) => {
  const project = projectStore.get(projectId);
  if (!project) throw new Error(t("Projekt nicht gefunden"));
  return project;
};

// --- Projects ---
app.get("/api/projects", (context) => {
  const access = accessOf(context);
  return context.json(projectStore.list().flatMap((project) => {
    const level = access.levelOf("project", project.id);
    return level ? [{ ...project, access: level }] : [];
  }));
});

app.post("/api/projects", async (context) => {
  const body = z
    .object({ name: z.string().min(1), path: z.string().optional(), environmentId: z.string().nullable().optional() })
    .parse(await context.req.json());
  const access = accessOf(context);
  // A folder of the server's choice opens the whole machine: only admins pick one.
  if (body.path?.trim()) access.requireAdmin();
  if (body.environmentId) access.require("environment", body.environmentId, "use");
  const project = createProjectRecord(body.name, body.path, body.environmentId);
  claimOwnership(context, "project", project.id);
  return context.json({ ...project, access: "manage" });
});

app.put("/api/projects-order", async (context) => {
  const body = z.object({ projectIds: z.array(z.string()) }).parse(await context.req.json());
  projectStore.reorder(body.projectIds);
  return context.json(projectStore.list());
});

app.patch("/api/projects/:projectId", async (context) => {
  const project = requireProject(context.req.param("projectId"));
  const body = z.object({ name: z.string().trim().min(1).optional(), icon: z.string().trim().max(40).nullable().optional() }).parse(await context.req.json());
  projectStore.update(project.id, { name: body.name, icon: body.icon === "" ? null : body.icon });
  return context.json(projectStore.get(project.id));
});

app.delete("/api/projects/:projectId", (context) => {
  if (requireProject(context.req.param("projectId")).kind === "quick") throw new Error(t("Quick Chats lassen sich nicht entfernen"));
  // Removes only Harnold's record; the folder on disk stays untouched.
  unwatchProject(context.req.param("projectId"));
  environmentStore.assignProject(context.req.param("projectId"), null);
  for (const task of taskStore.list().filter((candidate) => candidate.projectId === context.req.param("projectId"))) {
    unscheduleTask(task.id);
    taskStore.remove(task.id);
  }
  eventHub.publish({ type: "tasks_changed" });
  folderStore.removeOwner("project", context.req.param("projectId"));
  closeProjectTerminals(context.req.param("projectId"));
  projectStore.remove(context.req.param("projectId"));
  shareStore.removeResource("project", context.req.param("projectId"));
  return context.json({ ok: true });
});

/** Desktop: shows the project folder in Finder / the file manager of the machine the Core runs on. */
app.post("/api/projects/:projectId/reveal", (context) => {
  const project = requireProject(context.req.param("projectId"));
  const [command, args] = process.platform === "darwin" ? ["open", [project.path]] : process.platform === "win32" ? ["explorer", [project.path]] : ["xdg-open", [project.path]];
  spawn(command, args, { detached: true, stdio: "ignore" }).on("error", () => undefined).unref();
  return context.json({ ok: true });
});

// --- Files ---
app.get("/api/projects/:projectId/tree", (context) =>
  context.json(readFileTree(requireProject(context.req.param("projectId")))),
);

/** The folders the project consists of (project folder, attached folders, chat worktrees) with their repositories. */
app.get("/api/projects/:projectId/roots", async (context) => context.json(await listProjectRoots(requireProject(context.req.param("projectId")))));

/** One level of a project folder (the file panel loads deeper levels on expand). */
app.get("/api/projects/:projectId/directory", (context) => {
  const project = requireProject(context.req.param("projectId"));
  return context.json(readRootDirectory(resolveProjectRoot(project, context.req.query("root")), context.req.query("path") ?? ""));
});

// ?root= reads/writes in one of the project's folders; without it, the project folder.
app.get("/api/projects/:projectId/file", (context) => {
  const project = requireProject(context.req.param("projectId"));
  const absolutePath = resolveInsideProjectRoot(project, context.req.query("root"), context.req.query("path") ?? "");
  if ((fs.statSync(absolutePath, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) throw new Error(t("Datei ist zu groß für den Editor."));
  return context.json({ content: fs.readFileSync(absolutePath, "utf8") });
});

app.put("/api/projects/:projectId/file", async (context) => {
  const project = requireProject(context.req.param("projectId"));
  const body = z.object({ path: z.string().min(1), content: z.string(), root: z.string().optional() }).parse(await context.req.json());
  const absolutePath = resolveInsideProjectRoot(project, body.root, body.path);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, body.content);
  return context.json({ ok: true });
});

// --- Canvas ---
app.get("/api/projects/:projectId/canvas", (context) => context.json(readCanvas(requireProject(context.req.param("projectId")))));

app.put("/api/projects/:projectId/canvas", async (context) => {
  const project = requireProject(context.req.param("projectId"));
  writeCanvas(project, canvasDocumentSchema.parse(await context.req.json()));
  return context.json({ ok: true });
});

// Live preview: serves project files as-is so HTML artifacts render with their relative assets.
app.get("/preview/:projectId/*", (context) => {
  const project = requireProject(context.req.param("projectId"));
  const relativePath = decodeURIComponent(context.req.path.split("/").slice(3).join("/"));
  // Both resolvers follow no symlinks: resolving the file (not just the folder) is what makes this safe.
  const resolvePreviewPath = (previewPath: string): string => {
    if (!previewPath.startsWith(virtualDesignSystemsPrefix)) return resolveInsideProject(project, previewPath);
    // Linked design systems appear inside every project under _harnold/design-systems/<id>/
    const [designSystemId, ...fileSegments] = previewPath.slice(virtualDesignSystemsPrefix.length).split("/");
    return designSystemStore.resolveFile(designSystemId, fileSegments.join("/"));
  };
  let absolutePath = resolvePreviewPath(relativePath);
  if (fs.existsSync(absolutePath) && fs.statSync(absolutePath).isDirectory()) absolutePath = resolvePreviewPath(`${relativePath.replace(/\/+$/, "")}/index.html`);
  if (!fs.existsSync(absolutePath)) return context.text("Nicht gefunden", 404);
  const contentType = mimeTypesByExtension[path.extname(absolutePath).toLowerCase()] ?? "application/octet-stream";
  return context.body(fs.readFileSync(absolutePath), 200, { "content-type": contentType, "cache-control": "no-store" });
});

// --- Sessions ---
app.get("/api/projects/:projectId/sessions", (context) => {
  const access = accessOf(context);
  return context.json(
    sessionStore.listByProject(context.req.param("projectId")).flatMap((session) => {
      const sessionAccess = access.sessionAccess(session);
      return sessionAccess ? [{ ...session, access: sessionAccess, running: agentRuntime.isRunning(session.id) }] : [];
    }),
  );
});

/** "New session" reuses a still empty session of the project instead of piling up empty ones. */
/** Reuses an unused empty session (switching it to the requested team agent) or creates one. */
function emptyOrNewSession(projectId: string, agentId: string | null, access: Access) {
  if (agentId && !teamStore.forProject(projectId).some((agent) => agent.id === agentId)) throw new Error(t("Agent gehört nicht zum Team dieses Projekts"));
  if (agentId) access.require("agent", agentId, "use");
  const createdBy = access.userId;
  const emptySession = sessionStore
    .listByProject(projectId)
    // Only one's own empty session is reused.
    .find((session) => session.createdBy === createdBy && !session.agentSessionId && !session.forkOriginSessionId && !agentRuntime.isRunning(session.id) && chatItemStore.list(session.id).length === 0 && !session.title.startsWith("Team · ") && !session.taskId && !session.mailInboxId);
  if (emptySession) {
    if (emptySession.agentId !== agentId) {
      sessionStore.update(emptySession.id, { agentId });
      eventHub.publish({ type: "sessions_changed", projectId });
    }
    return sessionStore.get(emptySession.id)!;
  }
  const session = sessionStore.create(projectId, "Neue Session", undefined, agentId, createdBy);
  eventHub.publish({ type: "sessions_changed", projectId });
  return { ...session, access: "manage" as const };
}

/** Folders added to a chat: absolute, existing, without duplicates (`~` = home). */
function chatDirectories(requestedDirectories: string[]): string[] {
  const resolved = requestedDirectories.map((directory) => path.resolve(expandHomePath(directory)));
  for (const directory of resolved) {
    if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error(t("Ordner nicht gefunden: {0}", directory));
  }
  return [...new Set(resolved)];
}

app.post("/api/projects/:projectId/sessions", async (context) => {
  const body = z.object({ agentId: z.string().nullish() }).parse(await context.req.json().catch(() => ({})));
  return context.json(emptyOrNewSession(requireProject(context.req.param("projectId")).id, body.agentId ?? null, accessOf(context)));
});

// --- Team (several agents per environment) ---
app.get("/api/team", (context) => {
  const access = accessOf(context);
  return context.json(teamStore.list().flatMap((agent) => {
    const level = access.levelOf("agent", agent.id);
    return level ? [{ ...agent, access: level }] : [];
  }));
});
/** Agents of an environment are created by whoever manages it; workspace-wide ones by admins. */
const requireAgentHome = (access: Access, environmentId: string | null | undefined) => {
  if (environmentId) access.require("environment", environmentId, "manage");
  else access.requireAdmin();
};
app.post("/api/team", async (context) => {
  const agentInput = teamAgentInputSchema.parse(await context.req.json());
  requireAgentHome(accessOf(context), agentInput.environmentId);
  const agent = teamStore.save(agentInput);
  claimOwnership(context, "agent", agent.id);
  return context.json(agent);
});
app.put("/api/team/:agentId", async (context) => {
  const agentInput = teamAgentInputSchema.parse(await context.req.json());
  if (agentInput.environmentId !== teamStore.get(context.req.param("agentId"))?.environmentId) requireAgentHome(accessOf(context), agentInput.environmentId);
  return context.json(teamStore.save(agentInput, context.req.param("agentId")));
});
app.delete("/api/team/:agentId", (context) => {
  teamStore.remove(context.req.param("agentId"));
  shareStore.removeResource("agent", context.req.param("agentId"));
  return context.json({ ok: true });
});

// --- Quick Chats (no project) ---
app.post("/api/quick-chats", (context) => context.json(emptyOrNewSession(quickChatProject().id, null, accessOf(context))));

app.get("/api/settings/quick-chats", (context) => context.json(quickChatSettings.read()));
app.put("/api/settings/quick-chats", async (context) => {
  const body = z.object({ autoDeleteDays: z.number().int().min(1).max(3650).nullable() }).parse(await context.req.json());
  quickChatSettings.write(body);
  deleteExpiredQuickChats();
  return context.json(quickChatSettings.read());
});

// Files only this conversation refers to – offered (opt-in) for deletion together with the session.
app.get("/api/sessions/:sessionId/exclusive-files", (context) => context.json(managedFiles.exclusiveToConversation(context.req.param("sessionId"))));

app.delete("/api/sessions/:sessionId", (context) => {
  const session = sessionStore.get(context.req.param("sessionId"));
  if (session) {
    agentRuntime.clearQueue(session.id);
    agentRuntime.interrupt(session.id);
    agentRuntime.release(session.id);
    // Opt-in only: ?deleteFiles=1 also removes attachments/images no other session or design file uses.
    if (context.req.query("deleteFiles") === "1") managedFiles.remove(managedFiles.exclusiveToConversation(session.id).map((file) => file.id));
    sessionStore.remove(session.id);
    eventHub.publish({ type: "sessions_changed", projectId: session.projectId });
  }
  return context.json({ ok: true });
});

app.patch("/api/sessions/:sessionId", async (context) => {
  const body = z
    .object({ title: z.string().min(1).optional(), projectId: z.string().optional(), agentId: z.string().nullable().optional(), directories: z.array(z.string().trim().min(1)).max(20).optional(), model: z.string().nullable().optional(), backendId: backendIdSchema.nullable().optional() })
    .parse(await context.req.json());
  const sessionId = context.req.param("sessionId");
  const access = accessOf(context);
  // Extra folders give the agent the server's files: admins only.
  if (body.directories) access.requireAdmin();
  if (body.projectId) access.require("project", body.projectId, "use");
  if (body.agentId) access.require("agent", body.agentId, "use");
  if (body.title) sessionActions.rename(sessionId, body.title);
  if (body.directories) {
    const session = sessionStore.get(sessionId);
    if (!session) throw new Error(t("Session nicht gefunden"));
    sessionStore.update(sessionId, { directories: chatDirectories(body.directories) });
    eventHub.publish({ type: "sessions_changed", projectId: session.projectId });
  }
  if (body.model !== undefined || body.backendId !== undefined) {
    const session = sessionStore.get(sessionId);
    if (!session) throw new Error(t("Session nicht gefunden"));
    sessionStore.update(sessionId, { ...(body.model !== undefined ? { model: body.model || null } : {}), ...(body.backendId !== undefined ? { pickedBackendId: body.backendId } : {}) });
    eventHub.publish({ type: "sessions_changed", projectId: session.projectId });
  }
  if (body.agentId !== undefined) {
    const session = sessionStore.get(sessionId);
    if (!session) throw new Error(t("Session nicht gefunden"));
    if (body.agentId && !teamStore.forProject(session.projectId).some((agent) => agent.id === body.agentId)) throw new Error(t("Agent gehört nicht zum Team dieses Projekts"));
    // A different agent = a different persona: the next turn starts a fresh agent context, the timeline stays.
    if (body.agentId !== session.agentId) sessionStore.resetAgentContext(sessionId);
    sessionStore.update(sessionId, { agentId: body.agentId });
    eventHub.publish({ type: "sessions_changed", projectId: session.projectId });
  }
  const moveResult = body.projectId ? sessionActions.move(sessionId, body.projectId) : { deferred: false };
  return context.json({ ok: true, ...moveResult });
});

/** Who else sees a conversation: only its creator, the project team reading, or writing too. */
app.put("/api/sessions/:sessionId/sharing", async (context) => {
  const { sharing } = z.object({ sharing: z.enum(["private", "read", "write"]) }).parse(await context.req.json());
  const session = requireSession(accessOf(context), context.req.param("sessionId"), "manage");
  sessionStore.setSharing(session.id, sharing);
  accessChanges.bump();
  eventHub.publish({ type: "sessions_changed", projectId: session.projectId });
  return context.json({ ok: true, sharing });
});

// --- Folders with access (memory levels) ---
const folderScopeSchema = z.enum(["project", "environment", "workspace"]);

/** Owner of a folder level: project id, environment id, or "" for the workspace. */
function folderOwnerId(scope: "project" | "environment" | "workspace", projectId: string | null): string {
  if (scope === "workspace") return "";
  const project = requireProject(projectId ?? "");
  if (scope === "project") return project.id;
  const environment = environmentStore.forProject(project.id);
  if (!environment) throw new Error(t("Projekt gehört zu keiner Umgebung"));
  return environment.id;
}

function foldersForProject(projectId: string | null) {
  const environment = projectId ? environmentStore.forProject(projectId) : undefined;
  return {
    project: projectId ? folderStore.list("project", projectId) : [],
    environment: environment ? folderStore.list("environment", environment.id) : [],
    workspace: folderStore.list("workspace", ""),
  };
}

app.get("/api/folders", (context) => context.json(foldersForProject(context.req.query("projectId") || null)));

app.get("/api/folders/browse", (context) => context.json(browseFolders(context.req.query("path"))));

app.post("/api/folders", async (context) => {
  const body = z.object({ scope: folderScopeSchema, projectId: z.string().nullish(), path: z.string().trim().min(1) }).parse(await context.req.json());
  const addedFolder = folderStore.add(body.scope, folderOwnerId(body.scope, body.projectId ?? null), body.path);
  eventHub.publish({ type: "folders_changed" });
  return context.json(addedFolder);
});

app.delete("/api/folders", (context) => {
  const scope = folderScopeSchema.parse(context.req.query("scope"));
  folderStore.remove(scope, folderOwnerId(scope, context.req.query("projectId") || null), context.req.query("path") ?? "");
  eventHub.publish({ type: "folders_changed" });
  return context.json({ ok: true });
});

app.post("/api/sessions/:sessionId/clear", (context) => {
  sessionActions.clear(context.req.param("sessionId"));
  return context.json({ ok: true });
});

app.get("/api/projects/:projectId/commands", (context) => {
  const project = requireProject(context.req.param("projectId"));
  const backendId = normalizeBackendId(context.req.query("backend")) ?? environmentStore.backendFor(project.id);
  return context.json(agentCommands.list(project, backendId));
});

app.get("/api/sessions/:sessionId/items", (context) => context.json(chatItemStore.list(context.req.param("sessionId"))));

const permissionModeSchema = z.enum(["default", "acceptEdits", "bypassPermissions", "plan"]);
const attachmentSchema = z.object({ path: z.string().min(1), name: z.string().min(1), mimeType: z.string(), size: z.number() });

// Files attached to a chat message (multipart field "files"); stored under attachments/ in the project.
app.post("/api/projects/:projectId/attachments", async (context) => {
  const project = requireProject(context.req.param("projectId"));
  const formBody = await context.req.parseBody({ all: true });
  const uploadedFiles = [formBody.files].flat().filter((entry): entry is File => entry instanceof File);
  if (!uploadedFiles.length) throw new Error(t("Keine Datei erhalten"));
  const attachments = await Promise.all(
    uploadedFiles.map(async (uploadedFile) => saveAttachment(project, uploadedFile.name, uploadedFile.type, Buffer.from(await uploadedFile.arrayBuffer()))),
  );
  return context.json(attachments);
});

/** An agent turn uses the project's environment (accounts) and maybe a team agent: both need "use". */
function assertMayRunAgent(access: Access, session: { projectId: string; agentId: string | null }): void {
  requireEnvironmentUse(access, session.projectId);
  if (session.agentId) access.require("agent", session.agentId, "use");
}

app.post("/api/sessions/:sessionId/messages", async (context) => {
  const body = z
    .object({
      text: z.string(),
      permissionMode: permissionModeSchema.default("default"),
      model: z.string().optional(),
      backendId: backendIdSchema.optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
      attachments: z.array(attachmentSchema).max(20).optional(),
    })
    .refine((body) => body.text.trim() || body.attachments?.length, "Nachricht ist leer")
    .parse(await context.req.json());
  const sessionId = context.req.param("sessionId");
  const session = sessionStore.get(sessionId);
  if (!session) throw new Error(t("Session nicht gefunden"));
  assertMayRunAgent(accessOf(context), session);
  const actingUserId = actingUserIdOf(context);
  agentRuntime.assertCommandAvailable(session, body.text, body.backendId);
  // While a turn runs, the message waits in the queue and starts afterwards.
  if (agentRuntime.isRunning(sessionId)) {
    // Like the Claude desktop app: the running turn picks the message up; otherwise it waits in the queue.
    if (agentRuntime.steer({ sessionId, ...body })) return context.json({ ok: true, steered: true });
    return context.json({ ok: true, queued: agentRuntime.enqueue({ sessionId, ...body, actingUserId }) });
  }
  await agentRuntime.assertReady(sessionId, body.backendId); // friendly error when the agent program is missing or not signed in
  void agentRuntime.runTurn({ sessionId, ...body, actingUserId }).catch((turnError) => console.error("[agent]", turnError));
  return context.json({ ok: true });
});

app.post("/api/sessions/:sessionId/rewind-files", async (context) => {
  const body = z.object({ itemId: z.string().min(1), dryRun: z.boolean().default(false) }).parse(await context.req.json());
  return context.json(await agentRuntime.rewindFiles(context.req.param("sessionId"), body.itemId, body.dryRun));
});

app.get("/api/sessions/:sessionId/background-tasks", (context) => context.json(agentRuntime.backgroundTasksFor(context.req.param("sessionId"))));

app.post("/api/sessions/:sessionId/background-tasks/:taskId/stop", async (context) => {
  await agentRuntime.stopBackgroundTask(context.req.param("sessionId"), context.req.param("taskId"));
  return context.json({ ok: true });
});

app.get("/api/sessions/:sessionId/context", async (context) =>
  context.json(await agentRuntime.measureContext(context.req.param("sessionId"), context.req.query("model") || undefined)),
);

app.get("/api/sessions/:sessionId/queue", (context) => context.json(agentRuntime.queueFor(context.req.param("sessionId"))));

app.delete("/api/sessions/:sessionId/queue/:queuedMessageId", (context) => {
  agentRuntime.removeQueued(context.req.param("sessionId"), context.req.param("queuedMessageId"));
  return context.json({ ok: true });
});

app.post("/api/sessions/:sessionId/queue/:queuedMessageId/send-now", (context) => {
  agentRuntime.sendQueuedNow(context.req.param("sessionId"), context.req.param("queuedMessageId"));
  return context.json({ ok: true });
});

/** Edit a sent message: new version of the conversation from that message on, then run it. */
app.post("/api/sessions/:sessionId/edit", async (context) => {
  const body = z
    .object({ itemId: z.string(), text: z.string().min(1), permissionMode: permissionModeSchema.default("default"), model: z.string().optional() })
    .parse(await context.req.json());
  const session = sessionStore.get(context.req.param("sessionId"));
  if (!session) throw new Error(t("Session nicht gefunden"));
  assertMayRunAgent(accessOf(context), session);
  await environmentStore.agentSetupFor(session.projectId);
  const editedItem = chatItemStore.list(session.id).find((chatItem) => chatItem.id === body.itemId);
  const forkedSession = sessionActions.forkForEdit(session.id, body.itemId);
  void agentRuntime
    .runTurn({
      sessionId: forkedSession.id,
      text: body.text,
      permissionMode: body.permissionMode,
      model: body.model,
      // The edit changes the text; files attached to the original message stay attached.
      attachments: editedItem?.kind === "user_text" ? editedItem.attachments : undefined,
      actingUserId: actingUserIdOf(context),
    })
    .catch((turnError) => console.error("[agent]", turnError));
  return context.json(forkedSession);
});

app.post("/api/sessions/:sessionId/interrupt", (context) => {
  agentRuntime.interrupt(context.req.param("sessionId"));
  return context.json({ ok: true });
});

// --- Today: what needs attention right now ---
app.get("/api/today", (context) => {
  const access = accessOf(context);
  const sessionInfo = (sessionId: string | null) => {
    const session = sessionId ? sessionStore.get(sessionId) : undefined;
    return session && access.canSeeSession(session) ? { sessionId: session.id, sessionTitle: session.title, projectId: session.projectId, projectName: projectStore.get(session.projectId)?.name ?? "" } : null;
  };
  const recentSessions = projectStore
    .list()
    // Task runs are shown as task results, not as chats to continue.
    .filter((project) => access.can("project", project.id, "view"))
    .flatMap((project) => sessionStore.listByProject(project.id).filter((session) => !session.taskId && access.canSeeSession(session)).slice(0, 3))
    .sort((first, second) => second.updatedAt - first.updatedAt)
    .slice(0, 24)
    .map((session) => ({ ...sessionInfo(session.id)!, updatedAt: session.updatedAt }));
  return context.json({
    waiting: agentRuntime.listPendingPermissions().flatMap((pending) => {
      const info = sessionInfo(pending.sessionId);
      return info ? [{ ...pending, ...info }] : [];
    }),
    running: agentRuntime.listRunningSessionIds().flatMap((sessionId) => {
      const info = sessionInfo(sessionId);
      return info ? [info] : [];
    }),
    taskResults: taskStore
      .listRecentRuns(Date.now() - 24 * 60 * 60 * 1000)
      .filter((taskRun) => taskRun.status !== "running" && access.can("task", taskRun.taskId, "view"))
      .slice(0, 5)
      .map((taskRun) => ({ ...taskRun, taskName: taskStore.get(taskRun.taskId)?.name ?? "Task", session: sessionInfo(taskRun.sessionId) })),
    recentSessions,
  });
});

// The value only lives in this request: it is stored in the environment and never echoed back.
app.post("/api/secret-input/:requestId", async (context) => {
  const body = z.object({ value: z.string().optional() }).parse(await context.req.json());
  const requestId = context.req.param("requestId");
  requirePendingRequestSession(accessOf(context), requestId);
  const done = body.value?.trim() ? secretInput.submit(requestId, body.value.trim()) : secretInput.cancel(requestId);
  return context.json({ ok: done });
});

/** Questions/approvals of a running turn are answered by whoever may write in its conversation. */
function requirePendingRequestSession(access: Access, requestId: string): void {
  if (access.full) return;
  const pending = agentRuntime.listPendingPermissions().find((candidate) => candidate.requestId === requestId);
  if (pending) requireSession(access, pending.sessionId, "write");
}

app.post("/api/permissions/:requestId", async (context) => {
  const body = z
    .object({
      allow: z.boolean(),
      answers: z.record(z.string(), z.string()).optional(),
      always: z.boolean().optional(),
      permissionMode: permissionModeSchema.optional(),
      message: z.string().max(10_000).optional(),
    })
    .parse(await context.req.json());
  requirePendingRequestSession(accessOf(context), context.req.param("requestId"));
  return context.json({ ok: agentRuntime.resolvePermission(context.req.param("requestId"), body) });
});

// --- Tasks ---
const taskInputSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  prompt: z.string().min(1),
  schedule: z.string().min(1),
  enabled: z.boolean(),
  permissionMode: permissionModeSchema,
  model: z.string().nullable(),
  /** Agent program of the runs; null = the project's environment, else the workspace default. */
  backendId: z.string().trim().nullable().default(null).transform(normalizeBackendId),
  agentId: z.string().nullable().default(null),
  sessionMode: z.enum(["new", "continue"]).default("new"),
  cleanupAfterDays: z.number().int().min(1).max(3650).nullable().default(null),
  contextResetRuns: z.number().int().min(1).max(10000).nullable().default(null),
  directories: z.array(z.string().trim().min(1)).max(20).default([]),
  notifyChannelId: z.string().nullable(),
  notifyChatId: z.string().nullable(),
});

const presentTask = (task: ReturnType<typeof taskStore.list>[number]) => ({
  ...task,
  nextRunAt: nextRunOf(task),
  lastRun: taskStore.lastRun(task.id) ?? null,
});

app.get("/api/tasks", (context) => {
  const access = accessOf(context);
  return context.json(taskStore.list().flatMap((task) => {
    const level = access.levelOf("task", task.id);
    return level ? [{ ...presentTask(task), access: level }] : [];
  }));
});

/** A task runs in a project (and maybe as a team agent) on its owner's behalf: both need "use". */
function requireTaskTargets(access: Access, taskInput: { projectId: string; agentId: string | null }): void {
  access.require("project", taskInput.projectId, "use");
  requireEnvironmentUse(access, taskInput.projectId);
  if (taskInput.agentId) access.require("agent", taskInput.agentId, "use");
}

app.post("/api/tasks", async (context) => {
  const taskInput = taskInputSchema.parse(await context.req.json());
  requireTaskTargets(accessOf(context), taskInput);
  const task = taskStore.save(taskInput);
  claimOwnership(context, "task", task.id);
  scheduleTask(task);
  eventHub.publish({ type: "tasks_changed" });
  return context.json(presentTask(task));
});

app.put("/api/tasks/:taskId", async (context) => {
  const taskId = context.req.param("taskId");
  if (!taskStore.get(taskId)) throw new Error(t("Task nicht gefunden"));
  const taskInput = taskInputSchema.parse(await context.req.json());
  requireTaskTargets(accessOf(context), taskInput);
  const task = taskStore.save(taskInput, taskId);
  scheduleTask(task);
  eventHub.publish({ type: "tasks_changed" });
  return context.json(presentTask(task));
});

app.delete("/api/tasks/:taskId", (context) => {
  unscheduleTask(context.req.param("taskId"));
  taskStore.remove(context.req.param("taskId"));
  shareStore.removeResource("task", context.req.param("taskId"));
  eventHub.publish({ type: "tasks_changed" });
  return context.json({ ok: true });
});

app.post("/api/tasks/:taskId/run", (context) => {
  void runTask(context.req.param("taskId")).catch((runError) => console.error("[tasks]", runError));
  return context.json({ ok: true });
});

app.get("/api/tasks/:taskId/runs", (context) => context.json(taskStore.listRuns(context.req.param("taskId"))));

// Task results are theirs to clear: a single run (incl. its session) or all finished runs of a task.
app.delete("/api/task-runs/:runId", (context) => {
  const taskIdOfRun = taskStore.taskIdOfRun(context.req.param("runId"));
  if (taskIdOfRun) accessOf(context).require("task", taskIdOfRun, "manage");
  else accessOf(context).requireAdmin();
  const removed = taskStore.removeRun(context.req.param("runId"));
  if (removed) {
    eventHub.publish({ type: "tasks_changed" });
    eventHub.publish({ type: "today_changed" });
  }
  return context.json({ ok: removed });
});

app.delete("/api/tasks/:taskId/runs", (context) => {
  const removed = taskStore.removeFinishedRuns(context.req.param("taskId"));
  eventHub.publish({ type: "tasks_changed" });
  if (removed) eventHub.publish({ type: "today_changed" });
  return context.json({ removed });
});

// --- Channels ---
const channelInputSchema = z.object({
  type: z.enum(["telegram", "discord", "slack", "email"]),
  name: z.string().min(1),
  scope: z.enum(["project", "workspace"]).default("project"),
  projectId: z.string().default(""),
  enabled: z.boolean(),
  permissionMode: permissionModeSchema,
  allowedSenders: z.array(z.string()),
  voiceReplies: z.enum(["off", "voice", "always"]).default("voice"),
  /** Agent program of the channel's conversations; null = the workspace/environment default. */
  backendId: z.string().trim().nullable().default(null).transform(normalizeBackendId),
  /** Model its conversations start with; null = the backend's default. */
  model: z.string().trim().nullable().default(null),
  settings: z.record(z.string(), z.string()),
  secrets: z.record(z.string(), z.string().optional()),
});

/** Workspace channels start in Quick Chats; project channels need an existing project. */
const parseChannelInput = (body: unknown, access: Access) => {
  const channelInput = channelInputSchema.parse(body);
  if (channelInput.scope === "workspace") return { ...channelInput, projectId: quickChatProject().id };
  requireProject(channelInput.projectId);
  access.require("project", channelInput.projectId, "use");
  requireEnvironmentUse(access, channelInput.projectId);
  return channelInput;
};

const presentChannel = (channel: ReturnType<typeof channelStore.list>[number]) => ({
  ...toPublicChannel(channel),
  status: channelManager.statusOf(channel.id),
});

app.get("/api/channels", (context) => {
  const access = accessOf(context);
  return context.json(channelStore.list().flatMap((channel) => {
    const level = access.levelOf("channel", channel.id);
    return level ? [{ ...presentChannel(channel), access: level }] : [];
  }));
});

app.post("/api/channels", async (context) => {
  const channel = channelStore.save(parseChannelInput(await context.req.json(), accessOf(context)));
  claimOwnership(context, "channel", channel.id);
  await channelManager.start(channel.id);
  return context.json(presentChannel(channel));
});

app.put("/api/channels/:channelId", async (context) => {
  const channelId = context.req.param("channelId");
  if (!channelStore.get(channelId)) throw new Error(t("Channel nicht gefunden"));
  const channel = channelStore.save(parseChannelInput(await context.req.json(), accessOf(context)), channelId);
  await channelManager.start(channel.id);
  return context.json(presentChannel(channel));
});

app.delete("/api/channels/:channelId", async (context) => {
  await channelManager.stop(context.req.param("channelId"));
  channelStore.remove(context.req.param("channelId"));
  shareStore.removeResource("channel", context.req.param("channelId"));
  eventHub.publish({ type: "channels_changed" });
  return context.json({ ok: true });
});

// --- E-Mail-Postfach (Integration: „KI im Postfach“) ---
const presentMailInbox = (inbox: MailInbox) => ({
  id: inbox.id,
  name: inbox.name,
  scope: inbox.scope,
  projectId: inbox.projectId,
  agentId: inbox.agentId,
  autonomy: inbox.autonomy,
  enabled: inbox.enabled,
  backendId: inbox.backendId,
  model: inbox.model,
  instructions: inbox.instructions,
  signature: inbox.signature,
  tone: inbox.tone,
  context: inbox.context,
  includeSenders: inbox.includeSenders,
  excludeSenders: inbox.excludeSenders,
  folders: inbox.folders,
  settings: inbox.settings,
  secretsSet: Object.fromEntries(mailInboxFieldDefinitions.secrets.map((secretName) => [secretName, Boolean(inbox.secrets[secretName])])),
  agentName: inbox.agentId ? (teamStore.get(inbox.agentId)?.name ?? null) : null,
  status: mailManager.statusOf(inbox.id),
  createdAt: inbox.createdAt,
});

app.get("/api/mail", (context) => {
  const access = accessOf(context);
  return context.json(mailInboxStore.list().flatMap((inbox) => {
    const level = access.levelOf("mail_inbox", inbox.id);
    return level ? [{ ...presentMailInbox(inbox), access: level }] : [];
  }));
});

/** A mailbox works in a project (or Quick Chats) and maybe as a team agent on its owner's behalf. */
function requireMailTargets(access: Access, inboxInput: { scope: string; projectId?: string | null; agentId?: string | null }): void {
  if (inboxInput.scope === "project" && inboxInput.projectId) {
    access.require("project", inboxInput.projectId, "use");
    requireEnvironmentUse(access, inboxInput.projectId);
  }
  if (inboxInput.agentId) access.require("agent", inboxInput.agentId, "use");
}

app.post("/api/mail", async (context) => {
  const inboxInput = mailInboxInputSchema.parse(await context.req.json());
  requireMailTargets(accessOf(context), inboxInput);
  const inbox = mailInboxStore.save(inboxInput);
  claimOwnership(context, "mail_inbox", inbox.id);
  await mailManager.start(inbox.id);
  return context.json(presentMailInbox(inbox));
});

app.put("/api/mail/:inboxId", async (context) => {
  const inboxId = context.req.param("inboxId");
  if (!mailInboxStore.get(inboxId)) throw new Error(t("Postfach nicht gefunden"));
  const inboxInput = mailInboxInputSchema.parse(await context.req.json());
  requireMailTargets(accessOf(context), inboxInput);
  const inbox = mailInboxStore.save(inboxInput, inboxId);
  await mailManager.start(inbox.id);
  return context.json(presentMailInbox(inbox));
});

app.delete("/api/mail/:inboxId", async (context) => {
  const inboxId = context.req.param("inboxId");
  await mailManager.stop(inboxId);
  mailInboxStore.remove(inboxId);
  shareStore.removeResource("mail_inbox", inboxId);
  return context.json({ ok: true });
});

app.get("/api/mail/:inboxId/activity", (context) => {
  const inboxId = context.req.param("inboxId");
  return context.json({
    messages: mailMessageStore.listByInbox(inboxId).map((message) => ({
      ...message,
      projectId: message.sessionId ? (sessionStore.get(message.sessionId)?.projectId ?? null) : null,
    })),
    actions: mailActionStore.listByInbox(inboxId),
    pending: mailActionStore.pending(inboxId),
  });
});

app.post("/api/mail/:inboxId/actions/:actionId/approve", async (context) => {
  const inboxId = context.req.param("inboxId");
  const actionId = context.req.param("actionId");
  const { allow } = z.object({ allow: z.boolean() }).parse(await context.req.json());
  const status = await resolveDraft(inboxId, actionId, allow);
  return context.json({ status });
});

app.post("/api/mail/:inboxId/poll", async (context) => {
  void mailManager.start(context.req.param("inboxId"));
  return context.json({ ok: true });
});

// --- Voice ---
app.get("/api/settings/voice", (context) => context.json(voiceConfig.present()));

app.put("/api/settings/voice", async (context) => {
  const body = z
    .object({ settings: voiceSettingsSchema, secrets: z.record(z.enum(voiceSecretKeys), z.string().optional()) })
    .parse(await context.req.json());
  voiceConfig.save(body.settings, body.secrets);
  return context.json(voiceConfig.present());
});

app.post("/api/voice/transcribe", async (context) => {
  const mimeType = context.req.header("content-type") ?? "audio/webm";
  const audioData = Buffer.from(await context.req.arrayBuffer());
  if (!audioData.length) throw new Error(t("Keine Audiodaten empfangen"));
  if (audioData.length > 25 * 1024 * 1024) throw new Error(t("Aufnahme zu lang (max. 25 MB)"));
  return context.json({ text: await transcribe({ data: audioData, mimeType }) });
});

app.post("/api/voice/speak", async (context) => {
  const body = z.object({ text: z.string().min(1) }).parse(await context.req.json());
  const audioClip = await synthesize(body.text);
  return context.body(new Uint8Array(audioClip.data), 200, { "content-type": audioClip.mimeType, "cache-control": "no-store" });
});

// --- Memory ---
const noteRefSchema = z.object({ scope: z.enum(["workspace", "environment", "project"]), projectId: z.string().nullable().default(null), path: z.string().min(1) });
const readNoteRef = (context: { req: { query: (name: string) => string | undefined } }) =>
  noteRefSchema.parse({ scope: context.req.query("scope"), projectId: context.req.query("projectId") || null, path: context.req.query("path") });

app.get("/api/settings/memory", (context) => context.json(memoryConfig.present()));

app.put("/api/settings/memory", async (context) => {
  const body = z.object({ settings: memorySettingsSchema, openaiApiKey: z.string().optional() }).parse(await context.req.json());
  memoryConfig.save(body.settings, body.openaiApiKey);
  return context.json(memoryConfig.present());
});

app.get("/api/memory/notes", (context) => context.json(memoryIndex.list(context.req.query("projectId") || null)));

app.get("/api/memory/search", async (context) =>
  context.json(await memoryIndex.search(context.req.query("q") ?? "", context.req.query("projectId") || null, "all", 30)),
);

/**
 * Memory levels: workspace (everyone reads, admins write), environment of a project (the project's team reads,
 * whoever manages the environment writes), project (view reads, use writes).
 */
function requireMemoryLevel(access: Access, scope: "workspace" | "environment" | "project", projectId: string | null, mode: "read" | "write"): void {
  if (access.full) return;
  if (scope === "workspace") {
    if (mode === "write") access.requireAdmin();
    return;
  }
  if (!projectId) return access.requireAdmin();
  access.require("project", projectId, scope === "project" && mode === "write" ? "use" : "view");
  if (scope === "environment" && mode === "write") {
    const environment = environmentStore.forProject(projectId);
    if (environment) access.require("environment", environment.id, "manage");
  }
}

app.get("/api/memory/note", (context) => {
  const noteRef = readNoteRef(context);
  requireMemoryLevel(accessOf(context), noteRef.scope, noteRef.projectId, "read");
  return context.json({ content: memoryNotes.read(noteRef) });
});

app.put("/api/memory/note", async (context) => {
  const body = noteRefSchema.extend({ content: z.string() }).parse(await context.req.json());
  requireMemoryLevel(accessOf(context), body.scope, body.projectId, "write");
  return context.json({ path: await memoryNotes.write(body, body.content) });
});

app.delete("/api/memory/note", async (context) => {
  const noteRef = readNoteRef(context);
  requireMemoryLevel(accessOf(context), noteRef.scope, noteRef.projectId, "write");
  await memoryNotes.remove(noteRef);
  return context.json({ ok: true });
});

// Files in memory (PDF, images, documents) – the agent sees them as a path list and reads them on demand.
const memoryFileRefSchema = z.object({ scope: z.enum(["project", "environment", "workspace"]), projectId: z.string().nullable(), path: z.string().min(1) });
const memoryProjectOf = (projectId: string | null | undefined) => (projectId ? requireProject(projectId) : null);
const readMemoryFileRef = (context: { req: { query: (name: string) => string | undefined } }) =>
  memoryFileRefSchema.parse({ scope: context.req.query("scope"), projectId: context.req.query("projectId") || null, path: context.req.query("path") });

app.get("/api/memory/files", (context) => context.json(memoryFiles.list(memoryProjectOf(context.req.query("projectId")))));

app.post("/api/memory/files", async (context) => {
  const scope = z.enum(["project", "environment", "workspace"]).parse(context.req.query("scope"));
  requireMemoryLevel(accessOf(context), scope, context.req.query("projectId") || null, "write");
  const project = memoryProjectOf(context.req.query("projectId"));
  const formBody = await context.req.parseBody({ all: true });
  const uploadedFiles = [formBody.files].flat().filter((entry): entry is File => entry instanceof File);
  if (!uploadedFiles.length) throw new Error(t("Keine Datei erhalten"));
  const savedFiles = [];
  for (const uploadedFile of uploadedFiles) savedFiles.push(memoryFiles.save(scope, project, uploadedFile.name, Buffer.from(await uploadedFile.arrayBuffer())));
  return context.json(savedFiles);
});

app.get("/api/memory/files/raw", (context) => {
  const fileRef = readMemoryFileRef(context);
  requireMemoryLevel(accessOf(context), fileRef.scope, fileRef.projectId, "read");
  const absolutePath = memoryFiles.absolutePath(fileRef.scope, memoryProjectOf(fileRef.projectId), fileRef.path);
  const contentType = mimeTypesByExtension[path.extname(absolutePath).toLowerCase()] ?? "application/octet-stream";
  return context.body(fs.readFileSync(absolutePath), 200, { "content-type": contentType, "cache-control": "no-store" });
});

app.delete("/api/memory/files", (context) => {
  const fileRef = readMemoryFileRef(context);
  requireMemoryLevel(accessOf(context), fileRef.scope, fileRef.projectId, "write");
  memoryFiles.remove(fileRef.scope, memoryProjectOf(fileRef.projectId), fileRef.path);
  return context.json({ ok: true });
});

app.post("/api/memory/reindex", async (context) => {
  await memoryIndex.reindexAll();
  return context.json({ ok: true });
});

// --- Files Harnold created (attachments, generated images, memory files) ---
/** File ids are `<scope>|<owner id>|<path>`: the owner is the project, the environment or "" (workspace). */
function requireManagedFile(access: Access, fileId: string, mode: "read" | "write"): void {
  if (access.full) return;
  const [scope, ownerId] = fileId.split("|");
  if (scope === "project") access.require("project", ownerId, mode === "read" ? "view" : "use");
  else if (scope === "environment") access.require("environment", ownerId, mode === "read" ? "use" : "manage");
  else if (mode === "write") access.requireAdmin();
}

app.get("/api/files", (context) => {
  const access = accessOf(context);
  return context.json(managedFiles.list().filter((file) => {
    try {
      requireManagedFile(access, file.id, "read");
      return true;
    } catch {
      return false;
    }
  }));
});

app.get("/api/files/raw", (context) => {
  requireManagedFile(accessOf(context), context.req.query("id") ?? "", "read");
  const absolutePath = resolveManagedFile(context.req.query("id") ?? "");
  const contentType = mimeTypesByExtension[path.extname(absolutePath).toLowerCase()] ?? "application/octet-stream";
  return context.body(fs.readFileSync(absolutePath), 200, { "content-type": contentType, "cache-control": "no-store" });
});

app.post("/api/files/delete", async (context) => {
  const body = z.object({ fileIds: z.array(z.string().min(1)).min(1).max(5000) }).parse(await context.req.json());
  for (const fileId of body.fileIds) requireManagedFile(accessOf(context), fileId, "write");
  const removedCount = managedFiles.remove(body.fileIds);
  eventHub.publish({ type: "memory_changed", projectId: null });
  return context.json({ removedCount });
});

app.post("/api/files/to-memory", async (context) => {
  const body = z.object({ fileId: z.string().min(1), scope: z.enum(["project", "environment", "workspace"]), projectId: z.string().nullable() }).parse(await context.req.json());
  requireManagedFile(accessOf(context), body.fileId, "read");
  requireMemoryLevel(accessOf(context), body.scope, body.projectId, "write");
  const savedFile = managedFiles.copyToMemory(body.fileId, body.scope, body.projectId ? requireProject(body.projectId) : null);
  eventHub.publish({ type: "memory_changed", projectId: body.projectId });
  return context.json(savedFile);
});

// --- Design systems ---
const designSystemLinkSchema = z.object({ targetType: z.enum(["project", "session"]), targetId: z.string().min(1) });

app.get("/api/design-systems", (context) => {
  const access = accessOf(context);
  return context.json(designSystemStore.list().flatMap((designSystem) => {
    const level = access.levelOf("design_system", designSystem.id);
    return level ? [{ ...designSystem, access: level }] : [];
  }));
});

/** Linking a system to a project changes that project (use); to a conversation, that conversation (manage). */
function requireLinkTargets(access: Access, links: { targetType: "project" | "session"; targetId: string }[]): void {
  for (const link of links) {
    if (link.targetType === "project") access.require("project", link.targetId, "use");
    else requireSession(access, link.targetId, "manage");
  }
}

app.post("/api/design-systems", async (context) => {
  const body = z.object({ name: z.string().trim().min(1), template: z.enum(["starter", "empty"]).default("starter"), links: z.array(designSystemLinkSchema).default([]) }).parse(await context.req.json());
  requireLinkTargets(accessOf(context), body.links);
  const createdSystem = designSystemStore.create(body.name, body.template);
  claimOwnership(context, "design_system", createdSystem.id);
  return context.json(body.links.length ? designSystemStore.setLinks(createdSystem.id, body.links) : createdSystem);
});

app.get("/api/design-systems/:designSystemId", (context) => context.json(designSystemStore.get(context.req.param("designSystemId"))));

app.put("/api/design-systems/:designSystemId", async (context) => {
  const body = z.object({ name: z.string().trim().min(1) }).parse(await context.req.json());
  return context.json(designSystemStore.rename(context.req.param("designSystemId"), body.name));
});

app.delete("/api/design-systems/:designSystemId", (context) => {
  designSystemStore.remove(context.req.param("designSystemId"));
  shareStore.removeResource("design_system", context.req.param("designSystemId"));
  return context.json({ ok: true });
});

app.put("/api/design-systems/:designSystemId/tokens", async (context) => {
  const body = z.object({ tokens: z.record(z.string(), z.unknown()) }).parse(await context.req.json());
  return context.json(designSystemStore.writeTokens(context.req.param("designSystemId"), body.tokens));
});

app.put("/api/design-systems/:designSystemId/links", async (context) => {
  const body = z.object({ links: z.array(designSystemLinkSchema) }).parse(await context.req.json());
  // Every link added or removed touches its target.
  const linkKey = (link: { targetType: string; targetId: string }) => `${link.targetType}:${link.targetId}`;
  const currentLinks = designSystemStore.list().find((designSystem) => designSystem.id === context.req.param("designSystemId"))?.links ?? [];
  const currentKeys = new Set(currentLinks.map(linkKey));
  const nextKeys = new Set(body.links.map(linkKey));
  requireLinkTargets(accessOf(context), [...body.links.filter((link) => !currentKeys.has(linkKey(link))), ...currentLinks.filter((link) => !nextKeys.has(linkKey(link)))]);
  return context.json(designSystemStore.setLinks(context.req.param("designSystemId"), body.links));
});

// Raw files (component thumbnails); components link ../tokens.css relatively.
app.get("/design-systems/:designSystemId/*", (context) => {
  const relativePath = decodeURIComponent(context.req.path.split("/").slice(3).join("/"));
  const access = accessOf(context);
  const designSystemId = context.req.param("designSystemId");
  // Shared with the person, or linked to a project they see (project previews load its files).
  if (!access.can("design_system", designSystemId, "view")) {
    const links = designSystemStore.list().find((designSystem) => designSystem.id === designSystemId)?.links ?? [];
    const linkedVisible = links.some((link) => (link.targetType === "project" ? access.can("project", link.targetId, "view") : Boolean(sessionStore.get(link.targetId) && access.canSeeSession(sessionStore.get(link.targetId)!))));
    if (!linkedVisible) return context.text("Nicht gefunden", 404);
  }
  const absolutePath = designSystemStore.resolveFile(designSystemId, relativePath);
  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) return context.text("Nicht gefunden", 404);
  const contentType = mimeTypesByExtension[path.extname(absolutePath).toLowerCase()] ?? "application/octet-stream";
  return context.body(fs.readFileSync(absolutePath), 200, { "content-type": contentType, "cache-control": "no-store" });
});

// --- Environments ---
app.get("/api/environments", (context) => {
  const access = accessOf(context);
  return context.json(environmentStore.list().flatMap((environment) => {
    const level = access.levelOf("environment", environment.id);
    if (!level) return [];
    if (level === "manage") return [{ ...environment, access: level as AccessLevel }];
    // Values are for those who manage the environment; users see which accounts exist.
    return [{
      ...environment,
      access: level as AccessLevel,
      sshKeyPath: environment.sshKeyPath ? "…" : "",
      accounts: environment.accounts.map((account) => ({ ...account, values: Object.fromEntries(Object.keys(account.values).map((key) => [key, ""])) })),
      variables: environment.variables.map((variable) => ({ ...variable, value: "" })),
      projectIds: environment.projectIds.filter((projectId) => access.can("project", projectId, "view")),
    }];
  }));
});
app.get("/api/environment-providers", (context) => context.json(presentProviders()));
app.post("/api/environments/:environmentId/import", async (context) => {
  const result = await environmentStore.importCurrent(context.req.param("environmentId"), {});
  return context.json(result);
});
/** An environment's project list moves projects in and out: each of them needs "manage". */
function requireEnvironmentProjects(access: Access, environmentId: string | null, projectIds: string[]): void {
  if (access.admin) return;
  const current = new Set(environmentId ? environmentStore.get(environmentId).projectIds : []);
  const next = new Set(projectIds);
  for (const projectId of [...projectIds.filter((candidate) => !current.has(candidate)), ...[...current].filter((candidate) => !next.has(candidate))]) {
    access.require("project", projectId, "manage");
  }
}
app.post("/api/environments", async (context) => {
  const environmentInput = environmentInputSchema.parse(await context.req.json());
  requireEnvironmentProjects(accessOf(context), null, environmentInput.projectIds);
  const environment = environmentStore.create(environmentInput);
  claimOwnership(context, "environment", environment.id);
  return context.json(environment);
});
app.put("/api/environments/:environmentId", async (context) => {
  const environmentInput = environmentInputSchema.parse(await context.req.json());
  requireEnvironmentProjects(accessOf(context), context.req.param("environmentId"), environmentInput.projectIds);
  return context.json(environmentStore.update(context.req.param("environmentId"), environmentInput));
});
app.patch("/api/environments/:environmentId", async (context) => {
  const body = z.object({ icon: z.string().trim().max(40).nullable() }).parse(await context.req.json());
  return context.json(environmentStore.setIcon(context.req.param("environmentId"), body.icon));
});

app.delete("/api/environments/:environmentId", (context) => {
  for (const agent of teamStore.list().filter((candidate) => candidate.environmentId === context.req.param("environmentId"))) teamStore.remove(agent.id);
  environmentStore.remove(context.req.param("environmentId"));
  mcpServerStore.removeForEnvironment(context.req.param("environmentId"));
  folderStore.removeOwner("environment", context.req.param("environmentId"));
  shareStore.removeResource("environment", context.req.param("environmentId"));
  return context.json({ ok: true });
});
app.post("/api/environments/:environmentId/check", async (context) => context.json(await environmentStore.checkAccounts(context.req.param("environmentId"))));
app.put("/api/projects/:projectId/environment", async (context) => {
  const body = z.object({ environmentId: z.string().nullable() }).parse(await context.req.json());
  if (body.environmentId) accessOf(context).require("environment", body.environmentId, "use");
  environmentStore.assignProject(requireProject(context.req.param("projectId")).id, body.environmentId);
  return context.json({ ok: true });
});

// --- Claude connection ---
/** Claude login of the workspace (default) or of an environment with its own Claude account (?environmentId= / body). */
const claudeProfileOf = (environmentId: string | undefined | null, access?: Access) => {
  if (access) {
    if (environmentId) access.require("environment", environmentId, "manage");
    else access.requireAdmin();
  }
  if (!environmentId) return defaultClaudeProfile;
  environmentStore.get(environmentId); // throws when unknown
  return claudeProfileForEnvironment(environmentId);
};
const readEnvironmentId = async (context: { req: { json: () => Promise<unknown> } }) =>
  z.object({ environmentId: z.string().nullish() }).passthrough().parse(await context.req.json().catch(() => ({}))).environmentId;

app.get("/api/claude/status", async (context) =>
  context.json(await claudeAuth.status(context.req.query("refresh") === "1", claudeProfileOf(context.req.query("environmentId")))),
);

app.get("/api/limits", async (context) => {
  const projectId = context.req.query("projectId");
  const environmentId = projectId ? environmentStore.forProject(projectId)?.id : context.req.query("environmentId");
  return context.json(await providerLimits.read(environmentId));
});

app.post("/api/runtimes/:runtimeId/download", (context) => {
  agentRuntimes.download(z.enum(["claude-code", "codex"]).parse(context.req.param("runtimeId")));
  return context.json({ ok: true });
});
app.post("/api/runtimes/:runtimeId/update", (context) => {
  agentRuntimes.update(z.enum(["claude-code", "codex"]).parse(context.req.param("runtimeId")));
  return context.json({ ok: true });
});

app.put("/api/settings/language", async (context) => {
  const language = parseLanguage(((await context.req.json()) as { language?: string }).language);
  if (!language) throw new Error(t("Unbekannte Sprache"));
  languageSettings.write(language);
  return context.json({ language });
});

/** Default model of one agent (`?backend=`), else of the active one. */
const modelBackendOf = (backendQuery: string | undefined) => (isAgentBackendId(backendQuery) ? backendQuery : agentBackendSettings.read());
app.get("/api/settings/model", (context) => context.json({ defaultModel: agentModelSettings.read(modelBackendOf(context.req.query("backend"))) }));
app.put("/api/settings/model", async (context) => {
  const body = z.object({ defaultModel: z.string().trim().min(1) }).parse(await context.req.json());
  const backendId = modelBackendOf(context.req.query("backend"));
  return context.json({ defaultModel: agentModelSettings.write(body.defaultModel, backendId) });
});

app.post("/api/claude/models/refresh", async (context) => context.json(await claudeAuth.refreshModels()));
app.put("/api/claude/settings", async (context) => context.json(await claudeAuth.save(claudeSettingsSchema.parse(await context.req.json()))));

// --- Rollen: welches Agent-Programm/Modell für Unterhaltungen und für Hintergrundläufe ---
const agentRoleDefaultsSchema = z.object({ backendId: z.string().nullable(), model: z.string().nullable() });
const agentRolesSchema = z.object({ chat: agentRoleDefaultsSchema.optional(), automation: agentRoleDefaultsSchema.optional() }).partial();

app.get("/api/agent-roles", (context) => context.json(agentRoleSettings.read()));
app.put("/api/agent-roles", async (context) => {
  const roles = agentRoleSettings.write(agentRolesSchema.parse(await context.req.json()));
  eventHub.publish({ type: "claude_auth_changed" });
  return context.json(roles);
});

// --- Agent programs (Claude Code, Codex, …) ---
const codexSettingsSchema = z.object({ mode: z.enum(["login", "apiKey"]), apiKey: z.string().optional(), models: z.array(z.string()).optional() });
let codexCatalog: { executable: string; expires: number; models: Promise<string[]> } | undefined;
const codexView = async (forceRefresh = false) => {
  const status = await codexAuth.status(forceRefresh);
  const executable = status.runtime.executablePath;
  if (status.mode !== "login" || !status.ready || status.loginPending || !executable) {
    codexCatalog = undefined;
  } else if (forceRefresh || codexCatalog?.executable !== executable || codexCatalog.expires <= Date.now()) {
    const models = listCodexModels(executable, codexAuth.agentEnvironment()).catch(() => {
      if (codexCatalog?.models === models) codexCatalog = undefined;
      return [];
    });
    codexCatalog = { executable, expires: Date.now() + 300_000, models };
  }
  const customModels = codexSettings.models();
  const models = new Set([...(await codexCatalog?.models ?? []), ...customModels]);
  models.delete(codexDefaultModel);
  return { ...status, customModels, models: [...models] };
};

app.get("/api/agent-backends", async (context) => context.json(await agentBackends.view(context.req.query("refresh") === "1")));
app.put("/api/agent-backends-active", async (context) => {
  const { backendId } = z.object({ backendId: z.string() }).parse(await context.req.json());
  if (!isAgentBackendId(backendId)) throw new Error(t("Unbekannter Agent"));
  agentBackends.setActive(backendId);
  // The default model belongs to the program: keep each one's own, but make sure the Claude side stays valid.
  return context.json(await agentBackends.view());
});
app.get("/api/codex/status", async (context) => context.json(await codexView(context.req.query("refresh") === "1")));
app.put("/api/codex/settings", async (context) => {
  await codexAuth.save(codexSettingsSchema.parse(await context.req.json()));
  return context.json(await codexView());
});
app.post("/api/codex/login", async (context) => context.json(await codexAuth.startLogin()));
app.post("/api/codex/login/callback", async (context) => {
  const { callbackUrl } = z.object({ callbackUrl: z.string().trim().min(1) }).parse(await context.req.json());
  await codexAuth.submitLoginCallback(callbackUrl);
  return context.json(await codexView());
});
app.post("/api/codex/login/cancel", (context) => {
  codexAuth.cancelLogin();
  return context.json({ ok: true });
});
app.post("/api/codex/logout", async (context) => {
  await codexAuth.logout();
  return context.json(await codexView(true));
});
// Harnold's tools for agent programs that reach them over HTTP (see mcp-http.ts).
app.all("/mcp/:token/:serverName", (context) => harnoldMcp.handle(context.req.param("token"), context.req.param("serverName"), context.req.raw));

// --- Providers ---
/** After a provider switch the default model must belong to it. */
function alignDefaultModelWithProvider(): void {
  if (agentBackendSettings.read() !== "claude-code") return;
  const activeProvider = providerStore.active();
  const currentModel = agentModelSettings.read();
  if (activeProvider) {
    if (!activeProvider.models.includes(currentModel) && activeProvider.models[0]) agentModelSettings.write(activeProvider.models[0]);
  } else if (!currentModel.startsWith("claude-")) agentModelSettings.write("claude-opus-5-5");
}
app.get("/api/providers", (context) => context.json(providerStore.view()));
app.post("/api/providers", async (context) => {
  providerStore.create(providerInputSchema.parse(await context.req.json()));
  return context.json(providerStore.view());
});
app.put("/api/providers/:providerId", async (context) => {
  providerStore.update(context.req.param("providerId"), providerInputSchema.parse(await context.req.json()));
  alignDefaultModelWithProvider();
  return context.json(providerStore.view());
});
app.delete("/api/providers/:providerId", (context) => {
  providerStore.remove(context.req.param("providerId"));
  alignDefaultModelWithProvider();
  return context.json(providerStore.view());
});
/** Model list of an endpoint; without a key the stored one of providerId is used. */
app.post("/api/providers/discover-models", async (context) => {
  const body = z
    .object({ protocol: z.enum(["anthropic", "openai"]), baseUrl: z.string().trim().url(), apiKey: z.string().optional(), providerId: z.string().optional() })
    .parse(await context.req.json());
  const apiKey = body.apiKey?.trim() || (body.providerId ? providerStore.apiKeyOf(body.providerId) : "");
  return context.json({ models: await discoverProviderModels({ protocol: body.protocol, baseUrl: body.baseUrl, apiKey }) });
});
app.put("/api/providers-active", async (context) => {
  providerStore.setActive(z.object({ providerId: z.string().min(1) }).parse(await context.req.json()).providerId);
  alignDefaultModelWithProvider();
  return context.json(providerStore.view());
});

app.post("/api/claude/login", async (context) => {
  const body = z
    .object({ method: z.enum(["claudeai", "console"]).default("claudeai"), environmentId: z.string().nullish() })
    .parse(await context.req.json().catch(() => ({})));
  return context.json(await claudeAuth.startLogin(body.method, claudeProfileOf(body.environmentId, accessOf(context))));
});

app.post("/api/claude/login/code", async (context) => {
  const body = z.object({ code: z.string().trim().min(1), environmentId: z.string().nullish() }).parse(await context.req.json());
  return context.json(await claudeAuth.submitLoginCode(body.code, claudeProfileOf(body.environmentId, accessOf(context))));
});

app.post("/api/claude/login/cancel", async (context) => {
  claudeAuth.cancelLogin(claudeProfileOf(await readEnvironmentId(context), accessOf(context)));
  return context.json({ ok: true });
});

app.post("/api/claude/logout", async (context) => context.json(await claudeAuth.logout(claudeProfileOf(await readEnvironmentId(context), accessOf(context)))));

// --- Image generation ---
app.get("/api/settings/images", (context) => context.json(imageConfig.present()));

app.put("/api/settings/images", async (context) => {
  const body = z
    .object({ settings: imageSettingsSchema, secrets: z.record(z.enum(imageSecretKeys), z.string().optional()) })
    .parse(await context.req.json());
  imageConfig.save(body.settings, body.secrets);
  return context.json(imageConfig.present());
});

app.post("/api/projects/:projectId/images", async (context) => {
  const imageRequest = imageRequestSchema.parse(await context.req.json());
  return context.json({ paths: await generateImages(requireProject(context.req.param("projectId")), imageRequest) });
});

// --- Integrations ---
/** Workspace servers: everyone sees them, admins change them; environment/project servers follow that resource. */
function mcpServerLevel(access: Access, server: { scope: string; projectId: string | null; environmentId: string | null }): "view" | "manage" | null {
  if (access.full || access.admin) return "manage";
  if (server.scope === "workspace") return "view";
  const [resourceType, resourceId] = server.scope === "environment" ? (["environment", server.environmentId] as const) : (["project", server.projectId] as const);
  if (!resourceId) return null;
  if (access.can(resourceType, resourceId, "manage")) return "manage";
  return access.can(resourceType, resourceId, resourceType === "environment" ? "use" : "view") ? "view" : null;
}
const requireMcpServerManage = (access: Access, server: { scope: string; projectId: string | null; environmentId: string | null }) => {
  if (mcpServerLevel(access, server) !== "manage") throw new AccessDeniedError();
};
const existingMcpServer = (access: Access, serverId: string) => {
  const server = mcpServerStore.get(serverId);
  if (!server) throw new Error(t("Server nicht gefunden"));
  requireMcpServerManage(access, server);
  return server;
};

app.get("/api/mcp-servers", (context) => {
  const access = accessOf(context);
  return context.json(mcpServerStore.list().flatMap((server) => {
    const level = mcpServerLevel(access, server);
    return level ? [{ ...toPublicMcpServer(server), access: level }] : [];
  }));
});

app.get("/api/mcp-servers/external", (context) => context.json(discoverExternalMcpServers(projectStore.get(context.req.query("projectId") ?? "") ?? null)));
app.post("/api/mcp-servers/import", async (context) => {
  const body = z
    .object({ sourceId: z.enum(["claude-code", "claude-code-project", "claude-desktop", "cursor", "vscode", "windsurf", "gemini"]), name: z.string().min(1), projectId: z.string().nullish() })
    .parse(await context.req.json());
  importExternalMcpServer(body.sourceId, body.name, body.projectId ?? null);
  return context.json({ ok: true });
});

app.post("/api/mcp-servers", async (context) => {
  const serverInput = mcpServerInputSchema.parse(await context.req.json());
  requireMcpServerManage(accessOf(context), serverInput);
  return context.json(toPublicMcpServer(mcpServerStore.save(serverInput)));
});

app.put("/api/mcp-servers/:serverId", async (context) => {
  const serverInput = mcpServerInputSchema.parse(await context.req.json());
  existingMcpServer(accessOf(context), context.req.param("serverId"));
  requireMcpServerManage(accessOf(context), serverInput);
  return context.json(toPublicMcpServer(mcpServerStore.save(serverInput, context.req.param("serverId"))));
});

app.delete("/api/mcp-servers/:serverId", (context) => {
  existingMcpServer(accessOf(context), context.req.param("serverId"));
  mcpServerStore.remove(context.req.param("serverId"));
  return context.json({ ok: true });
});

app.post("/api/mcp-servers/:serverId/test", async (context) => {
  const server = existingMcpServer(accessOf(context), context.req.param("serverId"));
  return context.json(await testMcpServer(server));
});

/** Starts the OAuth sign-in; `callbackBase` is the Core address as the user's browser reaches it. */
app.post("/api/mcp-servers/:serverId/oauth", async (context) => {
  const server = existingMcpServer(accessOf(context), context.req.param("serverId"));
  const body = z.object({ callbackBase: z.string().regex(/^https?:\/\/[^/]+$/) }).parse(await context.req.json());
  return context.json(await mcpOAuth.start(server, `${body.callbackBase}${mcpOAuthCallbackPath}`));
});

app.delete("/api/mcp-servers/:serverId/oauth", (context) => {
  existingMcpServer(accessOf(context), context.req.param("serverId"));
  mcpOAuth.disconnect(context.req.param("serverId"));
  return context.json({ ok: true });
});

app.get(mcpOAuthCallbackPath, async (context) => {
  const serverId = mcpOAuth.consumeState(context.req.query("state") ?? "");
  const server = serverId ? mcpServerStore.get(serverId) : undefined;
  const providerError = context.req.query("error_description") ?? context.req.query("error");
  const authorizationCode = context.req.query("code");
  if (!server || providerError || !authorizationCode) {
    return context.html(oauthCallbackPage(false, providerError ?? t("Anmeldung abgelaufen – bitte erneut verbinden")), 400);
  }
  try {
    await mcpOAuth.complete(server, authorizationCode);
    await testMcpServer(server);
    return context.html(oauthCallbackPage(true, t("„{0}“ ist mit Harnold verbunden. Du kannst dieses Fenster schließen.", server.name)));
  } catch (callbackError) {
    return context.html(oauthCallbackPage(false, callbackError instanceof Error ? callbackError.message : String(callbackError)), 400);
  }
});

const skillScopeSchema = z.enum(["user", "project"]);
const projectForSkill = (scope: "user" | "project", projectId: string | undefined | null) => (scope === "project" ? requireProject(projectId ?? "") : null);
/** Workspace skills: admins; a project's skills: whoever manages the project. */
const requireSkillWrite = (access: Access, scope: "user" | "project", projectId: string | null) => {
  if (scope === "project" && projectId) access.require("project", projectId, "manage");
  else access.requireAdmin();
};

app.get("/api/skills", (context) => {
  const projectId = context.req.query("projectId");
  return context.json(skillStore.list(projectId ? requireProject(projectId) : null));
});

app.post("/api/skills", async (context) => {
  const body = z
    .object({ scope: skillScopeSchema, projectId: z.string().nullable(), name: z.string(), description: z.string().min(1), instructions: z.string() })
    .parse(await context.req.json());
  requireSkillWrite(accessOf(context), body.scope, body.projectId);
  skillStore.create(body.scope, projectForSkill(body.scope, body.projectId), body.name, body.description, body.instructions);
  return context.json({ ok: true });
});

app.get("/api/skills/file", (context) => {
  const scope = skillScopeSchema.parse(context.req.query("scope"));
  return context.json({ content: skillStore.read(scope, projectForSkill(scope, context.req.query("projectId")), context.req.query("path") ?? "") });
});

app.put("/api/skills/file", async (context) => {
  const body = z.object({ scope: skillScopeSchema, projectId: z.string().nullable(), path: z.string(), content: z.string() }).parse(await context.req.json());
  requireSkillWrite(accessOf(context), body.scope, body.projectId);
  skillStore.write(body.scope, projectForSkill(body.scope, body.projectId), body.path, body.content);
  return context.json({ ok: true });
});

app.put("/api/skills/:skillName/enabled", async (context) => {
  const body = z.object({ enabled: z.boolean() }).parse(await context.req.json());
  skillStore.setEnabled(context.req.param("skillName"), body.enabled);
  return context.json({ ok: true });
});

// --- Plugins ---
app.get("/api/plugins", (context) => context.json(pluginStore.list()));
app.put("/api/plugins/enabled", async (context) => {
  const body = z.object({ pluginId: z.string().min(1), enabled: z.boolean() }).parse(await context.req.json());
  pluginStore.setEnabled(body.pluginId, body.enabled);
  eventHub.publish({ type: "integrations_changed" });
  return context.json({ ok: true });
});
app.post("/api/plugins/folders", async (context) => {
  const body = z.object({ path: z.string().min(1) }).parse(await context.req.json());
  const plugin = pluginStore.addFolder(body.path);
  eventHub.publish({ type: "integrations_changed" });
  return context.json(plugin);
});
app.post("/api/plugins/folders/remove", async (context) => {
  const body = z.object({ pluginId: z.string().min(1) }).parse(await context.req.json());
  pluginStore.removeFolder(body.pluginId);
  eventHub.publish({ type: "integrations_changed" });
  return context.json({ ok: true });
});

// --- Git (Workspace → Git): status, diff, stage, commit, push/pull with the project's environment ---
// ?root= picks one of the project's folders (project folder, attached folders, chat worktrees); Git works on its repository.
const gitPathsSchema = z.object({ paths: z.array(z.string().min(1)).min(1) });
async function gitTarget(context: { req: { param: (name: string) => string | undefined; query: (name: string) => string | undefined } }) {
  const project = requireProject(context.req.param("projectId") ?? "");
  const rootPath = resolveProjectRoot(project, context.req.query("root"));
  return { id: project.id, path: (await repositoryTopLevel(rootPath)) ?? rootPath };
}
app.get("/api/projects/:projectId/git/status", async (context) => context.json(await gitStatus(await gitTarget(context))));
app.get("/api/projects/:projectId/git/diff", async (context) => {
  return context.json({ diff: await gitDiff(await gitTarget(context), context.req.query("path") ?? "", context.req.query("staged") === "1") });
});
app.get("/api/projects/:projectId/git/log", async (context) => context.json(await gitLog(await gitTarget(context))));
app.get("/api/projects/:projectId/git/branches", async (context) => context.json(await gitBranches(await gitTarget(context))));
for (const [actionName, gitAction] of [["stage", gitStage], ["unstage", gitUnstage], ["discard", gitDiscard]] as const) {
  app.post(`/api/projects/:projectId/git/${actionName}`, async (context) => {
    const target = await gitTarget(context);
    await gitAction(target, gitPathsSchema.parse(await context.req.json()).paths);
    return context.json(await gitStatus(target));
  });
}
app.post("/api/projects/:projectId/git/commit", async (context) => {
  const target = await gitTarget(context);
  const { message } = z.object({ message: z.string().trim().min(1) }).parse(await context.req.json());
  return context.json({ commit: await gitCommit(target, message), status: await gitStatus(target) });
});
for (const [actionName, gitAction] of [["push", gitPush], ["pull", gitPull], ["init", gitInit]] as const) {
  app.post(`/api/projects/:projectId/git/${actionName}`, async (context) => {
    const target = await gitTarget(context);
    await gitAction(target);
    return context.json(await gitStatus(target));
  });
}
app.post("/api/projects/:projectId/git/switch", async (context) => {
  const target = await gitTarget(context);
  const { branch, create } = z.object({ branch: z.string().trim().min(1), create: z.boolean().default(false) }).parse(await context.req.json());
  if (create) await gitCreateBranch(target, branch);
  else await gitSwitch(target, branch);
  return context.json(await gitStatus(target));
});

// --- Worktree of a chat: own checkout on its own branch ---
app.get("/api/sessions/:sessionId/worktree", async (context) => context.json({ worktree: await sessionWorktreeStatus(context.req.param("sessionId")) }));
app.post("/api/sessions/:sessionId/worktree", async (context) => {
  const { folder } = z.object({ folder: z.string().min(1) }).parse(await context.req.json());
  const sessionId = context.req.param("sessionId");
  await createSessionWorktree(sessionId, folder);
  agentRuntime.release(sessionId);
  eventHub.publish({ type: "sessions_changed", projectId: sessionStore.get(sessionId)?.projectId ?? "" });
  return context.json({ worktree: await sessionWorktreeStatus(sessionId) });
});
app.post("/api/sessions/:sessionId/worktree/apply", async (context) => {
  const sessionId = context.req.param("sessionId");
  await applySessionWorktree(sessionId);
  return context.json({ worktree: await sessionWorktreeStatus(sessionId) });
});
app.delete("/api/sessions/:sessionId/worktree", async (context) => {
  const sessionId = context.req.param("sessionId");
  if (agentRuntime.isRunning(sessionId)) throw new Error(t("Erst den laufenden Durchlauf beenden."));
  agentRuntime.release(sessionId);
  await removeSessionWorktree(sessionId, { deleteBranch: context.req.query("deleteBranch") === "1" });
  eventHub.publish({ type: "sessions_changed", projectId: sessionStore.get(sessionId)?.projectId ?? "" });
  return context.json({ worktree: null });
});

// --- Terminals (Workspace → Terminal): shells in the project folder, kept alive in the Core ---
app.get("/api/projects/:projectId/terminals", (context) => {
  const project = requireProject(context.req.param("projectId"));
  return context.json({ available: terminalAvailable(), terminals: listTerminals(project.id) });
});
app.post("/api/projects/:projectId/terminals", async (context) => {
  const project = requireProject(context.req.param("projectId"));
  const request = z.object({ cols: z.number().int().min(2).max(1000).default(100), rows: z.number().int().min(2).max(500).default(30), root: z.string().optional() }).parse(await context.req.json().catch(() => ({})));
  return context.json(createTerminal(project, request, resolveProjectRoot(project, request.root)));
});
/** A terminal is a shell in a project with its environment's accounts. */
function requireTerminal(access: Access, terminalId: string): void {
  if (access.full) return;
  const projectId = terminalProjectId(terminalId);
  if (!projectId) return access.requireAdmin();
  access.require("project", projectId, "use");
  requireEnvironmentUse(access, projectId);
}
app.delete("/api/terminals/:terminalId", (context) => {
  requireTerminal(accessOf(context), context.req.param("terminalId"));
  return context.json({ ok: closeTerminal(context.req.param("terminalId")) });
});
app.get(
  "/ws/terminals/:terminalId",
  upgradeWebSocket((context) => {
    const terminalId = context.req.param("terminalId") ?? "";
    const principal = context.get("principal");
    let terminalAllowed = true;
    try {
      requireTerminal(accessOf(context), terminalId);
    } catch {
      terminalAllowed = false;
    }
    let connection: ReturnType<typeof attachTerminal> = null;
    let stopWatchingSession: (() => void) | undefined;
    return {
      onOpen(_openEvent, socket) {
        stopWatchingSession = closeWithAuthSession(principal, socket);
        if (!terminalAllowed) return socket.close(4403, "forbidden");
        connection = attachTerminal(terminalId, (message) => socket.send(JSON.stringify(message)));
        if (!connection) socket.close(4404, "terminal not found");
      },
      onMessage(messageEvent) {
        try {
          connection?.receive(JSON.parse(String(messageEvent.data)) as TerminalClientMessage);
        } catch {
          // ignore malformed messages
        }
      },
      onClose() {
        stopWatchingSession?.();
        connection?.detach();
      },
    };
  }),
);

// --- Dev servers (Workspace → App): running servers and opening them through the preview proxy ---
app.get("/api/dev-servers", async (context) => context.json(await listDevServers()));
app.post("/api/dev-servers/:port/open", async (context) => {
  const requestBody = (await context.req.json().catch(() => ({}))) as { route?: unknown };
  return context.json(await openDevServer(Number(context.req.param("port")), typeof requestBody.route === "string" ? requestBody.route : undefined));
});

// --- Live events ---
app.get(
  "/ws",
  upgradeWebSocket((context) => {
    const principal = context.get("principal");
    let unsubscribe: (() => void) | undefined;
    let stopWatchingSession: (() => void) | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    return {
      onOpen(_openEvent, socket) {
        stopWatchingSession = closeWithAuthSession(principal, socket);
        // Live events only for what the person may see (rights are re-read when they change).
        const receives = canReceiveEvent(() => accessForPrincipal(principal));
        unsubscribe = eventHub.subscribe((serverEvent) => {
          if (receives(serverEvent)) socket.send(JSON.stringify(serverEvent));
        });
        // Heartbeat: lets the UI notice a half-dead connection (proxy/NAT dropped it silently) and reconnect.
        heartbeatTimer = setInterval(() => {
          try { socket.send('{"type":"heartbeat"}'); } catch { /* socket already closing */ }
        }, 15_000);
      },
      onClose() {
        stopWatchingSession?.();
        unsubscribe?.();
        clearInterval(heartbeatTimer);
      },
    };
  }),
);

// Server mode: serve the built UI (apps/ui/dist) from the same origin.
const uiDistDirectory = process.env.HARNOLD_UI_DIR ?? path.resolve(import.meta.dirname, "../../../apps/ui/dist");
if (fs.existsSync(uiDistDirectory)) {
  app.get("*", (context) => {
    const requestedPath = path.resolve(uiDistDirectory, "." + context.req.path);
    const isInsideUi = requestedPath.startsWith(uiDistDirectory + path.sep);
    const filePath = isInsideUi && fs.existsSync(requestedPath) && fs.statSync(requestedPath).isFile()
      ? requestedPath
      : path.join(uiDistDirectory, "index.html");
    const contentType = mimeTypesByExtension[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
    // index.html names the hashed assets of this version: always revalidate it, or a reload after an update shows the old UI.
    const cacheHeaders: Record<string, string> = path.extname(filePath) === ".html" ? { "cache-control": "no-cache" } : {};
    return context.body(fs.readFileSync(filePath), 200, { "content-type": contentType, ...cacheHeaders });
  });
}

for (const project of projectStore.list()) watchProject(project);
startScheduler();
channelManager.startAll();
mailManager.startAll();
startMemory();
startQuickChatCleanup();
importLegacyProjectDesignSystems();
watchDesignSystems();
agentRuntimes.onInstalled((runtimeId) => {
  if (runtimeId === "claude-code") void claudeAuth.refreshModels().catch(() => undefined);
});
claudeModels.startAutoRefresh({ executablePath: claudeExecutable, environment: () => claudeAuth.agentEnvironment(), apiKey: () => claudeAuth.apiKeyInUse() });

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (address) => {
  console.log(`Harnold Core läuft auf http://${config.host}:${address.port}`);
});
injectWebSocket(server);
startPreviewProxy();

// Desktop app: the app holds our stdin open; when it closes (quit, crash, kill), the Core ends too.
if (process.env.HARNOLD_EXIT_WITH_PARENT === "1") {
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
  process.stdin.resume();
}
