// Small helpers for the few places where Windows needs something other than macOS/Linux.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const isWindows = process.platform === "win32";

/** "~" and "~/…" (also "~\…" on Windows) → home directory. */
export function expandHomePath(inputPath: string): string {
  return inputPath.replace(/^~(?=$|[\\/])/, os.homedir());
}

/**
 * Windows' own bsdtar (System32). Git for Windows puts a GNU tar on PATH that reads "C:\…" as a remote host,
 * so the system one is used explicitly. Handles .tgz like on macOS/Linux.
 */
export function tarExecutable(): string {
  if (!isWindows) return "tar";
  const systemTar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return fs.existsSync(systemTar) ? systemTar : "tar";
}

/** How a shell command line is started: sh on macOS/Linux, cmd.exe on Windows. */
export function shellInvocation(commandLine: string): { command: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (!isWindows) return { command: "/bin/sh", args: ["-c", commandLine], windowsVerbatimArguments: false };
  // /s keeps the quotes of the command line exactly as written.
  return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${commandLine}"`], windowsVerbatimArguments: true };
}

/** Ends a process with everything it started (process group on macOS/Linux, process tree on Windows). */
export function killProcessTree(processId: number): void {
  if (isWindows) {
    spawnSync("taskkill", ["/pid", String(processId), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  process.kill(-processId, "SIGKILL");
}

/**
 * Links a file or folder. Windows only allows symlinks with developer mode or admin rights: folders fall back
 * to a junction, files to a hard link and finally a copy (then changes don't flow back, which is acceptable).
 */
export function linkPath(sourcePath: string, linkTargetPath: string): void {
  try {
    fs.symlinkSync(sourcePath, linkTargetPath);
    return;
  } catch (symlinkError) {
    if (!isWindows) throw symlinkError;
  }
  if (fs.statSync(sourcePath).isDirectory()) {
    fs.symlinkSync(path.resolve(sourcePath), linkTargetPath, "junction");
    return;
  }
  try {
    fs.linkSync(sourcePath, linkTargetPath);
  } catch {
    fs.copyFileSync(sourcePath, linkTargetPath);
  }
}
