import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getConnInfo } from "@hono/node-server/conninfo";
import { z } from "zod";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { config } from "../config.ts";
import { t } from "../i18n.ts";
import { authSettings, burnPasswordCheck, invitationStore, normalizeEmail, authSessionStore, userStore, verifyPassword, type AuthSession, type AuthSessionKind, type User, type UserRole } from "./store.ts";
import { createTotpSecret, totpUri, verifyTotp } from "./totp.ts";
import { accessChanges, accessLevels, auditLog, groupStore, isAccessLevel, resourceTypes, shareStore, type Access, type ResourceType } from "./access.ts";

/**
 * Who sends a request. "open" = local Core without access token (single user, no login); "token" = HARNOLD_TOKEN
 * (full access, e.g. for moving a Core); "user" = signed-in person.
 */
export type Principal =
  | { kind: "open" }
  | { kind: "token" }
  | { kind: "user"; user: User; session: AuthSession; /** Must set up a second factor first (instance requires one). */ restricted: boolean };
export type AuthEnv = { Variables: { principal: Principal; access: Access } };

const sessionCookieName = "harnold_session";
const authRequired = () => Boolean(config.accessToken);

// ------------------------------------------------------------------ helpers

const sha256 = (text: string) => createHash("sha256").update(text).digest();
const isAccessToken = (candidate: string | undefined) => Boolean(candidate && config.accessToken && timingSafeEqual(sha256(candidate), sha256(config.accessToken)));

const isPrivateAddress = (address: string) => /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:(127|10|192\.168)\.|f[cd])/i.test(address);

/** Client IP; X-Forwarded-For only counts when the request comes from a proxy on the same machine/network. */
function clientIp(context: Context): string {
  let socketAddress = "";
  try {
    socketAddress = getConnInfo(context).remote.address ?? "";
  } catch {
    /* not on the node server (tests) */
  }
  const forwardedFor = context.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  return (forwardedFor && (!socketAddress || isPrivateAddress(socketAddress)) ? forwardedFor : socketAddress) || "unknown";
}

export const clientIpOf = (context: Context) => clientIp(context);

/** Audit log entry for this request (actor = signed-in person, or the given user for login events). */
function audit(context: Context<AuthEnv>, action: string, target = "", details = "", actor?: User | null): void {
  const principal = context.get("principal");
  const actingUser = actor ?? (principal?.kind === "user" ? principal.user : null);
  auditLog.record({ actorId: actingUser?.id ?? null, actorName: actingUser?.name ?? (principal?.kind === "token" ? t("Zugriffs-Token") : ""), action, target, details, ip: clientIp(context) });
}

const clientInfo = (context: Context) => ({ userAgent: context.req.header("user-agent") ?? "", ip: clientIp(context) });

const isHttps = (context: Context) =>
  new URL(context.req.url).protocol === "https:" || (context.req.header("x-forwarded-proto") ?? "").split(",")[0].trim() === "https";

/** Browser: httpOnly cookie. Desktop app with a remote Core: the token goes back in the body and is sent as bearer. */
function issueSession(context: Context<AuthEnv>, user: User, client: AuthSessionKind, how = "login") {
  const { token, session } = authSessionStore.create(user.id, client, clientInfo(context));
  audit(context, how, user.email, client === "device" ? "App" : "Browser", user);
  if (client === "browser") {
    setCookie(context, sessionCookieName, token, { httpOnly: true, secure: isHttps(context), sameSite: "Lax", path: "/", maxAge: Math.floor((session.expiresAt - Date.now()) / 1000) });
  }
  return context.json({ ok: true, user, deviceToken: client === "device" ? token : undefined, secondFactorSetupRequired: needsSecondFactorSetup(user) });
}

const needsSecondFactorSetup = (user: User) => authSettings.read().requireSecondFactor && !user.totpEnabled && user.passkeyCount === 0;

