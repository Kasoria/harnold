import { spawn } from "node:child_process";
import readline from "node:readline";

/**
 * Client for `codex app-server` (JSON-RPC over stdio), the interface Codex' own editor extension uses.
 * Unlike `codex exec` it asks before commands and edits, takes messages into a running turn and can branch threads.
 */
export type AppServerParams = Record<string, unknown>;
type Message = { id?: number | string; method?: string; params?: AppServerParams; result?: unknown; error?: { message?: string } };

export type AppServerHandlers = {
  onNotification: (method: string, params: AppServerParams) => void;
  /** The program asks the client something (approval, question); the returned value is the answer. */
  onRequest: (method: string, params: AppServerParams) => Promise<unknown>;
  onExit: (errorText: string) => void;
};

export type AppServer = {
  call<Result = unknown>(method: string, params: AppServerParams): Promise<Result>;
  finishStartup(): void;
  close(): void;
};

/** `-c key=value` overrides with TOML values (tables are flattened so they merge with config.toml). */
export function configOverrides(config: AppServerParams, prefix = ""): string[] {
  return Object.entries(config).flatMap(([key, value]) => {
    if (value === undefined) return [];
    const dottedKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) return configOverrides(value as AppServerParams, dottedKey);
    return ["-c", `${dottedKey}=${tomlValue(value)}`];
  });
}

function tomlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}=${tomlValue(entry)}`).join(",")}}`;
  // JSON strings, numbers and booleans are valid TOML.
  return JSON.stringify(value);
}

type AppServerOptions = {
  config: AppServerParams;
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeout?: number;
  startup?: { signal: AbortSignal; timeoutMs: number; timeoutMessage: string };
};

export async function startAppServer(executablePath: string, options: AppServerOptions, handlers: AppServerHandlers): Promise<AppServer> {
  const { startup } = options;
  startup?.signal.throwIfAborted();
  const child = spawn(executablePath, ["app-server", ...configOverrides(options.config)], { env: options.env, cwd: options.cwd, timeout: options.timeout, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let closed = false;
  let errorOutput = "";

  const send = (message: Message) => {
    if (!closed) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const end = (errorText: string) => {
    if (closed) return;
    closed = true;
    for (const waiting of pending.values()) waiting.reject(new Error(errorText));
    pending.clear();
    handlers.onExit(errorText);
  };

  child.stderr.on("data", (chunk: Buffer) => (errorOutput = `${errorOutput}${chunk.toString()}`.slice(-2_000)));
  child.stdin.on("error", () => undefined);
  child.on("error", (spawnError) => end(spawnError.message));
  child.on("exit", (code) => end(errorOutput.trim() || `codex app-server: Exit-Code ${code}`));

  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (message.method && message.id !== undefined) {
      void handlers
        .onRequest(message.method, message.params ?? {})
        .then((result) => send({ id: message.id, result }))
        .catch((requestError: unknown) => send({ id: message.id, error: { message: requestError instanceof Error ? requestError.message : String(requestError) } }));
    } else if (message.method) handlers.onNotification(message.method, message.params ?? {});
    else if (typeof message.id === "number") {
      const waiting = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiting?.reject(new Error(message.error.message ?? "codex app-server"));
      else waiting?.resolve(message.result);
    }
  });

  // A stalled RPC cannot acknowledge turn/interrupt. Reject it locally before killing the process.
  const failStartup = (message: string) => {
    end(message);
    child.kill("SIGKILL");
  };
  const cancelStartup = () => failStartup("AbortError");
  const startupTimer = startup && setTimeout(() => failStartup(startup.timeoutMessage), startup.timeoutMs);
  startup?.signal.addEventListener("abort", cancelStartup, { once: true });
  const finishStartup = () => {
    clearTimeout(startupTimer);
    startup?.signal.removeEventListener("abort", cancelStartup);
  };

  const appServer: AppServer = {
    finishStartup,
    call: <Result>(method: string, params: AppServerParams) =>
      new Promise<Result>((resolve, reject) => {
        if (closed) return reject(new Error(errorOutput.trim() || "codex app-server beendet"));
        const id = ++nextId;
        pending.set(id, { resolve: resolve as (result: unknown) => void, reject });
        send({ id, method, params });
      }),
    close() {
      finishStartup();
      if (closed) return;
      closed = true;
      for (const waiting of pending.values()) waiting.reject(new Error("codex app-server beendet"));
      pending.clear();
      child.kill();
    },
  };
  try {
    await appServer.call("initialize", { clientInfo: { name: "harnold", title: "Harnold", version: "1.0.0" }, capabilities: { experimentalApi: true, requestAttestation: false } });
  } catch (error) {
    appServer.close();
    throw error;
  }
  send({ method: "initialized" });
  return appServer;
}

/** Read the same catalog as the Codex picker without starting a chat. */
export async function listCodexModels(executablePath: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const server = await startAppServer(executablePath, { config: {}, env, cwd: process.cwd(), timeout: 5000 }, {
    onNotification() {},
    onExit() {},
    async onRequest() { throw new Error("Unexpected request during model/list"); },
  });
  try {
    const models = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: { data: { model: string; hidden?: boolean }[]; nextCursor?: string | null } =
        await server.call("model/list", { cursor, includeHidden: false });
      for (const entry of page.data) {
        if (!entry.hidden && typeof entry.model === "string" && entry.model) models.add(entry.model);
      }
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return [...models];
  } finally {
    server.close();
  }
}
