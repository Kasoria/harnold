import path from "node:path";
import { randomUUID } from "node:crypto";
import { chatItemStore, projectStore, sessionStore, type Attachment, type ChatItemPayload, type Project, type Session } from "./db.ts";
import { eventHub } from "./events.ts";
import { memoryNotes } from "./memory.ts";
import { memoryFiles } from "./memory-files.ts";
import { designSystemStore } from "./design-system.ts";
import { environmentStore } from "./environments.ts";
import { workspaceInstructions } from "./workspace-tools.ts";
import { memoryInstructions } from "./memory-tools.ts";
import { mediaInstructions } from "./media-tools.ts";
import { folderStore } from "./folders.ts";
import { mentionHintFor, teamContextFor, teamStore } from "./agents.ts";
import { agentBackends } from "./backends/index.ts";
import type { AgentBackend, BackgroundTask, EffortLevel, PermissionDecision, RewindResult, PermissionMode, PermissionSuggestion, TurnContext, TurnEvent } from "./backends/types.ts";
import { defaultAgentBackendId, normalizeBackendId, type AgentBackendId } from "./agent-backend-settings.ts";
import { agentRoleSettings, defaultAgentRole, type AgentRole } from "./agent-roles.ts";
import { secretInput } from "./secret-input.ts";
import { t } from "./i18n.ts";
import { devServerInstructions } from "./dev-servers.ts";
import { publishFileActivity } from "./file-activity.ts";
import { agentActors } from "./auth/access.ts";
import { requireEnvironmentUse } from "./auth/policy.ts";
import { policyFor, prepareClaudeSandbox, prepareCodexSandbox, sandboxContext, sandboxedEnvironment, sandboxedUserFor, type SandboxPolicy } from "./sandbox.ts";
import { codexExecutable } from "./codex-auth.ts";
import { claudeExecutable, claudeProfileForEnvironment } from "./claude-auth.ts";
import { rewindFileCheckpoints } from "./file-checkpoints.ts";
import { config } from "./config.ts";
import { agentExtensions, type ExtensionLocation } from "./agent-extensions.ts";
import { instructionsFor } from "./agent-instructions.ts";
import { handoverFor, threadOf } from "./session-handover.ts";

/** A folder inside the chat's repository is used from its worktree instead (same relative place). */
const throughWorktree = (folderPath: string, session: Session): string => {
  const worktree = session.worktree;
  if (!worktree) return folderPath;
  if (folderPath === worktree.repositoryPath) return worktree.path;
  return folderPath.startsWith(worktree.repositoryPath + path.sep) ? worktree.path + folderPath.slice(worktree.repositoryPath.length) : folderPath;
};

/** Where the agent starts: the project folder, or its counterpart in the chat's worktree. */
const sessionWorkingDirectory = (session: Session, project: Project): string => throughWorktree(project.path, session);

/** Chat folders plus the project's folder context (memory levels) – every agent program gets access to them. */
const sessionDirectories = (session: Session, project: Project): string[] => {
  const directories = [...session.directories, ...folderStore.pathsForProject(session.projectId)].map((folderPath) => throughWorktree(folderPath, session));
  if (session.worktree) directories.push(session.worktree.path);
  // Working in a worktree of the project folder: attachments and design files stay in the project folder.
  if (sessionWorkingDirectory(session, project) !== project.path) directories.push(project.path);
  return [...new Set(directories)].filter((folderPath) => folderPath !== sessionWorkingDirectory(session, project));
};

const worktreeContext = (session: Session): string =>
  session.worktree
    ? `## Eigener Worktree\nDieser Chat arbeitet in einem eigenen Git-Worktree: ${session.worktree.path} (Branch ${session.worktree.branch}, abgezweigt von ${session.worktree.baseBranch ?? "HEAD"}). Ändere den Code nur dort, nicht im Repository ${session.worktree.repositoryPath} selbst. Committen darfst du auf diesem Branch; zusammengeführt wird über Harnold („Übernehmen“).`
    : "";

/** Tells the agent which folders beyond the project folder it may work in. */
const whereAllowedContext = (directories: string[], workingDirectory: string) =>
  directories.length
    ? `${t("Zusätzliche Ordner (du darfst darin lesen und arbeiten):")}\n${directories.map((directory) => `- ${directory}`).join("\n")}`
    : `${t("Du arbeitest nur im Projektordner:")} ${workingDirectory}`;

export type { ContextBreakdown } from "./backends/types.ts";
import type { ContextBreakdown } from "./backends/types.ts";

