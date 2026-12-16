import { randomUUID } from "node:crypto";
import { database, projectStore, sessionStore, type Session } from "../db.ts";
import { t } from "../i18n.ts";
import { userStore } from "./store.ts";

/**
 * Rights of signed-in people (multi-user server): shares per resource (view / use / manage), groups as share
 * targets, the creator of a resource, and the audit log. Owner/admin may do everything except read others'
 * private conversations; the access token and a local Core without login (single user) may do everything.
 */
database.exec(`
  CREATE TABLE IF NOT EXISTS resource_shares (
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    level TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (resource_type, resource_id, subject_type, subject_id)
  );
  CREATE INDEX IF NOT EXISTS resource_shares_by_subject ON resource_shares(subject_type, subject_id);
  CREATE TABLE IF NOT EXISTS resource_owners (
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (resource_type, resource_id)
  );
  CREATE TABLE IF NOT EXISTS user_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_group_members (
    group_id TEXT NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    PRIMARY KEY (group_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    actor_id TEXT,
    actor_name TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    details TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS audit_log_by_time ON audit_log(at);
`);

export const resourceTypes = ["project", "environment", "agent", "design_system", "channel", "mail_inbox", "task"] as const;
export type ResourceType = (typeof resourceTypes)[number];
export const accessLevels = ["view", "use", "manage"] as const;
export type AccessLevel = (typeof accessLevels)[number];
export type ShareSubjectType = "user" | "group";
export type Share = { subjectType: ShareSubjectType; subjectId: string; level: AccessLevel };

const levelRank: Record<AccessLevel, number> = { view: 1, use: 2, manage: 3 };
const higherLevel = (first: AccessLevel | null, second: AccessLevel | null): AccessLevel | null =>
  !first ? second : !second ? first : levelRank[first] >= levelRank[second] ? first : second;
export const isAccessLevel = (value: unknown): value is AccessLevel => typeof value === "string" && (accessLevels as readonly string[]).includes(value);

type Row = Record<string, unknown>;

/** Raised when a signed-in person lacks a right; the API answers 403. */
export class AccessDeniedError extends Error {
  readonly status = 403 as const;
  constructor(message: string = t("Dafür fehlt dir die Freigabe.")) {
    super(message);
  }
}

// ---------------------------------------------------------------- change notification

/** Bumped on every change that can alter someone's rights; long-lived connections rebuild their view. */
let accessVersion = 0;
const accessListeners = new Set<() => void>();
export const accessChanges = {
  version: () => accessVersion,
  bump(): void {
    accessVersion += 1;
    for (const listener of accessListeners) listener();
  },
  subscribe(listener: () => void): () => void {
    accessListeners.add(listener);
    return () => accessListeners.delete(listener);
  },
};

// ---------------------------------------------------------------- stores

