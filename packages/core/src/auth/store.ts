import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { addColumnIfMissing, database } from "../db.ts";
import { decryptSecret, encryptSecret } from "../secrets.ts";
import { settingsStore } from "../settings.ts";
import { t } from "../i18n.ts";

/**
 * Human users of a server instance (login with password, TOTP, passkeys), their sessions and invitations.
 * Only active when the Core has an access token (server mode); a local desktop Core stays single-user without login.
 */
database.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL,
    totp_secret TEXT NOT NULL DEFAULT '',
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER,
    recovery_codes TEXT NOT NULL DEFAULT '[]',
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS user_passkeys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    webauthn_user_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '[]',
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user_invitations (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    user_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
`);

// Rights a new member gets when accepting the invitation (shares and groups).
addColumnIfMissing("user_invitations", "grants", "TEXT NOT NULL DEFAULT '{}'");

export type UserRole = "owner" | "admin" | "member";
export type InvitationGrants = { shares: { resourceType: string; resourceId: string; level: string }[]; groupIds: string[] };
export type User = {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  totpEnabled: boolean;
  passkeyCount: number;
  recoveryCodesLeft: number;
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
};
export type Passkey = { id: string; name: string; createdAt: number; lastUsedAt: number | null };
export type StoredPasskey = Passkey & { userId: string; webauthnUserId: string; publicKey: Uint8Array; counter: number; transports: string[] };
export type AuthSessionKind = "browser" | "device";
export type AuthSession = { id: string; userId: string; kind: AuthSessionKind; userAgent: string; ip: string; createdAt: number; lastSeenAt: number; expiresAt: number };
/** invite = new account; reset = new password for an existing one. */
export type InvitationKind = "invite" | "reset";
export type Invitation = {
  id: string;
  kind: InvitationKind;
  role: Exclude<UserRole, "owner">;
  userId: string | null;
  note: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  grants: InvitationGrants;
};
export type AuthSettings = {
  /** Every user needs an authenticator app or a passkey; without one, a session may only set it up. */
  requireSecondFactor: boolean;
  /** Default validity of new invitation links. */
  invitationValidityHours: number;
};

type Row = Record<string, unknown>;
const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keyLength: number, options: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const scryptParameters = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const createToken = () => randomBytes(32).toString("base64url");
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derivedKey = await scryptAsync(password, salt, 64, scryptParameters);
  return ["scrypt", scryptParameters.N, salt.toString("base64"), derivedKey.toString("base64")].join("$");
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const [algorithm, cost, salt, expectedKey] = storedHash.split("$");
  if (algorithm !== "scrypt" || !salt || !expectedKey) return false;
  const expected = Buffer.from(expectedKey, "base64");
  const derivedKey = await scryptAsync(password, Buffer.from(salt, "base64"), expected.length, { ...scryptParameters, N: Number(cost) });
  return timingSafeEqual(derivedKey, expected);
}

/** Same work as a real check, so unknown e-mail addresses take as long as wrong passwords. */
const dummyPasswordHash = hashPassword(randomBytes(12).toString("hex"));
export const burnPasswordCheck = async (password: string) => void (await verifyPassword(password, await dummyPasswordHash));

export function assertPasswordStrength(password: string): void {
  if (password.length < 10) throw new Error(t("Passwort: mindestens 10 Zeichen"));
  if (password.length > 200) throw new Error(t("Passwort zu lang"));
}

const passkeyCountOf = (userId: string) => Number((database.prepare("SELECT COUNT(*) AS count FROM user_passkeys WHERE user_id = ?").get(userId) as Row).count);
const recoveryHashesOf = (row: Row): string[] => JSON.parse(String(row.recovery_codes || "[]"));

const mapUser = (row: Row): User => ({
  id: String(row.id),
  email: String(row.email),
  name: String(row.name),
  role: String(row.role) as UserRole,
  totpEnabled: Boolean(row.totp_enabled),
  passkeyCount: passkeyCountOf(String(row.id)),
  recoveryCodesLeft: recoveryHashesOf(row).length,
  disabled: Boolean(row.disabled),
  createdAt: Number(row.created_at),
  lastLoginAt: row.last_login_at === null || row.last_login_at === undefined ? null : Number(row.last_login_at),
});

const mapSession = (row: Row): AuthSession => ({
  id: String(row.id),
  userId: String(row.user_id),
  kind: String(row.kind) as AuthSessionKind,
  userAgent: String(row.user_agent),
  ip: String(row.ip),
  createdAt: Number(row.created_at),
  lastSeenAt: Number(row.last_seen_at),
  expiresAt: Number(row.expires_at),
});

const mapInvitation = (row: Row): Invitation => ({
  id: String(row.id),
  kind: String(row.kind) as InvitationKind,
  role: String(row.role) as Invitation["role"],
  userId: row.user_id ? String(row.user_id) : null,
  note: String(row.note),
  createdBy: String(row.created_by),
  createdAt: Number(row.created_at),
  expiresAt: Number(row.expires_at),
  usedAt: row.used_at === null || row.used_at === undefined ? null : Number(row.used_at),
  grants: { shares: [], groupIds: [], ...(JSON.parse(String(row.grants || "{}")) as Partial<InvitationGrants>) },
});

const mapPasskey = (row: Row): StoredPasskey => ({
  id: String(row.id),
  userId: String(row.user_id),
  webauthnUserId: String(row.webauthn_user_id),
  publicKey: new Uint8Array(Buffer.from(String(row.public_key), "base64")),
  counter: Number(row.counter),
  transports: JSON.parse(String(row.transports)),
  name: String(row.name),
  createdAt: Number(row.created_at),
  lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
});

const sessionLifetimeMs: Record<AuthSessionKind, number> = { browser: 30 * 24 * 3600_000, device: 90 * 24 * 3600_000 };
const sessionTouchIntervalMs = 5 * 60_000;

/** Called with the ids of ended sessions, so open WebSockets of those sessions close. */
const sessionEndListeners = new Set<(sessionIds: string[]) => void>();
const endSessions = (rows: Row[]) => {
  const sessionIds = rows.map((row) => String(row.id));
  if (!sessionIds.length) return;
  const remove = database.prepare("DELETE FROM auth_sessions WHERE id = ?");
  for (const sessionId of sessionIds) remove.run(sessionId);
  for (const listener of sessionEndListeners) listener(sessionIds);
};

function requireUserRow(userId: string): Row {
  const row = database.prepare("SELECT * FROM users WHERE id = ?").get(userId) as Row | undefined;
  if (!row) throw new Error(t("Nutzer nicht gefunden"));
  return row;
}

function createRecoveryCodes(): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: 10 }, () => {
    const raw = randomBytes(5).toString("hex");
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { codes, hashes: codes.map((code) => hashToken(code)) };
}

export const authSettings = {
  read(): AuthSettings {
    return { requireSecondFactor: false, invitationValidityHours: 7 * 24, ...settingsStore.read<Partial<AuthSettings>>("auth.settings", {}) };
  },
  write(changes: Partial<AuthSettings>): AuthSettings {
    const next = { ...authSettings.read(), ...changes };
    settingsStore.write("auth.settings", next);
    return next;
  },
};

export const userStore = {
  count(): number {
    return Number((database.prepare("SELECT COUNT(*) AS count FROM users").get() as Row).count);
  },
  list(): User[] {
    return (database.prepare("SELECT * FROM users ORDER BY created_at").all() as Row[]).map(mapUser);
  },
  get(userId: string): User | null {
    const row = database.prepare("SELECT * FROM users WHERE id = ?").get(userId) as Row | undefined;
    return row ? mapUser(row) : null;
  },
  /** Row incl. password hash – for the login check only. */
  findForLogin(email: string): (User & { passwordHash: string }) | null {
    const row = database.prepare("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email)) as Row | undefined;
    return row ? { ...mapUser(row), passwordHash: String(row.password_hash) } : null;
  },
  async create(input: { email: string; name: string; password: string; role: UserRole }): Promise<User> {
    const email = normalizeEmail(input.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(t("Ungültige E-Mail-Adresse"));
    if (!input.name.trim()) throw new Error(t("Name fehlt"));
    assertPasswordStrength(input.password);
    if (database.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) throw new Error(t("E-Mail-Adresse ist bereits vergeben"));
    const userId = randomUUID();
    database
      .prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(userId, email, input.name.trim().slice(0, 80), await hashPassword(input.password), input.role, Date.now());
    return userStore.get(userId)!;
  },
  update(userId: string, changes: { name?: string; email?: string; role?: UserRole; disabled?: boolean }): User {
    const row = requireUserRow(userId);
    const email = changes.email === undefined ? String(row.email) : normalizeEmail(changes.email);
    if (changes.email !== undefined) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(t("Ungültige E-Mail-Adresse"));
      if (database.prepare("SELECT 1 FROM users WHERE email = ? AND id != ?").get(email, userId)) throw new Error(t("E-Mail-Adresse ist bereits vergeben"));
    }
    const name = changes.name === undefined ? String(row.name) : changes.name.trim().slice(0, 80);
    if (!name) throw new Error(t("Name fehlt"));
    database
      .prepare("UPDATE users SET name = ?, email = ?, role = ?, disabled = ? WHERE id = ?")
      .run(name, email, changes.role ?? String(row.role), (changes.disabled ?? Boolean(row.disabled)) ? 1 : 0, userId);
    if (changes.disabled) authSessionStore.endAllOf(userId);
    return userStore.get(userId)!;
  },
  async setPassword(userId: string, password: string): Promise<void> {
    requireUserRow(userId);
    assertPasswordStrength(password);
    database.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword(password), userId);
  },
  async checkPassword(userId: string, password: string): Promise<boolean> {
    return verifyPassword(password, String(requireUserRow(userId).password_hash));
  },
  remove(userId: string): void {
    authSessionStore.endAllOf(userId);
    database.prepare("DELETE FROM user_passkeys WHERE user_id = ?").run(userId);
    database.prepare("DELETE FROM users WHERE id = ?").run(userId);
  },
  markLogin(userId: string): void {
    database.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(Date.now(), userId);
  },
  hasSecondFactor(userId: string): boolean {
    const user = userStore.get(userId);
    return Boolean(user && (user.totpEnabled || user.passkeyCount > 0));
  },

  // ---------------------------------------------------------- TOTP
  /** Pending secret until confirmed with a code (`enableTotp`). */
  setPendingTotpSecret(userId: string, secret: string): void {
    requireUserRow(userId);
    database.prepare("UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = NULL WHERE id = ?").run(encryptSecret(secret), userId);
  },
  totpSecret(userId: string): string | null {
    const stored = String(requireUserRow(userId).totp_secret);
    return stored ? decryptSecret(stored) : null;
  },
  totpLastStep(userId: string): number | null {
    const step = requireUserRow(userId).totp_last_step;
    return step === null || step === undefined ? null : Number(step);
  },
  markTotpStep(userId: string, step: number): void {
    database.prepare("UPDATE users SET totp_last_step = ? WHERE id = ?").run(step, userId);
  },
  /** Turns TOTP on and returns fresh recovery codes (shown once). */
  enableTotp(userId: string, step: number): string[] {
    const { codes, hashes } = createRecoveryCodes();
    database.prepare("UPDATE users SET totp_enabled = 1, totp_last_step = ?, recovery_codes = ? WHERE id = ?").run(step, JSON.stringify(hashes), userId);
    return codes;
  },
  disableTotp(userId: string): void {
    database.prepare("UPDATE users SET totp_secret = '', totp_enabled = 0, totp_last_step = NULL WHERE id = ?").run(userId);
    if (!passkeyCountOf(userId)) database.prepare("UPDATE users SET recovery_codes = '[]' WHERE id = ?").run(userId);
  },
  regenerateRecoveryCodes(userId: string): string[] {
    const { codes, hashes } = createRecoveryCodes();
    database.prepare("UPDATE users SET recovery_codes = ? WHERE id = ?").run(JSON.stringify(hashes), userId);
    return codes;
  },
  /** One-time use: a matching code is removed. */
  useRecoveryCode(userId: string, code: string): boolean {
    const hashes = recoveryHashesOf(requireUserRow(userId));
    const codeHash = hashToken(code.trim().toLowerCase());
    if (!hashes.includes(codeHash)) return false;
    database.prepare("UPDATE users SET recovery_codes = ? WHERE id = ?").run(JSON.stringify(hashes.filter((hash) => hash !== codeHash)), userId);
    return true;
  },
  /** Admin help when a device is lost: removes authenticator app, passkeys and recovery codes. */
  resetSecondFactors(userId: string): void {
    requireUserRow(userId);
    database.prepare("UPDATE users SET totp_secret = '', totp_enabled = 0, totp_last_step = NULL, recovery_codes = '[]' WHERE id = ?").run(userId);
    database.prepare("DELETE FROM user_passkeys WHERE user_id = ?").run(userId);
  },

  // ---------------------------------------------------------- Passkeys
  passkeys(userId: string): StoredPasskey[] {
    return (database.prepare("SELECT * FROM user_passkeys WHERE user_id = ? ORDER BY created_at").all(userId) as Row[]).map(mapPasskey);
  },
  passkey(credentialId: string): StoredPasskey | null {
    const row = database.prepare("SELECT * FROM user_passkeys WHERE id = ?").get(credentialId) as Row | undefined;
    return row ? mapPasskey(row) : null;
  },
  /** First second factor also creates recovery codes (returned once). */
  addPasskey(passkey: { id: string; userId: string; webauthnUserId: string; publicKey: Uint8Array; counter: number; transports: string[]; name: string }): string[] | null {
    const needsRecoveryCodes = !recoveryHashesOf(requireUserRow(passkey.userId)).length;
    database
      .prepare("INSERT INTO user_passkeys (id, user_id, webauthn_user_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(passkey.id, passkey.userId, passkey.webauthnUserId, Buffer.from(passkey.publicKey).toString("base64"), passkey.counter, JSON.stringify(passkey.transports), passkey.name.slice(0, 60), Date.now());
    return needsRecoveryCodes ? userStore.regenerateRecoveryCodes(passkey.userId) : null;
  },
  markPasskeyUsed(credentialId: string, counter: number): void {
    database.prepare("UPDATE user_passkeys SET counter = ?, last_used_at = ? WHERE id = ?").run(counter, Date.now(), credentialId);
  },
  renamePasskey(userId: string, credentialId: string, name: string): void {
    database.prepare("UPDATE user_passkeys SET name = ? WHERE id = ? AND user_id = ?").run(name.trim().slice(0, 60) || "Passkey", credentialId, userId);
  },
  removePasskey(userId: string, credentialId: string): void {
    database.prepare("DELETE FROM user_passkeys WHERE id = ? AND user_id = ?").run(credentialId, userId);
    const user = userStore.get(userId);
    if (user && !user.totpEnabled && !user.passkeyCount) database.prepare("UPDATE users SET recovery_codes = '[]' WHERE id = ?").run(userId);
  },
  /** Stable WebAuthn user handle per user (reused across passkeys). */
  webauthnUserId(userId: string): string | null {
    const row = database.prepare("SELECT webauthn_user_id FROM user_passkeys WHERE user_id = ? LIMIT 1").get(userId) as Row | undefined;
    return row ? String(row.webauthn_user_id) : null;
  },
};

export const authSessionStore = {
  /** Returns the secret token (cookie / bearer); only its hash is stored. */
  create(userId: string, kind: AuthSessionKind, client: { userAgent: string; ip: string }): { token: string; session: AuthSession } {
    const token = createToken();
    const now = Date.now();
    const sessionId = randomUUID();
    database
      .prepare("INSERT INTO auth_sessions (id, token_hash, user_id, kind, user_agent, ip, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(sessionId, hashToken(token), userId, kind, client.userAgent.slice(0, 300), client.ip.slice(0, 64), now, now, now + sessionLifetimeMs[kind]);
    userStore.markLogin(userId);
    return { token, session: mapSession(database.prepare("SELECT * FROM auth_sessions WHERE id = ?").get(sessionId) as Row) };
  },
  /** Valid session for a token (sliding expiry); null when unknown, expired or the user is disabled. */
  resolve(token: string, client: { ip: string }): { session: AuthSession; user: User } | null {
    const row = database.prepare("SELECT * FROM auth_sessions WHERE token_hash = ?").get(hashToken(token)) as Row | undefined;
    if (!row) return null;
    const session = mapSession(row);
    const user = userStore.get(session.userId);
    const now = Date.now();
    if (!user || user.disabled || session.expiresAt < now) {
      endSessions([row]);
      return null;
    }
    if (now - session.lastSeenAt > sessionTouchIntervalMs) {
      database.prepare("UPDATE auth_sessions SET last_seen_at = ?, expires_at = ?, ip = ? WHERE id = ?").run(now, now + sessionLifetimeMs[session.kind], client.ip.slice(0, 64), session.id);
    }
    return { session, user };
  },
  listOf(userId: string): AuthSession[] {
    return (database.prepare("SELECT * FROM auth_sessions WHERE user_id = ? ORDER BY last_seen_at DESC").all(userId) as Row[]).map(mapSession);
  },
  end(userId: string, sessionId: string): void {
    endSessions(database.prepare("SELECT id FROM auth_sessions WHERE id = ? AND user_id = ?").all(sessionId, userId) as Row[]);
  },
  endAllOf(userId: string, exceptSessionId?: string): void {
    endSessions((database.prepare("SELECT id FROM auth_sessions WHERE user_id = ?").all(userId) as Row[]).filter((row) => row.id !== exceptSessionId));
  },
  onEnd(listener: (sessionIds: string[]) => void): () => void {
    sessionEndListeners.add(listener);
    return () => sessionEndListeners.delete(listener);
  },
  removeExpired(): void {
    endSessions(database.prepare("SELECT id FROM auth_sessions WHERE expires_at < ?").all(Date.now()) as Row[]);
  },
};

export const invitationStore = {
  /** Returns the secret token for the link; only its hash is stored. */
  create(input: { kind: InvitationKind; role?: Invitation["role"]; userId?: string; note?: string; validityHours: number; createdBy: string; grants?: InvitationGrants }): { token: string; invitation: Invitation } {
    const token = createToken();
    const invitationId = randomUUID();
    const now = Date.now();
    const validityHours = Math.min(Math.max(input.validityHours, 1), 24 * 365);
    if (input.kind === "reset") {
      requireUserRow(input.userId ?? "");
      // Only the newest reset link of a user stays valid.
      database.prepare("DELETE FROM user_invitations WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL").run(input.userId!);
    }
    database
      .prepare("INSERT INTO user_invitations (id, token_hash, kind, role, user_id, note, created_by, created_at, expires_at, grants) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(invitationId, hashToken(token), input.kind, input.role ?? "member", input.userId ?? null, (input.note ?? "").trim().slice(0, 120), input.createdBy, now, now + validityHours * 3600_000, JSON.stringify(input.grants ?? { shares: [], groupIds: [] }));
    return { token, invitation: mapInvitation(database.prepare("SELECT * FROM user_invitations WHERE id = ?").get(invitationId) as Row) };
  },
  list(): Invitation[] {
    return (database.prepare("SELECT * FROM user_invitations WHERE kind = 'invite' ORDER BY created_at DESC").all() as Row[]).map(mapInvitation);
  },
  /** Open (unused, not expired) invitation for a link token. */
  findOpen(token: string): Invitation | null {
    const row = database.prepare("SELECT * FROM user_invitations WHERE token_hash = ?").get(hashToken(token)) as Row | undefined;
    if (!row) return null;
    const invitation = mapInvitation(row);
    return invitation.usedAt === null && invitation.expiresAt > Date.now() ? invitation : null;
  },
  markUsed(invitationId: string): void {
    database.prepare("UPDATE user_invitations SET used_at = ? WHERE id = ?").run(Date.now(), invitationId);
  },
  remove(invitationId: string): void {
    database.prepare("DELETE FROM user_invitations WHERE id = ?").run(invitationId);
  },
};