export type TurnRequest = {
  sessionId: string;
  text: string;
  permissionMode: PermissionMode;
  /** Model of the unit that starts the turn (task, channel, mailbox); empty = inherit. */
  model?: string;
  effort?: EffortLevel;
  /** Agent program of the unit that starts the turn; empty = the role's/environment's/workspace default. */
  backendId?: string | null;
  /** Role of the turn when neither the unit nor the team member names a program: conversation or background run. */
  role?: AgentRole;
  attachments?: Attachment[];
  /** Person the agent acts for (sender of the message); undefined = the conversation's creator (tasks, channels, mailboxes). */
  actingUserId?: string | null;
};
export type TurnOutcome = { success: boolean; finalText: string; errorText?: string };
/** A message sent while a turn runs; it starts once the current turn is done. */
export type QueuedMessage = Omit<TurnRequest, "sessionId"> & { id: string; createdAt: string };

/** Built on demand: the tool modules import this one, so their texts don't exist yet while modules load. */
const harnoldSystemAppend = () => `
Du läufst in Harnold, einem Workspace, in dem Chat, Code und Design im selben Projektordner liegen.
- Visuelle Entwürfe (Artifacts) als eigenständige HTML-Dateien unter design/ anlegen (z. B. design/hero.html). Sie werden dem Nutzer sofort live angezeigt.
- Ist ein Design System verknüpft, steht es unten (Pfad, Tokens, Einbindung).
- design/canvas.json ist der Canvas des Nutzers – die visuelle Arbeitsfläche des ganzen Projekts. Elemente haben x/y/width/height und optional frameId. Typen: frame (title), artifact (path; Bild/HTML im Projektordner), file bzw. folder (path, optional root = absoluter Pfad eines angehängten Projektordners; zeigt Code/Markdown bzw. Ordnerinhalt), app (Live-Vorschau des Dev-Servers: route z. B. "/pricing", optional port, viewportWidth/viewportHeight), connector (Pfeil: fromId, toId, optional text), note/text (text). Neue Dateien unter design/ und assets/ erscheinen automatisch. Code-Dateien nur gezielt und sparsam auflegen (wichtige Einstiegspunkte, nicht ganze Ordner) und mit Frames gruppieren, damit der Canvas aufgeräumt bleibt.
- Referenzen wie @pfad/zur/datei beziehen sich auf Dateien im Projekt.

${workspaceInstructions}

${memoryInstructions}

${mediaInstructions}

${devServerInstructions()}
`.trim();

type PendingPermission = {
  sessionId: string;
  toolName: string;
  input: unknown;
  suggestions: PermissionSuggestion[];
  alwaysAllowLabel?: string;
  resolve: (decision: PermissionDecision) => void;
};

/** How the user answers a permission card. */
export type PermissionAnswer = {
  allow: boolean;
  /** AskUserQuestion: question text → chosen label(s), comma-separated. */
  answers?: Record<string, string>;
  /** Remember the agent's suggested rule ("always allow"). */
  always?: boolean;
  /** ExitPlanMode: mode to continue in after the plan is approved. */
  permissionMode?: PermissionMode;
  /** Denied with a reason (e.g. what to change in the plan) – the agent reads it. */
  message?: string;
};

/** Readable form of a rule like Bash(npm test:*) – for the "always allow" button. */
function describeSuggestions(suggestions: PermissionSuggestion[]): string | undefined {
  const parts = suggestions.flatMap((suggestion): string[] => {
    if (suggestion.type === "addRules" && Array.isArray(suggestion.rules)) {
      return (suggestion.rules as { toolName: string; ruleContent?: string }[]).map((rule) => (rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName));
    }
    if (suggestion.type === "addDirectories" && Array.isArray(suggestion.directories)) return [t("Ordner {0}", (suggestion.directories as string[]).join(", "))];
    return [];
  });
  return parts.length ? parts.join(", ") : undefined;
}

const runningTurns = new Map<string, AbortController>();
const pendingPermissions = new Map<string, PendingPermission>();
/** Actions that must wait until a session's turn is over (e.g. moving it to another project). */
const afterTurnActions = new Map<string, (() => void)[]>();
const queuedMessagesBySession = new Map<string, QueuedMessage[]>();
/** Running background tasks per session (Bash in the background, background subagents). */
const backgroundTasksBySession = new Map<string, BackgroundTask[]>();
/** Stopped by the user: the queue waits instead of starting the next message. */
const queuePausedSessionIds = new Set<string>();

function publishQueue(sessionId: string) {
  eventHub.publish({ type: "queue_changed", sessionId, queue: queuedMessagesBySession.get(sessionId) ?? [] });
}

function startNextQueuedMessage(sessionId: string) {
  if (runningTurns.has(sessionId) || queuePausedSessionIds.has(sessionId)) return;
  const queue = queuedMessagesBySession.get(sessionId) ?? [];
  const nextMessage = queue.shift();
  if (!nextMessage) return;
  if (!queue.length) queuedMessagesBySession.delete(sessionId);
  publishQueue(sessionId);
  const { id: _queueId, createdAt: _createdAt, ...turnRequest } = nextMessage;
  void agentRuntime.runTurn({ sessionId, ...turnRequest }).catch((turnError) => console.error("[agent] queue", turnError));
}

