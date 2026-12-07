import { randomBytes } from "node:crypto";
import { auth, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { database } from "./db.ts";
import { decryptSecret, encryptSecret } from "./secrets.ts";
import { eventHub } from "./events.ts";
import { t } from "./i18n.ts";

/**
 * OAuth for remote MCP servers (Notion, Linear …): Harnold signs in itself (discovery, dynamic client
 * registration, PKCE), stores the tokens encrypted per server and passes them to every agent program
 * as an `Authorization` header – refreshed shortly before they expire.
 */
type StoredOAuth = {
  redirectUrl: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  /** Epoch ms; absent when the server sends no `expires_in`. */
  expiresAt?: number;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
};

type OAuthServer = { id: string; url: string; transport: string };

export type McpOAuthStatus = { connected: boolean; expiresAt: number | null };

const pendingStates = new Map<string, { serverId: string; expiresAt: number }>();
const pendingLifetimeMs = 15 * 60_000;
const refreshMarginMs = 2 * 60_000;
const refreshesInFlight = new Map<string, Promise<void>>();

function readStored(serverId: string): StoredOAuth | null {
  const row = database.prepare("SELECT oauth FROM mcp_servers WHERE id = ?").get(serverId) as { oauth?: string } | undefined;
  if (!row?.oauth) return null;
  try {
    return JSON.parse(decryptSecret(row.oauth)) as StoredOAuth;
  } catch {
    return null;
  }
}

function writeStored(serverId: string, stored: StoredOAuth | null): void {
  database.prepare("UPDATE mcp_servers SET oauth = ? WHERE id = ?").run(stored ? encryptSecret(JSON.stringify(stored)) : "", serverId);
}

class StoredOAuthProvider implements OAuthClientProvider {
  authorizationUrl: URL | null = null;

  private readonly serverId: string;
  private readonly stored: StoredOAuth;
  private readonly stateValue?: string;

  constructor(serverId: string, stored: StoredOAuth, stateValue?: string) {
    this.serverId = serverId;
    this.stored = stored;
    this.stateValue = stateValue;
  }

  private persist(): void {
    writeStored(this.serverId, this.stored);
  }

  get redirectUrl(): string {
    return this.stored.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Harnold",
      redirect_uris: [this.stored.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return this.stateValue ?? randomBytes(16).toString("hex");
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.stored.clientInformation;
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    this.stored.clientInformation = clientInformation;
    this.persist();
  }

  tokens(): OAuthTokens | undefined {
    return this.stored.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.stored.tokens = tokens;
    this.stored.expiresAt = tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined;
    this.stored.codeVerifier = undefined;
    this.persist();
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.authorizationUrl = authorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.stored.codeVerifier = codeVerifier;
    this.persist();
  }

  codeVerifier(): string {
    if (!this.stored.codeVerifier) throw new Error(t("Anmeldung abgelaufen – bitte erneut verbinden"));
    return this.stored.codeVerifier;
  }

  saveDiscoveryState(discoveryState: OAuthDiscoveryState): void {
    this.stored.discoveryState = discoveryState;
    this.persist();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.stored.discoveryState;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "client") this.stored.clientInformation = undefined;
    if (scope === "all" || scope === "tokens") {
      this.stored.tokens = undefined;
      this.stored.expiresAt = undefined;
    }
    if (scope === "all" || scope === "verifier") this.stored.codeVerifier = undefined;
    if (scope === "all" || scope === "discovery") this.stored.discoveryState = undefined;
    this.persist();
  }
}

export const mcpOAuth = {
  status(serverId: string): McpOAuthStatus {
    const stored = readStored(serverId);
    return { connected: Boolean(stored?.tokens?.access_token), expiresAt: stored?.expiresAt ?? null };
  },

  /** Starts the browser sign-in; returns the URL to open (or `null` when a refresh already did it). */
  async start(server: OAuthServer, redirectUrl: string): Promise<{ authorizationUrl: string | null }> {
    if (server.transport === "stdio") throw new Error(t("Anmeldung nur für HTTP/SSE-Server"));
    const previous = readStored(server.id);
    // A client registered for another callback address (other Harnold URL) cannot be reused.
    const stored: StoredOAuth = {
      redirectUrl,
      clientInformation: previous?.redirectUrl === redirectUrl ? previous.clientInformation : undefined,
      discoveryState: previous?.discoveryState,
    };
    for (const [state, pending] of pendingStates) if (pending.expiresAt < Date.now() || pending.serverId === server.id) pendingStates.delete(state);
    const state = randomBytes(24).toString("hex");
    const provider = new StoredOAuthProvider(server.id, stored, state);
    const authResult = await auth(provider, { serverUrl: server.url });
    if (authResult === "AUTHORIZED" || !provider.authorizationUrl) {
      eventHub.publish({ type: "integrations_changed" });
      return { authorizationUrl: null };
    }
    pendingStates.set(state, { serverId: server.id, expiresAt: Date.now() + pendingLifetimeMs });
    return { authorizationUrl: provider.authorizationUrl.toString() };
  },

  /** Server id of a pending sign-in; each state is valid once. */
  consumeState(state: string): string | null {
    const pending = pendingStates.get(state);
    pendingStates.delete(state);
    return pending && pending.expiresAt >= Date.now() ? pending.serverId : null;
  },

  async complete(server: OAuthServer, authorizationCode: string): Promise<void> {
    const stored = readStored(server.id);
    if (!stored) throw new Error(t("Anmeldung abgelaufen – bitte erneut verbinden"));
    await auth(new StoredOAuthProvider(server.id, stored), { serverUrl: server.url, authorizationCode });
    eventHub.publish({ type: "integrations_changed" });
  },

  disconnect(serverId: string): void {
    writeStored(serverId, null);
    eventHub.publish({ type: "integrations_changed" });
  },

  /** Current access token, refreshed first when it is about to expire. `null` = not signed in. */
  async accessToken(server: OAuthServer): Promise<string | null> {
    const stored = readStored(server.id);
    if (!stored?.tokens?.access_token) return null;
    const expiresSoon = stored.expiresAt !== undefined && stored.expiresAt - Date.now() < refreshMarginMs;
    if (!expiresSoon || !stored.tokens.refresh_token) return stored.tokens.access_token;
    // One refresh per server at a time: rotating refresh tokens are only valid once.
    let refresh = refreshesInFlight.get(server.id);
    if (!refresh) {
      refresh = auth(new StoredOAuthProvider(server.id, stored), { serverUrl: server.url })
        .then(() => undefined)
        // Network or server trouble: keep the old token, the server answers 401 if it is really invalid.
        .catch(() => undefined)
        .finally(() => refreshesInFlight.delete(server.id));
      refreshesInFlight.set(server.id, refresh);
    }
    await refresh;
    return readStored(server.id)?.tokens?.access_token ?? null;
  },
};

export const oauthCallbackPage = (succeeded: boolean, message: string): string => `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Harnold</title>
<style>body{font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#faf9f7;color:#1a1a1a}
main{text-align:center;max-width:420px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{margin:0;color:#666}</style></head>
<body><main><h1>${succeeded ? "✓ " : ""}${escapeHtml(succeeded ? t("Verbunden") : t("Anmeldung fehlgeschlagen"))}</h1><p>${escapeHtml(message)}</p></main>
<script>try{window.opener&&window.opener.postMessage({type:"harnold-mcp-oauth"},"*")}catch(e){}${succeeded ? "setTimeout(function(){window.close()},1200)" : ""}</script>
</body></html>`;

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
