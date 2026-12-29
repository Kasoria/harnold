import { agentBackendSettings, defaultAgentBackendId, type AgentBackendId } from "../agent-backend-settings.ts";
import { eventHub } from "../events.ts";
import { sessionStore } from "../db.ts";
import { claudeCodeBackend } from "./claude-code.ts";
import { codexBackend } from "./codex.ts";
import { nativeBackend } from "./native/index.ts";
import type { AgentBackend, BackendStatus } from "./types.ts";

const backends: Record<AgentBackendId, AgentBackend> = { "claude-code": claudeCodeBackend, codex: codexBackend, native: nativeBackend };

export type AgentBackendsView = { activeId: AgentBackendId; backends: BackendStatus[] };

/** The agent programs Harnold can drive; which one runs is a setting (and an environment may override it). */
export const agentBackends = {
  get: (backendId: AgentBackendId | null | undefined): AgentBackend => backends[backendId ?? defaultAgentBackendId] ?? backends[defaultAgentBackendId],
  active: (): AgentBackend => backends[agentBackendSettings.read()],
  list: (): AgentBackend[] => Object.values(backends),

  async view(forceRefresh = false): Promise<AgentBackendsView> {
    const statuses = await Promise.all(Object.values(backends).map(async (backend) => {
      try {
        return { ...(await backend.status(forceRefresh)), defaultModel: backend.defaultModel() };
      } catch (error) {
        console.warn("Agent status unavailable", backend.id, error);
        return { id: backend.id, name: backend.name, ready: false, runtime: null, capabilities: backend.capabilities };
      }
    }));
    return { activeId: agentBackendSettings.read(), backends: statuses };
  },

  setActive(backendId: AgentBackendId): void {
    agentBackendSettings.write(backendId);
    sessionStore.clearPickedBackends();
    eventHub.publish({ type: "claude_auth_changed" });
  },
};
