import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { config } from "./config.ts";
import { connectMcpTools, type McpConnectOptions, type McpToolHandle } from "./backends/native/mcp-tools.ts";
import { askUserQuestionDefinition } from "./backends/native/tools.ts";
import type { Project } from "./db.ts";
import type { PermissionMode, TurnInput } from "./backends/types.ts";

/**
 * MCP gateway for agent programs that can't ask before a tool call (Codex): Harnold connects all servers itself
 * (stdio, HTTP, SSE, OAuth sign-ins, its own tools) and asks the user like Claude Code does before forwarding a call.
 * Every turn registers a random token; the URLs are only valid while the turn runs.
 */
const questionServerName = "harnold_questions";
type ServedTool = { listed: McpToolHandle["listed"]; call: (input: Record<string, unknown>) => Promise<CallToolResult> };
type Registration = Map<string, ServedTool[]>;
const registrations = new Map<string, Registration>();
/** "Always allow" answers, per conversation. */
const alwaysAllowedBySession = new Map<string, Set<string>>();

export type GatewayTurn = {
  project: Project;
  sessionId: string;
  permissionMode: PermissionMode;
  signal: AbortSignal;
  requestPermission: TurnInput["requestPermission"];
} & McpConnectOptions;

const textResult = (text: string, isError = false): CallToolResult => ({ content: [{ type: "text", text }], isError });

async function callWithPermission(turn: GatewayTurn, tool: McpToolHandle, input: Record<string, unknown>): Promise<CallToolResult> {
  const alwaysAllowed = alwaysAllowedBySession.get(turn.sessionId) ?? new Set<string>();
  let toolInput = input;
  if (!tool.autoAllow && turn.permissionMode !== "bypassPermissions" && !alwaysAllowed.has(tool.qualifiedName)) {
    if (turn.permissionMode === "plan") {
      if (!tool.listed.annotations?.readOnlyHint) return textResult("Im Planungsmodus nicht erlaubt.", true);
    } else {
      const decision = await turn.requestPermission(tool.qualifiedName, input, turn.signal, [{ type: "addRules", rules: [{ toolName: tool.qualifiedName }], behavior: "allow", destination: "session" }]);
      if (decision.behavior === "deny") return textResult(decision.message || "Vom Nutzer abgelehnt.", true);
      toolInput = decision.updatedInput ?? input;
      if (decision.updatedPermissions?.length) alwaysAllowedBySession.set(turn.sessionId, alwaysAllowed.add(tool.qualifiedName));
    }
  }
  return tool.callRaw(toolInput, turn.signal);
}

/** Codex has no question tool of its own that reaches Harnold's UI. */
function questionTool(turn: GatewayTurn): ServedTool {
  return {
    listed: { name: askUserQuestionDefinition.name, description: askUserQuestionDefinition.description, inputSchema: askUserQuestionDefinition.inputSchema as McpToolHandle["listed"]["inputSchema"] },
    call: async (input) => {
      const decision = await turn.requestPermission("AskUserQuestion", input, turn.signal);
      const answers = decision.behavior === "allow" ? ((decision.updatedInput?.answers ?? {}) as Record<string, string>) : {};
      const lines = Object.entries(answers).map(([question, answer]) => `${question}\n→ ${answer}`);
      return textResult(lines.length ? lines.join("\n\n") : "Der Nutzer hat die Fragen übersprungen.");
    },
  };
}

export const harnoldMcp = {
  /** Connects the turn's servers. Returns server name → URL, what failed, and a callback for when the turn ends. */
  async open(turn: GatewayTurn): Promise<{ servers: Record<string, string>; warnings: string[]; release: () => Promise<void> }> {
    const connected = await connectMcpTools(turn.project, turn.sessionId, turn.permissionMode, turn);
    const registration: Registration = new Map([[questionServerName, [questionTool(turn)]]]);
    for (const tool of connected.tools) {
      registration.set(tool.serverName, [...(registration.get(tool.serverName) ?? []), { listed: tool.listed, call: (input) => callWithPermission(turn, tool, input) }]);
    }
    const token = randomUUID();
    registrations.set(token, registration);
    return {
      servers: Object.fromEntries([...registration.keys()].map((serverName) => [serverName, `http://127.0.0.1:${config.port}/mcp/${token}/${serverName}`])),
      warnings: connected.warnings,
      release: async () => {
        registrations.delete(token);
        await connected.close();
      },
    };
  },

  /** One stateless MCP request: a fresh server instance with its own transport per call. */
  async handle(token: string, serverName: string, request: Request): Promise<Response> {
    const tools = registrations.get(token)?.get(serverName);
    if (!tools) return new Response("Not found", { status: 404 });
    const server = new Server({ name: serverName, version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map((tool) => tool.listed) }));
    server.setRequestHandler(CallToolRequestSchema, async (callRequest) => {
      const tool = tools.find((candidate) => candidate.listed.name === callRequest.params.name);
      if (!tool) return textResult(`Unbekanntes Werkzeug: ${callRequest.params.name}`, true);
      try {
        return await tool.call(callRequest.params.arguments ?? {});
      } catch (toolError) {
        return textResult(toolError instanceof Error ? toolError.message : String(toolError), true);
      }
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
