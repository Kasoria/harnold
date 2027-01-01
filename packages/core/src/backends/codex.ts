import fs from "node:fs";
import path from "node:path";
import { sandboxedExecutable } from "../sandbox.ts";
import type { ChatItemPayload } from "../db.ts";
import { resolveInsideProject } from "../files.ts";
import { recordFileCheckpoint } from "../file-checkpoints.ts";
import { designSystemsDirectory } from "../design-system.ts";
import { environmentStore } from "../environments.ts";
import { environmentMemoryDirectory, memoryConfig } from "../memory.ts";
import { agentExtensions, disabledSkillNames } from "../agent-extensions.ts";
import { codexHomeDirectory, isInsideFolder } from "../agent-folders.ts";
import { externalMcpServers, readCodexConfig } from "../external-mcp.ts";
import { t } from "../i18n.ts";
import { codexAuth, codexDefaultModel, codexExecutable, codexSettings } from "../codex-auth.ts";
import { harnoldMcp } from "../mcp-http.ts";
import { startAppServer, type AppServer, type AppServerParams } from "./codex-app-server.ts";
import type { AgentBackend, PermissionSuggestion, SessionEventHandler, SteerInput, TurnEvent, TurnInput } from "./types.ts";

/** Waiting for the user's permission happens inside the tool call. */
const toolTimeoutSeconds = 60 * 60;

/**
 * Codex' own OS sandbox is not used: it cannot start in containers, and Claude Code has none either. What limits
 * the agent is the approval before each command and edit (plus Harnold's sandbox around members' processes).
 */
const codexSandboxMode = "danger-full-access";

const toStringEnvironment = (environment: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

/** MCP entries for Codex: everything runs through Harnold's gateway, which asks before a call where needed. */
function mcpEntries(gatewayServers: Record<string, string>, nativeServerNames: string[]) {
  const entries: Record<string, Record<string, unknown>> = {};
  /** Alias → real name, for servers Codex' own config.toml also has under that name (Harnold's wins). */
  const aliases = new Map<string, string>();
  for (const [serverName, url] of Object.entries(gatewayServers)) {
    let configName = serverName;
    if (nativeServerNames.includes(serverName)) {
      configName = `${serverName}_harnold`;
      aliases.set(configName, serverName);
      entries[serverName] = { enabled: false };
    }
    entries[configName] = { url, default_tools_approval_mode: "approve", tool_timeout_sec: toolTimeoutSeconds };
  }
  return { entries, aliases };
}

function skillsSection(input: TurnInput): string {
  const skills = agentExtensions.skillsMissingIn("codex", input.location);
  if (!skills.length) return "";
  return `## Weitere Skills\nPasst einer zur Aufgabe, lies zuerst seine SKILL.md vollständig und folge ihr; relative Pfade gelten ab dem Ordner der Datei.\n${skills.map((skill) => `- ${skill.name}: ${skill.description.slice(0, 500)} (${skill.file})`).join("\n")}`;
}

function userInputFor(input: SteerInput): AppServerParams[] {
  const parts: AppServerParams[] = [];
  const references: string[] = [];
  for (const attachment of input.attachments) {
    const absolutePath = resolveInsideProject(input.project, attachment.path);
    if (!fs.existsSync(absolutePath)) continue;
    if (attachment.mimeType.startsWith("image/")) parts.push({ type: "localImage", path: absolutePath });
    references.push(`Angehängt: ${attachment.name} (liegt unter ${attachment.path})`);
  }
  return [{ type: "text", text: [...references, input.promptText].filter(Boolean).join("\n\n"), text_elements: [] }, ...parts];
}

/** A thread item of the app-server protocol (only the fields used here). */
type Item = {
  id: string;
  type: string;
  text?: string;
  summary?: string[];
  command?: string;
  status?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  changes?: { path: string; diff: string; kind: { type: string; move_path?: string | null } }[];
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: { type: string; text?: string }[] } | null;
  error?: { message?: string } | null;
  query?: string;
  prompt?: string | null;
};

/** `/bin/sh -lc '…'` → the command the model wrote. */
function shellCommandOf(command: string): string {
  const wrapped = command.match(/^(?:\S*\/)?(?:ba|z)?sh -l?c ([\s\S]*)$/)?.[1];
  if (!wrapped) return command;
  const quoted = wrapped.match(/^'([\s\S]*)'$/) ?? wrapped.match(/^"([\s\S]*)"$/);
  return quoted ? quoted[1].split(`'\\''`).join("'") : wrapped;
}

