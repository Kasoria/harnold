import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.ts";
import { t } from "./i18n.ts";
import { settingsStore } from "./settings.ts";
import { userStore } from "./auth/store.ts";
import { accessForUser, instanceOwnerId } from "./auth/access.ts";
import { designSystemsDirectory } from "./design-system.ts";
import { designSystemStore } from "./design-system.ts";
import { memoryConfig, environmentMemoryDirectory } from "./memory.ts";
import { environmentStore } from "./environments.ts";
import { transcriptFolderName } from "./agent-homes.ts";

/**
 * Phase 3 of multi-user: on a server with accounts, everything an agent, terminal or git command does for a
 * member runs in a Landlock sandbox (Linux kernel feature, no root or container needed). The process and all its
 * children see only the member's project folders and shared context folders (read/write), the system's programs
 * (read-only) and a private home – not Harnold's data, other projects or other people's chats. It can neither
 * signal nor trace Harnold, and the Docker daemon is out of reach. Owner and admins run unrestricted.
 */

export type SandboxPolicy = { userId: string; readWrite: string[]; readOnly: string[]; deniedPorts: number[]; home: string; temporaryDirectory: string };

const helperPath = path.join(import.meta.dirname, "sandbox", "landlock-exec.py");
const sandboxRoot = path.join(config.dataDirectory, "sandbox");
const enabledKey = "sandbox.members";
const originalHome = os.homedir();

// ---------------------------------------------------------------- availability & setting

let probedAbi: number | null = null;
const pythonExecutable = () => ["/usr/bin/python3", "/usr/local/bin/python3"].find((candidate) => fs.existsSync(candidate)) ?? "python3";

/** Landlock ABI of this machine (0 = no sandbox possible). */
export function landlockAbi(): number {
  if (probedAbi !== null) return probedAbi;
  if (process.platform !== "linux") return (probedAbi = 0);
  const probe = spawnSync(pythonExecutable(), ["-I", helperPath, "--probe"], { encoding: "utf8", timeout: 10_000 });
  probedAbi = probe.status === 0 ? Number(probe.stdout.trim()) || 0 : 0;
  return probedAbi;
}

export const sandboxSettings = {
  enabled: (): boolean => settingsStore.read<boolean>(enabledKey, true),
  setEnabled: (enabled: boolean): void => settingsStore.write(enabledKey, enabled),
  status: () => ({ enabled: sandboxSettings.enabled(), available: landlockAbi() > 0, abi: landlockAbi(), active: userStore.count() > 0 && sandboxSettings.enabled() }),
};

/**
 * The member a process runs for, when it has to be sandboxed; null = unrestricted (no accounts, owner, admin,
 * or the sandbox switched off). Throws when a member's process must be sandboxed but this machine cannot.
 */
export function sandboxedUserFor(userId: string | null | undefined): string | null {
  if (userStore.count() === 0 || !sandboxSettings.enabled()) return null;
  const effectiveUserId = userId ?? instanceOwnerId();
  if (!effectiveUserId) return null;
  const user = userStore.get(effectiveUserId);
  if (user && !user.disabled && user.role !== "member") return null;
  if (landlockAbi() < 1) throw new Error(t("Mitglieder arbeiten in einer Sandbox, die dieser Server nicht bietet (Linux mit Landlock nötig). Ein Admin kann sie unter Team → Sandbox ausschalten."));
  return effectiveUserId;
}

// ---------------------------------------------------------------- the person a request acts for

const requestUser = new AsyncLocalStorage<{ userId: string | null }>();

/** Wraps a request so git and terminals know whom they run for. */
export const runForRequestUser = <Result>(userId: string | null, work: () => Result): Result => requestUser.run({ userId }, work);
/** Member of the current request whose processes are sandboxed (null = none / unrestricted). */
export const sandboxedRequestUser = (): string | null => {
  const scope = requestUser.getStore();
  return scope ? sandboxedUserFor(scope.userId) : null;
};

// ---------------------------------------------------------------- policy

const systemReadOnly = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/proc", "/sys", "/var/lib/dpkg", "/var/cache/fontconfig"];