/** Rate limit: per account (5 failures → 15 min) and per client IP (30 failures → 15 min). */
const failureWindowMs = 15 * 60_000;
const failureBuckets = new Map<string, { failures: number; since: number }>();
const failureLimits = { account: 5, ip: 30 };
function isLocked(bucketKey: string, limit: number): boolean {
  const bucket = failureBuckets.get(bucketKey);
  if (!bucket) return false;
  if (Date.now() - bucket.since > failureWindowMs) {
    failureBuckets.delete(bucketKey);
    return false;
  }
  return bucket.failures >= limit;
}
function recordFailure(...bucketKeys: string[]): void {
  for (const bucketKey of bucketKeys) {
    const bucket = failureBuckets.get(bucketKey);
    if (!bucket || Date.now() - bucket.since > failureWindowMs) failureBuckets.set(bucketKey, { failures: 1, since: Date.now() });
    else bucket.failures += 1;
  }
}
function assertNotLocked(context: Context, email?: string): void {
  if (isLocked(`ip:${clientIp(context)}`, failureLimits.ip) || (email && isLocked(`account:${normalizeEmail(email)}`, failureLimits.account))) {
    throw new AuthError(t("Zu viele Fehlversuche. Bitte in 15 Minuten erneut versuchen."), 429);
  }
}

class AuthError extends Error {
  readonly status: 401 | 403 | 429;
  constructor(message: string, status: 401 | 403 | 429 = 401) {
    super(message);
    this.status = status;
  }
}

/** Short-lived login steps: second factor after the password, WebAuthn ceremonies. */
type PendingLogin = { userId: string; client: AuthSessionKind; attempts: number; expiresAt: number };
type PendingCeremony = { challenge: string; userId: string | null; loginId: string | null; expiresAt: number; webauthnUserId?: string };
const pendingLogins = new Map<string, PendingLogin>();
const pendingCeremonies = new Map<string, PendingCeremony>();
const pendingLifetimeMs = 5 * 60_000;
const pruneExpired = () => {
  const now = Date.now();
  for (const [key, pending] of pendingLogins) if (pending.expiresAt < now) pendingLogins.delete(key);
  for (const [key, pending] of pendingCeremonies) if (pending.expiresAt < now) pendingCeremonies.delete(key);
};

/** Relying party = the host the browser shows (behind a proxy: the public domain). */
function relyingParty(context: Context): { rpID: string; origin: string } {
  const origin = context.req.header("origin");
  if (!origin) throw new Error(t("Passkeys gehen nur im Browser"));
  return { rpID: new URL(origin).hostname, origin };
}

const textEncoder = new TextEncoder();
const toArrayBufferView = (bytes: Uint8Array) => new Uint8Array(bytes) as Uint8Array<ArrayBuffer>;

function requireUser(context: Context<AuthEnv>): { user: User; session: AuthSession } {
  const principal = context.get("principal");
  if (principal?.kind !== "user") throw new AuthError(t("Nur mit Nutzerkonto möglich"), 403);
  const user = userStore.get(principal.user.id);
  if (!user) throw new AuthError(t("Nicht angemeldet"));
  return { user, session: principal.session };
}

/** Owner/admin (or the access token / a local Core). */
export function requireAdmin(context: Context<AuthEnv>): { actingUser: User | null; actingRole: UserRole } {
  const principal = context.get("principal");
  if (!principal || principal.kind === "open" || principal.kind === "token") return { actingUser: null, actingRole: "owner" };
  if (principal.user.role === "member") throw new AuthError(t("Nur für Admins"), 403);
  return { actingUser: principal.user, actingRole: principal.user.role };
}

const clientSchema = z.enum(["browser", "device"]).default("browser");

// ------------------------------------------------------------------ middleware

