import os from "node:os";
import { query, type ModelInfo, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { settingsStore } from "./settings.ts";
import { eventHub } from "./events.ts";
import { providerStore } from "./providers.ts";

/** One Claude model for the pickers. */
export type ClaudeModelOption = { value: string; label: string; description?: string };

/** Used until Claude Code (or the API) reported its own list – e.g. before the first login. */
export const fallbackClaudeModels: ClaudeModelOption[] = [
  { value: "claude-fable-5-2", label: "Fable 5.2" },
  { value: "claude-opus-5-5", label: "Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { value: "claude-haiku-5-5", label: "Haiku 5.5" },
];

const cacheKey = "claude.models";
const refreshIntervalMs = 6 * 60 * 60 * 1000;

/** Claude Code's list: aliases ("opus") become the concrete id they resolve to, so stored settings keep matching. */
function fromClaudeCode(reportedModels: ModelInfo[]): ClaudeModelOption[] {
  return reportedModels
    .filter((reportedModel) => reportedModel.value !== "default")
    .map((reportedModel) => ({
      value: reportedModel.resolvedModel && !reportedModel.value.includes("[") ? reportedModel.resolvedModel : reportedModel.value,
      label: reportedModel.displayName,
      description: reportedModel.description ?? "",
    }));
}

/** The API's list (only with an API key): contains releases the installed Claude Code doesn't know yet. */
async function fetchFromApi(apiKey: string): Promise<ClaudeModelOption[]> {
  const response = await fetch("https://api.anthropic.com/v1/models?limit=100", {
    headers: { accept: "application/json", "anthropic-version": "2023-06-01", "x-api-key": apiKey },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return [];
  const body = (await response.json().catch(() => null)) as { data?: { id?: string; display_name?: string }[] } | null;
  return (body?.data ?? []).flatMap((entry) => (entry.id ? [{ value: entry.id, label: entry.display_name || entry.id }] : []));
}

/** Starts Claude Code without a prompt, asks for its models, closes again (no model call). */
async function askClaudeCode(executablePath: string, environment: NodeJS.ProcessEnv): Promise<ModelInfo[]> {
  let releaseInput: () => void = () => undefined;
  const inputDone = new Promise<void>((resolve) => (releaseInput = resolve));
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => abortController.abort(), 60_000);
  const probeQuery = query({
    prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
      await inputDone;
    })(),
    options: { pathToClaudeCodeExecutable: executablePath, cwd: os.tmpdir(), env: environment, persistSession: false, settingSources: [], abortController },
  });
  try {
    return await probeQuery.supportedModels();
  } finally {
    clearTimeout(timeoutHandle);
    releaseInput();
    void (async () => {
      for await (const _probeMessage of probeQuery);
    })().catch(() => undefined);
  }
}

/** Merges lists: first source wins per id, API-only models (brand-new releases) are added. */
function mergeModels(...modelLists: ClaudeModelOption[][]): ClaudeModelOption[] {
  const byValue = new Map<string, ClaudeModelOption>();
  for (const modelList of modelLists) for (const modelOption of modelList) if (!byValue.has(modelOption.value)) byValue.set(modelOption.value, modelOption);
  return [...byValue.values()];
}

let refreshInFlight: Promise<ClaudeModelOption[]> | null = null;

type RefreshSources = { executablePath: () => Promise<string>; environment: () => NodeJS.ProcessEnv; apiKey: () => string };

export const claudeModels = {
  /** Last known list of the Claude account, else the built-in fallback. */
  list(): ClaudeModelOption[] {
    const cached = settingsStore.read<ClaudeModelOption[]>(cacheKey, []);
    return cached.length ? cached : fallbackClaudeModels;
  },

  /** Stores a list reported by a running conversation; tells the UI only when something changed. */
  remember(reportedModels: ModelInfo[]): void {
    const known = settingsStore.read<ClaudeModelOption[]>(cacheKey, []);
    const apiOnly = known.filter((knownModel) => knownModel.description === undefined);
    const merged = mergeModels(fromClaudeCode(reportedModels), apiOnly);
    if (!merged.length || JSON.stringify(merged) === JSON.stringify(known)) return;
    settingsStore.write(cacheKey, merged);
    eventHub.publish({ type: "claude_auth_changed" });
  },

  /** Asks Claude Code and – with an API key – the Anthropic API which models the account can use. */
  refresh(input: RefreshSources): Promise<ClaudeModelOption[]> {
    // A custom provider brings its own model list.
    if (providerStore.active()) return Promise.resolve(claudeModels.list());
    refreshInFlight ??= (async () => {
      const apiKey = input.apiKey();
      const [claudeCodeModels, apiModels] = await Promise.all([
        input
          .executablePath()
          .then((executablePath) => askClaudeCode(executablePath, input.environment()))
          .then(fromClaudeCode)
          .catch(() => [] as ClaudeModelOption[]),
        apiKey ? fetchFromApi(apiKey).catch(() => [] as ClaudeModelOption[]) : Promise.resolve([] as ClaudeModelOption[]),
      ]);
      // API-only entries carry no description – that's how remember() keeps them.
      const merged = mergeModels(claudeCodeModels, apiModels);
      const known = settingsStore.read<ClaudeModelOption[]>(cacheKey, []);
      if (merged.length && JSON.stringify(merged) !== JSON.stringify(known)) {
        settingsStore.write(cacheKey, merged);
        eventHub.publish({ type: "claude_auth_changed" });
      }
      return claudeModels.list();
    })().finally(() => (refreshInFlight = null));
    return refreshInFlight;
  },

  /** Refreshes shortly after start and then every few hours, so new releases show up without a restart. */
  startAutoRefresh(input: RefreshSources): void {
    setTimeout(() => void claudeModels.refresh(input).catch(() => undefined), 5_000);
    setInterval(() => void claudeModels.refresh(input).catch(() => undefined), refreshIntervalMs).unref();
  },
};