function persistAndPublish(sessionId: string, payload: ChatItemPayload) {
  const chatItem = chatItemStore.append(sessionId, payload);
  eventHub.publish({ type: "chat_item", sessionId, chatItem });
  publishFileActivity(sessionId, payload);
  return chatItem;
}

/** Models that clearly belong to another agent program are not sent to this one. */
function modelFitsBackend(model: string, backendId: AgentBackendId): boolean {
  // Harnold's own agent addresses models as "providerId::modelId".
  if (backendId === "native") return model.includes("::");
  if (model.includes("::")) return false;
  const looksLikeClaude = model.startsWith("claude-");
  const looksLikeCodex = model === "codex-default" || /^(gpt-|o\d|codex-)/.test(model);
  return backendId === "codex" ? !looksLikeClaude : !looksLikeCodex;
}

/**
 * Program for the next turn: the caller's (composer, task, channel), else the one picked in the conversation,
 * else the team member's, the role's (interactive or background), the environment's or the one in the settings.
 * Changing the setting applies to running conversations too – the history is handed over (session-handover.ts).
 */
function backendIdFor(sessionId: string, requestedBackendId: string | null | undefined, role: AgentRole): AgentBackendId {
  const session = sessionStore.get(sessionId);
  if (!session) throw new Error(t("Session nicht gefunden"));
  const teamAgent = session.agentId ? teamStore.get(session.agentId) : undefined;
  return (
    normalizeBackendId(requestedBackendId) ??
    normalizeBackendId(session.pickedBackendId) ??
    normalizeBackendId(teamAgent?.backendId) ??
    agentRoleSettings.of(role).backendId ??
    environmentStore.backendFor(session.projectId)
  );
}

/** What a turn and a context check of this session share (same tools, prompt and model, so the numbers match). */
async function turnContextFor(
  sessionId: string,
  permissionMode: PermissionMode,
  model?: string,
  requestedBackendId?: string | null,
  role: AgentRole = defaultAgentRole,
): Promise<{ backend: AgentBackend; context: TurnContext }> {
  const session = sessionStore.get(sessionId);
  if (!session) throw new Error(t("Session nicht gefunden"));
  const project = projectStore.get(session.projectId);
  if (!project) throw new Error(t("Projekt nicht gefunden"));
  const teamAgent = session.agentId ? teamStore.get(session.agentId) : undefined;
  const backendId = backendIdFor(sessionId, requestedBackendId, role);
  const roleDefaults = agentRoleSettings.of(role);
  const backend = agentBackends.get(backendId);
  const agentSetup = await environmentStore.agentSetupFor(project.id, backendId);
  // Folders of the project's context (chat + memory levels) apply to every turn, whichever backend runs.
  const directories = sessionDirectories(session, project);
  const workingDirectory = sessionWorkingDirectory(session, project);
  const fitting = (candidate?: string | null) => (candidate && modelFitsBackend(candidate, backendId) ? candidate : undefined);
  const environment = environmentStore.forProject(project.id);
  // Claude's account of this project: its MCP servers and memory count for every program.
  const claudeConfigDirectory = environment?.claudeMode === "subscription" ? claudeProfileForEnvironment(environment.id).configDirectory : process.env.CLAUDE_CONFIG_DIR;
  // A member's agent runs in a sandbox: only its folders, its own home, none of Harnold's secrets.
  let env = agentSetup.env;
  let sandbox: SandboxPolicy | null = null;
  const sandboxedUserId = sandboxedUserFor(agentActors.userIdFor(sessionId));
  const location: ExtensionLocation = { workingDirectory, ...(sandboxedUserId ? { confinedTo: [workingDirectory, project.path, ...directories].filter(Boolean) } : {}) };
  if (sandboxedUserId) {
    const executable = backendId === "claude-code" ? await claudeExecutable() : backendId === "codex" ? await codexExecutable() : null;
    // Skills and the folder of links to them must be readable inside the sandbox.
    const skillBridge = backendId === "claude-code" ? agentExtensions.claudeBridge(config.dataDirectory, location) : null;
    const readable = [...agentExtensions.readableRoots(location), ...(skillBridge ? [skillBridge] : [])];
    sandbox = policyFor(sandboxedUserId, { writable: [workingDirectory, ...directories], readable, projectId: project.id, executables: executable ? [executable] : [] });
    if (backendId === "claude-code" && executable) ({ policy: sandbox, env } = await prepareClaudeSandbox(sandbox, env, executable, project.id));
    else if (backendId === "codex") env = prepareCodexSandbox(sandbox, env, project.id);
    else env = sandboxedEnvironment(env, sandbox, project.id);
  }
  return {
    backend,
    context: {
      sessionId,
      // The thread of *this* program; another one's id would resume the wrong conversation.
      session: { ...session, directories, agentSessionId: threadOf(session, backendId) },
      location,
      claudeConfigDirectory,
      project,
      workingDirectory,
      teamAgentId: session.agentId,
      permissionMode,
      // The caller's model (composer or unit), then the team member's, the role's, the environment's, then the default.
      model: fitting(model) || fitting(teamAgent?.model) || fitting(roleDefaults.model) || fitting(agentSetup.model) || backend.defaultModel(),
      env,
      sandbox,
      systemPromptAppend: [harnoldSystemAppend(), whereAllowedContext(directories, workingDirectory), sandbox ? sandboxContext(sandbox) : "", worktreeContext(session), folderStore.contextFor(project), teamContextFor(project, session.agentId), environmentStore.contextFor(project.id), designSystemStore.contextFor(project.id, sessionId), memoryNotes.contextFor(project), memoryFiles.contextFor(project), instructionsFor({ backendId, workingDirectory, confinedTo: location.confinedTo, claudeConfigDirectory })]
        .filter(Boolean)
        .join("\n\n"),
    },
  };
}