/** Paths reachable without a session (login, setup, invitation links). */
const publicPaths = [/^\/api\/auth\/(state|setup|login|login\/second-factor|passkey\/login-options|passkey\/login|logout)$/, /^\/api\/invitations\/open\/[^/]+$/];
/** A session that still has to set up a second factor may only reach these. */
const restrictedAllowedPaths = [/^\/api\/auth\//, /^\/api\/account(\/|$)/];

function resolvePrincipal(context: Context): Principal | null {
  if (!authRequired()) return { kind: "open" };
  const bearerToken = context.req.header("authorization")?.replace(/^Bearer /, "") || undefined;
  const queryToken = context.req.query("token") || undefined;
  if (isAccessToken(bearerToken) || isAccessToken(queryToken)) return { kind: "token" };
  for (const sessionToken of [bearerToken, queryToken, getCookie(context, sessionCookieName)]) {
    if (!sessionToken) continue;
    const resolved = authSessionStore.resolve(sessionToken, { ip: clientIp(context) });
    if (resolved) return { kind: "user", user: resolved.user, session: resolved.session, restricted: needsSecondFactorSetup(resolved.user) };
  }
  return null;
}

export const authMiddleware: MiddlewareHandler<AuthEnv> = async (context, next) => {
  const requestPath = context.req.path;
  // /mcp/<token>/… is called by agent programs on this machine; the one-turn token in the URL is its secret.
  if (!authRequired() || requestPath.startsWith("/mcp/")) {
    context.set("principal", { kind: authRequired() ? "token" : "open" });
    return next();
  }
  const principal = resolvePrincipal(context);
  if (principal) context.set("principal", principal);
  // The UI shell (HTML/JS/CSS) is public code without data: it must load so the UI can show the login.
  const isDataPath = /^\/(api|ws|preview|design-systems)(\/|$)/.test(requestPath);
  if ((context.req.method === "GET" && !isDataPath) || publicPaths.some((pattern) => pattern.test(requestPath))) return next();
  if (!principal) return context.json({ error: t("Nicht angemeldet") }, 401);
  if (principal.kind === "user" && principal.restricted && !restrictedAllowedPaths.some((pattern) => pattern.test(requestPath))) {
    return context.json({ error: t("Bitte zuerst die Zwei-Faktor-Anmeldung einrichten."), secondFactorSetupRequired: true }, 403);
  }
  return next();
};

/** Auth errors keep their status; everything else goes to the app's error handler. */
export function authErrorResponse(requestError: unknown, context: Context): Response | null {
  return requestError instanceof AuthError ? context.json({ error: requestError.message }, requestError.status) : null;
}

// ------------------------------------------------------------------ routes

/** Shares and groups preset on the invitation (resources deleted meanwhile are skipped by the rights checks). */
function applyInvitationGrants(userId: string, grants: { shares: { resourceType: string; resourceId: string; level: string }[]; groupIds: string[] }): void {
  for (const share of grants.shares) {
    if (!(resourceTypes as readonly string[]).includes(share.resourceType) || !isAccessLevel(share.level)) continue;
    shareStore.add(share.resourceType as ResourceType, share.resourceId, { subjectType: "user", subjectId: userId, level: share.level });
  }
  for (const groupId of grants.groupIds) if (groupStore.get(groupId)) groupStore.addMember(groupId, userId);
}

export function registerAuthRoutes(app: Hono<AuthEnv>): void {
  setInterval(() => {
    pruneExpired();
    authSessionStore.removeExpired();
  }, 10 * 60_000).unref();

  app.get("/api/auth/state", (context) => {
    const principal = context.get("principal") ?? null;
    const required = authRequired();
    return context.json({
      authRequired: required,
      setupRequired: required && userStore.count() === 0,
      via: principal?.kind ?? null,
      user: principal?.kind === "user" ? userStore.get(principal.user.id) : null,
      secondFactorSetupRequired: principal?.kind === "user" ? principal.restricted : false,
    });
  });

  /** First owner account; needs the access token, only while no user exists. */
  app.post("/api/auth/setup", async (context) => {
    const body = z.object({ accessToken: z.string(), name: z.string(), email: z.string(), password: z.string(), client: clientSchema }).parse(await context.req.json());
    assertNotLocked(context);
    if (!authRequired() || userStore.count() > 0) throw new AuthError(t("Einrichtung ist bereits abgeschlossen"), 403);
    if (!isAccessToken(body.accessToken.trim())) {
      recordFailure(`ip:${clientIp(context)}`);
      throw new AuthError(t("Token ungültig."));
    }
    const owner = await userStore.create({ email: body.email, name: body.name, password: body.password, role: "owner" });
    return issueSession(context, owner, body.client, "setup");
  });

  app.post("/api/auth/login", async (context) => {
    const body = z.object({ email: z.string(), password: z.string(), client: clientSchema }).parse(await context.req.json());
    assertNotLocked(context, body.email);
    const candidate = userStore.findForLogin(body.email);
    const passwordOk = candidate?.passwordHash ? await verifyPassword(body.password, candidate.passwordHash) : (await burnPasswordCheck(body.password), false);
    if (!candidate || !passwordOk || candidate.disabled) {
      recordFailure(`ip:${clientIp(context)}`, `account:${normalizeEmail(body.email)}`);
      audit(context, "login.failed", normalizeEmail(body.email), t("Passwort"));
      throw new AuthError(t("E-Mail oder Passwort falsch."));
    }
    failureBuckets.delete(`account:${normalizeEmail(body.email)}`);
    const { passwordHash: _passwordHash, ...user } = candidate;
    if (user.totpEnabled || user.passkeyCount > 0) {
      pruneExpired();
      const loginId = randomUUID();
      pendingLogins.set(loginId, { userId: user.id, client: body.client, attempts: 0, expiresAt: Date.now() + pendingLifetimeMs });
      return context.json({ ok: false, secondFactor: { loginId, methods: [...(user.totpEnabled ? ["totp"] : []), ...(user.passkeyCount ? ["passkey"] : []), "recovery"] } });
    }
    return issueSession(context, user, body.client);
  });

  /** Second step with a code from the authenticator app or a recovery code. */
  app.post("/api/auth/login/second-factor", async (context) => {
    const body = z.object({ loginId: z.string(), code: z.string() }).parse(await context.req.json());
    const pending = pendingLogins.get(body.loginId);
    if (!pending || pending.expiresAt < Date.now()) throw new AuthError(t("Anmeldung abgelaufen – bitte neu anmelden."));
    const user = userStore.get(pending.userId);
    if (!user || user.disabled) throw new AuthError(t("Anmeldung abgelaufen – bitte neu anmelden."));
    assertNotLocked(context, user.email);
    const code = body.code.trim();
    let accepted = false;
    if (/^\d{3}\s?\d{3}$/.test(code)) {
      const secret = user.totpEnabled ? userStore.totpSecret(user.id) : null;
      const matchedStep = secret ? verifyTotp(secret, code, userStore.totpLastStep(user.id)) : null;
      if (matchedStep !== null) {
        userStore.markTotpStep(user.id, matchedStep);
        accepted = true;
      }
    } else accepted = userStore.useRecoveryCode(user.id, code);
    if (!accepted) {
      recordFailure(`ip:${clientIp(context)}`, `account:${user.email}`);
      audit(context, "login.failed", user.email, t("Zweiter Faktor"), user);
      pending.attempts += 1;
      if (pending.attempts >= 5) pendingLogins.delete(body.loginId);
      throw new AuthError(t("Code ungültig."));
    }
    pendingLogins.delete(body.loginId);
    return issueSession(context, userStore.get(user.id)!, pending.client);
  });

  /** Passkey sign-in: without loginId any passkey of this site (passwordless), with loginId the second factor. */
  app.post("/api/auth/passkey/login-options", async (context) => {
    const body = z.object({ loginId: z.string().optional() }).parse(await context.req.json().catch(() => ({})));
    assertNotLocked(context);
    pruneExpired();
    const pending = body.loginId ? pendingLogins.get(body.loginId) : undefined;
    if (body.loginId && !pending) throw new AuthError(t("Anmeldung abgelaufen – bitte neu anmelden."));
    const { rpID } = relyingParty(context);
    const allowCredentials = pending ? userStore.passkeys(pending.userId).map((passkey) => ({ id: passkey.id, transports: passkey.transports as AuthenticatorTransport[] })) : [];
    const options = await generateAuthenticationOptions({ rpID, allowCredentials, userVerification: "preferred" });
    const ceremonyId = randomUUID();
    pendingCeremonies.set(ceremonyId, { challenge: options.challenge, userId: pending?.userId ?? null, loginId: body.loginId ?? null, expiresAt: Date.now() + pendingLifetimeMs });
    return context.json({ ceremonyId, options });
  });

  app.post("/api/auth/passkey/login", async (context) => {
    const body = z.object({ ceremonyId: z.string(), response: z.record(z.string(), z.unknown()), client: clientSchema }).parse(await context.req.json());
    const ceremony = pendingCeremonies.get(body.ceremonyId);
    pendingCeremonies.delete(body.ceremonyId);
    if (!ceremony || ceremony.expiresAt < Date.now()) throw new AuthError(t("Anmeldung abgelaufen – bitte neu anmelden."));
    assertNotLocked(context);
    const response = body.response as unknown as AuthenticationResponseJSON;
    const passkey = userStore.passkey(response.id);
    const user = passkey ? userStore.get(passkey.userId) : null;
    if (!passkey || !user || user.disabled || (ceremony.userId && ceremony.userId !== passkey.userId)) {
      recordFailure(`ip:${clientIp(context)}`);
      throw new AuthError(t("Passkey unbekannt."));
    }
    const { rpID, origin } = relyingParty(context);
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: ceremony.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: { id: passkey.id, publicKey: toArrayBufferView(passkey.publicKey), counter: passkey.counter, transports: passkey.transports as AuthenticatorTransport[] },
    }).catch(() => null);
    if (!verification?.verified) {
      recordFailure(`ip:${clientIp(context)}`, `account:${user.email}`);
      audit(context, "login.failed", user.email, "Passkey", user);
      throw new AuthError(t("Passkey-Anmeldung fehlgeschlagen."));
    }
    userStore.markPasskeyUsed(passkey.id, verification.authenticationInfo.newCounter);
    const pending = ceremony.loginId ? pendingLogins.get(ceremony.loginId) : undefined;
    if (ceremony.loginId) pendingLogins.delete(ceremony.loginId);
    return issueSession(context, user, pending?.client ?? body.client);
  });

  app.post("/api/auth/logout", (context) => {
    const principal = context.get("principal");
    if (principal?.kind === "user") authSessionStore.end(principal.user.id, principal.session.id);
    deleteCookie(context, sessionCookieName, { path: "/" });
    return context.json({ ok: true });
  });

  // ---------------------------------------------------------------- own account

  app.get("/api/account", (context) => {
    const { user, session } = requireUser(context);
    return context.json({
      user,
      passkeys: userStore.passkeys(user.id).map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt })),
      sessions: authSessionStore.listOf(user.id).map((listedSession) => ({ ...listedSession, current: listedSession.id === session.id })),
      requireSecondFactor: authSettings.read().requireSecondFactor,
    });
  });

  app.put("/api/account", async (context) => {
    const { user } = requireUser(context);
    const body = z.object({ name: z.string().optional(), email: z.string().optional() }).parse(await context.req.json());
    return context.json(userStore.update(user.id, body));
  });

  app.put("/api/account/password", async (context) => {
    const { user, session } = requireUser(context);
    const body = z.object({ currentPassword: z.string(), newPassword: z.string() }).parse(await context.req.json());
    assertNotLocked(context, user.email);
    if (!(await userStore.checkPassword(user.id, body.currentPassword))) {
      recordFailure(`ip:${clientIp(context)}`, `account:${user.email}`);
      throw new AuthError(t("Aktuelles Passwort falsch."), 403);
    }
    await userStore.setPassword(user.id, body.newPassword);
    authSessionStore.endAllOf(user.id, session.id);
    audit(context, "account.password", user.email);
    return context.json({ ok: true });
  });

  const confirmPassword = async (context: Context<AuthEnv>, user: User, password: string) => {
    assertNotLocked(context, user.email);
    if (!(await userStore.checkPassword(user.id, password))) {
      recordFailure(`ip:${clientIp(context)}`, `account:${user.email}`);
      throw new AuthError(t("Passwort falsch."), 403);
    }
  };
  /** Last second factor cannot go while the instance requires one. */
  const assertKeepsSecondFactor = (user: User, removing: "totp" | "passkey") => {
    const remaining = (removing === "totp" ? 0 : Number(user.totpEnabled)) + (removing === "passkey" ? user.passkeyCount - 1 : user.passkeyCount);
    if (authSettings.read().requireSecondFactor && remaining <= 0) throw new Error(t("Auf diesem Server ist ein zweiter Faktor Pflicht – richte zuerst einen anderen ein."));
  };

  app.post("/api/account/totp/setup", async (context) => {
    const { user } = requireUser(context);
    // A session that must set up 2FA has just signed in with the password; others confirm it again.
    if (!needsSecondFactorSetup(user)) await confirmPassword(context, user, z.object({ password: z.string() }).parse(await context.req.json()).password);
    const secret = createTotpSecret();
    userStore.setPendingTotpSecret(user.id, secret);
    return context.json({ secret, uri: totpUri(secret, user.email, `Harnold (${new URL(context.req.url).hostname})`) });
  });

  app.post("/api/account/totp/enable", async (context) => {
    const { user } = requireUser(context);
    const body = z.object({ code: z.string() }).parse(await context.req.json());
    const secret = userStore.totpSecret(user.id);
    const matchedStep = secret ? verifyTotp(secret, body.code, null) : null;
    if (matchedStep === null) throw new Error(t("Code ungültig."));
    audit(context, "account.totp.enable", user.email);
    return context.json({ recoveryCodes: userStore.enableTotp(user.id, matchedStep) });
  });

  app.post("/api/account/totp/disable", async (context) => {
    const { user } = requireUser(context);
    await confirmPassword(context, user, z.object({ password: z.string() }).parse(await context.req.json()).password);
    assertKeepsSecondFactor(user, "totp");
    userStore.disableTotp(user.id);
    audit(context, "account.totp.disable", user.email);
    return context.json({ ok: true });
  });

  app.post("/api/account/recovery-codes", async (context) => {
    const { user } = requireUser(context);
    await confirmPassword(context, user, z.object({ password: z.string() }).parse(await context.req.json()).password);
    if (!user.totpEnabled && !user.passkeyCount) throw new Error(t("Erst einen zweiten Faktor einrichten."));
    return context.json({ recoveryCodes: userStore.regenerateRecoveryCodes(user.id) });
  });

  app.post("/api/account/passkeys/options", async (context) => {
    const { user } = requireUser(context);
    pruneExpired();
    const { rpID } = relyingParty(context);
    const existingPasskeys = userStore.passkeys(user.id);
    const webauthnUserId = userStore.webauthnUserId(user.id) ?? randomBytes(32).toString("base64url");
    const options = await generateRegistrationOptions({
      rpName: "Harnold",
      rpID,
      userName: user.email,
      userDisplayName: user.name,
      userID: toArrayBufferView(textEncoder.encode(webauthnUserId)),
      attestationType: "none",
      excludeCredentials: existingPasskeys.map((passkey) => ({ id: passkey.id, transports: passkey.transports as AuthenticatorTransport[] })),
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    const ceremonyId = randomUUID();
    pendingCeremonies.set(ceremonyId, { challenge: options.challenge, userId: user.id, loginId: null, webauthnUserId, expiresAt: Date.now() + pendingLifetimeMs });
    return context.json({ ceremonyId, options });
  });

  app.post("/api/account/passkeys", async (context) => {
    const { user } = requireUser(context);
    const body = z.object({ ceremonyId: z.string(), response: z.record(z.string(), z.unknown()), name: z.string().default("") }).parse(await context.req.json());
    const ceremony = pendingCeremonies.get(body.ceremonyId);
    pendingCeremonies.delete(body.ceremonyId);
    if (!ceremony || ceremony.userId !== user.id || ceremony.expiresAt < Date.now() || !ceremony.webauthnUserId) throw new Error(t("Zeit abgelaufen – bitte erneut versuchen."));
    const { rpID, origin } = relyingParty(context);
    const verification = await verifyRegistrationResponse({
      response: body.response as unknown as RegistrationResponseJSON,
      expectedChallenge: ceremony.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
    });
    if (!verification.verified || !verification.registrationInfo) throw new Error(t("Passkey konnte nicht gespeichert werden."));
    const { credential } = verification.registrationInfo;
    const recoveryCodes = userStore.addPasskey({
      id: credential.id,
      userId: user.id,
      webauthnUserId: ceremony.webauthnUserId,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports ?? [],
      name: body.name.trim() || "Passkey",
    });
    return context.json({ recoveryCodes });
  });

  app.patch("/api/account/passkeys/:passkeyId", async (context) => {
    const { user } = requireUser(context);
    userStore.renamePasskey(user.id, context.req.param("passkeyId"), z.object({ name: z.string() }).parse(await context.req.json()).name);
    return context.json({ ok: true });
  });

  app.delete("/api/account/passkeys/:passkeyId", (context) => {
    const { user } = requireUser(context);
    if (!userStore.passkeys(user.id).some((passkey) => passkey.id === context.req.param("passkeyId"))) throw new Error(t("Passkey nicht gefunden"));
    assertKeepsSecondFactor(user, "passkey");
    userStore.removePasskey(user.id, context.req.param("passkeyId"));
    return context.json({ ok: true });
  });

  app.delete("/api/account/sessions/:sessionId", (context) => {
    const { user } = requireUser(context);
    authSessionStore.end(user.id, context.req.param("sessionId"));
    return context.json({ ok: true });
  });

  // ---------------------------------------------------------------- admin: people & invitations

  const roleSchema = z.enum(["admin", "member"]);
  /** Admins manage members and admins; only the owner (or the token) touches the owner. */
  const assertCanManage = (actingUser: User | null, target: User) => {
    if (actingUser && target.id === actingUser.id) throw new Error(t("Das eigene Konto bitte unter „Konto“ ändern."));
    if (target.role === "owner") throw new AuthError(t("Der Owner lässt sich nicht ändern."), 403);
  };
  const requireTarget = (userId: string) => {
    const target = userStore.get(userId);
    if (!target) throw new Error(t("Nutzer nicht gefunden"));
    return target;
  };

  app.get("/api/users", (context) => {
    requireAdmin(context);
    const now = Date.now();
    return context.json({ users: userStore.list(), invitations: invitationStore.list().filter((invitation) => invitation.usedAt === null && invitation.expiresAt > now) });
  });

  app.put("/api/users/:userId", async (context) => {
    const { actingUser } = requireAdmin(context);
    const target = requireTarget(context.req.param("userId"));
    assertCanManage(actingUser, target);
    const body = z.object({ name: z.string().optional(), role: roleSchema.optional(), disabled: z.boolean().optional() }).parse(await context.req.json());
    const updated = userStore.update(target.id, body);
    accessChanges.bump();
    const changes = [body.role && body.role !== target.role ? `${t("Rolle")}: ${target.role} → ${body.role}` : "", body.disabled !== undefined && body.disabled !== target.disabled ? (body.disabled ? t("deaktiviert") : t("aktiviert")) : ""].filter(Boolean);
    if (changes.length) audit(context, "user.update", target.email, changes.join(", "));
    return context.json(updated);
  });

  app.delete("/api/users/:userId", (context) => {
    const { actingUser } = requireAdmin(context);
    const target = requireTarget(context.req.param("userId"));
    assertCanManage(actingUser, target);
    userStore.remove(target.id);
    shareStore.removeSubject("user", target.id);
    groupStore.removeUser(target.id);
    audit(context, "user.delete", target.email);
    return context.json({ ok: true });
  });

  app.post("/api/users/:userId/reset-link", async (context) => {
    const { actingUser } = requireAdmin(context);
    const target = requireTarget(context.req.param("userId"));
    assertCanManage(actingUser, target);
    const body = z.object({ validityHours: z.number().int().min(1).max(24 * 30).default(24) }).parse(await context.req.json().catch(() => ({})));
    const { token, invitation } = invitationStore.create({ kind: "reset", userId: target.id, validityHours: body.validityHours, createdBy: actingUser?.id ?? "" });
    audit(context, "user.reset_link", target.email);
    return context.json({ token, expiresAt: invitation.expiresAt });
  });

  app.post("/api/users/:userId/reset-second-factors", (context) => {
    const { actingUser } = requireAdmin(context);
    const target = requireTarget(context.req.param("userId"));
    assertCanManage(actingUser, target);
    userStore.resetSecondFactors(target.id);
    authSessionStore.endAllOf(target.id);
    audit(context, "user.reset_second_factors", target.email);
    return context.json({ ok: true });
  });

  /** Owner hands over; the previous owner becomes admin. */
  app.post("/api/users/:userId/transfer-ownership", (context) => {
    const principal = context.get("principal");
    const actingUser = principal?.kind === "user" ? principal.user : null;
    if (actingUser && actingUser.role !== "owner") throw new AuthError(t("Nur der Owner kann das."), 403);
    const target = requireTarget(context.req.param("userId"));
    if (target.disabled) throw new Error(t("Konto ist deaktiviert"));
    for (const owner of userStore.list().filter((user) => user.role === "owner")) userStore.update(owner.id, { role: "admin" });
    const newOwner = userStore.update(target.id, { role: "owner" });
    accessChanges.bump();
    audit(context, "user.transfer_ownership", target.email);
    return context.json(newOwner);
  });

  app.post("/api/invitations", async (context) => {
    const { actingUser, actingRole } = requireAdmin(context);
    const body = z
      .object({
        role: roleSchema.default("member"),
        note: z.string().default(""),
        validityHours: z.number().int().min(1).max(24 * 365).optional(),
        /** Shares and groups the new person gets right away. */
        shares: z.array(z.object({ resourceType: z.enum(resourceTypes), resourceId: z.string().min(1), level: z.enum(accessLevels) })).max(200).default([]),
        groupIds: z.array(z.string()).max(100).default([]),
      })
      .parse(await context.req.json());
    for (const groupId of body.groupIds) if (!groupStore.get(groupId)) throw new Error(t("Gruppe nicht gefunden"));
    if (body.role === "admin" && actingRole === "member") throw new AuthError(t("Nur für Admins"), 403);
    const { token, invitation } = invitationStore.create({
      kind: "invite",
      role: body.role,
      note: body.note,
      validityHours: body.validityHours ?? authSettings.read().invitationValidityHours,
      createdBy: actingUser?.id ?? "",
      grants: { shares: body.shares, groupIds: body.groupIds },
    });
    audit(context, "invitation.create", body.note || body.role, `${t("Rolle")}: ${body.role}`);
    return context.json({ token, invitation });
  });

  app.delete("/api/invitations/:invitationId", (context) => {
    requireAdmin(context);
    invitationStore.remove(context.req.param("invitationId"));
    return context.json({ ok: true });
  });

  app.get("/api/auth/settings", (context) => {
    requireAdmin(context);
    return context.json(authSettings.read());
  });

  app.put("/api/auth/settings", async (context) => {
    requireAdmin(context);
    const body = z.object({ requireSecondFactor: z.boolean().optional(), invitationValidityHours: z.number().int().min(1).max(24 * 365).optional() }).parse(await context.req.json());
    if (body.requireSecondFactor !== undefined && body.requireSecondFactor !== authSettings.read().requireSecondFactor) audit(context, "auth.settings", "", `${t("Zweiter Faktor Pflicht")}: ${body.requireSecondFactor ? t("ja") : t("nein")}`);
    return context.json(authSettings.write(body));
  });

  // ---------------------------------------------------------------- invitation / reset links (public)

  app.get("/api/invitations/open/:token", (context) => {
    assertNotLocked(context);
    const invitation = invitationStore.findOpen(context.req.param("token"));
    if (!invitation) {
      recordFailure(`ip:${clientIp(context)}`);
      throw new AuthError(t("Link ungültig oder abgelaufen."), 403);
    }
    const resetUser = invitation.kind === "reset" && invitation.userId ? userStore.get(invitation.userId) : null;
    return context.json({ kind: invitation.kind, role: invitation.role, note: invitation.note, expiresAt: invitation.expiresAt, email: resetUser?.email ?? null, name: resetUser?.name ?? null });
  });

  app.post("/api/invitations/open/:token", async (context) => {
    assertNotLocked(context);
    const invitation = invitationStore.findOpen(context.req.param("token"));
    if (!invitation) {
      recordFailure(`ip:${clientIp(context)}`);
      throw new AuthError(t("Link ungültig oder abgelaufen."), 403);
    }
    const body = z.object({ name: z.string().default(""), email: z.string().default(""), password: z.string(), client: clientSchema }).parse(await context.req.json());
    if (invitation.kind === "reset") {
      const user = invitation.userId ? userStore.get(invitation.userId) : null;
      if (!user || user.disabled) throw new AuthError(t("Link ungültig oder abgelaufen."), 403);
      await userStore.setPassword(user.id, body.password);
      invitationStore.markUsed(invitation.id);
      authSessionStore.endAllOf(user.id);
      // With 2FA the reset does not sign in – the second factor is still needed at the login.
      audit(context, "account.password_reset", user.email, "", user);
      if (user.totpEnabled || user.passkeyCount) return context.json({ ok: true, signInRequired: true });
      return issueSession(context, user, body.client);
    }
    const user = await userStore.create({ email: body.email, name: body.name, password: body.password, role: invitation.role });
    invitationStore.markUsed(invitation.id);
    applyInvitationGrants(user.id, invitation.grants);
    return issueSession(context, user, body.client, "invitation.accept");
  });
}
