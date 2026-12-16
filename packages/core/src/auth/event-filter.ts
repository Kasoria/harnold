import { sessionStore } from "../db.ts";
import type { ServerEvent } from "../events.ts";
import { accessChanges, type Access } from "./access.ts";

/**
 * Per connection: which live events a person receives. Conversation events only for conversations they see,
 * project events only for projects they see; plain "something changed" signals go to everyone (the client
 * reloads through the API, which filters). Rights and visibility are cached until they change.
 */
export function canReceiveEvent(readAccess: () => Access): (serverEvent: ServerEvent) => boolean {
  let access = readAccess();
  let seenVersion = accessChanges.version();
  const sessionVisibility = new Map<string, boolean>();
  const currentAccess = () => {
    if (seenVersion !== accessChanges.version()) {
      seenVersion = accessChanges.version();
      access = readAccess();
      sessionVisibility.clear();
    }
    return access;
  };
  const seesSession = (sessionId: string) => {
    const cached = sessionVisibility.get(sessionId);
    if (cached !== undefined) return cached;
    const session = sessionStore.get(sessionId);
    const visible = Boolean(session && currentAccess().canSeeSession(session));
    sessionVisibility.set(sessionId, visible);
    return visible;
  };
  return (serverEvent) => {
    const eventAccess = currentAccess();
    if (eventAccess.full) return true;
    // A moved or re-listed conversation may change who sees it.
    if (serverEvent.type === "sessions_changed" || serverEvent.type === "session_moved") sessionVisibility.clear();
    switch (serverEvent.type) {
      case "session_moved":
        return eventAccess.can("project", serverEvent.fromProjectId, "view") || eventAccess.can("project", serverEvent.toProjectId, "view");
      case "sessions_changed":
      case "files_changed":
        return eventAccess.can("project", serverEvent.projectId, "view");
      case "file_activity":
        return seesSession(serverEvent.sessionId);
      case "task_run_finished":
        return eventAccess.can("task", serverEvent.taskId, "view") && seesSession(serverEvent.sessionId);
      case "memory_changed":
        return !serverEvent.projectId || eventAccess.can("project", serverEvent.projectId, "view");
      default:
        return "sessionId" in serverEvent ? seesSession(serverEvent.sessionId) : true;
    }
  };
}