/** Tools installed for the server's user (binaries only, never configs with tokens). */
function userToolFolders(): string[] {
  return [process.env.NPM_CONFIG_PREFIX, process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(originalHome, ".local", "bin"), path.join(originalHome, ".local", "lib"), path.join(originalHome, ".bun", "bin"), path.join(originalHome, ".cargo", "bin")].filter(
    (folder): folder is string => Boolean(folder),
  );
}

function dockerPorts(): number[] {
  const ports = new Set([2375, 2376]);
  const dockerHostPort = /:(\d+)\/?$/.exec(process.env.DOCKER_HOST ?? "")?.[1];
  if (dockerHostPort) ports.add(Number(dockerHostPort));
  return [...ports];
}

export function memberHome(userId: string): { home: string; temporaryDirectory: string } {
  const userRoot = path.join(sandboxRoot, "users", userId.replace(/[^a-zA-Z0-9_-]/g, "_"));
  const home = path.join(userRoot, "home");
  const temporaryDirectory = path.join(userRoot, "tmp");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(temporaryDirectory, { recursive: true, mode: 0o700 });
  return { home, temporaryDirectory };
}

/** Design systems this member may see (read-only; changes go through Harnold's tools). */
function visibleDesignSystemFolders(userId: string): string[] {
  const access = accessForUser(userId);
  return designSystemStore
    .list()
    .filter((designSystem) => access.can("design_system", designSystem.id, "view"))
    .map((designSystem) => path.join(designSystemsDirectory, designSystem.id));
}

/** Where a member's process may work: `writable` folders read/write, context read-only, the system read-only. */
export function policyFor(userId: string, options: { writable: string[]; readable?: string[]; projectId?: string; executables?: string[] }): SandboxPolicy {
  const { home, temporaryDirectory } = memberHome(userId);
  const contextReadable: string[] = [];
  if (options.projectId) {
    const environment = environmentStore.forProject(options.projectId);
    if (environment && accessForUser(userId).can("environment", environment.id, "use")) contextReadable.push(environmentMemoryDirectory(environment.id));
    contextReadable.push(memoryConfig.workspaceDirectory(), ...visibleDesignSystemFolders(userId));
  }
  const executableFolders = (options.executables ?? []).map((executable) => path.dirname(fs.realpathSync.native(executable)));
  const readWrite = [...new Set([...options.writable, home, temporaryDirectory, "/dev"].filter(Boolean))];
  return {
    userId,
    home,
    temporaryDirectory,
    readWrite,
    readOnly: [...new Set([...systemReadOnly, ...userToolFolders(), ...executableFolders, ...contextReadable, ...(options.readable ?? [])])].filter((folder) => !readWrite.includes(folder)),
    deniedPorts: dockerPorts(),
  };
}

// ---------------------------------------------------------------- environment

/** Harmless variables of Harnold's own process; everything else from it stays outside the sandbox. */
const passedThrough = /^(PATH|LANG|LANGUAGE|LC_[A-Z]+|TZ|TERM|COLORTERM|SHELL|USER|LOGNAME|HOSTNAME|NODE_VERSION|NODE_ENV|NPM_CONFIG_PREFIX|PLAYWRIGHT_BROWSERS_PATH|COREPACK_[A-Z_]+|HARNOLD_PREVIEW_[A-Z_]+|HARNOLD_DEPLOYMENT|ANTHROPIC_[A-Z_]+|CLAUDE_CODE_USE_[A-Z_]+|OPENAI_API_KEY|CODEX_API_KEY|AWS_REGION|GOOGLE_CLOUD_[A-Z_]+|CLOUD_ML_REGION)$/;

/**
 * Env for a sandboxed process: the environment's variables and credentials stay, Harnold's own secrets (access
 * token, updater token, Docker …) do not. HOME and TMPDIR point to the member's private folders.
 */