/**
 * Plain reading commands inside the project run without asking, as in Claude Code. Anything that could write,
 * chain, expand or reach outside (absolute paths, `..`, `~`) asks.
 */
function isReadOnlyCommand(command: string): boolean {
  if (!/^(ls|cat|head|tail|wc|pwd|rg|grep|git (status|log|diff|show))( [^;&|<>$`\\\n]*)?$/.test(command)) return false;
  return !/(^|\s|["'=])(\/|~|\.\.)|--(pre|output|ext-diff|textconv)/.test(command);
}

/** Tool call as the UI knows it (Claude-style names, so grouping and summaries work). */
function toolUseFor(item: Item, serverAliases: Map<string, string>): Extract<ChatItemPayload, { kind: "tool_use" }> | null {
  const toolUse = (toolName: string, toolInput: unknown) => ({ kind: "tool_use" as const, toolUseId: item.id, toolName, input: toolInput });
  switch (item.type) {
    case "commandExecution":
      return toolUse("Bash", { command: shellCommandOf(item.command ?? "") });
    case "fileChange":
      return toolUse("Edit", { file_path: item.changes?.[0]?.path ?? "", changes: item.changes });
    case "mcpToolCall":
      return toolUse(`mcp__${serverAliases.get(item.server ?? "") ?? item.server}__${item.tool}`, item.arguments);
    case "webSearch":
      return toolUse("WebSearch", { query: item.query });
    case "collabAgentToolCall":
      return item.prompt ? toolUse("Task", { description: item.prompt.slice(0, 200), prompt: item.prompt }) : null;
    default:
      return null;
  }
}

function toolResultFor(item: Item): { content: string; isError: boolean } {
  const failed = item.status === "failed" || item.status === "declined";
  switch (item.type) {
    case "commandExecution":
      return { content: `${item.aggregatedOutput ?? ""}${item.exitCode ? `\n[Exit-Code ${item.exitCode}]` : ""}${item.status === "declined" ? t("Abgelehnt") : ""}`.trim(), isError: failed || Boolean(item.exitCode) };
    case "fileChange":
      return { content: (item.changes ?? []).map((change) => `${change.kind.type} ${change.path}`).join("\n"), isError: failed };
    case "mcpToolCall":
      return { content: item.error?.message ?? (item.result?.content ?? []).map((block) => (block.type === "text" ? block.text : "[nicht-Text-Inhalt]")).join("\n"), isError: failed || Boolean(item.error) };
    default:
      return { content: "", isError: failed };
  }
}

/** What the user allowed "always" in a conversation (Bash commands, file edits). */
const sessionRules = new Map<string, Set<string>>();
const sessionRule = (toolName: string, ruleContent?: string): PermissionSuggestion => ({ type: "addRules", rules: [{ toolName, ...(ruleContent ? { ruleContent } : {}) }], behavior: "allow", destination: "session" });

type RequestContext = {
  input: TurnInput;
  items: Map<string, Item>;
  writableRoots: string[];
  /** Tells the running turn why the user said no. */
  explainDenial: (message: string) => void;
};

async function askUser(context: RequestContext, toolName: string, toolInput: unknown, rule?: { key: string; suggestion: PermissionSuggestion }) {
  const { input } = context;
  if (rule && sessionRules.get(input.sessionId)?.has(rule.key)) return true;
  const decision = await input.requestPermission(toolName, toolInput, input.signal, rule ? [rule.suggestion] : []);
  if (decision.behavior === "deny") {
    if (decision.message !== "Vom Nutzer abgelehnt") context.explainDenial(decision.message);
    return false;
  }
  if (rule && decision.updatedPermissions?.some((update) => update.type === "addRules")) {
    sessionRules.set(input.sessionId, (sessionRules.get(input.sessionId) ?? new Set()).add(rule.key));
  }
  return true;
}

/** Codex asking before it acts: the same rules as Claude Code's permission modes. */
async function answerRequest(context: RequestContext, method: string, params: AppServerParams): Promise<unknown> {
  const { input } = context;
  const planning = input.permissionMode === "plan";
  const bypass = input.permissionMode === "bypassPermissions";
  const decide = (allowed: boolean) => ({ decision: allowed ? "accept" : "decline" });
  switch (method) {
    case "item/commandExecution/requestApproval": {
      const command = shellCommandOf(String(params.command ?? ""));
      if (bypass || (command && isReadOnlyCommand(command))) return decide(true);
      if (planning) return decide(false);
      return decide(await askUser(context, "Bash", { command, description: params.reason ?? undefined }, { key: `Bash:${command}`, suggestion: sessionRule("Bash", command) }));
    }
    case "item/fileChange/requestApproval": {
      const changes = context.items.get(String(params.itemId))?.changes ?? [];
      // The files are still untouched here: keep their state for "restore files".
      for (const change of changes) {
        for (const filePath of [change.path, change.kind.move_path]) {
          if (filePath && !planning) recordFileCheckpoint({ sessionId: input.sessionId, messageId: input.userMessageId, filePath: path.resolve(input.workingDirectory, filePath), confinedTo: input.location.confinedTo });
        }
      }
      if (bypass) return decide(true);
      if (planning) return decide(false);
      const insideWritableRoots = changes.length > 0 && changes.every((change) => context.writableRoots.some((root) => isInsideFolder(path.resolve(input.workingDirectory, change.path), root)));
      if (input.permissionMode === "acceptEdits" && insideWritableRoots) return decide(true);
      return decide(await askUser(context, "Edit", { file_path: changes.map((change) => change.path).join(", "), changes }, { key: "Edit", suggestion: sessionRule("Edit") }));
    }
    case "item/tool/requestUserInput": {
      const questions = (params.questions ?? []) as { id: string; header: string; question: string; options: { label: string; description: string }[] | null }[];
      const decision = await input.requestPermission(
        "AskUserQuestion",
        { questions: questions.map((question) => ({ question: question.question, header: question.header, options: question.options ?? [], multiSelect: false })) },
        input.signal,
      );
      const answers = decision.behavior === "allow" ? ((decision.updatedInput?.answers ?? {}) as Record<string, string>) : {};
      return { answers: Object.fromEntries(questions.map((question) => [question.id, { answers: answers[question.question] ? [answers[question.question]] : [] }])) };
    }
    case "mcpServer/elicitation/request": {
      // Approval for a tool of a server Codex keeps itself (own rules in config.toml).
      const allowed = !planning && params.mode !== "url" && (bypass || (await askUser(context, `mcp__${String(params.serverName)}`, { message: params.message })));
      return { action: allowed ? "accept" : "decline", content: allowed ? {} : null, _meta: null };
    }
    case "item/permissions/requestApproval": {
      const allowed = bypass || (!planning && (await askUser(context, "Berechtigungen", { reason: params.reason, permissions: params.permissions })));
      return { permissions: allowed ? params.permissions : {}, scope: "turn" };
    }
    default:
      throw new Error(`Harnold beantwortet ${method} nicht`);
  }
}

type RunningTurn = { appServer: AppServer; threadId: string; turnId: string };
/** Turns that can take further messages. */
const runningTurns = new Map<string, RunningTurn>();
let sessionEventHandler: SessionEventHandler | null = null;

function steerRunningTurn(sessionId: string, turn: RunningTurn, userInput: AppServerParams[], clientUserMessageId?: string): void {
  void turn.appServer.call("turn/steer", { threadId: turn.threadId, expectedTurnId: turn.turnId, clientUserMessageId, input: userInput }).catch(() => {
    sessionEventHandler?.(sessionId, { type: "item", payload: { kind: "notice", text: t("Die Nachricht kam nicht mehr an – bitte noch einmal senden.") } });
  });
}

export const codexBackend: AgentBackend = {
  id: "codex",
  name: "Codex",
  // thread/fork can stall before turn/start. Edited messages use Harnold's branch history via handoverFor.
  capabilities: { interactivePermissions: true, questions: true, contextBreakdown: false, forkAtMessage: false, effort: true, steering: true, rewindFiles: true, extensions: true },

  async status(forceRefresh = false) {
    const codexStatus = await codexAuth.status(forceRefresh);
    return { id: "codex", name: "Codex", ready: codexStatus.ready, runtime: codexStatus.runtime, capabilities: codexBackend.capabilities };
  },

  assertReady: () => codexAuth.assertReady(),
  defaultModel: () => codexSettings.defaultModel(),
  onSessionEvent: (handler) => void (sessionEventHandler = handler),

  steer(sessionId, steerInput) {
    const turn = runningTurns.get(sessionId);
    if (!turn) return false;
    steerRunningTurn(sessionId, turn, userInputFor(steerInput), steerInput.userMessageId);
    return true;
  },

  release: (sessionId) => void sessionRules.delete(sessionId),

  async *runTurn(input) {
    const startedAt = Date.now();
    const projectEnvironment = environmentStore.forProject(input.project.id);
    const codexConfig = readCodexConfig(input.env.CODEX_HOME || codexHomeDirectory(), input.env);
    const gateway = await harnoldMcp.open({
      project: input.project,
      sessionId: input.sessionId,
      permissionMode: input.permissionMode,
      signal: input.signal,
      requestPermission: input.requestPermission,
      sandbox: input.sandbox,
      env: input.env,
      externalServers: externalMcpServers({
        backendId: "codex",
        workingDirectory: input.workingDirectory,
        projectPath: input.project.path,
        variables: input.env,
        claudeConfigDirectory: input.claudeConfigDirectory,
        sandboxed: Boolean(input.sandbox),
      }),
    });
    for (const warning of gateway.warnings) yield { type: "item", payload: { kind: "notice", text: t("MCP-Server nicht verbunden: {0}", warning) } };
    const mcp = mcpEntries(gateway.servers, codexConfig.serverNames);
    const disabledSkills = [...disabledSkillNames()];

    // Events of the program, handed to the generator one by one.
    const events: TurnEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    let success = false;
    let errorText: string | undefined;
    let finalText = "";
    let contextTokens: number | undefined;
    let contextWindow: number | undefined;
    let threadId = "";
    let turnId = "";
    const items = new Map<string, Item>();
    const startedTools = new Set<string>();

    const emit = (event: TurnEvent) => {
      events.push(event);
      wake?.();
    };
    const emitItem = (payload: ChatItemPayload) => emit({ type: "item", payload });
    const finish = () => {
      finished = true;
      wake?.();
    };
    const startTool = (item: Item) => {
      const toolUse = toolUseFor(item, mcp.aliases);
      if (!toolUse || startedTools.has(item.id)) return Boolean(toolUse);
      startedTools.add(item.id);
      emitItem(toolUse);
      return true;
    };

    const onNotification = (method: string, params: AppServerParams) => {
      // Subagents have threads of their own; only their tool calls show up, through the main thread's items.
      if (threadId && params.threadId && params.threadId !== threadId) return;
      switch (method) {
        case "turn/started":
          turnId = (params.turn as { id: string }).id;
          if (appServer) runningTurns.set(input.sessionId, { appServer, threadId, turnId });
          break;
        case "item/agentMessage/delta":
          emit({ type: "text_delta", text: String(params.delta) });
          break;
        case "item/reasoning/summaryTextDelta":
          emit({ type: "thinking_delta", text: String(params.delta) });
          break;
        case "item/started": {
          const item = params.item as Item;
          items.set(item.id, item);
          if (item.type !== "webSearch") startTool(item);
          break;
        }
        case "item/completed": {
          const item = params.item as Item;
          items.set(item.id, item);
          if (startTool(item)) emitItem({ kind: "tool_result", toolUseId: item.id, ...toolResultFor(item) });
          else if (item.type === "agentMessage" && item.text?.trim()) {
            finalText = item.text;
            emitItem({ kind: "assistant_text", text: item.text });
          } else if (item.type === "reasoning" && item.summary?.join("").trim()) emitItem({ kind: "thinking", text: item.summary.join("\n\n") });
          else if (item.type === "contextCompaction") emitItem({ kind: "notice", text: t("Kontext zusammengefasst") });
          break;
        }
        case "thread/tokenUsage/updated": {
          const usage = params.tokenUsage as { last: { inputTokens: number }; modelContextWindow: number | null };
          contextTokens = usage.last.inputTokens;
          contextWindow = usage.modelContextWindow ?? undefined;
          emit({ type: "context_size", tokens: contextTokens });
          break;
        }
        case "error": {
          const { error, willRetry } = params as { error: { message: string }; willRetry: boolean };
          if (willRetry) emit({ type: "status", text: error.message });
          else errorText = error.message;
          break;
        }
        case "turn/completed": {
          const turn = params.turn as { status: string; error: { message: string } | null };
          success = turn.status === "completed";
          if (turn.error) errorText = turn.error.message;
          finish();
          break;
        }
        default:
          break;
      }
    };

    const apiKey = codexSettings.mode() === "apiKey" ? input.env.CODEX_API_KEY : undefined;
    let appServer: AppServer | null = null;
    let abort: (() => void) | undefined;
    try {
      appServer = await startAppServer(
        input.sandbox ? sandboxedExecutable(input.sandbox, await codexExecutable()) : await codexExecutable(),
        {
          startup: {
            signal: input.signal,
            timeoutMs: 60_000,
            timeoutMessage: t("Codex hat den Durchlauf nicht innerhalb von 60 Sekunden gestartet. Bitte erneut versuchen."),
          },
          env: toStringEnvironment(input.env),
          cwd: input.workingDirectory,
          config: {
            mcp_servers: mcp.entries,
            // `codex app-server` ignores CODEX_API_KEY. The key is signed in for this process only, so the
            // ChatGPT login on disk stays as it is (and threads keep their provider, whichever way they started).
            ...(apiKey ? { cli_auth_credentials_store: "ephemeral" } : {}),
            ...(disabledSkills.length ? { skills: { config: [...codexConfig.skillRules, ...disabledSkills.map((name) => ({ name, enabled: false }))] } } : {}),
          },
        },
        {
          onNotification,
          onRequest: (method, params) =>
            answerRequest(
              {
                input,
                items,
                writableRoots: [input.workingDirectory, designSystemsDirectory, memoryConfig.workspaceDirectory(), ...(projectEnvironment ? [environmentMemoryDirectory(projectEnvironment.id)] : []), ...input.session.directories],
                explainDenial: (message) => {
                  const turn = runningTurns.get(input.sessionId);
                  if (turn) steerRunningTurn(input.sessionId, turn, [{ type: "text", text: message, text_elements: [] }]);
                },
              },
              method,
              params,
            ),
          onExit: (exitText) => {
            if (!finished && !input.signal.aborted) errorText ??= exitText;
            finish();
          },
        },
      );

      if (apiKey) await appServer.call("account/login/start", { type: "apiKey", apiKey });

      const threadParams: AppServerParams = {
        cwd: input.workingDirectory,
        // Always: in "allow everything" Harnold answers itself, and sees each edit before it happens.
        approvalPolicy: "untrusted",
        sandbox: codexSandboxMode,
        developerInstructions: [codexConfig.developerInstructions, input.systemPromptAppend, skillsSection(input)].filter(Boolean).join("\n\n"),
        ...(input.model && input.model !== codexDefaultModel ? { model: input.model } : {}),
      };
      const opened = await appServer.call<{ thread: { id: string } }>(
        input.resumeSessionId ? "thread/resume" : "thread/start",
        input.resumeSessionId ? { ...threadParams, threadId: input.resumeSessionId } : threadParams,
      );
      threadId = opened.thread.id;
      yield { type: "session_started", agentSessionId: threadId };

      if (input.signal.aborted) finish();
      else if (input.resumeSessionId && input.compactRequested) await appServer.call("thread/compact/start", { threadId });
      else {
        await appServer.call("turn/start", {
          threadId,
          clientUserMessageId: input.userMessageId,
          input: userInputFor({ project: input.project, promptText: input.promptText, attachments: input.attachments, userMessageId: input.userMessageId }),
          // Codex' highest level that all its reasoning models know.
          ...(input.effort ? { effort: input.effort === "max" ? "xhigh" : input.effort } : {}),
          summary: "auto",
        });
      }

      appServer.finishStartup();
      abort = () => {
        void appServer?.call("turn/interrupt", { threadId, turnId }).catch(() => undefined);
        setTimeout(finish, 2_000);
      };
      input.signal.addEventListener("abort", abort, { once: true });

      if (input.signal.aborted) finish();
      while (!finished || events.length) {
        const event = events.shift();
        if (event) yield event;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    } finally {
      if (abort) input.signal.removeEventListener("abort", abort);
      runningTurns.delete(input.sessionId);
      appServer?.close();
      await gateway.release();
    }

    yield {
      type: "item",
      payload: { kind: "turn_result", success, costUsd: 0, durationMs: Date.now() - startedAt, errorText: success || input.signal.aborted ? undefined : errorText, contextTokens, contextWindow, lastChainUuid: turnId || undefined },
    };
    yield { type: "outcome", success, finalText, errorText: success ? undefined : errorText };
  },
};