export const shareStore = {
  list(resourceType: ResourceType, resourceId: string): Share[] {
    return (database.prepare("SELECT subject_type, subject_id, level FROM resource_shares WHERE resource_type = ? AND resource_id = ? ORDER BY created_at").all(resourceType, resourceId) as Row[]).map((row) => ({
      subjectType: row.subject_type === "group" ? "group" : "user",
      subjectId: String(row.subject_id),
      level: isAccessLevel(row.level) ? row.level : "view",
    }));
  },
  replace(resourceType: ResourceType, resourceId: string, shares: Share[]): void {
    const now = Date.now();
    database.prepare("DELETE FROM resource_shares WHERE resource_type = ? AND resource_id = ?").run(resourceType, resourceId);
    const insert = database.prepare("INSERT OR REPLACE INTO resource_shares (resource_type, resource_id, subject_type, subject_id, level, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    shares.forEach((share, index) => insert.run(resourceType, resourceId, share.subjectType, share.subjectId, share.level, now + index));
    accessChanges.bump();
  },
  add(resourceType: ResourceType, resourceId: string, share: Share): void {
    const existing = shareStore.list(resourceType, resourceId).find((candidate) => candidate.subjectType === share.subjectType && candidate.subjectId === share.subjectId);
    if (existing && levelRank[existing.level] >= levelRank[share.level]) return;
    database
      .prepare("INSERT OR REPLACE INTO resource_shares (resource_type, resource_id, subject_type, subject_id, level, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(resourceType, resourceId, share.subjectType, share.subjectId, share.level, Date.now());
    accessChanges.bump();
  },
  /** A deleted resource leaves no shares and no owner behind. */
  removeResource(resourceType: ResourceType, resourceId: string): void {
    database.prepare("DELETE FROM resource_shares WHERE resource_type = ? AND resource_id = ?").run(resourceType, resourceId);
    database.prepare("DELETE FROM resource_owners WHERE resource_type = ? AND resource_id = ?").run(resourceType, resourceId);
    accessChanges.bump();
  },
  removeSubject(subjectType: ShareSubjectType, subjectId: string): void {
    database.prepare("DELETE FROM resource_shares WHERE subject_type = ? AND subject_id = ?").run(subjectType, subjectId);
    if (subjectType === "user") database.prepare("DELETE FROM resource_owners WHERE user_id = ?").run(subjectId);
    accessChanges.bump();
  },
};

export const ownerStore = {
  /** The person who created a resource manages it. */
  set(resourceType: ResourceType, resourceId: string, userId: string | null): void {
    if (!userId) return;
    database.prepare("INSERT OR REPLACE INTO resource_owners (resource_type, resource_id, user_id) VALUES (?, ?, ?)").run(resourceType, resourceId, userId);
    accessChanges.bump();
  },
  get(resourceType: ResourceType, resourceId: string): string | null {
    const row = database.prepare("SELECT user_id FROM resource_owners WHERE resource_type = ? AND resource_id = ?").get(resourceType, resourceId) as Row | undefined;
    return row ? String(row.user_id) : null;
  },
};

export type UserGroup = { id: string; name: string; memberIds: string[]; createdAt: number };

export const groupStore = {
  list(): UserGroup[] {
    const members = database.prepare("SELECT group_id, user_id FROM user_group_members").all() as Row[];
    return (database.prepare("SELECT * FROM user_groups ORDER BY name COLLATE NOCASE").all() as Row[]).map((row) => ({
      id: String(row.id),
      name: String(row.name),
      memberIds: members.filter((member) => member.group_id === row.id).map((member) => String(member.user_id)),
      createdAt: Number(row.created_at),
    }));
  },
  get(groupId: string): UserGroup | null {
    return groupStore.list().find((group) => group.id === groupId) ?? null;
  },
  save(input: { name: string; memberIds: string[] }, groupId?: string): UserGroup {
    const name = input.name.trim().slice(0, 60);
    if (!name) throw new Error(t("Name fehlt"));
    const id = groupId ?? randomUUID();
    if (groupId) {
      if (!groupStore.get(groupId)) throw new Error(t("Gruppe nicht gefunden"));
      database.prepare("UPDATE user_groups SET name = ? WHERE id = ?").run(name, id);
    } else database.prepare("INSERT INTO user_groups (id, name, created_at) VALUES (?, ?, ?)").run(id, name, Date.now());
    database.prepare("DELETE FROM user_group_members WHERE group_id = ?").run(id);
    const insert = database.prepare("INSERT OR IGNORE INTO user_group_members (group_id, user_id) VALUES (?, ?)");
    for (const userId of new Set(input.memberIds)) if (userStore.get(userId)) insert.run(id, userId);
    accessChanges.bump();
    return groupStore.get(id)!;
  },
  remove(groupId: string): void {
    database.prepare("DELETE FROM user_group_members WHERE group_id = ?").run(groupId);
    database.prepare("DELETE FROM user_groups WHERE id = ?").run(groupId);
    shareStore.removeSubject("group", groupId);
  },
  addMember(groupId: string, userId: string): void {
    database.prepare("INSERT OR IGNORE INTO user_group_members (group_id, user_id) VALUES (?, ?)").run(groupId, userId);
    accessChanges.bump();
  },
  removeUser(userId: string): void {
    database.prepare("DELETE FROM user_group_members WHERE user_id = ?").run(userId);
    accessChanges.bump();
  },
};

export type AuditEntry = { id: string; at: number; actorId: string | null; actorName: string; action: string; target: string; details: string; ip: string };

export const auditLog = {
  record(entry: { actorId?: string | null; actorName?: string; action: string; target?: string; details?: string; ip?: string }): void {
    const actorName = entry.actorName ?? (entry.actorId ? (userStore.get(entry.actorId)?.name ?? "") : "");
    database
      .prepare("INSERT INTO audit_log (id, at, actor_id, actor_name, action, target, details, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), Date.now(), entry.actorId ?? null, actorName, entry.action, (entry.target ?? "").slice(0, 200), (entry.details ?? "").slice(0, 500), entry.ip ?? "");
    // Kept for a year at most.
    database.prepare("DELETE FROM audit_log WHERE at < ?").run(Date.now() - 365 * 24 * 3600_000);
  },
  list(limit = 200, before?: number): AuditEntry[] {
    return (database.prepare("SELECT * FROM audit_log WHERE at < ? ORDER BY at DESC LIMIT ?").all(before ?? Number.MAX_SAFE_INTEGER, Math.min(limit, 1000)) as Row[]).map((row) => ({
      id: String(row.id),
      at: Number(row.at),
      actorId: row.actor_id ? String(row.actor_id) : null,
      actorName: String(row.actor_name),
      action: String(row.action),
      target: String(row.target),
      details: String(row.details),
      ip: String(row.ip),
    }));
  },
};

// ---------------------------------------------------------------- effective rights

/** Owner of the instance: stands in for the creator of conversations from before user accounts. */
export const instanceOwnerId = (): string | null => {
  const row = database.prepare("SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1").get() as Row | undefined;
  return row ? String(row.id) : null;
};

/** Who a conversation belongs to (null creator = instance owner). */
export const creatorOf = (session: Pick<Session, "createdBy">): string | null => session.createdBy ?? instanceOwnerId();

export type SessionAccess = "read" | "write" | "manage";

export type Access = {
  /** Access token / local Core without login: everything, also private conversations. */
  readonly full: boolean;
  /** Owner/admin (or full): every resource and workspace setting. */
  readonly admin: boolean;
  /** Signed-in person; null for full access. */
  readonly userId: string | null;
  levelOf(resourceType: ResourceType, resourceId: string): AccessLevel | null;
  can(resourceType: ResourceType, resourceId: string, level: AccessLevel): boolean;
  /** Throws AccessDeniedError. */
  require(resourceType: ResourceType, resourceId: string, level: AccessLevel): void;
  requireAdmin(): void;
  sessionAccess(session: Session): SessionAccess | null;
  canSeeSession(session: Session): boolean;
  canWriteSession(session: Session): boolean;
  canManageSession(session: Session): boolean;
};

const resourceLabels: Record<ResourceType, string> = {
  project: "Projekt",
  environment: "Umgebung",
  agent: "Agent",
  design_system: "Design System",
  channel: "Channel",
  mail_inbox: "Postfach",
  task: "Task",
};

export const fullAccess: Access = buildAccess(null, true, true);

/** Rights of one person (null = full access, e.g. units from before user accounts). Unknown/disabled users get nothing. */
export function accessForUser(userId: string | null): Access {
  if (!userId) return fullAccess;
  const user = userStore.get(userId);
  if (!user || user.disabled) return buildAccess(userId, false, false, new Map());
  return buildAccess(userId, false, user.role !== "member");
}

function sharedLevels(userId: string): Map<string, AccessLevel> {
  const levels = new Map<string, AccessLevel>();
  const rows = database
    .prepare(
      `SELECT resource_type, resource_id, level FROM resource_shares
       WHERE (subject_type = 'user' AND subject_id = ?) OR (subject_type = 'group' AND subject_id IN (SELECT group_id FROM user_group_members WHERE user_id = ?))
       UNION ALL SELECT resource_type, resource_id, 'manage' AS level FROM resource_owners WHERE user_id = ?`,
    )
    .all(userId, userId, userId) as Row[];
  for (const row of rows) {
    if (!isAccessLevel(row.level)) continue;
    const key = `${row.resource_type}:${row.resource_id}`;
    levels.set(key, higherLevel(levels.get(key) ?? null, row.level)!);
  }
  return levels;
}

function buildAccess(userId: string | null, full: boolean, admin: boolean, presetLevels?: Map<string, AccessLevel>): Access {
  let levels = presetLevels;
  const levelOf = (resourceType: ResourceType, resourceId: string): AccessLevel | null => {
    if (admin) return "manage";
    if (!userId) return null;
    levels ??= sharedLevels(userId);
    const shared = levels.get(`${resourceType}:${resourceId}`) ?? null;
    // Everyone has their own Quick Chats.
    if (resourceType === "project" && projectStore.get(resourceId)?.kind === "quick") return higherLevel(shared, "use");
    return shared;
  };
  const can = (resourceType: ResourceType, resourceId: string, level: AccessLevel) => {
    const granted = levelOf(resourceType, resourceId);
    return Boolean(granted && levelRank[granted] >= levelRank[level]);
  };
  const sessionAccess = (session: Session): SessionAccess | null => {
    if (full) return "manage";
    const isCreator = creatorOf(session) === userId;
    const projectLevel = levelOf("project", session.projectId);
    const projectAtLeast = (level: AccessLevel) => Boolean(projectLevel && levelRank[projectLevel] >= levelRank[level]);
    let granted: SessionAccess | null = null;
    const grant = (candidate: SessionAccess) => {
      const order = { read: 1, write: 2, manage: 3 };
      if (!granted || order[candidate] > order[granted]) granted = candidate;
    };
    if (isCreator && projectAtLeast("use")) grant("manage");
    else if (isCreator && projectAtLeast("view")) grant("read");
    if (session.sharing !== "private") {
      if (projectAtLeast("manage")) grant("manage");
      else if (session.sharing === "write" && projectAtLeast("use")) grant("write");
      else if (projectAtLeast("view")) grant("read");
    }
    // Runs of a task / conversations of a mailbox belong to that unit.
    for (const [resourceType, resourceId] of [["task", session.taskId], ["mail_inbox", session.mailInboxId]] as const) {
      if (!resourceId) continue;
      if (can(resourceType, resourceId, "manage")) grant("manage");
      else if (can(resourceType, resourceId, "use")) grant("write");
      else if (can(resourceType, resourceId, "view")) grant("read");
    }
    return granted;
  };
  return {
    full,
    admin,
    userId,
    levelOf,
    can,
    require(resourceType, resourceId, level) {
      if (!can(resourceType, resourceId, level)) {
        throw new AccessDeniedError(t("Dafür fehlt dir die Freigabe ({0}: {1}).", t(resourceLabels[resourceType]), t(levelLabels[level])));
      }
    },
    requireAdmin() {
      if (!admin) throw new AccessDeniedError(t("Nur für Admins"));
    },
    sessionAccess,
    canSeeSession: (session) => sessionAccess(session) !== null,
    canWriteSession: (session) => {
      const granted = sessionAccess(session);
      return granted === "write" || granted === "manage";
    },
    canManageSession: (session) => sessionAccess(session) === "manage",
  };
}

export const levelLabels: Record<AccessLevel, string> = { view: "Ansehen", use: "Nutzen", manage: "Verwalten" };

/** Throws unless the person may see / write / manage the conversation (404-like for unseen ones). */
export function requireSession(access: Access, sessionId: string, needed: SessionAccess): Session {
  const session = sessionStore.get(sessionId);
  if (!session || !access.canSeeSession(session)) throw new AccessDeniedError(t("Session nicht gefunden"));
  const granted = access.sessionAccess(session)!;
  const order = { read: 1, write: 2, manage: 3 };
  if (order[granted] < order[needed]) throw new AccessDeniedError(needed === "write" ? t("Diese Session kannst du nur lesen.") : t("Nur wer die Session gestartet hat, kann das ändern."));
  return session;
}

// ---------------------------------------------------------------- acting user of agent runs

/**
 * Agent runs act for a person: the one who sent the message (interactive), else the creator of the conversation
 * (tasks, channels, mailboxes run as their owner). The agent's Harnold tools get exactly that person's rights.
 */
const turnActors = new Map<string, { userId: string | null; turnToken: symbol }>();
export const agentActors = {
  /** Returns the token that ends exactly this turn's entry (a next queued turn may have started already). */
  begin(sessionId: string, userId: string | null | undefined): symbol {
    const turnToken = Symbol(sessionId);
    if (userId !== undefined) turnActors.set(sessionId, { userId, turnToken });
    else turnActors.delete(sessionId);
    return turnToken;
  },
  end(sessionId: string, turnToken: symbol): void {
    if (turnActors.get(sessionId)?.turnToken === turnToken) turnActors.delete(sessionId);
  },
  userIdFor(sessionId: string): string | null {
    const turnActor = turnActors.get(sessionId);
    if (turnActor) return turnActor.userId;
    const session = sessionStore.get(sessionId);
    return session?.createdBy ?? null;
  },
  /** Rights of the agent in this conversation right now. */
  accessFor(sessionId: string): Access {
    // No accounts yet: single user, the agent may do what Harnold could always do.
    if (userStore.count() === 0) return fullAccess;
    return accessForUser(agentActors.userIdFor(sessionId) ?? instanceOwnerId());
  },
};

/** Which unit (task, channel, mailbox) runs as which person: its creator. */
export const unitOwnerOf = (resourceType: ResourceType, resourceId: string): string | null => ownerStore.get(resourceType, resourceId);
