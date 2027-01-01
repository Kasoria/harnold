import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startAppServer } from "../src/backends/codex-app-server.ts";

function fixture(context: TestContext, blockedMethod: string, timeoutMs = 5000) {
  const cwd = mkdtempSync(join(tmpdir(), "harnold-codex-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  // Node treats the app-server argument as the script name.
  writeFileSync(join(cwd, "app-server"), `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line);
      if (id !== undefined && method !== process.env.BLOCKED_METHOD) console.log(JSON.stringify({ id, result: true }));
    });
  `);
  const controller = new AbortController();
  const server = startAppServer(process.execPath, {
    cwd, config: {}, env: { BLOCKED_METHOD: blockedMethod },
    startup: { signal: controller.signal, timeoutMs, timeoutMessage: "Startup timeout" },
  }, { onExit() {}, onNotification() {}, async onRequest() {} });
  context.after(async () => (await server.catch(() => null))?.close());
  return { controller, server };
}

test("stop during initialization rejects the handshake", async (context) => {
  const { controller, server } = fixture(context, "initialize");
  controller.abort();
  await assert.rejects(server, /AbortError/);
});

test("stop while opening a thread rejects the pending call", async (context) => {
  const { controller, server } = fixture(context, "thread/start");
  const pending = (await server).call("thread/start", {});
  controller.abort();
  await assert.rejects(pending, /AbortError/);
});

test("a missing startup response times out", async (context) => {
  const { server } = fixture(context, "initialize", 100);
  await assert.rejects(server, /Startup timeout/);
});

test("startup cancellation is detached once a turn is running", async (context) => {
  const { controller, server } = fixture(context, "");
  const client = await server;
  await client.call("turn/start", {});
  client.finishStartup();
  controller.abort();
  assert.equal(await client.call("turn/interrupt", {}), true);
});
