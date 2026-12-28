import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { config } from "./config.ts";
import { eventHub } from "./events.ts";

export const database = new DatabaseSync(config.databasePath);
database.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    agent_session_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_items (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chat_items_by_session ON chat_items(session_id, created_at);
  CREATE TABLE IF NOT EXISTS file_checkpoints (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    path TEXT NOT NULL,
    content BLOB,
    UNIQUE (session_id, message_id, path)
  );
`);

/** Adds columns to existing databases (CREATE TABLE IF NOT EXISTS does not). */
export function addColumnIfMissing(tableName: string, columnName: string, columnDefinition: string): void {
  const existingColumns = database.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => String(row.name));
  if (!existingColumns.includes(columnName)) database.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
}
addColumnIfMissing("projects", "icon", "TEXT");
addColumnIfMissing("projects", "kind", "TEXT NOT NULL DEFAULT 'project'");
addColumnIfMissing("projects", "sort_order", "INTEGER");
addColumnIfMissing("sessions", "fork_origin_session_id", "TEXT");
addColumnIfMissing("sessions", "fork_origin_item_id", "TEXT");
addColumnIfMissing("sessions", "fork_item_id", "TEXT");
addColumnIfMissing("sessions", "pending_fork", "TEXT");
addColumnIfMissing("sessions", "agent_id", "TEXT");
addColumnIfMissing("sessions", "task_id", "TEXT");
addColumnIfMissing("sessions", "mail_inbox_id", "TEXT");
addColumnIfMissing("sessions", "backend_id", "TEXT");
/** Threads of the programs used before in this conversation, and the program picked for the next message. */
addColumnIfMissing("sessions", "agent_threads", "TEXT");
addColumnIfMissing("sessions", "picked_backend_id", "TEXT");
addColumnIfMissing("sessions", "context_start_item_id", "TEXT");
addColumnIfMissing("sessions", "directories", "TEXT");
addColumnIfMissing("sessions", "model", "TEXT");
addColumnIfMissing("sessions", "worktree", "TEXT");
// Multi-user: who started the conversation (null = the instance owner / single-user Core) and who else may see it.
addColumnIfMissing("sessions", "created_by", "TEXT");
addColumnIfMissing("sessions", "sharing", "TEXT NOT NULL DEFAULT 'private'");
// Conversation history of Harnold's own agent (other agent programs keep theirs themselves).
database.exec(`
  CREATE TABLE IF NOT EXISTS agent_messages (
    session_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (session_id, sequence)
  );
`);

/** "quick" = the built-in home of chats without a project (Quick Chats). */
export type ProjectKind = "project" | "quick";
export type Project = { id: string; name: string; path: string; icon: string | null; kind: ProjectKind; createdAt: number };

/** How a forked session's agent picks up the conversation on its first turn. */
export type PendingFork =
  | { mode: "resume"; agentSessionId: string; resumeAt: string; /** Program the thread belongs to (missing = Claude Code). */ backendId?: string };

export type SessionSharing = "private" | "read" | "write";

export type AgentThread = { agentSessionId: string | null; seenItemId?: string };

export type Session = {
  id: string;
  projectId: string;
  title: string;
  agentSessionId: string | null;
  /** Agent program of the last turn (agentSessionId belongs to it). null = not started yet. */
  backendId: string | null;
  /** Program picked in the composer for the next message; null = stay / inherit. */
  pickedBackendId: string | null;
  /** Per program: its thread and the last chat item it has seen (see session-handover.ts). */
  agentThreads: Record<string, AgentThread>;
  /** After a deliberate fresh start: the history up to this item is not handed to any agent. */
  contextStartItemId: string | null;
  /** Set on a version created by editing a message: the session/message it is an alternative to. */
  forkOriginSessionId: string | null;
  forkOriginItemId: string | null;
  /** The edited user message in this version. */
  forkItemId: string | null;
  pendingFork: PendingFork | null;
  /** Team member this conversation is with (see agents.ts); null = the default Harnold agent. */
  agentId: string | null;
  /** Set on sessions a task created; they are listed with the task, not as normal sessions. */
  taskId: string | null;
  /** Set on sessions a mailbox (integration) created; hidden from the normal conversation list. */
  mailInboxId: string | null;
  /** Extra local folders the agent may work in for this chat (absolute paths), besides the project folder. */
  directories: string[];
  /** Model last picked in the composer for this conversation; null = inherited. */
  model: string | null;
  /** Own Git worktree of this chat (see worktrees.ts); null = works in the folders directly. */
  worktree: SessionWorktree | null;
  /** User who started it; null = the instance owner (sessions from before user accounts, access token, single-user Core). */
  createdBy: string | null;
  /** Who else sees it: only the creator, the project team reading, or the project team writing too. */
  sharing: SessionSharing;
  createdAt: number;
  updatedAt: number;
};

/** A chat's own checkout of a repository on its own branch, so parallel chats don't get in each other's way. */
export type SessionWorktree = {
  /** Top level of the repository the worktree belongs to. */
  repositoryPath: string;
  /** Folder of the worktree (under the data directory). */
  path: string;
  branch: string;
  /** Branch the worktree started from; "apply" merges back into it. */
  baseBranch: string | null;
};

/** A file attached to a chat message; stored in the project under attachments/. */
export type Attachment = { path: string; name: string; mimeType: string; size: number };

/** Normalized, UI-facing chat entries (independent of the model provider). */
export type ChatItemPayload =
  | { kind: "user_text"; text: string; attachments?: Attachment[] }
  | { kind: "assistant_text"; text: string }
  | { kind: "thinking"; text: string }
  /** Harnold's own markers in the timeline (context cleared/compacted, session moved). */
  | { kind: "notice"; text: string }
  | { kind: "tool_use"; toolUseId: string; toolName: string; input: unknown }
  | { kind: "tool_result"; toolUseId: string; content: string; isError: boolean; images?: { mediaType: string; data: string }[]; html?: string[] }
  | {
      kind: "turn_result";
      success: boolean;
      costUsd: number;
      durationMs: number;
      errorText?: string;
      /** Agent session + last transcript entry of this turn: where an edited later message forks off. */
      agentSessionId?: string;
      lastChainUuid?: string;
      /** Program that ran the turn. */
      backendId?: string;
      /** Tokens in the context window after this turn, and the window size (for the context indicator). */
      contextTokens?: number;
      contextWindow?: number;
    };

export type ChatItem = ChatItemPayload & { id: string; sessionId: string; createdAt: number };

type Row = Record<string, unknown>;

const mapProject = (row: Row): Project => ({
  id: String(row.id),
  name: String(row.name),
  path: String(row.path),
  icon: row.icon ? String(row.icon) : null,
  kind: row.kind === "quick" ? "quick" : "project",
  createdAt: Number(row.created_at),
});

const mapSession = (row: Row): Session => ({
  id: String(row.id),
  projectId: String(row.project_id),
  title: String(row.title),
  agentSessionId: row.agent_session_id ? String(row.agent_session_id) : null,
  backendId: row.backend_id ? String(row.backend_id) : null,
  pickedBackendId: row.picked_backend_id ? String(row.picked_backend_id) : null,
  agentThreads: row.agent_threads ? (JSON.parse(String(row.agent_threads)) as Session["agentThreads"]) : {},
    contextStartItemId: row.context_start_item_id ? String(row.context_start_item_id) : null,
  forkOriginSessionId: row.fork_origin_session_id ? String(row.fork_origin_session_id) : null,
  forkOriginItemId: row.fork_origin_item_id ? String(row.fork_origin_item_id) : null,
  forkItemId: row.fork_item_id ? String(row.fork_item_id) : null,
  pendingFork: row.pending_fork ? (JSON.parse(String(row.pending_fork)) as PendingFork) : null,
  agentId: row.agent_id ? String(row.agent_id) : null,
  taskId: row.task_id ? String(row.task_id) : null,
  mailInboxId: row.mail_inbox_id ? String(row.mail_inbox_id) : null,
  directories: row.directories ? (JSON.parse(String(row.directories)) as string[]) : [],
  model: row.model ? String(row.model) : null,
  worktree: row.worktree ? (JSON.parse(String(row.worktree)) as SessionWorktree) : null,
  createdBy: row.created_by ? String(row.created_by) : null,
  sharing: row.sharing === "read" || row.sharing === "write" ? row.sharing : "private",
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export const projectStore = {
  list(): Project[] {
    // Manually ordered projects by position; new ones (no position yet) first, newest on top.
    return database.prepare("SELECT * FROM projects ORDER BY sort_order IS NOT NULL, sort_order, created_at DESC").all().map(mapProject);
  },
  /** Sidebar order set by drag & drop: position = index in the list. */
  reorder(projectIds: string[]): void {
    const setPosition = database.prepare("UPDATE projects SET sort_order = ? WHERE id = ?");
    projectIds.forEach((projectId, position) => setPosition.run(position, projectId));
  },
  get(projectId: string): Project | undefined {
    const row = database.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    return row ? mapProject(row) : undefined;
  },
  create(name: string, projectPath: string, kind: ProjectKind = "project"): Project {
    const project: Project = { id: randomUUID(), name, path: projectPath, icon: null, kind, createdAt: Date.now() };
    database
      .prepare("INSERT INTO projects (id, name, path, kind, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(project.id, project.name, project.path, project.kind, project.createdAt);
    return project;
  },
  update(projectId: string, changes: { name?: string; icon?: string | null }): void {
    const current = projectStore.get(projectId);
    if (!current) return;
    database
      .prepare("UPDATE projects SET name = ?, icon = ? WHERE id = ?")
      .run(changes.name ?? current.name, changes.icon === undefined ? current.icon : changes.icon, projectId);
  },
  remove(projectId: string): void {
    database.prepare("DELETE FROM chat_items WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)").run(projectId);
    database.prepare("DELETE FROM agent_messages WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)").run(projectId);
    database.prepare("DELETE FROM sessions WHERE project_id = ?").run(projectId);
    database.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
  },
};

/** Cleanup that lives outside the database (e.g. a chat's worktree). */
export const sessionRemovalListeners = new Set<(session: Session) => void>();

export const sessionStore = {
  listByProject(projectId: string): Session[] {
    return database
      .prepare("SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC")
      .all(projectId)
      .map(mapSession);
  },
  get(sessionId: string): Session | undefined {
    const row = database.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId);
    return row ? mapSession(row) : undefined;
  },
  create(
    projectId: string,
    title: string,
    fork?: { originSessionId: string; originItemId: string; pendingFork: PendingFork | null },
    agentId: string | null = null,
    createdBy: string | null = null,
  ): Session {
    const now = Date.now();
    const origin = fork ? sessionStore.get(fork.originSessionId) : undefined;
    const directories = origin?.directories ?? [];
    const session: Session = {
      id: randomUUID(),
      projectId,
      title,
      agentSessionId: null,
      backendId: null,
      pickedBackendId: origin?.pickedBackendId ?? null,
      agentThreads: {},
      contextStartItemId: null,
      forkOriginSessionId: fork?.originSessionId ?? null,
      forkOriginItemId: fork?.originItemId ?? null,
      forkItemId: null,
      pendingFork: fork?.pendingFork ?? null,
      agentId,
      taskId: null,
      mailInboxId: null,
      directories,
      model: origin?.model ?? null,
      // A version of a chat keeps working in the chat's worktree.
      worktree: origin?.worktree ?? null,
      // A version belongs to the chat it was made from (same creator, same sharing).
      createdBy: origin ? origin.createdBy : createdBy,
      sharing: origin?.sharing ?? "private",
      createdAt: now,
      updatedAt: now,
    };
    database
      .prepare(
        "INSERT INTO sessions (id, project_id, title, fork_origin_session_id, fork_origin_item_id, pending_fork, agent_id, directories, model, worktree, created_by, sharing, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        session.id,
        projectId,
        title,
        session.forkOriginSessionId,
        session.forkOriginItemId,
        session.pendingFork ? JSON.stringify(session.pendingFork) : null,
        agentId,
        directories.length ? JSON.stringify(directories) : null,
        session.model,
        session.worktree ? JSON.stringify(session.worktree) : null,
        session.createdBy,
        session.sharing,
        now,
        now,
      );
    if (session.pickedBackendId) database.prepare("UPDATE sessions SET picked_backend_id = ? WHERE id = ?").run(session.pickedBackendId, session.id);
    return session;
  },
  /** `agentSessionId: null` starts a fresh agent context on the next turn. */
  update(
    sessionId: string,
    changes: { title?: string; agentSessionId?: string | null; projectId?: string; forkItemId?: string; pendingFork?: null; agentId?: string | null; backendId?: string | null; pickedBackendId?: string | null; agentThreads?: Session["agentThreads"]; contextStartItemId?: string | null; directories?: string[]; model?: string | null; worktree?: SessionWorktree | null },
  ): void {
    const current = sessionStore.get(sessionId);
    if (!current) return;
    const pendingFork = changes.pendingFork === undefined ? current.pendingFork : changes.pendingFork;
    database
      .prepare("UPDATE sessions SET title = ?, agent_session_id = ?, project_id = ?, fork_item_id = ?, pending_fork = ?, agent_id = ?, backend_id = ?, picked_backend_id = ?, agent_threads = ?, context_start_item_id = ?, directories = ?, model = ?, worktree = ?, updated_at = ? WHERE id = ?")
      .run(
        changes.title ?? current.title,
        changes.agentSessionId === undefined ? current.agentSessionId : changes.agentSessionId,
        changes.projectId ?? current.projectId,
        changes.forkItemId ?? current.forkItemId,
        pendingFork ? JSON.stringify(pendingFork) : null,
        changes.agentId === undefined ? current.agentId : changes.agentId,
        changes.backendId === undefined ? current.backendId : changes.backendId,
        changes.pickedBackendId === undefined ? current.pickedBackendId : changes.pickedBackendId,
        JSON.stringify(changes.agentThreads ?? current.agentThreads),
        changes.contextStartItemId === undefined ? current.contextStartItemId : changes.contextStartItemId,
        (changes.directories ?? current.directories).length ? JSON.stringify(changes.directories ?? current.directories) : null,
        changes.model === undefined ? current.model : changes.model,
        (changes.worktree === undefined ? current.worktree : changes.worktree) ? JSON.stringify(changes.worktree === undefined ? current.worktree : changes.worktree) : null,
        Date.now(),
        sessionId,
      );
  },
  /** A new choice in the settings replaces what was picked in single conversations. */
  clearPickedBackends(): void {
    const affected = database.prepare("SELECT DISTINCT project_id FROM sessions WHERE picked_backend_id IS NOT NULL").all();
    database.prepare("UPDATE sessions SET picked_backend_id = NULL WHERE picked_backend_id IS NOT NULL").run();
    // Open chats must drop their pick too, or their next message would bring it back.
    for (const row of affected) eventHub.publish({ type: "sessions_changed", projectId: String(row.project_id) });
  },
  /** The next turn starts without any memory of the conversation so far; the timeline stays. */
  resetAgentContext(sessionId: string): void {
    sessionStore.update(sessionId, { agentSessionId: null, agentThreads: {}, contextStartItemId: chatItemStore.list(sessionId).at(-1)?.id ?? null });
  },
  /** Sharing of a conversation and all its versions; does not count as activity (updated_at stays). */
  setSharing(sessionId: string, sharing: SessionSharing): void {
    const current = sessionStore.get(sessionId);
    if (!current) return;
    const rootId = current.forkOriginSessionId ?? current.id;
    database.prepare("UPDATE sessions SET sharing = ? WHERE id = ? OR fork_origin_session_id = ?").run(sharing, rootId, rootId);
  },
  listAllWithWorktree(): Session[] {
    return database.prepare("SELECT * FROM sessions WHERE worktree IS NOT NULL").all().map(mapSession);
  },
  /** Versions created by editing a message in this session. */
  listForks(sessionId: string): Session[] {
    return database.prepare("SELECT * FROM sessions WHERE fork_origin_session_id = ?").all(sessionId).map(mapSession);
  },
  /** Removes the session and every version forked from it. */
  remove(sessionId: string): void {
    for (const fork of sessionStore.listForks(sessionId)) sessionStore.remove(fork.id);
    const removedSession = sessionStore.get(sessionId);
    if (removedSession) for (const listener of sessionRemovalListeners) listener(removedSession);
    database.prepare("DELETE FROM chat_items WHERE session_id = ?").run(sessionId);
    database.prepare("DELETE FROM file_checkpoints WHERE session_id = ?").run(sessionId);
    database.prepare("DELETE FROM agent_messages WHERE session_id = ?").run(sessionId);
    database.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  },
};

export const chatItemStore = {
  list(sessionId: string): ChatItem[] {
    return database
      .prepare("SELECT * FROM chat_items WHERE session_id = ? ORDER BY created_at, rowid")
      .all(sessionId)
      .map((row) => ({
        ...(JSON.parse(String(row.payload)) as ChatItemPayload),
        id: String(row.id),
        sessionId: String(row.session_id),
        createdAt: Number(row.created_at),
      }));
  },
  clear(sessionId: string): void {
    database.prepare("DELETE FROM chat_items WHERE session_id = ?").run(sessionId);
    database.prepare("DELETE FROM file_checkpoints WHERE session_id = ?").run(sessionId);
  },
  /** itemId: given when the agent program must know it in advance (Claude Code checkpoints by user message id). */
  append(sessionId: string, payload: ChatItemPayload, createdAt = Date.now(), itemId: string = randomUUID()): ChatItem {
    const chatItem: ChatItem = { ...payload, id: itemId, sessionId, createdAt };
    database
      .prepare("INSERT INTO chat_items (id, session_id, payload, created_at) VALUES (?, ?, ?, ?)")
      .run(chatItem.id, sessionId, JSON.stringify(payload), chatItem.createdAt);
    return chatItem;
  },
};

export const agentMessageStore = {
  list(sessionId: string): unknown[] {
    return database.prepare("SELECT payload FROM agent_messages WHERE session_id = ? ORDER BY sequence").all(sessionId).map((row) => JSON.parse(String(row.payload)));
  },
  append(sessionId: string, message: unknown): void {
    const next = database.prepare("SELECT COALESCE(MAX(sequence), -1) + 1 AS next FROM agent_messages WHERE session_id = ?").get(sessionId);
    database.prepare("INSERT INTO agent_messages (session_id, sequence, payload) VALUES (?, ?, ?)").run(sessionId, Number(next?.next ?? 0), JSON.stringify(message));
  },
  /** Replaces the whole history (after trimming). */
  replace(sessionId: string, messages: unknown[]): void {
    database.prepare("DELETE FROM agent_messages WHERE session_id = ?").run(sessionId);
    messages.forEach((message, index) => database.prepare("INSERT INTO agent_messages (session_id, sequence, payload) VALUES (?, ?, ?)").run(sessionId, index, JSON.stringify(message)));
  },
  clear(sessionId: string): void {
    database.prepare("DELETE FROM agent_messages WHERE session_id = ?").run(sessionId);
  },
};
