import { build } from "esbuild";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Compact the disposable pnpm deploy tree before NSIS enumerates its resources. */
export async function bundleWindowsCore(coreDirectory: string) {
  const sources = path.join(coreDirectory, "src");
  const modules = path.join(coreDirectory, "node_modules");
  const result = await build({
    absWorkingDir: coreDirectory,
    entryPoints: ["src/index.ts"],
    outfile: "src/index.mjs",
    write: false,
    bundle: true,
    platform: "node",
    target: "node26",
    format: "esm",
    external: ["node-pty"],
    // CommonJS dependencies still need require() for Node builtins.
    banner: { js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);' },
  });

  // Preserve third-party notices together instead of shipping hundreds of small files.
  const notices = fs.globSync("**/*", { cwd: modules })
    .filter(file => /^(license|licence|notice|copying)([.-].*)?$/i.test(path.basename(file)) && fs.statSync(path.join(modules, file)).isFile())
    .sort()
    .map(file => file + "\n" + fs.readFileSync(path.join(modules, file), "utf8"));
  fs.writeFileSync(path.join(coreDirectory, "THIRD-PARTY-NOTICES.txt"), notices.join("\n\n"));

  fs.rmSync(sources, { recursive: true });
  fs.mkdirSync(sources);
  fs.writeFileSync(path.join(sources, "index.mjs"), result.outputFiles[0].contents);

  // agent-runtimes resolves the SDK entry points to locate package.json at runtime.
  // node-pty loads native binaries and starts worker scripts relative to its lib folder.
  const runtime = path.join(coreDirectory, "runtime");
  for (const name of ["@openai/codex-sdk", "@anthropic-ai/claude-agent-sdk", "node-pty/lib", "node-pty/prebuilds", "node-pty/package.json"]) {
    const destination = path.join(runtime, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(path.join(modules, name), destination);
  }
  fs.rmSync(modules, { recursive: true, force: true });
  fs.renameSync(runtime, modules);
  for (const file of fs.globSync("**/*", { cwd: modules })) {
    if (/\.(map|d\.ts|test\.js)$/.test(file)) fs.unlinkSync(path.join(modules, file));
  }
}

/** Outside the workspace, missing modules cannot silently resolve from the checkout. */
export async function verifyWindowsCore(coreDirectory: string, nodeBinary: string) {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "harnold-core-"));
  try {
    const isolatedCore = path.join(temporaryDirectory, "core");
    fs.cpSync(coreDirectory, isolatedCore, { recursive: true });
    const check = `
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      require("node-pty");
      require.resolve("@anthropic-ai/claude-agent-sdk");
      import.meta.resolve("@openai/codex-sdk");
      await import("./src/index.mjs");

    `;
    const child = spawn(nodeBinary, ["--input-type=module", "-e", check], {
      cwd: isolatedCore,
      env: {
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, USERPROFILE: temporaryDirectory,
        HOME: temporaryDirectory, HARNOLD_DATA_DIR: path.join(temporaryDirectory, "data"), HARNOLD_PORT: "0", NODE_ENV: "production",
      },
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 20000,
    });
    const closed = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    try {
      let output = "";
      for await (const chunk of child.stdout) {
        output += chunk;
        const address = output.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)?.[0];
        if (!address) continue;
        const response = await fetch(address + "/api/auth/check", { signal: AbortSignal.timeout(5000) });
        if (response.ok && (await response.json()).ok) return;
        break;
      }
      throw new Error("Windows-Core startet nicht.");
    } finally {
      child.kill();
      await closed;
    }
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
