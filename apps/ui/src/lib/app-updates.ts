import { useEffect, useState } from "react";
import { accessToken, coreBaseUrl } from "@/api";

/** App version and updates: desktop (Tauri commands in updates.rs) installs itself, a Docker server only reports a newer release. */
type TauriInternals = { invoke: <Result>(command: string, args?: Record<string, unknown>) => Promise<Result> };
/** imageReady = false: released, but the Docker image is still being built – not installable yet. */
export type AvailableUpdate = { version: string; notes: string | null; imageReady: boolean };

const tauriInternals = () => (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;

export const appVersion = __HARNOLD_VERSION__;
/** Desktop app: updates install themselves. Docker server: the UI only reports; the update runs on the server. */
export type UpdateMode = "desktop" | "docker";
type ServerUpdateInfo = { deployment: string; latest: { version: string; notes: string | null; url: string } | null; imageReady?: boolean; canInstall?: boolean };

export const updatesSupported = () => Boolean(tauriInternals());

let serverInfoRequest: Promise<ServerUpdateInfo | null> | null = null;
/** Background: one shared request, failures count as "nothing known". Forced (button): always live, failures are thrown. */
function loadServerInfo(forceRefresh = false): Promise<ServerUpdateInfo | null> {
  if (forceRefresh) {
    const freshRequest = fetch(`${coreBaseUrl}/api/update-check?fresh=1&at=${Date.now()}`, { cache: "no-store", headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} }).then(async (response) => {
      const body = (await response.json().catch(() => null)) as (ServerUpdateInfo & { error?: string }) | null;
      if (!response.ok || !body) throw new Error(body?.error ?? `HTTP ${response.status}`);
      return body;
    });
    serverInfoRequest = freshRequest.catch(() => null);
    return freshRequest;
  }
  serverInfoRequest ??= fetch(`${coreBaseUrl}/api/update-check`, { cache: "no-store", headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} })
    .then((response) => (response.ok ? (response.json() as Promise<ServerUpdateInfo>) : null))
    .catch(() => null);
  return serverInfoRequest;
}

/** True when `candidate` is a higher MAJOR.MINOR.PATCH than `current`. */
const isNewerVersion = (candidate: string, current: string): boolean => {
  const candidateParts = candidate.split(".").map(Number);
  const currentParts = current.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (candidateParts[index] ?? 0) - (currentParts[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
};

export async function checkForUpdate(): Promise<AvailableUpdate | null> {
  const internals = tauriInternals();
  if (internals) {
    const desktopUpdate = await internals.invoke<Omit<AvailableUpdate, "imageReady"> | null>("check_for_update");
    return desktopUpdate ? { ...desktopUpdate, imageReady: true } : null;
  }
  const info = await loadServerInfo(true);
  if (info?.deployment !== "docker" || !info.latest || !isNewerVersion(info.latest.version, appVersion)) return null;
  return { version: info.latest.version, notes: info.latest.notes, imageReady: info.imageReady !== false };
}

/** Docker server with an update service: the "Update" button works there, otherwise the UI shows the command. */
export const useCanInstallOnServer = (): boolean => {
  const [canInstall, setCanInstall] = useState(false);
  useEffect(() => {
    let active = true;
    void loadServerInfo().then((info) => active && setCanInstall(Boolean(info?.canInstall)));
    return () => {
      active = false;
    };
  }, []);
  return canInstall;
};

/** null = not reachable. `instanceId` changes with every start of the server process (undefined: signed out). */
type ServerState = { instanceId?: string } | null;

/** The timeout matters: a request caught by the restart may otherwise hang and block the waiting loop. */
const readServerState = (): Promise<ServerState> =>
  fetch(`${coreBaseUrl}/api/auth/check?at=${Date.now()}`, {
    cache: "no-store",
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
    signal: AbortSignal.timeout(5000),
  })
    .then(async (response): Promise<ServerState> => {
      if (response.status === 401) return {}; // back up, but signed out: the login gate shows after the reload
      return response.ok ? ((await response.json()) as { instanceId?: string }) : null;
    })
    .catch(() => null);

/** Desktop: downloads, installs and restarts the app. Docker server: asks the update service, waits for the restart and reloads. Resolves only on error (rejects). */
export async function installUpdate(): Promise<void> {
  const internals = tauriInternals();
  if (internals) return void (await internals.invoke("install_update"));
  const instanceIdBefore = (await readServerState())?.instanceId;
  const response = await fetch(`${coreBaseUrl}/api/update-install`, { method: "POST", headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {} });
  if (!response.ok) throw new Error(((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${response.status}`);
  // The update service swaps the container. That can be quicker than our polling, so a new instance counts as well as a seen outage.
  const deadline = Date.now() + 10 * 60 * 1000;
  let wentDown = false;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const serverState = await readServerState();
    if (!serverState) wentDown = true;
    else if (wentDown || (instanceIdBefore && serverState.instanceId && serverState.instanceId !== instanceIdBefore)) return void location.reload();
  }
  throw new Error("Das Update dauert ungewöhnlich lange. Prüfe den Server.");
}

/** How updates work here: null in plain local/dev setups (nothing to check). */
export function useUpdateMode(): UpdateMode | null {
  const [mode, setMode] = useState<UpdateMode | null>(updatesSupported() ? "desktop" : null);
  useEffect(() => {
    if (updatesSupported()) return;
    let active = true;
    void loadServerInfo().then((info) => active && setMode(info?.deployment === "docker" ? "docker" : null));
    return () => {
      active = false;
    };
  }, []);
  return mode;
}

let backgroundCheck: Promise<AvailableUpdate | null> | null = null;

/** Newer version found by one quiet check per app start; shared by sidebar and settings. */
export function useAvailableUpdate(): AvailableUpdate | null {
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null);
  useEffect(() => {
    // Only announce what can be installed (a Docker image still being built is not).
    backgroundCheck ??= checkForUpdate()
      .then((update) => (update?.imageReady ? update : null))
      .catch(() => null);
    let active = true;
    void backgroundCheck.then((update) => active && setAvailableUpdate(update));
    return () => {
      active = false;
    };
  }, []);
  return availableUpdate;
}