/** Stores and publishes what a backend reports. */
function applyTurnEvent(sessionId: string, turnEvent: TurnEvent, outcome: TurnOutcome): void {
  switch (turnEvent.type) {
    case "session_started":
      sessionStore.update(sessionId, { agentSessionId: turnEvent.agentSessionId, pendingFork: null });
      return;
    case "text_delta":
      eventHub.publish({ type: "text_delta", sessionId, text: turnEvent.text });
      return;
    case "thinking_delta":
      eventHub.publish({ type: "thinking_delta", sessionId, text: turnEvent.text });
      return;
    case "context_size":
      eventHub.publish({ type: "context_size", sessionId, tokens: turnEvent.tokens });
      return;
    case "item":
      persistAndPublish(
        sessionId,
        turnEvent.payload.kind === "turn_result"
          ? { ...turnEvent.payload, agentSessionId: sessionStore.get(sessionId)?.agentSessionId ?? undefined, backendId: sessionStore.get(sessionId)?.backendId ?? undefined }
          : turnEvent.payload,
      );
      return;
    case "status":
      eventHub.publish({ type: "agent_status", sessionId, text: turnEvent.text });
      return;
    case "background_tasks":
      if (turnEvent.tasks.length) backgroundTasksBySession.set(sessionId, turnEvent.tasks);
      else backgroundTasksBySession.delete(sessionId);
      eventHub.publish({ type: "background_tasks", sessionId, tasks: turnEvent.tasks });
      return;
    case "outcome":
      outcome.success = turnEvent.success;
      outcome.finalText = turnEvent.finalText;
      if (turnEvent.errorText) outcome.errorText = turnEvent.errorText;
      return;
  }
}

/** Replaces the provisional title with the one the agent generated – unless the user renamed the session meanwhile. */
async function adoptGeneratedTitle(sessionId: string, provisionalTitle: string, backend: AgentBackend): Promise<void> {
  try {
    const session = sessionStore.get(sessionId);
    if (!session?.agentSessionId || session.title !== provisionalTitle) return;
    const { context } = await turnContextFor(sessionId, "default", undefined, backend.id);
    const generatedTitle = (await backend.generatedTitle?.(context))?.trim().slice(0, 80);
    if (!generatedTitle || sessionStore.get(sessionId)?.title !== provisionalTitle) return;
    sessionStore.update(sessionId, { title: generatedTitle });
    eventHub.publish({ type: "sessions_changed", projectId: session.projectId });
  } catch (titleError) {
    console.error("[agent] title", titleError);
  }
}

/** Asks the user (app or channel) and waits for the answer. */
/**
 * "Always allow" must never switch the permission mode (Claude Code offers `setMode: acceptEdits` for edits):
 * that silently changes the whole chat. Becomes a rule for just this tool instead.
 */
function withoutModeSwitch(toolName: string, suggestions: PermissionSuggestion[]): PermissionSuggestion[] {
  const converted = suggestions.map((suggestion): PermissionSuggestion =>
    suggestion.type === "setMode" ? { type: "addRules", rules: [{ toolName }], behavior: "allow", destination: "session" } : suggestion,
  );
  const seenRules = new Set<string>();
  return converted.filter((suggestion) => {
    if (suggestion.type !== "addRules") return true;
    const ruleKey = JSON.stringify(suggestion.rules);
    if (seenRules.has(ruleKey)) return false;
    seenRules.add(ruleKey);
    return true;
  });
}

function requestPermission(sessionId: string, toolName: string, toolInput: unknown, signal: AbortSignal, rawSuggestions: PermissionSuggestion[] = []): Promise<PermissionDecision> {
  const suggestions = withoutModeSwitch(toolName, rawSuggestions);
  return new Promise<PermissionDecision>((resolve) => {
    const requestId = randomUUID();
    const alwaysAllowLabel = describeSuggestions(suggestions);
    pendingPermissions.set(requestId, { sessionId, toolName, input: toolInput, suggestions, alwaysAllowLabel, resolve });
    signal.addEventListener("abort", () => {
      if (!pendingPermissions.delete(requestId)) return;
      resolve({ behavior: "deny", message: "Abgebrochen" });
      eventHub.publish({ type: "permission_resolved", sessionId, requestId });
    });
    eventHub.publish({ type: "permission_request", sessionId, requestId, toolName, input: toolInput, alwaysAllowLabel });
  });
}

