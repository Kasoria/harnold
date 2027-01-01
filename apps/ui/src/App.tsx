import { ProjectLinkContext } from "@/components/project-link";
import { resolveProjectLink, type LinkSource } from "@/lib/project-link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "@/components/error-boundary";
import { useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { api, connectEvents } from "@/api";
import { recordFileActivity } from "@/lib/file-activity";
import type { BackgroundTask, EffortLevel, TeamAgent, Attachment, SessionReference, Channel, MailInbox, ChatItem, AgentBackendsView, ClaudeAuthStatus, CodexStatus, ProvidersView, DesignSystemLinkTarget, Environment, PermissionMode, PermissionRequest, Project, QueuedMessage, ServerEvent, Session, Task, VoiceSettingsView, AgentBackendId } from "@/types";
import { cn } from "@/lib/utils";
import { safeStorage } from "@/lib/storage";
import { useTheme } from "@/hooks/use-theme";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { MobileNavContext, useIsMobile } from "@/lib/mobile";
import { AppSidebar, featureScreens } from "@/components/app-sidebar";
import { CommandPalette, type PaletteCommand } from "@/components/command-palette";
import { ChatPane } from "@/components/chat/chat-pane";
import { WorkspacePane } from "@/components/workspace/workspace-pane";
import { NewProjectDialog } from "@/components/new-project-dialog";
import type { SessionStatus } from "@/components/status-dot";
import { routePath, useHashRoute, type ScreenName } from "@/hooks/use-hash-route";
import { SettingsScreen, settingsSectionNames, type SettingsSection } from "@/screens/settings-screen";
import { DesignSystemsScreen } from "@/screens/design-systems-screen";
import { EnvironmentsScreen } from "@/screens/environments-screen";
import { TodayScreen } from "@/screens/today-screen";
import { AgentOnboarding } from "@/components/agent-connection";
import { modelsForBackend, setActiveModels, setClaudeModels } from "@/components/model-select";
import { setAgentBackendsView } from "@/lib/agent-backends";
import { setAgentModelSources } from "@/lib/model-sources";
import { TasksScreen } from "@/screens/tasks-screen";
import { MemoryScreen, type MemorySelection } from "@/screens/memory-screen";
import { FilesScreen } from "@/screens/files-screen";
import { IntegrationsScreen, type IntegrationsTab } from "@/screens/integrations-screen";
import { ChannelsScreen, channelStatusDot } from "@/screens/channels-screen";
import { MailScreen } from "@/screens/mail-screen";
import { Button } from "@/components/ui/button";
import type { InheritedModel } from "@/components/model-select";
import type { AgentRole, AgentRoleSettings } from "@/types";
import { permissionModeChangedEvent } from "@/components/chat/composer";
import { ConfirmDialogHost, confirmAction, confirmWithOption } from "@/components/confirm-dialog";
import { formatFileSize } from "@/components/chat/attachment-views";
import { summarizeToolInput } from "@/components/chat/tool-group";
import { ProjectIconDialog } from "@/components/project-icon-dialog";
import { TextPromptDialogHost, askForText } from "@/components/text-prompt-dialog";
import { ShareDialogHost, openShareDialog } from "@/components/share-dialog";
import { mayManage, usePermissions } from "@/components/auth/auth-gate";
import { rightsApi } from "@/api";
import { FolderPickerDialogHost } from "@/components/folder-picker-dialog";
import type { MenuAction } from "@/components/action-menu";
import { Copy, Eye, FolderOpen, FolderInput, FolderPlus, Layers, Lock, MessageSquarePlus, Keyboard, Moon, PanelRight, Pencil, Settings, Share2, Smile, Sun, Trash2, UserPlus, Users, Zap } from "lucide-react";
import { TeamScreen } from "@/screens/team-screen";
import { conversationMembers, conversationRootId, latestVersionId } from "@/lib/session-versions";
import { systemSpeechAvailable } from "@/lib/system-speech";
import { t } from "@/lib/i18n";
import { AppVersionBadge } from "@/components/app-version-badge";
import { Toaster } from "@/components/toaster";
import { PermissionPipHost } from "@/components/chat/permission-pip";
import { askForNotificationPermissionOnFirstClick, notifyPermissionRequest, setAppBadgeCount } from "@/lib/permission-alerts";
import { toast } from "@/lib/toast";
import { useGlobalShortcuts } from "@/hooks/use-shortcuts";
import { formatCombo, useShortcutBindings, type ShortcutId } from "@/lib/shortcuts";

const panelAnimationMs = 260;
/** A chat counts as "recently active" (blue dot) this long after its last activity. */
const recentActivityWindowMs = 30 * 60_000;
const activeEnvironmentStorageKey = "harnold.activeEnvironment";

export function App() {
  const permissions = usePermissions();
  const { themePreference, setThemePreference, resolvedTheme } = useTheme();

  const [projects, setProjects] = useState<Project[]>([]);
  const [sessionsByProjectId, setSessionsByProjectId] = useState<Record<string, Session[]>>({});
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<string>>(new Set());
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [chatItems, setChatItems] = useState<ChatItem[]>([]);
  const [streamingDraft, setStreamingDraft] = useState("");
  const [streamingThinking, setStreamingThinking] = useState("");
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(new Set());
  const [permissionRequests, setPermissionRequests] = useState<PermissionRequest[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [liveContextTokens, setLiveContextTokens] = useState<number | null>(null);
  /** Live status of the open session's turn (retry, compacting, subagent progress). */
  const [agentStatus, setAgentStatus] = useState<string | null>(null);
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([]);
  const [fileChangeCounter, setFileChangeCounter] = useState(0);
  const [lastChangedPaths, setLastChangedPaths] = useState<string[]>([]);
  const [composerInsertion, setComposerInsertion] = useState<{ text: string; nonce: number } | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [inboxes, setInboxes] = useState<MailInbox[]>([]);
  const [memoryChangeCounter, setMemoryChangeCounter] = useState(0);
  const [integrationsChangeCounter, setIntegrationsChangeCounter] = useState(0);
  const [designSystemsChangeCounter, setDesignSystemsChangeCounter] = useState(0);
  const [claudeStatus, setClaudeStatus] = useState<ClaudeAuthStatus | null>(null);
  const [providers, setProviders] = useState<ProvidersView | null>(null);
  const [agentBackends, setAgentBackends] = useState<AgentBackendsView | null>(null);
  const [codexStatus, setCodexStatus] = useState<CodexStatus | null>(null);
  const [onboardingVisible, setOnboardingVisible] = useState(false);
  const [environments, setEnvironments] = useState<Environment[]>([]);
  const [teamAgents, setTeamAgents] = useState<TeamAgent[]>([]);
  const [todayReloadCounter, setTodayReloadCounter] = useState(0);
  const [defaultModel, setDefaultModel] = useState("claude-opus-5-5");
  const [agentRoles, setAgentRoles] = useState<AgentRoleSettings>({ chat: { backendId: null, model: null }, automation: { backendId: null, model: null } });
  const [activeEnvironmentId, setActiveEnvironmentId] = useState<string | null>(() => safeStorage.getItem(activeEnvironmentStorageKey));
  const [newProjectDialogOpen, setNewProjectDialogOpen] = useState(false);
  const [iconDialogProject, setIconDialogProject] = useState<Project | null>(null);
  const [linkedFile, setLinkedFile] = useState<{ projectId: string; root: string; path: string } | null>(null);
  /** Project shown in the memory screen; follows the active project until picked there. */
  const [memoryProjectId, setMemoryProjectId] = useState<string | null>(null);
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettingsView | null>(null);
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const [panelsAnimating, setPanelsAnimating] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  const workspacePanelRef = usePanelRef();
  const sidebarPanelRef = usePanelRef();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: "harnold-shell-v2", storage: safeStorage });
  const { defaultLayout: mainDefaultLayout, onLayoutChanged: onMainLayoutChanged } = useDefaultLayout({ id: "harnold-main", storage: safeStorage });
  const { route, navigate } = useHashRoute();
  const isMobile = useIsMobile();
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileWorkspaceOpen, setMobileWorkspaceOpen] = useState(false);
  const mobileNavigation = useMemo(() => ({ openNavigation: () => setMobileNavOpen(true) }), []);
  // Back/forward or a link changed the screen: the drawer has done its job.
  useEffect(() => setMobileNavOpen(false), [route]);

  const workspaceOpenRef = useRef(true);
  const sessionReferenceForRef = useRef<(sessionId: string) => SessionReference | null>(() => null);
  const openSessionFromScreenRef = useRef<(projectId: string, sessionId: string) => void>(() => {});
  const openWorkspaceRef = useRef<() => void>(() => undefined);
  const [liveConnected, setLiveConnected] = useState(true);
  const activeIdsRef = useRef({ activeProjectId, activeSessionId });
  activeIdsRef.current = { activeProjectId, activeSessionId };
  const environmentsRef = useRef(environments);
  environmentsRef.current = environments;

  const reportError = useCallback((unknownError: unknown) => toast.error(unknownError), []);

  const refreshTasks = useCallback(() => api.listTasks().then(setTasks).catch(reportError), [reportError]);
  const refreshChannels = useCallback(() => api.listChannels().then(setChannels).catch(reportError), [reportError]);
  const refreshMail = useCallback(() => api.listMail().then(setInboxes).catch(reportError), [reportError]);
  const refreshTeam = useCallback(() => api.listTeam().then(setTeamAgents).catch(reportError), [reportError]);
  const refreshEnvironments = useCallback(
    () =>
      api
        .listEnvironments()
        .then((loadedEnvironments) => {
          setEnvironments(loadedEnvironments);
          setActiveEnvironmentId((previous) => (previous && loadedEnvironments.some((environment) => environment.id === previous) ? previous : null));
        })
        .catch(reportError),
    [reportError],
  );

  useEffect(() => {
    if (activeEnvironmentId) safeStorage.setItem(activeEnvironmentStorageKey, activeEnvironmentId);
    else safeStorage.removeItem(activeEnvironmentStorageKey);
  }, [activeEnvironmentId]);

  // A reconnect can miss both turn endings and approvals. Keep events received while
  // the Core snapshot is in flight so a slow response cannot undo a newer change.
  const pendingSync = useRef<{
    turns: Map<string, boolean>;
    permissions: Map<string, PermissionRequest | null>;
  } | null>(null);
  const syncLiveState = useCallback(async () => {
    const changes = { turns: new Map<string, boolean>(), permissions: new Map<string, PermissionRequest | null>() };
    pendingSync.current = changes;
    try {
      const overview = await api.readToday().catch(async () => {
        // The socket may reconnect before HTTP requests succeed after wake.
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
        return pendingSync.current === changes ? api.readToday() : null;
      });
      if (!overview || pendingSync.current !== changes) return;
      const running = new Set(overview.running.map((session) => session.sessionId));
      for (const [sessionId, isRunning] of changes.turns) {
        if (isRunning) running.add(sessionId);
        else running.delete(sessionId);
      }
      const waiting = new Map<string, PermissionRequest>(overview.waiting.map((request) => [request.requestId, request]));
      for (const [requestId, request] of changes.permissions) {
        if (request) waiting.set(requestId, request);
        else waiting.delete(requestId);
      }
      setRunningSessionIds(running);
      setPermissionRequests([...waiting.values()]);
    } catch (error) {
      if (pendingSync.current === changes) reportError(error);
    } finally {
      if (pendingSync.current === changes) pendingSync.current = null;
    }
  }, [reportError]);

  useEffect(() => {
    void refreshTasks();
    void refreshChannels();
    void refreshMail();
    void refreshEnvironments();
    void refreshTeam();
    api.readDefaultModel().then((modelSettings) => setDefaultModel(modelSettings.defaultModel)).catch(reportError);
    api.readAgentRoles().then(setAgentRoles).catch(() => undefined);
    api.readProviders().then(setProviders).catch(reportError);
    api.readVoiceSettings().then(setVoiceSettings).catch(reportError);
    api.readCodexStatus().then(setCodexStatus).catch(() => undefined);
    const claudeStatusRequest = api.readClaudeStatus().then((status) => {
      setClaudeStatus(status);
      return status;
    }).catch(() => null);
    api.readAgentBackends()
      .then(async (loadedBackends) => {
        setAgentBackends(loadedBackends);
        const activeBackend = loadedBackends.backends.find((backend) => backend.id === loadedBackends.activeId);
        // Unknown Claude CLI state (status failed) is no reason to block – the agent reports real auth errors itself.
        if (activeBackend && !activeBackend.ready && !(activeBackend.id === "claude-code" && (await claudeStatusRequest)?.cliError)) setOnboardingVisible(true);
      })
      .catch(reportError);
  }, [refreshTasks, refreshChannels, refreshMail, refreshEnvironments]);

  const refreshSessions = useCallback(
    (projectId: string) =>
      api
        .listSessions(projectId)
        .then((loadedSessions) => {
          setSessionsByProjectId((previous) => ({ ...previous, [projectId]: loadedSessions }));
        })
        .catch(reportError),
    [reportError],
  );

  useEffect(() => {
    api
      .listProjects()
      .then((loadedProjects) => {
        setProjects(loadedProjects);
        const firstProject = loadedProjects.find((project) => project.kind !== "quick");
        if (firstProject) {
          setActiveProjectId(firstProject.id);
          setExpandedProjectIds(new Set([firstProject.id]));
        }
        for (const project of loadedProjects) void refreshSessions(project.id);
      })
      .catch(reportError);
  }, [reportError, refreshSessions]);

  useEffect(() => {
    setChatItems([]);
    setStreamingDraft("");
    setStreamingThinking("");
    setQueuedMessages([]);
    setLiveContextTokens(null);
    setAgentStatus(null);
    setBackgroundTasks([]);
    if (activeSessionId) api.listChatItems(activeSessionId).then(setChatItems).catch(reportError);
    if (activeSessionId) api.listBackgroundTasks(activeSessionId).then(setBackgroundTasks).catch(() => undefined);
    if (activeSessionId) api.listQueue(activeSessionId).then(setQueuedMessages).catch(() => undefined);
  }, [activeSessionId, reportError]);

  useEffect(
    () =>
      connectEvents((serverEvent: ServerEvent) => {
        const { activeProjectId: currentProjectId, activeSessionId: currentSessionId } = activeIdsRef.current;
        switch (serverEvent.type) {
          case "chat_item":
            if (serverEvent.sessionId !== currentSessionId) return;
            if (serverEvent.chatItem.kind === "assistant_text") setStreamingDraft("");
            if (serverEvent.chatItem.kind === "assistant_text" || serverEvent.chatItem.kind === "thinking" || serverEvent.chatItem.kind === "tool_use") setStreamingThinking("");
            setChatItems((previous) => [...previous, serverEvent.chatItem]);
            return;
          case "text_delta":
            if (serverEvent.sessionId === currentSessionId) setStreamingDraft((previous) => previous + serverEvent.text);
            return;
          case "thinking_delta":
            if (serverEvent.sessionId === currentSessionId) setStreamingThinking((previous) => previous + serverEvent.text);
            return;
          case "session_cleared":
            if (serverEvent.sessionId === currentSessionId) {
              setChatItems([]);
              setStreamingDraft("");
              setStreamingThinking("");
            }
            return;
          case "session_moved":
            if (serverEvent.sessionId !== currentSessionId) return;
            setActiveProjectId(serverEvent.toProjectId);
            setExpandedProjectIds((previous) => new Set(previous).add(serverEvent.toProjectId));
            setActiveEnvironmentId((previous) => {
              if (!previous) return previous;
              const targetEnvironment = environmentsRef.current.find((environment) => environment.projectIds.includes(serverEvent.toProjectId));
              return targetEnvironment?.id ?? null;
            });
            return;
          case "turn_state":
            pendingSync.current?.turns.set(serverEvent.sessionId, serverEvent.running);
            setRunningSessionIds((previous) => {
              const next = new Set(previous);
              if (serverEvent.running) next.add(serverEvent.sessionId);
              else next.delete(serverEvent.sessionId);
              return next;
            });
            if (!serverEvent.running && serverEvent.sessionId === currentSessionId) {
              setLiveContextTokens(null);
              setStreamingDraft("");
              setStreamingThinking("");
            }
            if (!serverEvent.running) setTodayReloadCounter((previous) => previous + 1);
            return;
          case "queue_changed":
            if (serverEvent.sessionId === currentSessionId) setQueuedMessages(serverEvent.queue);
            return;
          case "context_size":
            if (serverEvent.sessionId === currentSessionId) setLiveContextTokens(serverEvent.tokens);
            return;
          case "permission_request":
            pendingSync.current?.permissions.set(serverEvent.requestId, serverEvent);
            notifyPermissionRequest(t("Freigabe nötig"), `${serverEvent.toolName} ${summarizeToolInput(serverEvent.input)}`.trim().slice(0, 140), () => {
              const reference = sessionReferenceForRef.current(serverEvent.sessionId);
              if (reference) openSessionFromScreenRef.current(reference.projectId, reference.sessionId);
            });
            setPermissionRequests((previous) => (previous.some((request) => request.requestId === serverEvent.requestId) ? previous : [...previous, serverEvent]));
            return;
          case "permission_resolved":
            pendingSync.current?.permissions.set(serverEvent.requestId, null);
            setPermissionRequests((previous) => previous.filter((request) => request.requestId !== serverEvent.requestId));
            return;
          case "agent_status":
            if (serverEvent.sessionId === currentSessionId) setAgentStatus(serverEvent.text);
            return;
          case "background_tasks":
            if (serverEvent.sessionId === currentSessionId) setBackgroundTasks(serverEvent.tasks);
            return;
          case "permission_mode_changed":
            // Plan approved → the composer continues in the chosen mode (otherwise the next message would switch back to plan).
            if (serverEvent.sessionId === currentSessionId) window.dispatchEvent(new CustomEvent(permissionModeChangedEvent, { detail: serverEvent.permissionMode }));
            return;
          case "file_activity":
            recordFileActivity(serverEvent);
            return;
          case "files_changed":
            if (serverEvent.projectId !== currentProjectId) return;
            setLastChangedPaths(serverEvent.paths);
            // The agent built something visible (design draft, generated image): open the canvas so it shows up.
            if (!workspaceOpenRef.current && !isMobileRef.current && serverEvent.paths.some((changedPath) => /(^|\/)(design\/.+\.html?|assets\/generated\/.+)$/i.test(changedPath))) openWorkspaceRef.current();
            setFileChangeCounter((previous) => previous + 1);
            return;
          case "sessions_changed":
            void refreshSessions(serverEvent.projectId);
            return;
          case "tasks_changed":
            void refreshTasks();
            return;
          case "today_changed":
            setTodayReloadCounter((previous) => previous + 1);
            return;
          case "channels_changed":
            void refreshChannels();
            return;
          case "mail_changed":
            void refreshMail();
            return;
          case "memory_changed":
            setMemoryChangeCounter((previous) => previous + 1);
            return;
          case "folders_changed":
            // Folders with access live in the memory levels – reload the memory screen.
            setMemoryChangeCounter((previous) => previous + 1);
            return;
          case "integrations_changed":
            setIntegrationsChangeCounter((previous) => previous + 1);
            return;
          case "design_systems_changed":
            setDesignSystemsChangeCounter((previous) => previous + 1);
            return;
          case "environments_changed":
            void refreshEnvironments();
            return;
          case "team_changed":
            void refreshTeam();
            return;
          case "projects_changed":
            api.listProjects().then(setProjects).catch(() => undefined);
            return;
          case "settings_changed":
            api.readDefaultModel().then((modelSettings) => setDefaultModel(modelSettings.defaultModel)).catch(() => undefined);
            api.readAgentRoles().then(setAgentRoles).catch(() => undefined);
            api.readVoiceSettings().then(setVoiceSettings).catch(() => undefined);
            return;
          case "claude_auth_changed":
            api.readClaudeStatus().then(setClaudeStatus).catch(() => undefined);
            api.readProviders().then(setProviders).catch(() => undefined);
            api.readAgentBackends().then(setAgentBackends).catch(() => undefined);
            api.readCodexStatus().then(setCodexStatus).catch(() => undefined);
            api.readDefaultModel().then((modelSettings) => setDefaultModel(modelSettings.defaultModel)).catch(() => undefined);
            api.readAgentRoles().then(setAgentRoles).catch(() => undefined);
            return;
          case "task_run_finished":
            setTodayReloadCounter((previous) => previous + 1);
            toast[serverEvent.success ? "success" : "error"](t("Task „{0}“ {1}", serverEvent.taskName, serverEvent.success ? t("fertig") : t("fehlgeschlagen")), {
              label: t("Öffnen"),
              run: () => {
                setActiveProjectId(serverEvent.projectId);
                setActiveSessionId(serverEvent.sessionId);
                navigate("/");
                setExpandedProjectIds((previous) => new Set(previous).add(serverEvent.projectId));
              },
            });
            return;
        }
      },
      (connected, isReconnect) => {
        setLiveConnected(connected);
        if (!connected) {
          pendingSync.current = null;
          return;
        }
        void syncLiveState();
        if (!isReconnect) return;
        // Events during the gap are gone for good: reload everything the screen shows from the Core.
        const { activeProjectId: currentProjectId, activeSessionId: currentSessionId } = activeIdsRef.current;
        if (currentSessionId) {
          api.listChatItems(currentSessionId).then(setChatItems).catch(() => undefined);
          api.listQueue(currentSessionId).then(setQueuedMessages).catch(() => undefined);
          api.listBackgroundTasks(currentSessionId).then(setBackgroundTasks).catch(() => undefined);
        }
        setStreamingDraft("");
        setStreamingThinking("");
        setAgentStatus(null);
        setLiveContextTokens(null);
        if (currentProjectId) void refreshSessions(currentProjectId);
        api.listProjects().then(setProjects).catch(() => undefined);
        void refreshTasks();
        void refreshChannels();
        void refreshMail();
        void refreshEnvironments();
        setTodayReloadCounter((previous) => previous + 1);
        setFileChangeCounter((previous) => previous + 1);
      }),
    [refreshSessions, refreshTasks, refreshChannels, refreshMail, refreshEnvironments, syncLiveState, navigate],
  );

  // The model pickers list the models of the active provider.
  useEffect(() => {
    setClaudeModels(claudeStatus?.models ?? []);
    setActiveModels(modelsForBackend(agentBackends?.activeId, providers, codexStatus));
    setAgentBackendsView(agentBackends);
    // Pickers that let a unit choose its own program need the sources too, not just the active list.
    setAgentModelSources({ providers, codex: codexStatus });
  }, [providers, agentBackends, codexStatus, claudeStatus]);

  /**
   * Model a turn uses when neither the unit nor the team member picks one: the role's default (chat or background),
   * else the environment model, else the workspace default. Shown by name in the pickers.
   */
  const inheritedModelFor = (projectId: string | null, role: AgentRole = "chat"): InheritedModel & { backendId: AgentBackendId | null } => {
    const environment = environments.find((candidate) => projectId && candidate.projectIds.includes(projectId));
    // The program that applies when none is picked: the role's, else the environment's, else the workspace's.
    const claudeMode = environment?.claudeMode ?? "inherit";
    const environmentBackendId: AgentBackendId | null = claudeMode.startsWith("backend:")
      ? (claudeMode.slice("backend:".length) as AgentBackendId)
      : claudeMode === "inherit"
        ? (agentBackends?.activeId ?? null)
        : providers?.providers.find((provider) => claudeMode === `provider:${provider.id}`)?.protocol === "openai"
          ? "native"
          : "claude-code";
    const backendId = agentRoles[role].backendId ?? environmentBackendId;
    const roleModel = agentRoles[role].model;
    if (roleModel) return { model: roleModel, backendId, source: role === "automation" ? t("Rolle Hintergrundläufe") : t("Rolle Unterhaltungen") };
    return environment?.model ? { model: environment.model, backendId, source: environment.name } : { model: defaultModel, backendId, source: t("Einstellungen") };
  };

  const sessionReferenceFor = (sessionId: string): SessionReference | null => {
    for (const [projectId, sessions] of Object.entries(sessionsByProjectId)) {
      const session = sessions.find((candidate) => candidate.id === sessionId);
      if (session) return { sessionId, sessionTitle: session.title, projectId, projectName: projects.find((project) => project.id === projectId)?.name ?? "" };
    }
    return null;
  };

  sessionReferenceForRef.current = sessionReferenceFor;

  const activeProject = projects.find((project) => project.id === activeProjectId) ?? null;
  const activeSession = activeProjectId
    ? (sessionsByProjectId[activeProjectId] ?? []).find((session) => session.id === activeSessionId) ?? null
    : null;

  const lastTurnFailed = useMemo(() => {
    const lastTurnResult = [...chatItems].reverse().find((chatItem) => chatItem.kind === "turn_result");
    return lastTurnResult?.kind === "turn_result" && !lastTurnResult.success;
  }, [chatItems]);

  // Blue dot: a chat that worked in the last minutes and now probably waits for the next message.
  const [turnEndedAtBySessionId, setTurnEndedAtBySessionId] = useState<Map<string, number>>(new Map());
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const endedSessionIds = [...previousRunningSessionIdsRef.current].filter((sessionId) => !runningSessionIds.has(sessionId));
    previousRunningSessionIdsRef.current = runningSessionIds;
    if (!endedSessionIds.length) return;
    setTurnEndedAtBySessionId((previous) => {
      const next = new Map(previous);
      for (const sessionId of endedSessionIds) next.set(sessionId, Date.now());
      return next;
    });
  }, [runningSessionIds]);
  const [statusClock, setStatusClock] = useState(() => Date.now());
  useEffect(() => {
    const clockTimer = window.setInterval(() => setStatusClock(Date.now()), 60_000);
    return () => window.clearInterval(clockTimer);
  }, []);
  const lastActivityBySessionId = useMemo(() => {
    const lastActivity = new Map<string, number>();
    for (const projectSessions of Object.values(sessionsByProjectId)) for (const session of projectSessions) lastActivity.set(session.id, session.updatedAt);
    for (const [sessionId, endedAt] of turnEndedAtBySessionId) lastActivity.set(sessionId, Math.max(endedAt, lastActivity.get(sessionId) ?? 0));
    return lastActivity;
  }, [sessionsByProjectId, turnEndedAtBySessionId]);

  const sessionStatusFor = (sessionId: string): SessionStatus => {
    if (permissionRequests.some((request) => request.sessionId === sessionId)) return "waiting";
    if (runningSessionIds.has(sessionId)) return "running";
    if (sessionId === activeSessionId && lastTurnFailed) return "error";
    if (statusClock - (lastActivityBySessionId.get(sessionId) ?? 0) < recentActivityWindowMs) return "recent";
    return "idle";
  };

  const animatePanels = () => {
    setPanelsAnimating(true);
    window.setTimeout(() => setPanelsAnimating(false), panelAnimationMs);
  };

  const setWorkspaceVisibility = (visible: boolean) => {
    if (isMobileRef.current) return setMobileWorkspaceOpen(visible);
    animatePanels();
    requestAnimationFrame(() => (visible ? workspacePanelRef.current?.expand() : workspacePanelRef.current?.collapse()));
  };
  const toggleSidebar = () => {
    if (isMobileRef.current) return setMobileNavOpen((open) => !open);
    animatePanels();
    requestAnimationFrame(() => (sidebarCollapsed ? sidebarPanelRef.current?.expand() : sidebarPanelRef.current?.collapse()));
  };
  workspaceOpenRef.current = workspaceOpen;
  openWorkspaceRef.current = () => setWorkspaceVisibility(true);

  const createProject = async (name: string, projectPath?: string) => {
    try {
      const project = await api.createProject(name, projectPath, activeEnvironmentId);
      setProjects((previous) => [project, ...previous]);
      setSessionsByProjectId((previous) => ({ ...previous, [project.id]: [] }));
      setExpandedProjectIds((previous) => new Set(previous).add(project.id));
      setActiveProjectId(project.id);
      setActiveSessionId(null);
      toast.success(t("Projekt „{0}“ angelegt", project.name));
    } catch (creationError) {
      reportError(creationError);
    }
  };

  /** Switches the sidebar to an environment and moves the active project into it. */
  const switchEnvironment = (environmentId: string | null) => {
    setActiveEnvironmentId(environmentId);
    const environment = environments.find((candidate) => candidate.id === environmentId);
    if (!environment || (activeProjectId && environment.projectIds.includes(activeProjectId))) return;
    const firstProject = projects.find((project) => environment.projectIds.includes(project.id));
    setActiveProjectId(firstProject?.id ?? null);
    setActiveSessionId(null);
    if (firstProject) setExpandedProjectIds((previous) => new Set(previous).add(firstProject.id));
  };

  /** Team of a project: agents of its environment plus those available everywhere. */
  const teamForProject = (projectId: string | null) => {
    if (projects.find((project) => project.id === projectId)?.kind === "quick") return teamAgents;
    const environmentId = environments.find((environment) => projectId && environment.projectIds.includes(projectId))?.id ?? null;
    return teamAgents.filter((agent) => agent.environmentId === null || agent.environmentId === environmentId);
  };

  const createSession = async (projectId: string, agentId: string | null = null): Promise<Session | null> => {
    try {
      const session = await api.createSession(projectId, agentId);
      setSessionsByProjectId((previous) => ({ ...previous, [projectId]: [session, ...(previous[projectId] ?? []).filter((existing) => existing.id !== session.id)] }));
      setExpandedProjectIds((previous) => new Set(previous).add(projectId));
      setActiveProjectId(projectId);
      setActiveSessionId(session.id);
      return session;
    } catch (creationError) {
      reportError(creationError);
      return null;
    }
  };

  /** Chat without a project: lives in the built-in Quick Chats project. */
  const createQuickChat = async () => {
    try {
      const session = await api.createQuickChat();
      if (!projects.some((project) => project.id === session.projectId)) setProjects(await api.listProjects());
      setSessionsByProjectId((previous) => ({ ...previous, [session.projectId]: [session, ...(previous[session.projectId] ?? []).filter((existing) => existing.id !== session.id)] }));
      setExpandedProjectIds((previous) => new Set(previous).add(session.projectId));
      setActiveProjectId(session.projectId);
      setActiveSessionId(session.id);
      navigate("/");
    } catch (creationError) {
      reportError(creationError);
    }
  };

  /** Sends an edited message as a new version of the conversation and switches to it. */
  const editMessage = async (itemId: string, text: string) => {
    if (!activeSessionId || !activeProjectId) return;
    try {
      const permissionMode = (safeStorage.getItem("harnold.permissionMode") as PermissionMode | null) ?? "default";
      const versionSession = await api.editMessage(activeSessionId, itemId, text, permissionMode, activeSession?.model || undefined);
      setSessionsByProjectId((previous) => ({ ...previous, [versionSession.projectId]: [versionSession, ...(previous[versionSession.projectId] ?? [])] }));
      setActiveSessionId(versionSession.id);
    } catch (editError) {
      reportError(editError);
    }
  };

  const updateProjectIcon = (project: Project, icon: string | null) =>
    api
      .updateProject(project.id, { icon })
      .then((updatedProject) => {
        setProjects((previous) => previous.map((candidate) => (candidate.id === updatedProject.id ? updatedProject : candidate)));
        toast.success(t("Symbol geändert"));
      })
      .catch(reportError);

  const isDesktopApp = "__TAURI_INTERNALS__" in window;

  useEffect(() => askForNotificationPermissionOnFirstClick(), []);
  // Open approvals show in the tab title, visible in other tabs too.
  useEffect(() => {
    const baseTitle = document.title.replace(/^\(\d+\) /, "");
    document.title = permissionRequests.length ? `(${permissionRequests.length}) ${baseTitle}` : baseTitle;
    setAppBadgeCount(permissionRequests.length);
    return () => {
      document.title = baseTitle;
    };
  }, [permissionRequests.length]);

  const renameProject = async (project: Project) => {
    const name = await askForText({ title: t("Projekt umbenennen"), initialValue: project.name });
    if (!name || name === project.name) return;
    api
      .updateProject(project.id, { name })
      .then((updatedProject) => {
        setProjects((previous) => previous.map((candidate) => (candidate.id === updatedProject.id ? updatedProject : candidate)));
        toast.success(t("Projekt umbenannt"));
      })
      .catch(reportError);
  };

  const removeProject = async (project: Project) => {
    const sessionCount = (sessionsByProjectId[project.id] ?? []).length;
    const confirmed = await confirmAction({
      title: t("Projekt „{0}“ aus Harnold entfernen?", project.name),
      description: t("{0}Der Ordner {1} bleibt mit allen Dateien erhalten.", sessionCount ? t("{0} Session(s) und zugehörige Tasks werden gelöscht. ", sessionCount) : "", project.path),
      confirmLabel: t("Entfernen"),
    });
    if (!confirmed) return;
    try {
      await api.deleteProject(project.id);
      setProjects((previous) => previous.filter((candidate) => candidate.id !== project.id));
      if (activeProjectId === project.id) {
        setActiveProjectId(null);
        setActiveSessionId(null);
      }
      void refreshEnvironments();
      void refreshTasks();
      toast.success(t("Projekt „{0}“ entfernt", project.name));
    } catch (removeError) {
      reportError(removeError);
    }
  };

  const projectActions = (project: Project): MenuAction[] => [
    { label: t("Neue Session"), icon: MessageSquarePlus, onSelect: () => void createSession(project.id) },
    {
      label: t("Neue Session mit"),
      icon: Users,
      hidden: teamForProject(project.id).length === 0,
      children: teamForProject(project.id).map((agent) => ({ label: agent.name, onSelect: () => void createSession(project.id, agent.id) })),
    },
    {
      label: t("Freigeben …"),
      icon: UserPlus,
      hidden: !permissions.multiUser || project.kind === "quick" || !mayManage(project),
      separated: true,
      onSelect: () => openShareDialog({ resourceType: "project", resourceId: project.id, name: project.name }),
    },
    { label: t("Umbenennen"), icon: Pencil, hidden: !mayManage(project), onSelect: () => void renameProject(project), separated: true },
    { label: t("Icon ändern"), icon: Smile, hidden: !mayManage(project), onSelect: () => setIconDialogProject(project) },
    {
      label: t("Umgebung"),
      icon: Layers,
      hidden: environments.length === 0 || !mayManage(project),
      children: [null, ...environments].map((environment) => ({
        label: environment?.name ?? "Keine",
        checked: environment ? environment.projectIds.includes(project.id) : !environments.some((candidate) => candidate.projectIds.includes(project.id)),
        onSelect: () => api.setProjectEnvironment(project.id, environment?.id ?? null).then(() => refreshEnvironments()).catch(reportError),
      })),
    },
    { label: t("Im Finder zeigen"), icon: FolderOpen, hidden: !isDesktopApp, onSelect: () => api.revealProject(project.id).catch(reportError), separated: true },
    { label: t("Pfad kopieren"), icon: Copy, onSelect: () => void navigator.clipboard.writeText(project.path).catch(reportError), separated: !isDesktopApp },
    { label: t("Aus Harnold entfernen"), icon: Trash2, destructive: true, hidden: !mayManage(project), onSelect: () => void removeProject(project), separated: true },
  ];

  /** Who else sees a conversation (server with accounts; only whoever may manage it changes that). */
  const setSessionSharing = (session: Session, sharing: NonNullable<Session["sharing"]>) =>
    rightsApi
      .setSessionSharing(session.id, sharing)
      .then(() => {
        setSessionsByProjectId((previous) => ({
          ...previous,
          [session.projectId]: (previous[session.projectId] ?? []).map((candidate, _index, projectSessions) =>
            conversationRootId(candidate.id, projectSessions) === conversationRootId(session.id, projectSessions) ? { ...candidate, sharing } : candidate,
          ),
        }));
        toast.success(sharing === "private" ? t("Session ist privat") : sharing === "read" ? t("Das Projekt-Team kann die Session lesen") : t("Das Projekt-Team kann in der Session mitschreiben"));
      })
      .catch(reportError);

  const sessionActions = (session: Session): MenuAction[] => [
    {
      label: t("Teilen"),
      icon: Share2,
      hidden: !permissions.multiUser || !mayManage(session) || projects.find((project) => project.id === session.projectId)?.kind === "quick",
      children: [
        { label: t("Privat"), icon: Lock, checked: (session.sharing ?? "private") === "private", onSelect: () => void setSessionSharing(session, "private") },
        { label: t("Projekt-Team liest mit"), icon: Eye, checked: session.sharing === "read", onSelect: () => void setSessionSharing(session, "read") },
        { label: t("Projekt-Team schreibt mit"), icon: Users, checked: session.sharing === "write", onSelect: () => void setSessionSharing(session, "write") },
      ],
    },
    {
      label: t("Umbenennen"),
      icon: Pencil,
      hidden: !mayManage(session),
      onSelect: async () => {
        const title = await askForText({ title: t("Session umbenennen"), initialValue: session.title });
        if (title && title !== session.title) {
          api
            .updateSession(session.id, { title })
            .then(() => {
              setSessionsByProjectId((previous) => ({
                ...previous,
                [session.projectId]: (previous[session.projectId] ?? []).map((candidate) => (candidate.id === session.id ? { ...candidate, title } : candidate)),
              }));
              toast.success(t("Session umbenannt"));
            })
            .catch(reportError);
        }
      },
    },
    {
      label: t("Verschieben nach"),
      icon: FolderInput,
      hidden: !mayManage(session),
      children: projects
        .filter((project) => project.id !== session.projectId && (!project.access || project.access !== "view"))
        .map((project) => ({
          label: project.name,
          onSelect: () =>
            api
              .updateSession(session.id, { projectId: project.id })
              .then((moveResult) => moveResult.deferred && toast.info(t("Wird nach diesem Durchlauf verschoben")))
              .catch(reportError),
        })),
    },
    { label: t("Löschen"), icon: Trash2, destructive: true, separated: true, hidden: !mayManage(session), onSelect: () => void deleteSession(session) },
  ];

  const deleteSession = async (session: Session) => {
    const projectSessions = sessionsByProjectId[session.projectId] ?? [];
    const removedSessionIds = new Set(conversationMembers(session.id, projectSessions).map((member) => member.id));
    const description = removedSessionIds.size > 1 ? t("Der Verlauf inkl. {0} bearbeiteter Version(en) geht verloren.", removedSessionIds.size - 1) : t("Der Verlauf geht verloren.");
    // Files only this conversation uses: offered as an opt-in, never deleted by default.
    const exclusiveFiles = await api.listSessionExclusiveFiles(session.id).catch(() => []);
    const exclusiveBytes = exclusiveFiles.reduce((total, file) => total + file.size, 0);
    const confirmation = await confirmWithOption({
      title: t("Session „{0}“ löschen?", session.title),
      description,
      option: exclusiveFiles.length
        ? {
            label: t("Auch {0} dieser Session löschen ({1})", exclusiveFiles.length === 1 ? "die Datei" : `${exclusiveFiles.length} Dateien`, formatFileSize(exclusiveBytes)),
            hint: t("Anhänge und generierte Bilder, die keine andere Session und keine Design-Datei nutzt. Sonst bleiben sie im Projekt."),
          }
        : undefined,
    });
    if (!confirmation.confirmed) return;
    try {
      await api.deleteSession(session.id, confirmation.optionChecked);
      setSessionsByProjectId((previous) => ({
        ...previous,
        [session.projectId]: (previous[session.projectId] ?? []).filter((existing) => !removedSessionIds.has(existing.id)),
      }));
      if (activeSessionId && removedSessionIds.has(activeSessionId)) setActiveSessionId(null);
      toast.success(t("Session „{0}“ gelöscht", session.title));
    } catch (deletionError) {
      reportError(deletionError);
    }
  };

  /** Ensures a session exists, then sends — used by the composer and by "In Code übernehmen". */
  const sendToAgent = async (text: string, permissionMode: PermissionMode, model?: string, attachments?: Attachment[], effort?: EffortLevel, backendId?: AgentBackendId) => {
    if (!activeProjectId) return;
    try {
      const targetSessionId = activeSessionId ?? (await createSession(activeProjectId))?.id;
      // A session created by this very send remembers the model and program it was started with.
      if (targetSessionId && !activeSessionId && (model || backendId)) await api.updateSession(targetSessionId, { model: model ?? null, backendId: backendId ?? null });
      if (targetSessionId) await api.sendMessage(targetSessionId, text, permissionMode, model, attachments, effort, backendId);
    } catch (sendError) {
      reportError(sendError);
    }
  };

  /** From the design systems screen: work in the linked session, or in a new session of the linked project. */
  const workOnDesignSystemWithAgent = async (target: DesignSystemLinkTarget, prompt: string, sendImmediately: boolean) => {
    let targetProjectId: string | undefined;
    let targetSessionId: string | undefined;
    if (target.targetType === "session") {
      targetSessionId = target.targetId;
      targetProjectId = Object.entries(sessionsByProjectId).find(([, sessions]) => sessions.some((session) => session.id === target.targetId))?.[0];
    } else {
      targetProjectId = target.targetId;
      targetSessionId = (await createSession(target.targetId))?.id;
    }
    if (!targetProjectId || !targetSessionId) return;
    openSessionFromScreen(targetProjectId, targetSessionId);
    if (sendImmediately) api.sendMessage(targetSessionId, prompt, "acceptEdits").catch(reportError);
    else setComposerInsertion({ text: prompt, nonce: Date.now() });
  };

  const openSessionFromScreen = (projectId: string, sessionId: string) => {
    setActiveProjectId(projectId);
    setActiveSessionId(sessionId);
    setExpandedProjectIds((previous) => new Set(previous).add(projectId));
    navigate("/");
  };
  openSessionFromScreenRef.current = openSessionFromScreen;

  const shortcutBindings = useShortcutBindings();
  const shortcutHint = (shortcutId: ShortcutId) => formatCombo(shortcutBindings[shortcutId]) || undefined;

  const startSessionInActiveProject = () => {
    if (!activeProject || activeProject.kind === "quick") return void createQuickChat();
    navigate("/");
    void createSession(activeProject.id);
  };
  const toggleTheme = () => setThemePreference(resolvedTheme === "dark" ? "light" : "dark");
  const toggleWorkspace = () => {
    if (route.screen !== "workspace") return navigate("/");
    setWorkspaceVisibility(isMobileRef.current ? !mobileWorkspaceOpen : !workspaceOpenRef.current);
  };
  /** Jumps to the previous/next conversation of the active project (sidebar order). */
  const stepSession = (step: 1 | -1) => {
    if (!activeProjectId) return;
    const projectSessions = sessionsByProjectId[activeProjectId] ?? [];
    const conversations = projectSessions.filter((session) => !session.forkOriginSessionId);
    if (conversations.length === 0) return;
    const currentRootId = activeSessionId ? conversationRootId(activeSessionId, projectSessions) : null;
    const currentIndex = conversations.findIndex((session) => session.id === currentRootId);
    const nextIndex = currentIndex === -1 ? (step === 1 ? 0 : conversations.length - 1) : (currentIndex + step + conversations.length) % conversations.length;
    navigate("/");
    setActiveSessionId(latestVersionId(conversations[nextIndex].id, projectSessions));
  };

  const screenShortcutIds: Partial<Record<ShortcutId, ScreenName>> = {
    goToday: "today", goTasks: "tasks", goChannels: "channels", goMail: "mail", goMemory: "memory", goFiles: "files", goIntegrations: "integrations", goDesign: "design", goEnvironments: "environments", goTeam: "team",
  };

  useGlobalShortcuts({
    search: () => setCommandPaletteOpen((previous) => !previous),
    newSession: startSessionInActiveProject,
    newQuickChat: () => void createQuickChat(),
    newProject: () => setNewProjectDialogOpen(true),
    toggleWorkspace,
    toggleSidebar,
    toggleTheme,
    interrupt: () => activeSessionId && runningSessionIds.has(activeSessionId) && void api.interrupt(activeSessionId).catch(reportError),
    previousSession: () => stepSession(-1),
    nextSession: () => stepSession(1),
    openSettings: () => navigate(routePath("settings")),
    openShortcuts: () => navigate(routePath("settings", "shortcuts")),
    goChat: () => navigate("/"),
    ...Object.fromEntries(Object.entries(screenShortcutIds).map(([shortcutId, screen]) => [shortcutId, () => navigate(routePath(screen))])),
  });

  const paletteCommands: PaletteCommand[] = [
    { id: "action:quick-chat", group: t("Aktionen"), label: t("Neuer Quick Chat"), icon: Zap, keywords: "chat neu new", shortcut: shortcutHint("newQuickChat"), run: () => void createQuickChat() },
    ...(activeProject && activeProject.kind !== "quick"
      ? [{ id: "action:new-session", group: t("Aktionen"), label: t("Neue Session in {0}", activeProject.name), icon: MessageSquarePlus, keywords: "chat neu new", shortcut: shortcutHint("newSession"), run: startSessionInActiveProject }]
      : []),
    { id: "action:new-project", group: t("Aktionen"), label: t("Neues Projekt"), icon: FolderPlus, keywords: "new project anlegen", shortcut: shortcutHint("newProject"), run: () => setNewProjectDialogOpen(true) },
    { id: "action:theme", group: t("Aktionen"), label: resolvedTheme === "dark" ? t("Helles Design") : t("Dunkles Design"), icon: resolvedTheme === "dark" ? Sun : Moon, keywords: "theme dark light hell dunkel", shortcut: shortcutHint("toggleTheme"), run: toggleTheme },
    { id: "action:workspace", group: t("Aktionen"), label: t("Workspace ein-/ausblenden"), icon: PanelRight, keywords: "canvas workspace panel", shortcut: shortcutHint("toggleWorkspace"), run: toggleWorkspace },
    { id: "action:shortcuts", group: t("Aktionen"), label: t("Tastenkürzel anzeigen"), icon: Keyboard, keywords: "shortcuts keyboard hilfe help", shortcut: shortcutHint("openShortcuts"), run: () => navigate(routePath("settings", "shortcuts")) },
    { id: "action:settings", group: t("Aktionen"), label: t("Einstellungen"), icon: Settings, keywords: "settings", shortcut: shortcutHint("openSettings"), run: () => navigate(routePath("settings")) },
    ...featureScreens.map((feature) => {
      const shortcutId = (Object.keys(screenShortcutIds) as ShortcutId[]).find((candidate) => screenShortcutIds[candidate] === feature.screen);
      return { id: `screen:${feature.screen}`, group: t("Navigation"), label: feature.label, icon: feature.icon, shortcut: shortcutId && shortcutHint(shortcutId), run: () => navigate(routePath(feature.screen)) };
    }),
  ];

  const renderFeatureScreen = () => (
    <ErrorBoundary area={t("Bereich")} resetKey={`${route.screen}:${route.itemId ?? ""}`}>
      {renderFeatureScreenContent()}
    </ErrorBoundary>
  );

  const renderFeatureScreenContent = () => {
    switch (route.screen) {
      case "today":
        return (
          <TodayScreen
            projects={projects}
            environments={environments}
            permissionRequests={permissionRequests}
            runningSessionIds={runningSessionIds}
            sessionReferenceFor={sessionReferenceFor}
            reloadCounter={todayReloadCounter}
            onOpenSession={openSessionFromScreen}
            onAnswerPermission={(requestId, answer) => api.answerPermission(requestId, answer).catch(reportError)}
            onError={reportError}
          />
        );
      case "tasks":
        return (
          <TasksScreen
            selectedTaskId={route.itemId}
            onSelectTask={(taskId) => navigate(routePath("tasks", taskId))}
            tasks={tasks}
            projects={projects}
            inheritedModelFor={inheritedModelFor}
            teamForProject={teamForProject}
            channels={channels}
            defaultProjectId={activeProjectId}
            onOpenSession={openSessionFromScreen}
            onError={reportError}
          />
        );
      case "channels":
        return (
          <ChannelsScreen
            selectedChannelId={route.itemId}
            onSelectChannel={(channelId) => navigate(routePath("channels", channelId))}
            channels={channels}
            projects={projects}
            defaultProjectId={activeProjectId}
            inheritedModelFor={inheritedModelFor}
            onError={reportError}
          />
        );
      case "mail":
        return (
          <MailScreen
            selectedInboxId={route.itemId}
            onSelectInbox={(inboxId) => navigate(routePath("mail", inboxId))}
            inboxes={inboxes}
            projects={projects}
            teamAgents={teamAgents}
            inheritedModelFor={inheritedModelFor}
            onOpenSession={openSessionFromScreen}
            onError={reportError}
          />
        );
      case "files":
        return (
          <FilesScreen
            environments={environments}
            onOpenSession={(projectId, sessionId) => {
              setActiveProjectId(projectId);
              setActiveSessionId(sessionId);
              setExpandedProjectIds((previous) => new Set(previous).add(projectId));
              navigate("/");
            }}
            onError={reportError}
            onInfo={(message) => toast.info(message)}
          />
        );
      case "memory": {
        const memoryProject = projects.find((project) => project.id === memoryProjectId) ?? activeProject;
        const memorySelection: MemorySelection =
          route.section === "new"
            ? "new"
            : (route.section === "workspace" || route.section === "environment" || route.section === "project") && route.itemId
              ? { scope: route.section, path: route.itemId }
              : null;
        return (
          <MemoryScreen
            project={memoryProject}
            environment={memoryProject ? (environments.find((environment) => environment.projectIds.includes(memoryProject.id)) ?? null) : null}
            projects={projects}
            onProjectChange={(projectId) => {
              setMemoryProjectId(projectId);
              navigate(routePath("memory"));
            }}
            selection={memorySelection}
            onSelect={(selection) =>
              navigate(selection === null ? routePath("memory") : selection === "new" ? routePath("memory", "new") : `${routePath("memory", selection.scope)}/${selection.path.split("/").map(encodeURIComponent).join("/")}`)
            }
            memoryChangeCounter={memoryChangeCounter}
            onOpenSettings={() => navigate(routePath("settings", "memory"))}
            onError={reportError}
          />
        );
      }
      case "integrations":
        return (
          <IntegrationsScreen
            project={activeProject}
            activeTab={route.section === "skills" || route.section === "plugins" ? route.section : "mcp"}
            selectedItemId={route.itemId}
            onNavigate={(tab: IntegrationsTab, itemId) => navigate(routePath("integrations", tab, itemId))}
            integrationsChangeCounter={integrationsChangeCounter}
            onError={reportError}
          />
        );
      case "design":
        return (
          <DesignSystemsScreen
            selection={route.itemId}
            onSelect={(selection) => navigate(routePath("design", selection))}
            projects={projects}
            sessionsByProjectId={sessionsByProjectId}
            designSystemsChangeCounter={designSystemsChangeCounter}
            onWorkWithAgent={(target, prompt, sendImmediately) => void workOnDesignSystemWithAgent(target, prompt, sendImmediately)}
            onError={reportError}
          />
        );
      case "team":
        return (
          <TeamScreen
            agents={teamAgents}
            environments={environments}
            inheritedModel={inheritedModelFor(activeProjectId)}
            selection={route.itemId}
            onSelect={(selection) => navigate(routePath("team", selection))}
            onTeamChange={() => void refreshTeam()}
            onError={reportError}
          />
        );
      case "environments":
        return (
          <EnvironmentsScreen
            selection={route.itemId}
            onSelect={(selection) => navigate(routePath("environments", selection))}
            environments={environments}
            workspaceDefaultModel={defaultModel}
            aiProviders={providers?.providers ?? []}
            codexModels={codexStatus?.models ?? []}
            projects={projects.filter((project) => project.kind !== "quick")}
            onEnvironmentsChange={() => void refreshEnvironments()}
            integrationsChangeCounter={integrationsChangeCounter}
            onOpenMemory={(environment) => {
              setMemoryProjectId(environment.projectIds[0]);
              navigate(`${routePath("memory", "environment")}/HARNOLD.md`);
            }}
            onError={reportError}
          />
        );
      case "settings":
        return (
          <SettingsScreen
            section={(settingsSectionNames.includes(route.section as SettingsSection) ? route.section : "claude") as SettingsSection}
            claudeStatus={claudeStatus}
            providers={providers}
            onProvidersChange={setProviders}
            backends={agentBackends}
            codex={codexStatus}
            onBackendsChange={setAgentBackends}
            onCodexChange={setCodexStatus}
            defaultModel={defaultModel}
            onDefaultModelChange={setDefaultModel}
            onAgentRolesChange={setAgentRoles}
            onClaudeStatusChange={setClaudeStatus}
            onSectionChange={(section) => navigate(routePath("settings", section))}
            sectionChosen={Boolean(route.section)}
            themePreference={themePreference}
            onThemePreferenceChange={setThemePreference}
            voiceSettings={voiceSettings}
            onVoiceSettingsChange={setVoiceSettings}
            onError={reportError}
          />
        );
      default:
        return null;
    }
  };

  const sidebarProps: Omit<React.ComponentProps<typeof AppSidebar>, "collapsed" | "onToggleCollapsed"> = {
    toggleShortcut: shortcutHint("toggleSidebar"),
    projects: projects,
    sessionsByProjectId: sessionsByProjectId,
    expandedProjectIds: expandedProjectIds,
    onToggleProject: (projectId, expanded) => {
      setExpandedProjectIds((previous) => {
        const next = new Set(previous);
        if (expanded) next.add(projectId);
        else next.delete(projectId);
        return next;
      });
      if (expanded && projectId !== activeProjectId) {
        setActiveProjectId(projectId);
        setActiveSessionId(null);
      }
    },
    activeSessionId: activeSessionId,
    sessionStatusFor: sessionStatusFor,
    onSelectSession: (projectId, sessionId) => {
      setActiveProjectId(projectId);
      setActiveSessionId(latestVersionId(sessionId, sessionsByProjectId[projectId] ?? []));
      navigate("/");
    },
    onCreateSession: (projectId) => {
      navigate("/");
      void createSession(projectId);
    },
    sessionActions: sessionActions,
    projectActions: projectActions,
    tasks: tasks,
    onOpenTask: (taskId) => navigate(routePath("tasks", taskId)),
    onRunTask: (taskId) => void api.runTask(taskId).catch(reportError),
    onNewProject: () => setNewProjectDialogOpen(true),
    onReorderProjects: (visibleProjectIds) => {
      // Only the visible projects (environment filter) move; they refill their own slots in the full order.
      const visibleIdSet = new Set(visibleProjectIds);
      const queuedIds = [...visibleProjectIds];
      const fullOrder = projects.map((project) => (visibleIdSet.has(project.id) ? queuedIds.shift()! : project.id));
      const byId = new Map(projects.map((project) => [project.id, project]));
      setProjects(fullOrder.flatMap((projectId) => byId.get(projectId) ?? []));
      api.reorderProjects(fullOrder).catch(reportError);
    },
    onNewQuickChat: () => void createQuickChat(),
    onOpenSearch: () => setCommandPaletteOpen(true),
    activeScreen: route.screen,
    onOpenScreen: (screen) => navigate(screen === "workspace" ? "/" : routePath(screen)),
    darkMode: resolvedTheme === "dark",
    onDarkModeChange: (darkMode) => setThemePreference(darkMode ? "dark" : "light"),
    environments: environments,
    activeEnvironmentId: activeEnvironmentId,
    onActiveEnvironmentChange: switchEnvironment,
    taskCount: tasks.length,
    waitingCount: permissionRequests.length,
    channelsStatus: channels.length === 0
        ? null
        : channels.some((channel) => channel.status.state === "error")
          ? "error"
          : channels.some((channel) => channel.status.state === "connected")
            ? "running"
            : channelStatusDot(channels[0]),
  };

  const chatPane = (
    <ErrorBoundary area={t("Chat")} resetKey={activeSessionId ?? ""}>
    <ChatPane
      teamAgents={teamForProject(activeProjectId)}
      onSetAgent={(agentId) => activeSessionId && api.setSessionAgent(activeSessionId, agentId).catch(reportError)}
      project={activeProject}
      session={activeSession}
      status={activeSessionId ? sessionStatusFor(activeSessionId) : "idle"}
      chatItems={chatItems}
      streamingDraft={streamingDraft}
      streamingThinking={streamingThinking}
      projects={projects}
      environments={environments}
      onNewSession={() => activeProjectId && void createSession(activeProjectId)}
      onRenameSession={(title) => activeSessionId && api.updateSession(activeSessionId, { title }).catch(reportError)}
      onMoveSession={(projectId) =>
        activeSessionId &&
        api
          .updateSession(activeSessionId, { projectId })
          .then((moveResult) => moveResult.deferred && toast.info(t("Wird nach diesem Durchlauf verschoben")))
          .catch(reportError)
      }
      onSetProjectEnvironment={(environmentId) =>
        activeProjectId && api.setProjectEnvironment(activeProjectId, environmentId).then(() => refreshEnvironments()).catch(reportError)
      }
      onClearSession={() => activeSessionId && api.clearSession(activeSessionId).catch(reportError)}
      permissionRequests={permissionRequests.filter((request) => request.sessionId === activeSessionId)}
      composerInsertion={composerInsertion}
      workspaceOpen={isMobile ? false : workspaceOpen}
      onOpenWorkspace={() => setWorkspaceVisibility(true)}
      onSend={sendToAgent}
      onSubmitSecret={(requestId, value) => api.submitSecretInput(requestId, value).catch(reportError)}
      onSessionModelChange={(model, backendId) => activeSessionId && api.updateSession(activeSessionId, { model: model || null, backendId }).catch(reportError)}
      inheritedModel={inheritedModelFor(activeProjectId)}
      onInterrupt={() => activeSessionId && api.interrupt(activeSessionId).catch(reportError)}
      onAnswerPermission={(requestId, answer) => api.answerPermission(requestId, answer).catch(reportError)}
      onDeleteSession={() => activeSession && void deleteSession(activeSession)}
      projectSessions={activeProjectId ? (sessionsByProjectId[activeProjectId] ?? []) : []}
      onOpenVersion={setActiveSessionId}
      onEditMessage={(itemId, text) => void editMessage(itemId, text)}
      sttMode={voiceSettings?.sttProvider === "system" ? (systemSpeechAvailable() ? "system" : "off") : voiceSettings?.sttReady ? "server" : "off"}
      sttLanguage={voiceSettings?.language ?? "de"}
      ttsReady={voiceSettings?.ttsReady ?? false}
      onError={reportError}
      queuedMessages={queuedMessages}
      onSendQueuedNow={(queuedMessageId) => activeSessionId && api.sendQueuedNow(activeSessionId, queuedMessageId).catch(reportError)}
      onRemoveQueued={(queuedMessageId) => activeSessionId && api.removeQueued(activeSessionId, queuedMessageId).catch(reportError)}
      liveContextTokens={liveContextTokens}
      agentStatus={agentStatus}
      backgroundTasks={backgroundTasks}
      onStopBackgroundTask={(taskId) => activeSessionId && api.stopBackgroundTask(activeSessionId, taskId).catch(reportError)}
    />
    </ErrorBoundary>
  );

  const openProjectLink = async (href: string, source?: LinkSource) => {
    const project = (route.screen === "memory" && projects.find(candidate => candidate.id === memoryProjectId)) || activeProject;
    try {
      if (!project) throw new Error(t("Dateilink kann nicht geöffnet werden."));
      let target = resolveProjectLink(href, project.path, source);
      if (!target && href.startsWith("/")) {
        const roots = await api.listProjectRoots(project.id);
        target = resolveProjectLink(href, project.path, source, roots.map(root => root.path));
      }
      if (!target) throw new Error(t("Dateilink kann nicht geöffnet werden."));
      if ("scope" in target) {
        setMemoryProjectId(project.id);
        navigate(routePath("memory", target.scope, ...target.path.split("/")));
      } else {
        if (project.id !== activeProjectId) {
          setActiveProjectId(project.id);
          setActiveSessionId(null);
        }
        setLinkedFile({ projectId: project.id, ...target });
        navigate("/");
        setWorkspaceVisibility(true);
      }
    } catch (error) {
      reportError(error);
    }
  };

  const workspacePane = activeProject ? (
    <ErrorBoundary area={t("Workspace")} resetKey={activeProject.id}>
      <WorkspacePane
        linkedFile={linkedFile?.projectId === activeProject.id ? linkedFile : null}
        onLinkHandled={() => setLinkedFile(null)}
        key={activeProject.id}
        project={activeProject}
        resolvedTheme={resolvedTheme}
        fileChangeCounter={fileChangeCounter}
        lastChangedPaths={lastChangedPaths}
        onReferenceFile={(filePath) => setComposerInsertion({ text: `@${filePath} `, nonce: Date.now() })}
        onInsertIntoComposer={(text) => setComposerInsertion({ text, nonce: Date.now() })}
        onImplementDesign={(filePath) =>
          sendToAgent(t("Setze den Entwurf @{0} im Projekt-Code um. Nutze vorhandene Struktur und das Design System.", filePath), "acceptEdits")
        }
        onClose={() => setWorkspaceVisibility(false)}
        onError={reportError}
      />
    </ErrorBoundary>
    ) : (
      <div className="h-full bg-canvas" />
    );

  /** Mobile: the sidebar closes as soon as something in it is chosen. */
  const closingMobileNav = <Arguments extends unknown[]>(handler: (...handlerArguments: Arguments) => void) => (...handlerArguments: Arguments) => {
    setMobileNavOpen(false);
    setMobileWorkspaceOpen(false);
    handler(...handlerArguments);
  };

  const mobileShell = (
    <MobileNavContext.Provider value={mobileNavigation}>
      <div className="relative h-dvh overflow-hidden pt-[env(safe-area-inset-top)]">
        {/* Chat stays mounted (scroll position, composer draft) while a feature screen covers it. */}
        <div className={cn("h-full", route.screen !== "workspace" && "invisible")} aria-hidden={route.screen !== "workspace"}>
          {chatPane}
        </div>
        {route.screen !== "workspace" && <div className="absolute inset-0 z-10 pt-[env(safe-area-inset-top)]">{renderFeatureScreen()}</div>}
        {mobileWorkspaceOpen && activeProject && route.screen === "workspace" && (
          <div className="fixed inset-0 z-40 flex animate-in flex-col bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] fade-in slide-in-from-bottom-4 duration-200">
            {workspacePane}
          </div>
        )}
      </div>
      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className="w-[min(100vw,420px)] gap-0 border-r-0 p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] data-[state=closed]:duration-200 data-[state=open]:duration-300 sm:max-w-none"
        >
          <SheetTitle className="sr-only">{t("Navigation")}</SheetTitle>
          <SheetDescription className="sr-only">{t("Projekte, Chats und Bereiche")}</SheetDescription>
          <AppSidebar
            {...sidebarProps}
            collapsed={false}
            mobile
            onToggleCollapsed={() => setMobileNavOpen(false)}
            onSelectSession={closingMobileNav(sidebarProps.onSelectSession)}
            onCreateSession={closingMobileNav(sidebarProps.onCreateSession)}
            onOpenTask={closingMobileNav(sidebarProps.onOpenTask)}
            onNewProject={closingMobileNav(sidebarProps.onNewProject)}
            onNewQuickChat={closingMobileNav(sidebarProps.onNewQuickChat)}
            onOpenSearch={closingMobileNav(sidebarProps.onOpenSearch)}
            onOpenScreen={closingMobileNav(sidebarProps.onOpenScreen)}
          />
        </SheetContent>
      </Sheet>
    </MobileNavContext.Provider>
  );

  return (
    <ProjectLinkContext.Provider value={openProjectLink}>
      <TooltipProvider delayDuration={400}>
      <div className={cn("h-full", panelsAnimating && "panels-animating")}>
        {!liveConnected && (
          <div role="status" className="fixed left-1/2 top-2 z-50 -translate-x-1/2 rounded-md border bg-background px-3 py-1.5 text-xs text-muted-foreground shadow-md">
            {t("Live-Verbindung getrennt – verbinde neu …")}
          </div>
        )}
        {isMobile ? mobileShell : (
        <ResizablePanelGroup id="harnold-shell" orientation="horizontal" defaultLayout={defaultLayout} onLayoutChanged={onLayoutChanged}>
          <ResizablePanel
            id="sidebar"
            panelRef={sidebarPanelRef}
            defaultSize={250}
            minSize={200}
            maxSize={380}
            collapsible
            collapsedSize={52}
            onResize={(panelSize) => setSidebarCollapsed(panelSize.inPixels < 120)}
          >
            <AppSidebar {...sidebarProps} collapsed={sidebarCollapsed} onToggleCollapsed={toggleSidebar} />
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel id="main" minSize={480}>
            <div className="relative h-full">
              {/* Workspace stays mounted (canvas/editor state) and is hidden while a feature screen is open. */}
              <div className={cn("h-full", route.screen !== "workspace" && "invisible")} aria-hidden={route.screen !== "workspace"}>
                <ResizablePanelGroup id="harnold-main" orientation="horizontal" defaultLayout={mainDefaultLayout} onLayoutChanged={onMainLayoutChanged}>
          <ResizablePanel id="chat" defaultSize="42" minSize={360} className="relative">
            {chatPane}
            <AppVersionBadge onOpenSettings={() => navigate(routePath("settings"))} />
          </ResizablePanel>
          <ResizableHandle />
          <ResizablePanel
            id="workspace"
            panelRef={workspacePanelRef}
            minSize={380}
            collapsible
            collapsedSize={0}
            onResize={(panelSize) => setWorkspaceOpen(panelSize.inPixels > 0)}
          >
            {workspacePane}
          </ResizablePanel>
                </ResizablePanelGroup>
              </div>
              {route.screen !== "workspace" && (
                <div className="absolute inset-0 z-10">
                  {renderFeatureScreen()}
                  <AppVersionBadge onOpenSettings={() => navigate(routePath("settings"))} />
                </div>
              )}
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
        )}
      </div>

      {onboardingVisible && (
        <AgentOnboarding
          backends={agentBackends}
          codex={codexStatus}
          claudeStatus={claudeStatus}
          providers={providers}
          onBackendsChange={setAgentBackends}
          onCodexChange={setCodexStatus}
          onClaudeStatusChange={setClaudeStatus}
          onProvidersChange={setProviders}
          onError={reportError}
          onDismiss={() => setOnboardingVisible(false)}
        />
      )}
      <CommandPalette
        open={commandPaletteOpen}
        onOpenChange={setCommandPaletteOpen}
        commands={paletteCommands}
        projects={projects}
        sessionsByProjectId={sessionsByProjectId}
        tasks={tasks}
        channels={channels}
        inboxes={inboxes}
        teamAgents={teamAgents}
        environments={environments}
        activeProjectId={activeProjectId}
        onOpenProject={(projectId) => {
          setActiveProjectId(projectId);
          setActiveSessionId(null);
          setExpandedProjectIds((previous) => new Set(previous).add(projectId));
          navigate("/");
        }}
        onOpenSession={(projectId, sessionId) => {
          setActiveProjectId(projectId);
          setActiveSessionId(latestVersionId(sessionId, sessionsByProjectId[projectId] ?? []));
          setExpandedProjectIds((previous) => new Set(previous).add(projectId));
          navigate("/");
        }}
        onOpenTask={(taskId) => navigate(routePath("tasks", taskId))}
        onOpenChannel={(channelId) => navigate(routePath("channels", channelId))}
        onOpenInbox={(inboxId) => navigate(routePath("mail", inboxId))}
        onOpenTeamAgent={(agentId) => navigate(routePath("team", agentId))}
        onOpenEnvironment={(environmentId) => navigate(routePath("environments", environmentId))}
        onOpenMemoryNote={(hit) => {
          if (hit.projectId) setMemoryProjectId(hit.projectId);
          navigate(`${routePath("memory", hit.scope)}/${hit.path.split("/").map(encodeURIComponent).join("/")}`);
        }}
      />
      <ConfirmDialogHost />
      <TextPromptDialogHost />
      <ShareDialogHost />
      <FolderPickerDialogHost />
      <ProjectIconDialog
        target={iconDialogProject}
        onOpenChange={(open) => !open && setIconDialogProject(null)}
        onSave={(icon) => iconDialogProject && void updateProjectIcon(iconDialogProject, icon)}
      />
      <NewProjectDialog
        open={newProjectDialogOpen}
        onOpenChange={setNewProjectDialogOpen}
        onCreate={createProject}
        environmentName={environments.find((environment) => environment.id === activeEnvironmentId)?.name}
      />
      <PermissionPipHost
        requests={permissionRequests}
        sessionReferenceFor={sessionReferenceFor}
        onAnswer={(requestId, answer) => api.answerPermission(requestId, answer).catch(reportError)}
        onOpenSession={(reference) => openSessionFromScreen(reference.projectId, reference.sessionId)}
      />
      <Toaster />
      </TooltipProvider>
    </ProjectLinkContext.Provider>
  );
}
