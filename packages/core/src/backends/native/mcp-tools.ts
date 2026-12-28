import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { Project } from "../../db.ts";
import { agentIntegrationOptions } from "../../integrations.ts";
import { agentExtensions } from "../../agent-extensions.ts";
import { createHarnoldToolServers, harnoldAutoAllowedToolNames } from "../../harnold-tools.ts";
import type { ToolDefinition } from "./model-adapters.ts";
import { sandboxedCommand, sandboxedEnvironment, type SandboxPolicy } from "../../sandbox.ts";

/** MCP tools (Harnold's own, the user's, plugins' and other programs' servers) for agents Harnold connects itself. */
export type McpToolHandle = ToolDefinition & {
  serverName: string;
  /** The tool as the server lists it (name, schema, annotations) – passed on unchanged by the gateway. */
  listed: Tool;
  /** `mcp__<server>__<tool>`, shown in the chat and used for permissions. */
  qualifiedName: string;
  /** Runs without asking (Harnold's low-risk tools, servers the user marked auto-allow). */
  autoAllow: boolean;
  call: (input: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; isError: boolean }>;
  /** The server's full answer (images etc.). */
  callRaw: (input: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult>;
};

export type McpConnectOptions = {
  sandbox?: SandboxPolicy | null;
  /** Environment of the turn; stdio servers inherit it like they do in Claude Code. */
  env?: NodeJS.ProcessEnv;
  /** Servers of other agent programs (see external-mcp.ts); Harnold's and plugin servers of the same name win. */
  externalServers?: Record<string, McpServerConfig>;
};

/** Long-running tools (image generation, waiting for the user) must not hit the client's 60 s default. */
const toolTimeoutMs = 60 * 60_000;
/** A server of another program that can't be reached is reported once per session, not on every message. */
const reportedExternalFailures = new Set<string>();

const apiNamePattern = /[^a-zA-Z0-9_-]/g;

export async function connectMcpTools(project: Project, sessionId: string, permissionMode: string, { sandbox = null, env = process.env, externalServers = {} }: McpConnectOptions = {}): Promise<{ tools: McpToolHandle[]; warnings: string[]; close: () => Promise<void> }> {
  const clients: Client[] = [];
  const tools: McpToolHandle[] = [];
  const warnings: string[] = [];
  const usedApiNames = new Set<string>();
  const integrations = await agentIntegrationOptions(project);

  const register = async (serverName: string, client: Client, autoAllowServer: boolean) => {
    const listed = await client.listTools();
    for (const listedTool of listed.tools) {
      const qualifiedName = `mcp__${serverName}__${listedTool.name}`;
      let apiName = qualifiedName.replace(apiNamePattern, "_").slice(0, 64);
      for (let suffix = 2; usedApiNames.has(apiName); suffix++) apiName = `${apiName.slice(0, 60)}_${suffix}`;
      usedApiNames.add(apiName);
      const callRaw = async (input: Record<string, unknown>, signal: AbortSignal) =>
        (await client.callTool({ name: listedTool.name, arguments: input }, undefined, { signal, timeout: toolTimeoutMs })) as CallToolResult;
      tools.push({
        serverName,
        listed: listedTool,
        callRaw,
        name: apiName,
        qualifiedName,
        description: listedTool.description ?? listedTool.name,
        inputSchema: (listedTool.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
        autoAllow: autoAllowServer || harnoldAutoAllowedToolNames.includes(qualifiedName),
        call: async (input, signal) => {
          const result = await callRaw(input, signal);
          const content = Array.isArray(result.content) ? result.content : [];
          return {
            text: content.map((block) => (block && typeof block === "object" && "text" in block ? String(block.text) : "[nicht-Text-Inhalt]")).join("\n") || "(keine Ausgabe)",
            isError: Boolean(result.isError),
          };
        },
      });
    }
  };

  // Harnold's own tools: in-process, through a linked in-memory pair.
  for (const [serverName, serverConfig] of Object.entries(createHarnoldToolServers(project, sessionId, permissionMode))) {
    try {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "harnold-agent", version: "1.0.0" });
      await Promise.all([(serverConfig.instance as unknown as { connect: (transport: Transport) => Promise<void> }).connect(serverTransport), client.connect(clientTransport)]);
      clients.push(client);
      await register(serverName, client, false);
    } catch (connectError) {
      warnings.push(`${serverName}: ${connectError instanceof Error ? connectError.message : String(connectError)}`);
    }
  }

  // The user's MCP servers (global and per project).
  // Plus the servers that enabled plugins bring along and those of the other agent programs.
  for (const [serverName, serverConfig] of Object.entries({ ...externalServers, ...agentExtensions.pluginMcpServers(), ...integrations.mcpServers })) {
    let transport: Transport | null = null;
    if (serverConfig.type === "stdio" || serverConfig.type === undefined) {
      const inheritedEnvironment = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      // A member's agent starts the server inside its sandbox, without Harnold's own secrets.
      const serverEnvironment = { ...inheritedEnvironment, ...serverConfig.env };
      const started = sandbox ? sandboxedCommand(sandbox, serverConfig.command, serverConfig.args ?? []) : { command: serverConfig.command, args: serverConfig.args };
      const startEnvironment = sandbox ? (Object.fromEntries(Object.entries(sandboxedEnvironment(serverEnvironment, sandbox)).filter((entry): entry is [string, string] => entry[1] !== undefined)) as Record<string, string>) : serverEnvironment;
      transport = new StdioClientTransport({ command: started.command, args: started.args, env: startEnvironment, cwd: project.path || os.homedir(), stderr: "ignore" });
    } else if (serverConfig.type === "http") transport = new StreamableHTTPClientTransport(new URL(serverConfig.url), { requestInit: { headers: serverConfig.headers } });
    else if (serverConfig.type === "sse") transport = new SSEClientTransport(new URL(serverConfig.url), { requestInit: { headers: serverConfig.headers } });
    if (!transport) continue;
    try {
      const client = new Client({ name: "harnold-agent", version: "1.0.0" });
      await Promise.race([client.connect(transport), new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Zeitüberschreitung (20 s)")), 20_000))]);
      clients.push(client);
      await register(serverName, client, integrations.allowedTools.includes(`mcp__${serverName}`));
    } catch (connectError) {
      const failureKey = `${sessionId}:${serverName}`;
      const external = externalServers[serverName] === serverConfig;
      if (!external || !reportedExternalFailures.has(failureKey)) warnings.push(`${serverName}: ${connectError instanceof Error ? connectError.message : String(connectError)}`);
      if (external) reportedExternalFailures.add(failureKey);
    }
  }

  return { tools, warnings, close: async () => void (await Promise.allSettled(clients.map((client) => client.close()))) };
}