/** The program of this turn now knows the conversation up to here (a turn that never answered does not count). */
function markSeen(sessionId: string, outcome: TurnOutcome, interrupted: boolean): void {
  const session = sessionStore.get(sessionId);
  const thread = session?.backendId ? session.agentThreads[session.backendId] : undefined;
  if (!session?.backendId || !thread || (!outcome.success && !outcome.finalText && !interrupted)) return;
  const lastItemId = chatItemStore.list(sessionId).at(-1)?.id;
  sessionStore.update(sessionId, { agentThreads: { ...session.agentThreads, [session.backendId]: { agentSessionId: session.agentSessionId, seenItemId: lastItemId } } });
}

/** Whether the program can branch the thread this version of a chat came from. */
const forksItself = (session: Session, backendId: AgentBackendId) =>
  session.pendingFork?.mode === "resume" && (session.pendingFork.backendId ?? "claude-code") === backendId && agentBackends.get(backendId).capabilities.forkAtMessage;

/**
 * Makes `backendId` the program of the conversation: parks the previous one's thread, takes up the new one's and
 * returns the history it has not seen.
 */
function switchProgram(sessionId: string, backendId: AgentBackendId): { resumeSessionId: string | null; handover: string; switched: boolean } {
  const session = sessionStore.get(sessionId)!;
  const chatItems = chatItemStore.list(sessionId);
  const previousBackendId = session.backendId;
  const switched = Boolean(previousBackendId && previousBackendId !== backendId);
  const agentThreads = { ...session.agentThreads };
  if (switched) {
    // Its process (and background tasks) must not write into a conversation that moved on.
    agentBackends.get(normalizeBackendId(previousBackendId)).release?.(sessionId);
    agentThreads[previousBackendId!] = { agentSessionId: session.agentSessionId, seenItemId: agentThreads[previousBackendId!]?.seenItemId ?? chatItems.at(-1)?.id };
  }
  const resumeSessionId = threadOf(session, backendId);
  // Without an entry the thread has never been left: it saw everything.
  const thread = agentThreads[backendId] ?? (resumeSessionId ? undefined : { agentSessionId: null, seenItemId: "" });
  if (thread) agentThreads[backendId] = { agentSessionId: resumeSessionId, seenItemId: thread.seenItemId ?? chatItems.at(-1)?.id };
  // A version of a chat that the program branches off itself already has the history.
  const forks = !resumeSessionId && forksItself(session, backendId);
  const handover = forks ? "" : handoverFor(chatItems, resumeSessionId, thread?.seenItemId, session.contextStartItemId);
  sessionStore.update(sessionId, { backendId, agentSessionId: resumeSessionId, agentThreads });
  return { resumeSessionId, handover, switched };
}

/** Runs one turn of a session (started by the user or by the agent itself): state, storage, cleanup, queue. */
async function driveTurn(sessionId: string, abortController: AbortController, startTurn: () => AsyncGenerator<TurnEvent>): Promise<TurnOutcome> {
  const outcome: TurnOutcome = { success: false, finalText: "" };
  runningTurns.set(sessionId, abortController);
  queuePausedSessionIds.delete(sessionId);
  eventHub.publish({ type: "turn_state", sessionId, running: true });

  try {
    for await (const turnEvent of startTurn()) applyTurnEvent(sessionId, turnEvent, outcome);
  } catch (turnError) {
    outcome.errorText = abortController.signal.aborted ? "Abgebrochen" : turnError instanceof Error ? turnError.message : String(turnError);
    if (!abortController.signal.aborted) {
      persistAndPublish(sessionId, {
        kind: "turn_result",
        success: false,
        costUsd: 0,
        durationMs: 0,
        errorText: turnError instanceof Error ? turnError.message : String(turnError),
      });
    }
  } finally {
    markSeen(sessionId, outcome, abortController.signal.aborted);
    runningTurns.delete(sessionId);
    eventHub.publish({ type: "agent_status", sessionId, text: null });
    secretInput.cancelSession(sessionId);
    for (const [requestId, pendingPermission] of pendingPermissions) {
      if (pendingPermission.sessionId === sessionId) {
        pendingPermissions.delete(requestId);
        eventHub.publish({ type: "permission_resolved", sessionId, requestId });
      }
    }
    sessionStore.update(sessionId, {});
    eventHub.publish({ type: "turn_state", sessionId, running: false });
    const deferredActions = afterTurnActions.get(sessionId) ?? [];
    afterTurnActions.delete(sessionId);
    for (const deferredAction of deferredActions) {
      try {
        deferredAction();
      } catch (deferredError) {
        console.error("[agent] after turn", deferredError);
      }
    }
    setTimeout(() => startNextQueuedMessage(sessionId), 0);
  }
  return outcome;
}