export function sandboxedEnvironment(env: NodeJS.ProcessEnv, policy: SandboxPolicy, projectId?: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const environmentKeys = new Set(projectId ? Object.keys(environmentStore.variablesForProject(projectId)) : []);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const fromHarnoldItself = process.env[key] === value && !environmentKeys.has(key);
    if (fromHarnoldItself && !passedThrough.test(key)) continue;
    result[key] = value;
  }
  for (const key of ["HARNOLD_TOKEN", "HARNOLD_UPDATER_TOKEN", "HARNOLD_UPDATER_URL", "DOCKER_HOST", "HARNOLD_DATA_DIR", "HARNOLD_PROJECTS_DIR"]) delete result[key];
  result.HOME = policy.home;
  result.TMPDIR = policy.temporaryDirectory;
  result.TMP = policy.temporaryDirectory;
  result.TEMP = policy.temporaryDirectory;
  result.HARNOLD_SANDBOX = "1";
  // Commits carry the member's name unless the environment sets a git identity.
  const user = policy.userId ? userStore.get(policy.userId) : null;
  if (user) {
    result.GIT_AUTHOR_NAME ??= user.name;
    result.GIT_AUTHOR_EMAIL ??= user.email;
    result.GIT_COMMITTER_NAME ??= user.name;
    result.GIT_COMMITTER_EMAIL ??= user.email;
  }
  return result;
}

// ---------------------------------------------------------------- Claude Code & Codex inside the sandbox

const sharedClaudeEntries = ["CLAUDE.md", "settings.json", "skills", "agents", "commands", "plugins"];
type ClaudeCredentials = { claudeAiOauth?: { accessToken?: string; expiresAt?: number } };

