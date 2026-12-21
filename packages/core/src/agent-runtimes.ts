import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.ts";
import { eventHub } from "./events.ts";
import { t } from "./i18n.ts";
import { isWindows, tarExecutable } from "./platform.ts";

/**
 * Agent programs (e.g. Claude Code) that Harnold drives. Never shipped with the desktop app:
 * Harnold uses what is already on the machine and downloads one only when the user asks for it.
 * Order: explicit path (env) → copy from the SDK install (dev/server) → downloaded by Harnold → installed on the system.
 */
export type AgentRuntimeId = "claude-code" | "codex";
export type AgentRuntimeSource = "configured" | "bundled" | "downloaded" | "installed";
export type AgentRuntimeStatus = {
  id: AgentRuntimeId;
  name: string;
  found: boolean;
  source?: AgentRuntimeSource;
  executablePath?: string;
  version?: string;
  /** Version this Harnold release is built against; older ones may lack features. */
  recommendedVersion: string;
  outdated: boolean;
  /** Found on the system but too old to work. */
  tooOldPath?: string;
  installHint: string;
  installUrl: string;
  /** Command that updates an installed copy. */
  updateHint: string;
  /** Harnold can fetch this program itself (otherwise: install it yourself). */
  downloadable: boolean;
  /** Newest published version (npm), when Harnold can update the program itself. */
  latestVersion?: string;
  /** A newer version than the one in use is published and Harnold can install it with one click. */
  updateAvailable: boolean;
  download: { running: boolean; receivedBytes: number; totalBytes: number; error?: string; targetVersion?: string };
};

/** One npm package holding the program: what to unpack and where the executable sits in it. */
type RuntimePackage = { packageName: string; version: string; extractPath: string; executableInArchive: string };

type RuntimeDefinition = {
  name: string;
  executableName: string;
  /** Env var with an explicit path. */
  pathVariable: string;
  minimumVersion: string;
  recommendedVersion: () => string;
  bundledExecutable: () => string | null;
  /** npm package that holds the exact matching binary for this platform; null = not downloadable by Harnold. */
  downloadPackage: (() => RuntimePackage) | null;
  /** Newest published package for this platform (one-click update); null = not updatable by Harnold. */
  latestPackage: (() => Promise<RuntimePackage & { programVersion: string }>) | null;
  installHint: string;
  installUrl: string;
  updateHint: string;
};

const claudeSdkDirectory = () => path.dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
const claudeSdkPackage = (): { version: string; claudeCodeVersion: string } =>
  JSON.parse(fs.readFileSync(path.join(claudeSdkDirectory(), "package.json"), "utf8"));
const codexSdkVersion = (): string => JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.resolve("@openai/codex-sdk"))), "../package.json"), "utf8")).version;
const executableSuffix = isWindows ? ".exe" : "";

function claudePlatformPackage(): string {
  const isMusl = process.platform === "linux" && !(process.report?.getReport() as { header?: { glibcVersionRuntime?: string } })?.header?.glibcVersionRuntime;
  return `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${isMusl ? "-musl" : ""}`;
}

const npmMetadata = async <Metadata>(packageName: string, versionOrTag: string): Promise<Metadata> => {
  const metadataResponse = await fetch(`https://registry.npmjs.org/${packageName.replace("/", "%2f")}/${versionOrTag}`, { signal: AbortSignal.timeout(15_000) });
  if (!metadataResponse.ok) throw new Error(t("Paketinfo nicht abrufbar ({0})", metadataResponse.status));
  return (await metadataResponse.json()) as Metadata;
};

/** Codex ships one npm build per platform (dist-tag "linux-x64" etc.) with its binary under vendor/<target triple>/. */
function codexTargetTriple(): string | null {
  const triples: Record<string, string> = {
    "linux-x64": "x86_64-unknown-linux-musl",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin",
    "win32-x64": "x86_64-pc-windows-msvc",
    "win32-arm64": "aarch64-pc-windows-msvc",
  };
  return triples[`${process.platform}-${process.arch}`] ?? null;
}

