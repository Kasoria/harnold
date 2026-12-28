import fs from "node:fs";
import path from "node:path";
import { chatItemStore, database } from "./db.ts";
import { isInsideFolder, realPathOrSelf } from "./agent-folders.ts";

/**
 * The state of files before an agent changed them, per user message – the same for every agent program, so
 * "restore files" also works in a conversation that switched programs. Changes made by shell commands are not seen.
 */
const maxFileBytes = 10 * 1024 * 1024;

export type FileRewind = { canRewind: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number };

/** The real location of a file that may not exist yet. */
function resolvedLocation(filePath: string): string {
  const parts: string[] = [path.basename(filePath)];
  let folder = path.dirname(filePath);
  while (!fs.existsSync(folder) && path.dirname(folder) !== folder) {
    parts.unshift(path.basename(folder));
    folder = path.dirname(folder);
  }
  return path.join(realPathOrSelf(folder), ...parts);
}

/**
 * Remembers a file as it is now (call before it is changed). `confinedTo`: for members in the sandbox, only
 * files inside their folders are touched – Harnold reads and writes them outside the sandbox.
 */
export function recordFileCheckpoint(options: { sessionId: string; messageId: string; filePath: string; confinedTo?: string[] }): void {
  const target = realPathOrSelf(resolvedLocation(path.resolve(options.filePath)));
  if (options.confinedTo && !options.confinedTo.some((folder) => isInsideFolder(target, realPathOrSelf(folder)))) return;
  const stats = fs.statSync(target, { throwIfNoEntry: false });
  if (stats && (!stats.isFile() || stats.size > maxFileBytes)) return;
  database
    .prepare("INSERT OR IGNORE INTO file_checkpoints (session_id, message_id, path, content) VALUES (?, ?, ?, ?)")
    .run(options.sessionId, options.messageId, target, stats ? fs.readFileSync(target) : null);
}

/** Lines only one side has – good enough for "+x −y". */
function lineDifference(current: string, restored: string): { insertions: number; deletions: number } {
  const remaining = new Map<string, number>();
  for (const line of current.split("\n")) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let insertions = 0;
  for (const line of restored.split("\n")) {
    const count = remaining.get(line) ?? 0;
    if (count) remaining.set(line, count - 1);
    else insertions++;
  }
  return { insertions, deletions: [...remaining.values()].reduce((sum, count) => sum + count, 0) };
}

/** Restores every file to its state before `userMessageId`; null = Harnold has no checkpoints from there on. */
export function rewindFileCheckpoints(sessionId: string, userMessageId: string, dryRun: boolean): FileRewind | null {
  const chatItems = chatItemStore.list(sessionId);
  const startIndex = chatItems.findIndex((chatItem) => chatItem.id === userMessageId);
  if (startIndex < 0) return null;
  const messageIds = chatItems.slice(startIndex).filter((chatItem) => chatItem.kind === "user_text").map((chatItem) => chatItem.id);
  const rows = database
    .prepare(`SELECT path, content FROM file_checkpoints WHERE session_id = ? AND message_id IN (${messageIds.map(() => "?").join(",")}) ORDER BY rowid`)
    .all(sessionId, ...messageIds) as { path: string; content: Uint8Array | null }[];
  if (!rows.length) return null;
  const earliest = new Map<string, Uint8Array | null>();
  for (const row of rows) if (!earliest.has(row.path)) earliest.set(row.path, row.content);

  const filesChanged: string[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const [filePath, content] of earliest) {
    // A link put there in the meantime must not lead the restore somewhere else.
    if (resolvedLocation(filePath) !== filePath || fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    const current = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
    const restored = content ? Buffer.from(content) : null;
    if (current === null && restored === null) continue;
    if (current && restored && current.equals(restored)) continue;
    const difference = lineDifference(current?.toString("utf8") ?? "", restored?.toString("utf8") ?? "");
    insertions += restored ? difference.insertions : 0;
    deletions += current ? difference.deletions : 0;
    filesChanged.push(filePath);
    if (dryRun) continue;
    if (restored === null) fs.rmSync(filePath, { force: true });
    else {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, restored);
    }
  }
  return { canRewind: true, filesChanged, insertions, deletions };
}