function readClaudeCredentials(configDirectory: string): ClaudeCredentials["claudeAiOauth"] | null {
  try {
    return (JSON.parse(fs.readFileSync(path.join(configDirectory, ".credentials.json"), "utf8")) as ClaudeCredentials).claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

/** A login about to expire is refreshed by the account's own Claude Code (one tiny request). */
async function freshClaudeAccessToken(executable: string, env: NodeJS.ProcessEnv, configDirectory: string): Promise<string | null> {
  const current = readClaudeCredentials(configDirectory);
  if (!current?.accessToken) return null;
  if ((current.expiresAt ?? Infinity) > Date.now() + 10 * 60_000) return current.accessToken;
  await new Promise<void>((resolve) =>
    execFile(executable, ["-p", "ok", "--max-turns", "1", "--model", "haiku"], { env, cwd: os.tmpdir(), timeout: 60_000 }, () => resolve()),
  );
  return readClaudeCredentials(configDirectory)?.accessToken ?? current.accessToken;
}

/**
 * Claude Code for a member: its own config folder (transcripts of others stay out of reach), the account's
 * login handed over as a short-lived access token (never the refresh token), the user's skills/settings read-only.
 */
export async function prepareClaudeSandbox(policy: SandboxPolicy, env: NodeJS.ProcessEnv, executable: string, projectId?: string): Promise<{ policy: SandboxPolicy; env: NodeJS.ProcessEnv }> {
  const accountConfigDirectory = env.CLAUDE_CONFIG_DIR ?? path.join(originalHome, ".claude");
  const userConfigDirectory = process.env.CLAUDE_CONFIG_DIR ?? path.join(originalHome, ".claude");
  const memberConfigDirectory = path.join(policy.home, ".claude");
  fs.mkdirSync(memberConfigDirectory, { recursive: true, mode: 0o700 });
  const readable: string[] = [];
  for (const entryName of sharedClaudeEntries) {
    const sourcePath = fs.existsSync(path.join(accountConfigDirectory, entryName)) ? path.join(accountConfigDirectory, entryName) : path.join(userConfigDirectory, entryName);
    const linkPath = path.join(memberConfigDirectory, entryName);
    if (!fs.existsSync(sourcePath)) continue;
    try {
      if (!fs.lstatSync(linkPath, { throwIfNoEntry: false })) fs.symlinkSync(sourcePath, linkPath);
      readable.push(fs.realpathSync(sourcePath));
    } catch {
      /* best effort */
    }
  }
  const sandboxEnv = sandboxedEnvironment(env, policy, projectId);
  sandboxEnv.CLAUDE_CONFIG_DIR = memberConfigDirectory;
  const usesKey = Boolean(sandboxEnv.ANTHROPIC_API_KEY || sandboxEnv.ANTHROPIC_AUTH_TOKEN || sandboxEnv.ANTHROPIC_BASE_URL || sandboxEnv.CLAUDE_CODE_USE_BEDROCK || sandboxEnv.CLAUDE_CODE_USE_VERTEX);
  if (!usesKey) {
    const accessToken = await freshClaudeAccessToken(executable, env, accountConfigDirectory);
    if (!accessToken) throw new Error(t("Claude-Konto nicht angemeldet – Einstellungen → Claude"));
    sandboxEnv.CLAUDE_CODE_OAUTH_TOKEN = accessToken;
  }
  return { policy: { ...policy, readOnly: [...new Set([...policy.readOnly, ...readable])] }, env: sandboxEnv };
}

/** Codex for a member: own CODEX_HOME with a copy of the account's login and settings. */
export function prepareCodexSandbox(policy: SandboxPolicy, env: NodeJS.ProcessEnv, projectId?: string): NodeJS.ProcessEnv {
  const accountHome = env.CODEX_HOME ?? path.join(originalHome, ".codex");
  const memberCodexHome = path.join(policy.home, ".codex");
  fs.mkdirSync(memberCodexHome, { recursive: true, mode: 0o700 });
  for (const fileName of ["auth.json", "config.toml", "AGENTS.md"]) {
    const sourcePath = path.join(accountHome, fileName);
    const targetPath = path.join(memberCodexHome, fileName);
    try {
      const sourceTime = fs.statSync(sourcePath).mtimeMs;
      const targetTime = fs.statSync(targetPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (sourceTime > targetTime) fs.copyFileSync(sourcePath, targetPath);
    } catch {
      /* not logged in this way */
    }
  }
  return { ...sandboxedEnvironment(env, policy, projectId), CODEX_HOME: memberCodexHome };
}

/**
 * Conversations continue across config folders: a Claude transcript last written elsewhere (an admin's turn in
 * a shared chat, or a chat from before the sandbox) is copied to the folder the next process reads from.
 */
export function carryClaudeTranscript(agentSessionId: string, workingDirectory: string, targetConfigDirectory: string): void {
  if (userStore.count() === 0) return;
  const relativePath = path.join("projects", transcriptFolderName(workingDirectory), `${agentSessionId}.jsonl`);
  const candidateDirectories = [process.env.CLAUDE_CONFIG_DIR ?? path.join(originalHome, ".claude")];
  for (const parent of [path.join(config.dataDirectory, "claude-accounts"), path.join(sandboxRoot, "users")]) {
    try {
      for (const entry of fs.readdirSync(parent)) candidateDirectories.push(parent.endsWith("users") ? path.join(parent, entry, "home", ".claude") : path.join(parent, entry));
    } catch {
      /* none yet */
    }
  }
  const targetPath = path.join(targetConfigDirectory, relativePath);
  let newest: { filePath: string; modifiedAt: number } | null = null;
  for (const directory of candidateDirectories) {
    const candidatePath = path.join(directory, relativePath);
    const modifiedAt = fs.statSync(candidatePath, { throwIfNoEntry: false })?.mtimeMs;
    if (modifiedAt && (!newest || modifiedAt > newest.modifiedAt)) newest = { filePath: candidatePath, modifiedAt };
  }
  if (!newest || path.resolve(newest.filePath) === path.resolve(targetPath)) return;
  const targetModifiedAt = fs.statSync(targetPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (targetModifiedAt >= newest.modifiedAt) return;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(newest.filePath, targetPath);
}

// ---------------------------------------------------------------- starting processes

function policyFile(policy: SandboxPolicy): string {
  const policyJson = JSON.stringify({ readWrite: policy.readWrite, readOnly: policy.readOnly, deniedPorts: policy.deniedPorts });
  const hash = createHash("sha256").update(policyJson).digest("hex").slice(0, 24);
  const folder = path.join(sandboxRoot, "policies");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const filePath = path.join(folder, `${hash}.json`);
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, policyJson, { mode: 0o600 });
  return filePath;
}

/** `command args` inside the sandbox (for spawn/execFile). */
export function sandboxedCommand(policy: SandboxPolicy, command: string, args: string[]): { command: string; args: string[] } {
  return { command: pythonExecutable(), args: ["-I", helperPath, policyFile(policy), command, ...args] };
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** An executable path that starts `executable` inside the sandbox (for SDKs that only take a path). */
export function sandboxedExecutable(policy: SandboxPolicy, executable: string): string {
  const policyPath = policyFile(policy);
  const script = `#!/bin/sh\nexec ${shellQuote(pythonExecutable())} -I ${shellQuote(helperPath)} ${shellQuote(policyPath)} ${shellQuote(executable)} "$@"\n`;
  const folder = path.join(sandboxRoot, "bin");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const scriptPath = path.join(folder, `${createHash("sha256").update(script).digest("hex").slice(0, 24)}`);
  if (!fs.existsSync(scriptPath)) fs.writeFileSync(scriptPath, script, { mode: 0o700 });
  return scriptPath;
}

/** A worktree's `.git` file points into the main repository's .git folder, which git writes to as well. */
function linkedGitDirectory(folder: string): string[] {
  try {
    const gitFile = fs.readFileSync(path.join(folder, ".git"), "utf8");
    const gitDirectory = /^gitdir:\s*(.+)$/m.exec(gitFile)?.[1]?.trim();
    return gitDirectory ? [path.resolve(folder, gitDirectory, "..", "..")] : [];
  } catch {
    return [];
  }
}

/**
 * Git commands Harnold runs itself. Repository config and hooks can execute code, and members can write them,
 * so with accounts every git command runs sandboxed to its project – for members without Harnold's env, for
 * admins (and background checks) with their git credentials readable but the rest of the server out of reach.
 */
export function gitCommand(projectPath: string, args: string[], env: NodeJS.ProcessEnv, extraWritable: string[] = [], projectId?: string): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const writable = [projectPath, ...extraWritable, ...linkedGitDirectory(projectPath)];
  const memberId = sandboxedRequestUser();
  if (memberId) {
    const policy = policyFor(memberId, { writable });
    return { ...sandboxedCommand(policy, "git", args), env: sandboxedEnvironment(env, policy, projectId) };
  }
  if (userStore.count() === 0 || !sandboxSettings.enabled() || landlockAbi() < 1) return { command: "git", args, env };
  const temporaryDirectory = path.join(sandboxRoot, "git-tmp");
  fs.mkdirSync(temporaryDirectory, { recursive: true, mode: 0o700 });
  const credentialPaths = [".gitconfig", ".git-credentials", ".ssh", ".config/git", ".config/gh"].map((entry) => path.join(originalHome, entry));
  const policy: SandboxPolicy = {
    userId: "",
    home: originalHome,
    temporaryDirectory,
    readWrite: [...writable, temporaryDirectory, path.join(originalHome, ".npm"), "/dev"],
    readOnly: [...systemReadOnly, ...userToolFolders(), ...credentialPaths],
    deniedPorts: dockerPorts(),
  };
  const { HARNOLD_TOKEN: _token, HARNOLD_UPDATER_TOKEN: _updaterToken, DOCKER_HOST: _dockerHost, ...gitEnv } = env;
  return { ...sandboxedCommand(policy, "git", args), env: { ...gitEnv, TMPDIR: temporaryDirectory } };
}

/** Note for the agent's system prompt. */
export const sandboxContext = (policy: SandboxPolicy): string =>
  `## Sandbox\nDu arbeitest in einer Sandbox. Schreiben kannst du nur in: ${policy.readWrite.filter((folder) => folder !== "/dev").join(", ")}. Temporäre Dateien gehören nach $TMPDIR (${policy.temporaryDirectory}), nicht nach /tmp. Andere Ordner des Servers sind nicht sichtbar, Docker ist nicht erreichbar.`;