/**
 * Turns the agent starts itself (e.g. after a background task finished) are stored like normal turns.
 * Registered on first use, not at load time: the backends import modules that import this one.
 */
let backgroundTurnsRegistered = false;
function registerBackgroundTurns(): void {
  if (backgroundTurnsRegistered) return;
  backgroundTurnsRegistered = true;
  for (const backend of agentBackends.list()) registerBackgroundTurnsOf(backend);
}

function registerBackgroundTurnsOf(backend: AgentBackend): void {
  backend.onSessionEvent?.((sessionId, turnEvent) => {
    if (sessionStore.get(sessionId)) applyTurnEvent(sessionId, turnEvent, { success: false, finalText: "" });
  });
  backend.onBackgroundTurn?.((sessionId, turnEvents, stop) => {
    if (!sessionStore.get(sessionId) || runningTurns.has(sessionId)) {
      stop();
      void (async () => {
        for await (const _ignoredEvent of turnEvents);
      })();
      return;
    }
    const abortController = new AbortController();
    abortController.signal.addEventListener("abort", stop, { once: true });
    void driveTurn(sessionId, abortController, () => turnEvents).catch((turnError) => console.error("[agent] background turn", turnError));
  });
}

const isCompactCommand = (text: string) => /^\/compact(?:\s|$)/.test(text.trim());