/** Codex installed with Harnold's own dependencies (@openai/codex-sdk → @openai/codex → platform build). */
function bundledCodexExecutable(): string | null {
  const targetTriple = codexTargetTriple();
  if (!targetTriple) return null;
  try {
    const sdkRequire = createRequire(fileURLToPath(import.meta.resolve("@openai/codex-sdk")));
    const codexRequire = createRequire(sdkRequire.resolve("@openai/codex/package.json"));
    const platformPackageDirectory = path.dirname(codexRequire.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`));
    const executablePath = path.join(platformPackageDirectory, "vendor", targetTriple, "bin", `codex${executableSuffix}`);
    return fs.existsSync(executablePath) ? executablePath : null;
  } catch {
    return null;
  }
}

const runtimeDefinitions: Record<AgentRuntimeId, RuntimeDefinition> = {
  "claude-code": {
    name: "Claude Code",
    executableName: "claude",
    pathVariable: "HARNOLD_CLAUDE_PATH",
    // Older versions reject options the SDK passes at startup.
    minimumVersion: "2.1.261",
    recommendedVersion: () => claudeSdkPackage().claudeCodeVersion,
    bundledExecutable: () => {
      try {
        const sdkRequire = createRequire(path.join(claudeSdkDirectory(), "package.json"));
        const packageDirectory = path.dirname(sdkRequire.resolve(`${claudePlatformPackage()}/package.json`));
        const executablePath = path.join(packageDirectory, `claude${executableSuffix}`);
        return fs.existsSync(executablePath) ? executablePath : null;
      } catch {
        return null;
      }
    },
    downloadPackage: () => ({ packageName: claudePlatformPackage(), version: claudeSdkPackage().version, extractPath: `package/claude${executableSuffix}`, executableInArchive: `package/claude${executableSuffix}` }),
    // The SDK's platform package carries the matching Claude Code build; the SDK package names its version.
    latestPackage: async () => {
      const latestSdk = await npmMetadata<{ version: string; claudeCodeVersion: string }>("@anthropic-ai/claude-agent-sdk", "latest");
      return { packageName: claudePlatformPackage(), version: latestSdk.version, programVersion: latestSdk.claudeCodeVersion, extractPath: `package/claude${executableSuffix}`, executableInArchive: `package/claude${executableSuffix}` };
    },
    installHint: isWindows ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash",
    installUrl: "https://docs.claude.com/en/docs/claude-code/setup",
    updateHint: "claude update",
  },
  codex: {
    name: "Codex",
    executableName: "codex",
    pathVariable: "HARNOLD_CODEX_PATH",
    minimumVersion: "0.100.0",
    recommendedVersion: () => codexSdkVersion(),
    bundledExecutable: bundledCodexExecutable,
    downloadPackage: null,
    latestPackage: async () => {
      const targetTriple = codexTargetTriple();
      if (!targetTriple) throw new Error(t("Codex gibt es für diese Plattform nicht als Download"));
      const platformBuild = await npmMetadata<{ version: string }>("@openai/codex", `${process.platform}-${process.arch}`);
      return {
        packageName: "@openai/codex",
        version: platformBuild.version,
        programVersion: platformBuild.version.replace(/-(linux|darwin|win32)-.*$/, ""),
        // The binary needs its neighbours (rg, sandbox helpers) – unpack the whole vendor folder.
        extractPath: "package/vendor",
        executableInArchive: `package/vendor/${targetTriple}/bin/codex${executableSuffix}`,
      };
    },
    installHint: "npm install -g @openai/codex",
    installUrl: "https://developers.openai.com/codex/cli",
    updateHint: "npm install -g @openai/codex@latest",
  },
};

// ---------------------------------------------------------------- Detection

const parseVersion = (text: string) => text.match(/\d+\.\d+\.\d+/)?.[0];
function compareVersions(leftVersion: string, rightVersion: string): number {
  const leftParts = leftVersion.split(".").map(Number);
  const rightParts = rightVersion.split(".").map(Number);
  for (let partIndex = 0; partIndex < 3; partIndex++) {
    const difference = (leftParts[partIndex] ?? 0) - (rightParts[partIndex] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

const readVersion = (executablePath: string) =>
  new Promise<string | undefined>((resolve) => {
    execFile(executablePath, ["--version"], { timeout: 10_000 }, (runError, standardOutput) => resolve(runError ? undefined : parseVersion(standardOutput)));
  });

const downloadsDirectory = (runtimeId: AgentRuntimeId) => path.join(config.dataDirectory, "runtimes", runtimeId);

/** Each download lives in runtimes/<id>/<version>/; runtime.json names the executable inside (older downloads: next to it). */
const runtimeManifestName = "runtime.json";

function downloadedExecutables(runtimeId: AgentRuntimeId): string[] {
  const definition = runtimeDefinitions[runtimeId];
  const runtimeDirectory = downloadsDirectory(runtimeId);
  if (!fs.existsSync(runtimeDirectory)) return [];
  return fs.readdirSync(runtimeDirectory).flatMap((entryName) => {
    if (entryName.startsWith(".")) return [];
    const versionDirectory = path.join(runtimeDirectory, entryName);
    let executablePath = path.join(versionDirectory, `${definition.executableName}${executableSuffix}`);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(versionDirectory, runtimeManifestName), "utf8")) as { executable: string };
      executablePath = path.join(versionDirectory, manifest.executable);
    } catch {
      /* older download without manifest */
    }
    return fs.existsSync(executablePath) ? [executablePath] : [];
  });
}

/** Windows: npm installs Codex as codex.cmd (not startable without a shell); the real codex.exe sits in the package. */
function windowsNpmCodexCandidates(): string[] {
  if (!isWindows || !process.env.APPDATA) return [];
  const packageDirectory = path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex");
  const targetTriple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const platformPackageDirectory = path.join(packageDirectory, "node_modules", "@openai", process.arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64");
  return [packageDirectory, platformPackageDirectory].flatMap((directory) => [
    path.join(directory, "vendor", targetTriple, "bin", "codex.exe"),
    path.join(directory, "vendor", targetTriple, "codex", "codex.exe"),
  ]);
}

/** Executables with this name on PATH plus the usual install folders (GUI apps often get a short PATH). */
function systemCandidates(executableName: string): string[] {
  const homeDirectory = os.homedir();
  const searchDirectories = [
    ...(process.env.PATH ?? "").split(path.delimiter),
    path.join(homeDirectory, ".local/bin"),
    path.join(homeDirectory, ".claude/local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter(Boolean);
  const candidatePaths = searchDirectories.map((directory) => path.join(directory, `${executableName}${executableSuffix}`));
  if (executableName === "codex") candidatePaths.push(...windowsNpmCodexCandidates());
  return [...new Set(candidatePaths)].filter((candidatePath) => {
    try {
      fs.accessSync(candidatePath, fs.constants.X_OK);
      return fs.statSync(candidatePath).isFile();
    } catch {
      return false;
    }
  });
}

type DetectedRuntime = Pick<AgentRuntimeStatus, "found" | "source" | "executablePath" | "version" | "tooOldPath">;

async function detect(runtimeId: AgentRuntimeId): Promise<DetectedRuntime> {
  const definition = runtimeDefinitions[runtimeId];
  const configuredPath = process.env[definition.pathVariable];
  if (configuredPath) return { found: fs.existsSync(configuredPath), source: "configured", executablePath: configuredPath, version: await readVersion(configuredPath) };

  // Harnold's own copies: the newest wins, so a one-click update beats the copy that came with the installation.
  const ownCandidates: { source: AgentRuntimeSource; executablePath: string }[] = [
    ...downloadedExecutables(runtimeId).map((executablePath) => ({ source: "downloaded" as const, executablePath })),
    ...[definition.bundledExecutable()].flatMap((executablePath) => (executablePath ? [{ source: "bundled" as const, executablePath }] : [])),
  ];
  let newestOwn: DetectedRuntime | null = null;
  for (const candidate of ownCandidates) {
    const version = await readVersion(candidate.executablePath);
    if (!version || compareVersions(version, definition.minimumVersion) < 0) continue;
    if (!newestOwn?.version || compareVersions(version, newestOwn.version) > 0) newestOwn = { found: true, source: candidate.source, executablePath: candidate.executablePath, version };
  }
  if (newestOwn) return newestOwn;

  let tooOldPath: string | undefined;
  for (const candidatePath of systemCandidates(definition.executableName)) {
    const version = await readVersion(candidatePath);
    if (!version) continue;
    if (compareVersions(version, definition.minimumVersion) >= 0) return { found: true, source: "installed", executablePath: candidatePath, version };
    tooOldPath ??= candidatePath;
  }
  return { found: false, tooOldPath };
}

// ---------------------------------------------------------------- Download (only on explicit user request)

type DownloadState = AgentRuntimeStatus["download"];
const downloadStates = new Map<AgentRuntimeId, DownloadState>();
const detectedRuntimes = new Map<AgentRuntimeId, Promise<DetectedRuntime>>();

function announceChange(): void {
  eventHub.publish({ type: "claude_auth_changed" });
}

async function downloadRuntime(runtimeId: AgentRuntimeId, runtimePackage: RuntimePackage, downloadState: DownloadState): Promise<void> {
  const definition = runtimeDefinitions[runtimeId];
  const { packageName, version, extractPath, executableInArchive } = runtimePackage;
  const { dist } = await npmMetadata<{ dist: { tarball: string; integrity: string } }>(packageName, version);
  const [hashAlgorithm, expectedHash] = dist.integrity.split("-", 2) as [string, string];

  const archiveResponse = await fetch(dist.tarball);
  if (!archiveResponse.ok || !archiveResponse.body) throw new Error(t("Download fehlgeschlagen ({0})", archiveResponse.status));
  downloadState.totalBytes = Number(archiveResponse.headers.get("content-length") ?? 0);

  const runtimeDirectory = downloadsDirectory(runtimeId);
  fs.mkdirSync(runtimeDirectory, { recursive: true });
  const workDirectory = fs.mkdtempSync(path.join(runtimeDirectory, ".download-"));
  try {
    const archivePath = path.join(workDirectory, "package.tgz");
    const archiveFile = fs.openSync(archivePath, "w");
    const archiveHash = createHash(hashAlgorithm);
    let lastAnnouncedAt = 0;
    try {
      for await (const chunk of archiveResponse.body as AsyncIterable<Uint8Array>) {
        fs.writeSync(archiveFile, chunk);
        archiveHash.update(chunk);
        downloadState.receivedBytes += chunk.byteLength;
        if (Date.now() - lastAnnouncedAt > 500) {
          lastAnnouncedAt = Date.now();
          announceChange();
        }
      }
    } finally {
      fs.closeSync(archiveFile);
    }
    if (archiveHash.digest("base64") !== expectedHash) throw new Error(t("Prüfsumme stimmt nicht – Download verworfen"));

    await new Promise<void>((resolve, reject) =>
      execFile(tarExecutable(), ["-xzf", archivePath, "-C", workDirectory, extractPath], (extractError) => (extractError ? reject(extractError) : resolve())),
    );
    const extractedExecutable = path.join(workDirectory, executableInArchive);
    if (!fs.existsSync(extractedExecutable)) throw new Error(t("{0} fehlt im Paket", definition.name));
    fs.chmodSync(extractedExecutable, 0o755);
    // Only keep what works: a broken build never replaces the running one.
    if (!(await readVersion(extractedExecutable))) throw new Error(t("{0} startet nicht – Download verworfen", definition.name));

    const versionDirectory = path.join(runtimeDirectory, version);
    fs.rmSync(versionDirectory, { recursive: true, force: true });
    fs.mkdirSync(versionDirectory, { recursive: true });
    const extractedName = path.basename(extractPath);
    fs.renameSync(path.join(workDirectory, extractPath), path.join(versionDirectory, extractedName));
    const executableInVersion = path.join(extractedName, path.relative(path.join(workDirectory, extractPath), extractedExecutable));
    fs.writeFileSync(path.join(versionDirectory, runtimeManifestName), JSON.stringify({ executable: executableInVersion || extractedName }));
    // Older downloads are no longer used (running processes keep their open file; on Windows it may still be locked).
    for (const entryName of fs.readdirSync(runtimeDirectory)) {
      if (entryName !== version && !entryName.startsWith(".")) {
        try {
          fs.rmSync(path.join(runtimeDirectory, entryName), { recursive: true, force: true });
        } catch {
          /* removed on the next update */
        }
      }
    }
  } finally {
    fs.rmSync(workDirectory, { recursive: true, force: true });
  }
}

/** Newest published version per program, asked at most once an hour. */
const latestCache = new Map<AgentRuntimeId, { checkedAt: number; latest: Promise<(RuntimePackage & { programVersion: string }) | null> }>();
const latestCacheMs = 60 * 60 * 1000;

function latestPackageOf(runtimeId: AgentRuntimeId, forceRefresh = false): Promise<(RuntimePackage & { programVersion: string }) | null> {
  const definition = runtimeDefinitions[runtimeId];
  if (!definition.latestPackage) return Promise.resolve(null);
  const cached = latestCache.get(runtimeId);
  if (!forceRefresh && cached && Date.now() - cached.checkedAt < latestCacheMs) return cached.latest;
  const latest = definition.latestPackage().catch(() => null);
  latestCache.set(runtimeId, { checkedAt: Date.now(), latest });
  return latest;
}

const installedListeners = new Set<(runtimeId: AgentRuntimeId) => void>();

function startDownload(runtimeId: AgentRuntimeId, resolvePackage: () => Promise<RuntimePackage>): void {
  if (downloadStates.get(runtimeId)?.running) return;
  const downloadState: DownloadState = { running: true, receivedBytes: 0, totalBytes: 0 };
  downloadStates.set(runtimeId, downloadState);
  announceChange();
  resolvePackage()
    .then((runtimePackage) => {
      downloadState.targetVersion = runtimePackage.version;
      return downloadRuntime(runtimeId, runtimePackage, downloadState);
    })
    .then(() => {
      detectedRuntimes.delete(runtimeId);
      installedListeners.forEach((listener) => listener(runtimeId));
    })
    .catch((downloadError: unknown) => {
      downloadState.error = downloadError instanceof Error ? downloadError.message : String(downloadError);
    })
    .finally(() => {
      downloadState.running = false;
      detectedRuntimes.delete(runtimeId);
      announceChange();
    });
}

export const agentRuntimes = {
  async status(runtimeId: AgentRuntimeId, forceRefresh = false): Promise<AgentRuntimeStatus> {
    const definition = runtimeDefinitions[runtimeId];
    if (forceRefresh || !detectedRuntimes.has(runtimeId)) detectedRuntimes.set(runtimeId, detect(runtimeId));
    const detected = await detectedRuntimes.get(runtimeId)!;
    const recommendedVersion = definition.recommendedVersion();
    // Never let a slow registry hold up the status: use what is known within a moment.
    const latest = await Promise.race([latestPackageOf(runtimeId, forceRefresh), new Promise<null>((resolve) => setTimeout(() => resolve(null), forceRefresh ? 8_000 : 1_500))]);
    const latestVersion = latest?.programVersion;
    // Only copies Harnold manages can be replaced; a fixed path (env) stays as configured.
    const updateAvailable = Boolean(detected.source !== "configured" && latestVersion && (!detected.version || compareVersions(latestVersion, detected.version) > 0));
    return {
      id: runtimeId,
      name: definition.name,
      ...detected,
      recommendedVersion,
      outdated: Boolean(detected.version && compareVersions(detected.version, recommendedVersion) < 0),
      installHint: definition.installHint,
      installUrl: definition.installUrl,
      updateHint: definition.updateHint,
      downloadable: Boolean(definition.downloadPackage || definition.latestPackage),
      latestVersion,
      updateAvailable,
      download: downloadStates.get(runtimeId) ?? { running: false, receivedBytes: 0, totalBytes: 0 },
    };
  },

  /** Path to start, or null when nothing usable is on this machine. */
  async executable(runtimeId: AgentRuntimeId): Promise<string | null> {
    const runtimeStatus = await agentRuntimes.status(runtimeId);
    return runtimeStatus.found ? (runtimeStatus.executablePath ?? null) : null;
  },

  /** Starts the download of the version this Harnold is built against; progress comes via status. */
  download(runtimeId: AgentRuntimeId): void {
    const definition = runtimeDefinitions[runtimeId];
    startDownload(runtimeId, async () => {
      if (definition.downloadPackage) return definition.downloadPackage();
      // No pinned build (Codex): the newest one.
      const latest = await latestPackageOf(runtimeId, true);
      if (!latest) throw new Error(t("{0} kann nicht von Harnold geladen werden", definition.name));
      return latest;
    });
  },

  /** Called after a new copy was installed (e.g. to ask the new Claude Code for its models). */
  onInstalled(listener: (runtimeId: AgentRuntimeId) => void): void {
    installedListeners.add(listener);
  },

  /** One-click update: fetches the newest published version; new conversations use it, running ones finish on the old. */
  update(runtimeId: AgentRuntimeId): void {
    const definition = runtimeDefinitions[runtimeId];
    startDownload(runtimeId, async () => {
      const latest = await latestPackageOf(runtimeId, true);
      if (!latest) throw new Error(t("{0} kann nicht von Harnold aktualisiert werden", definition.name));
      return latest;
    });
  },
};
