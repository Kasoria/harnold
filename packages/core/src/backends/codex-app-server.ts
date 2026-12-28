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

export async function startAppServer(executablePath: string, options: { config: AppServerParams; env: NodeJS.ProcessEnv; cwd: string }, handlers: AppServerHandlers): Promise<AppServer> {
  const child = spawn(executablePath, ["app-server", ...configOverrides(options.config)], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] });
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

  const appServer: AppServer = {
    call: <Result>(method: string, params: AppServerParams) =>
      new Promise<Result>((resolve, reject) => {
        if (closed) return reject(new Error(errorOutput.trim() || "codex app-server beendet"));
        const id = ++nextId;
        pending.set(id, { resolve: resolve as (result: unknown) => void, reject });
        send({ id, method, params });
      }),
    close() {
      closed = true;
      pending.clear();
      child.kill();
    },
  };
  await appServer.call("initialize", { clientInfo: { name: "harnold", title: "Harnold", version: "1.0.0" }, capabilities: { experimentalApi: true, requestAttestation: false } });
  send({ method: "initialized" });
  return appServer;
}
