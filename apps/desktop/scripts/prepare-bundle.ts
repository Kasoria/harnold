// Prepares everything the desktop app bundles: Node runtime (sidecar), Core with prod deps, built UI.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { signingIdentity } from "./signing.ts";
import { bundleWindowsCore, verifyWindowsCore } from "./windows-core.ts";

const nodeVersion = "26.13.1";
const desktopDirectory = path.resolve(import.meta.dirname, "..");
const repositoryDirectory = path.resolve(desktopDirectory, "../..");
const cacheDirectory = path.join(desktopDirectory, ".cache");
const resourcesDirectory = path.join(desktopDirectory, "resources");
const binariesDirectory = path.join(desktopDirectory, "src-tauri/binaries");

const isWindows = process.platform === "win32";
if (process.platform !== "darwin" && !isWindows) throw new Error(`Desktop-Bundle nur für macOS und Windows (nicht ${process.platform})`);
const nodeArch = process.arch === "arm64" ? "arm64" : "x64";
const rustTriple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${isWindows ? "pc-windows-msvc" : "apple-darwin"}`;
/** Official Node archive and the binary inside it. */
const nodeDistribution = isWindows
  ? { archiveName: `node-v${nodeVersion}-win-${nodeArch}.zip`, binaryInArchive: `node-v${nodeVersion}-win-${nodeArch}/node.exe` }
  : { archiveName: `node-v${nodeVersion}-darwin-${nodeArch}.tar.gz`, binaryInArchive: `node-v${nodeVersion}-darwin-${nodeArch}/bin/node` };
/** node-pty prebuild folder of this machine. */
const ownPtyPlatform = `${process.platform}-${nodeArch}`;
/** Windows: its own bsdtar (also unpacks .zip); a GNU tar from Git on PATH would read "C:\…" as a remote host. */
const tarCommand = isWindows ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

function run(command: string, args: string[], workingDirectory = repositoryDirectory) {
  console.log(`> ${command} ${args.join(" ")}`);
  // Windows: pnpm is a .cmd file and starts only through the shell; arguments with spaces are quoted for it.
  const useShell = isWindows && command === "pnpm";
  const commandArguments = useShell ? args.map((argument) => (/\s/.test(argument) ? `"${argument}"` : argument)) : args;
  execFileSync(command, commandArguments, { cwd: workingDirectory, stdio: "inherit", shell: useShell });
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download fehlgeschlagen (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Official Node build (self-contained, unlike Homebrew's), verified against SHASUMS256. */
async function prepareNodeRuntime() {
  const { archiveName, binaryInArchive } = nodeDistribution;
  const extractedNodeBinary = path.join(cacheDirectory, binaryInArchive);
  if (!fs.existsSync(extractedNodeBinary)) {
    fs.mkdirSync(cacheDirectory, { recursive: true });
    const baseUrl = `https://nodejs.org/dist/v${nodeVersion}`;
    const checksums = (await download(`${baseUrl}/SHASUMS256.txt`)).toString("utf8");
    const expectedChecksum = checksums.split("\n").find((line) => line.endsWith(`  ${archiveName}`))?.split(" ")[0];
    if (!expectedChecksum) throw new Error(`Keine Prüfsumme für ${archiveName}`);
    const archive = await download(`${baseUrl}/${archiveName}`);
    const actualChecksum = createHash("sha256").update(archive).digest("hex");
    if (actualChecksum !== expectedChecksum) throw new Error(`Prüfsumme falsch für ${archiveName}`);
    const archivePath = path.join(cacheDirectory, archiveName);
    fs.writeFileSync(archivePath, archive);
    run(tarCommand, ["-xf", archivePath, "-C", cacheDirectory]);
    fs.rmSync(archivePath);
  }
  fs.mkdirSync(binariesDirectory, { recursive: true });
  const sidecarPath = path.join(binariesDirectory, `node-${rustTriple}${isWindows ? ".exe" : ""}`);
  fs.copyFileSync(extractedNodeBinary, sidecarPath);
  fs.chmodSync(sidecarPath, 0o755);
}