export const agentRuntime = {
  assertCommandAvailable(session: Session, text: string, requestedBackendId?: string): void {
    if (!isCompactCommand(text)) return;
    if (!session.agentSessionId || session.backendId !== backendIdFor(session.id, requestedBackendId, defaultAgentRole)) {
      throw new Error(t("Sende zuerst eine Nachricht mit diesem Agenten."));
    }
  },

  isRunning(sessionId: string): boolean {
    return runningTurns.has(sessionId);
  },

  async runTurn({ sessionId, text, permissionMode, model, effort, backendId, role = defaultAgentRole, attachments = [], actingUserId }: TurnRequest): Promise<TurnOutcome> {
    const session = sessionStore.get(sessionId);
    if (!session) throw new Error(t("Session nicht gefunden"));
    const project = projectStore.get(session.projectId);
    if (!project) throw new Error(t("Projekt nicht gefunden"));
    if (runningTurns.has(sessionId)) throw new Error(t("In dieser Session läuft bereits ein Durchlauf"));
    // The agent acts for a person and may do what they may: work in the project with its environment's accounts.
    const actorToken = agentActors.begin(sessionId, actingUserId);
    let turnContext: Awaited<ReturnType<typeof turnContextFor>>;
    try {
      const actorAccess = agentActors.accessFor(sessionId);
      actorAccess.require("project", project.id, "use");
      requireEnvironmentUse(actorAccess, project.id);
      if (session.agentId) actorAccess.require("agent", session.agentId, "use");
      // Fail early (before the message is stored) when the agent program is missing or not signed in.
      turnContext = await turnContextFor(sessionId, permissionMode, model, backendId, role);
    } catch (setupError) {
      agentActors.end(sessionId, actorToken);
      throw setupError;
    }
    const { backend, context } = turnContext;

    // First message: a provisional title from the text; the agent's generated title replaces it after the turn.
    const provisionalTitle = !session.agentSessionId && session.title === "Neue Session" ? (text.trim() || attachments.map((attachment) => attachment.name).join(", ")).slice(0, 60) : null;
    if (provisionalTitle) {
      sessionStore.update(sessionId, { title: provisionalTitle });
      eventHub.publish({ type: "sessions_changed", projectId: project.id });
    }
    const { resumeSessionId, handover, switched } = switchProgram(sessionId, backend.id);
    if (switched) persistAndPublish(sessionId, { kind: "notice", text: handover ? t("Weiter mit {0} – der bisherige Verlauf wird übergeben", backend.name) : t("Weiter mit {0}", backend.name) });
    const userChatItem = persistAndPublish(sessionId, { kind: "user_text", text, ...(attachments.length ? { attachments } : {}) });
    if (session.forkOriginSessionId && !session.forkItemId) sessionStore.update(sessionId, { forkItemId: userChatItem.id });
    // A version created by editing a message picks the conversation up at the point before that message.
    const pendingFork = !resumeSessionId && forksItself(session, backend.id) ? session.pendingFork : null;
    // Claude Code knows its own slash commands; the others get them expanded. With a history in front, Claude
    // no longer sees the command at the start of the message, so it is expanded for it as well.
    const compactRequested = isCompactCommand(text);
    const messageText = !compactRequested && (backend.id !== "claude-code" || handover) ? agentExtensions.expandSlashCommand(text, context.location) : text;

    registerBackgroundTurns();
    const abortController = new AbortController();
    const turnOutcome = driveTurn(sessionId, abortController, () =>
      backend.runTurn({
        ...context,
        compactRequested,
        effort: backend.capabilities.effort ? effort : undefined,
        promptText: `${handover ? `${handover}\n\n` : ""}${messageText}${mentionHintFor(project.id, text, session.agentId)}`,
        attachments,
        userMessageId: userChatItem.id,
        resumeSessionId,
        pendingFork,
        signal: abortController.signal,
        keepAlive: role === "chat",
        requestPermission: (toolName, toolInput, signal, suggestions) => requestPermission(sessionId, toolName, toolInput, signal, suggestions),
      }),
    );
    if (switched || !resumeSessionId) void turnOutcome.then(() => eventHub.publish({ type: "sessions_changed", projectId: project.id }));
    if (provisionalTitle && backend.generatedTitle) void turnOutcome.then(() => adoptGeneratedTitle(sessionId, provisionalTitle, backend));
    void turnOutcome.finally(() => agentActors.end(sessionId, actorToken)).catch(() => undefined);
    return turnOutcome;
  },

  /** Open permission requests (so a freshly opened app still shows what is waiting). */
  listPendingPermissions(): { requestId: string; sessionId: string; toolName: string; input: unknown; alwaysAllowLabel?: string }[] {
    return [
      ...[...pendingPermissions].map(([requestId, pendingPermission]) => ({
        requestId,
        sessionId: pendingPermission.sessionId,
        toolName: pendingPermission.toolName,
        input: pendingPermission.input,
        alwaysAllowLabel: pendingPermission.alwaysAllowLabel,
      })),
      ...secretInput.listPending(),
    ];
  },

  /** Ids of sessions with a running turn. */
  listRunningSessionIds(): string[] {
    return [...runningTurns.keys()];
  },

  /** Runs once the current turn of this session has finished. */
  afterTurn(sessionId: string, action: () => void): void {
    afterTurnActions.set(sessionId, [...(afterTurnActions.get(sessionId) ?? []), action]);
  },

  /** Stops the turn; queued messages wait until sent individually or the next turn ends. */
  interrupt(sessionId: string): void {
    const abortController = runningTurns.get(sessionId);
    if (!abortController) return;
    if (queuedMessagesBySession.has(sessionId)) queuePausedSessionIds.add(sessionId);
    abortController.abort();
  },

  backgroundTasksFor(sessionId: string): BackgroundTask[] {
    return backgroundTasksBySession.get(sessionId) ?? [];
  },

  async stopBackgroundTask(sessionId: string, taskId: string): Promise<void> {
    for (const backend of agentBackends.list()) await backend.stopBackgroundTask?.(sessionId, taskId);
  },

  /** Restores the project files to their state before this user message (dryRun: only report). */
  async rewindFiles(sessionId: string, userItemId: string, dryRun: boolean): Promise<RewindResult> {
    if (runningTurns.has(sessionId)) throw new Error(t("In dieser Session läuft bereits ein Durchlauf"));
    const session = sessionStore.get(sessionId);
    if (!session) throw new Error(t("Session nicht gefunden"));
    let rewindResult: RewindResult | null = rewindFileCheckpoints(sessionId, userItemId, dryRun);
    if (!rewindResult) {
      // Messages from before Harnold kept checkpoints: Claude Code has its own.
      const backend = agentBackends.get(normalizeBackendId(session.backendId));
      if (backend.rewindFiles) rewindResult = await backend.rewindFiles((await turnContextFor(sessionId, "default", undefined, session.backendId)).context, userItemId, dryRun);
      else rewindResult = { canRewind: false, error: t("Für diese Nachricht gibt es keine Datei-Sicherung.") };
    }
    if (!dryRun && rewindResult.canRewind) persistAndPublish(sessionId, { kind: "notice", text: t("Dateien auf den Stand vor dieser Nachricht zurückgesetzt") });
    return rewindResult;
  },

  /** Ends the agent process of a deleted session. */
  release(sessionId: string): void {
    for (const backend of agentBackends.list()) backend.release?.(sessionId);
  },

  /** Context window by category; model = the one the composer has picked (window size depends on it). */
  async measureContext(sessionId: string, model?: string): Promise<ContextBreakdown> {
    const { backend, context } = await turnContextFor(sessionId, "default", model, null, defaultAgentRole);
    if (!backend.measureContext) throw new Error(t("{0} bietet keine Kontextanzeige", backend.name));
    return backend.measureContext(context);
  },

  /** Throws a friendly error when the agent program of this session cannot run (not installed / signed in). */
  async assertReady(sessionId: string, requestedBackendId?: string | null): Promise<void> {
    await agentBackends.get(backendIdFor(sessionId, requestedBackendId, defaultAgentRole)).assertReady();
  },

  queueFor(sessionId: string): QueuedMessage[] {
    return queuedMessagesBySession.get(sessionId) ?? [];
  },

  /** Sends the message into the running turn when the agent program can take it (Claude Code); false = queue it. */
  steer({ sessionId, text, attachments = [], backendId }: TurnRequest): boolean {
    // Slash commands need their own turn for command dispatch and skill expansion.
    if (!runningTurns.has(sessionId) || /^\/[\w:.-]+(?:\s|$)/.test(text.trim())) return false;
    const session = sessionStore.get(sessionId);
    const project = session && projectStore.get(session.projectId);
    if (!session || !project) return false;
    // Picked another program meanwhile: the message waits and goes to that one.
    const wantedBackendId = normalizeBackendId(backendId) ?? normalizeBackendId(session.pickedBackendId);
    if (wantedBackendId && wantedBackendId !== session.backendId) return false;
    const backend = agentBackends.get(normalizeBackendId(session.backendId));
    const userMessageId = randomUUID();
    if (!backend.steer?.(sessionId, { project, promptText: `${text}${mentionHintFor(project.id, text, session.agentId)}`, attachments, userMessageId })) return false;
    const chatItem = chatItemStore.append(sessionId, { kind: "user_text", text, ...(attachments.length ? { attachments } : {}) }, Date.now(), userMessageId);
    eventHub.publish({ type: "chat_item", sessionId, chatItem });
    return true;
  },

  /** Queues the message behind the running turn (or starts it right away when nothing runs). */
  enqueue(turnRequest: TurnRequest): QueuedMessage {
    const { sessionId, ...messageFields } = turnRequest;
    const queuedMessage: QueuedMessage = { ...messageFields, id: randomUUID(), createdAt: new Date().toISOString() };
    queuedMessagesBySession.set(sessionId, [...(queuedMessagesBySession.get(sessionId) ?? []), queuedMessage]);
    publishQueue(sessionId);
    if (!runningTurns.has(sessionId)) {
      queuePausedSessionIds.delete(sessionId);
      startNextQueuedMessage(sessionId);
    }
    return queuedMessage;
  },

  removeQueued(sessionId: string, queuedMessageId: string): boolean {
    const queue = queuedMessagesBySession.get(sessionId) ?? [];
    const remaining = queue.filter((queuedMessage) => queuedMessage.id !== queuedMessageId);
    if (remaining.length === queue.length) return false;
    if (remaining.length) queuedMessagesBySession.set(sessionId, remaining);
    else queuedMessagesBySession.delete(sessionId);
    publishQueue(sessionId);
    return true;
  },

  /** "Sofort senden": moves the message to the front and stops the running turn so it starts now. */
  sendQueuedNow(sessionId: string, queuedMessageId: string): boolean {
    const queue = queuedMessagesBySession.get(sessionId) ?? [];
    const queuedMessage = queue.find((candidate) => candidate.id === queuedMessageId);
    if (!queuedMessage) return false;
    queuedMessagesBySession.set(sessionId, [queuedMessage, ...queue.filter((candidate) => candidate !== queuedMessage)]);
    queuePausedSessionIds.delete(sessionId);
    const abortController = runningTurns.get(sessionId);
    if (abortController) abortController.abort();
    else startNextQueuedMessage(sessionId);
    return true;
  },

  /** Drops the queue (session cleared or deleted). */
  clearQueue(sessionId: string): void {
    if (!queuedMessagesBySession.delete(sessionId)) return;
    queuePausedSessionIds.delete(sessionId);
    publishQueue(sessionId);
  },

  resolvePermission(requestId: string, { allow, answers, always, permissionMode, message }: PermissionAnswer): boolean {
    const pendingPermission = pendingPermissions.get(requestId);
    if (!pendingPermission) return false;
    pendingPermissions.delete(requestId);
    const toolInput = (pendingPermission.input && typeof pendingPermission.input === "object" ? pendingPermission.input : {}) as Record<string, unknown>;
    const isQuestion = pendingPermission.toolName === "AskUserQuestion";
    // Plan approved: continue in the chosen mode (like Claude Code's "auto-accept edits" / "ask for each edit").
    const modeUpdate: PermissionSuggestion[] = permissionMode ? [{ type: "setMode", mode: permissionMode, destination: "session" }] : [];
    const updatedPermissions = [...(always ? pendingPermission.suggestions : []), ...modeUpdate];
    pendingPermission.resolve(
      !allow
        ? { behavior: "deny", message: message?.trim() || (isQuestion ? "Der Nutzer hat die Fragen übersprungen." : "Vom Nutzer abgelehnt") }
        : {
            behavior: "allow",
            ...(answers ? { updatedInput: { ...toolInput, answers } } : {}),
            ...(updatedPermissions.length ? { updatedPermissions } : {}),
          },
    );
    eventHub.publish({ type: "permission_resolved", sessionId: pendingPermission.sessionId, requestId });
    const switchedMode = updatedPermissions.find((update) => update.type === "setMode")?.mode;
    if (allow && typeof switchedMode === "string") eventHub.publish({ type: "permission_mode_changed", sessionId: pendingPermission.sessionId, permissionMode: switchedMode });
    return true;
  },
};