function prepareCore() {
  const coreTarget = path.join(resourcesDirectory, "core");
  fs.rmSync(coreTarget, { recursive: true, force: true });
  // Hoisted = real folders instead of pnpm symlinks, so the bundler copies them as-is.
  run("pnpm", ["--filter", "@harnold/core", "deploy", "--prod", "--legacy", "--config.node-linker=hoisted", coreTarget]);
  // CLI symlinks are not needed at runtime and would break the app signature.
  fs.rmSync(path.join(coreTarget, "node_modules/.bin"), { recursive: true, force: true });
  // Agent programs (Claude Code …) are not shipped: Harnold uses the installed one or downloads it on request.
  const anthropicDirectory = path.join(coreTarget, "node_modules/@anthropic-ai");
  for (const packageName of fs.readdirSync(anthropicDirectory)) {
    if (packageName.startsWith("claude-agent-sdk-")) fs.rmSync(path.join(anthropicDirectory, packageName), { recursive: true, force: true });
  }
  // Same for Codex: the SDK stays, its bundled program (@openai/codex and platform builds) does not.
  const openaiDirectory = path.join(coreTarget, "node_modules/@openai");
  if (fs.existsSync(openaiDirectory)) {
    for (const packageName of fs.readdirSync(openaiDirectory)) {
      if (packageName !== "codex-sdk") fs.rmSync(path.join(openaiDirectory, packageName), { recursive: true, force: true });
    }
  }
}

/**
 * node-pty (terminal) is the only native module: keep this machine's prebuild. macOS: make spawn-helper executable
 * (missing in the npm package) and sign both, since notarization rejects unsigned Mach-O files in the bundle.
 */
function prepareNativeModules(coreTarget: string) {
  const prebuildsDirectory = path.join(coreTarget, "node_modules/node-pty/prebuilds");
  if (!fs.existsSync(prebuildsDirectory)) return;
  for (const platformDirectory of fs.readdirSync(prebuildsDirectory)) {
    if (platformDirectory !== ownPtyPlatform) fs.rmSync(path.join(prebuildsDirectory, platformDirectory), { recursive: true, force: true });
  }
  if (isWindows) {
    // Debug symbols are only needed for crash analysis and make up most of the folder.
    for (const fileName of fs.readdirSync(path.join(prebuildsDirectory, ownPtyPlatform), { recursive: true }) as string[]) {
      if (fileName.endsWith(".pdb")) fs.rmSync(path.join(prebuildsDirectory, ownPtyPlatform, fileName), { force: true });
    }
    return;
  }
  const nativeFiles = [path.join(prebuildsDirectory, ownPtyPlatform, "pty.node"), path.join(prebuildsDirectory, ownPtyPlatform, "spawn-helper")].filter((filePath) => fs.existsSync(filePath));
  for (const nativeFile of nativeFiles) fs.chmodSync(nativeFile, 0o755);
  const identity = signingIdentity();
  if (!identity) return;
  for (const nativeFile of nativeFiles) run("codesign", ["--force", "--options", "runtime", "--timestamp", "--sign", identity, nativeFile]);
}

function prepareUi() {
  run("pnpm", ["--filter", "@harnold/ui", "build"]);
  const uiTarget = path.join(resourcesDirectory, "ui");
  fs.rmSync(uiTarget, { recursive: true, force: true });
  fs.cpSync(path.join(repositoryDirectory, "apps/ui/dist"), uiTarget, { recursive: true });
}

await prepareNodeRuntime();
prepareCore();
prepareNativeModules(path.join(resourcesDirectory, "core"));
if (isWindows) {
  const coreDirectory = path.join(resourcesDirectory, "core");
  await bundleWindowsCore(coreDirectory);
  await verifyWindowsCore(coreDirectory, path.join(binariesDirectory, `node-${rustTriple}.exe`));
}
prepareUi();
console.log("Desktop-Bundle vorbereitet.");
