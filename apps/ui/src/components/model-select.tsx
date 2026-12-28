import { Fragment, useSyncExternalStore } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { AgentBackendId, CodexStatus, CustomProvider, EffortLevel, ProvidersView } from "@/types";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";

export type ModelOption = { value: string; label: string };

/** Claude models of the account – the Core asks Claude Code / the API; this list only bridges the first load. */
let claudeModels: ModelOption[] = [
  { value: "claude-fable-5-2", label: "Fable 5.2" },
  { value: "claude-opus-5-5", label: "Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { value: "claude-haiku-5-5", label: "Haiku 5.5" },
];
export function setClaudeModels(models: ModelOption[]): void {
  if (models.length) claudeModels = models;
}

/** Models of a custom provider (ids as labels), or the Claude models when none is given. */
export const modelsForProvider = (provider?: Pick<CustomProvider, "models"> | null): ModelOption[] =>
  provider ? provider.models.map((model) => ({ value: model, label: model })) : claudeModels;

const codexDefaultOption: ModelOption = { value: "codex-default", label: t("Codex-Standard") };
/** Codex: its own default plus the model ids the user added. */
export const modelsForCodex = (extraModels: string[]): ModelOption[] => [codexDefaultOption, ...extraModels.map((model) => ({ value: model, label: model }))];

/** Harnold-Agent: every model of every ready provider, as "providerId::modelId". */
export const modelsForNative = (providers: Pick<CustomProvider, "id" | "name" | "models" | "ready">[]): ModelOption[] =>
  providers.filter((provider) => provider.ready).flatMap((provider) => provider.models.map((model) => ({ value: `${provider.id}::${model}`, label: `${provider.name} · ${model}` })));
/** One provider's models in the Harnold-Agent format. */
export const nativeModelsOf = (provider: Pick<CustomProvider, "id" | "name" | "models" | "ready">): ModelOption[] => modelsForNative([{ ...provider, ready: true }]);

/** Models one agent program offers: Codex's list, every provider for the Harnold-Agent, else Claude (or the active Anthropic provider). */
export function modelsForBackend(backendId: AgentBackendId | undefined, providers: ProvidersView | null, codex: CodexStatus | null): ModelOption[] {
  if (backendId === "codex") return modelsForCodex(codex?.models ?? []);
  if (backendId === "native") return modelsForNative(providers?.providers ?? []);
  const activeProvider = providers?.providers.find((provider) => provider.id === providers.activeId);
  return modelsForProvider(activeProvider?.protocol === "anthropic" ? activeProvider : null);
}

// Models of the workspace's active provider – shared by every picker that doesn't bring its own list.
let activeModels: ModelOption[] = claudeModels;
const modelListeners = new Set<() => void>();
export function setActiveModels(models: ModelOption[]): void {
  activeModels = models;
  modelListeners.forEach((listener) => listener());
}
export const getAgentModels = () => activeModels;
export const useAgentModels = () =>
  useSyncExternalStore(
    (listener) => {
      modelListeners.add(listener);
      return () => modelListeners.delete(listener);
    },
    getAgentModels,
  );

/** Harnold-Agent models are stored as "providerId::modelId"; an unknown provider id must never reach the screen. */
const withoutProviderId = (model: string) => (model.includes("::") ? model.slice(model.indexOf("::") + 2) : model);

export const modelLabel = (model: string) => [...activeModels, ...claudeModels, codexDefaultOption].find((agentModel) => agentModel.value === model)?.label ?? withoutProviderId(model);

/** The model that applies when nothing is chosen here, and where it comes from ("Einstellungen", "Umgebung X"). */
export type InheritedModel = { model: string; source: string };

const inheritValue = "inherit";

/**
 * Model picker. With `inherited`, "" means "take the inherited model" – shown by its real name, never as "Standard".
 * Without it, a concrete model must be picked.
 */
export function ModelSelect(props: { models?: ModelOption[]; value: string; onChange: (model: string) => void; inherited?: InheritedModel; compact?: boolean; className?: string }) {
  const activeModelList = useAgentModels();
  const models = props.models ?? activeModelList;
  const selectValue = props.value || (props.inherited ? inheritValue : models[0]?.value ?? "");
  const displayedModel = props.value || props.inherited?.model || "";
  return (
    <Select value={selectValue} onValueChange={(value) => props.onChange(value === inheritValue ? "" : value)}>
      <SelectTrigger
        size={props.compact ? "sm" : "default"}
        className={cn(props.compact ? "h-7 border-0 bg-transparent text-[12px] shadow-none hover:bg-foreground/5" : "w-60", props.className)}
      >
        <SelectValue>{models.find((model) => model.value === displayedModel)?.label ?? modelLabel(displayedModel)}</SelectValue>
      </SelectTrigger>
      <SelectContent align={props.compact ? "end" : "start"}>
        {props.inherited && (
          <SelectItem value={inheritValue}>
            {modelLabel(props.inherited.model)} <span className="text-muted-foreground">· {props.inherited.source}</span>
          </SelectItem>
        )}
        {models.map((agentModel) => (
          <SelectItem key={agentModel.value} value={agentModel.value}>
            {agentModel.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Effort levels like Claude Code's /effort ("" = the model decides). */
const effortChoices: { value: EffortLevel | ""; label: string }[] = [
  { value: "", label: t("Standard") },
  { value: "low", label: t("niedrig") },
  { value: "medium", label: t("mittel") },
  { value: "high", label: t("hoch") },
  { value: "xhigh", label: t("sehr hoch") },
  { value: "max", label: t("maximal") },
];

function PickerItem(props: { selected: boolean; onSelect: () => void; children: React.ReactNode }) {
  return (
    <DropdownMenuItem className="gap-2 pr-2 text-[12.5px]" onSelect={props.onSelect}>
      <span className="flex-1 truncate">{props.children}</span>
      <Check className={cn("size-3.5 shrink-0", !props.selected && "invisible")} />
    </DropdownMenuItem>
  );
}

/** One agent program with the models it offers. */
export type ModelGroup = { backendId: AgentBackendId; name: string; defaultModel: string; models: ModelOption[] };

/**
 * Program, model and effort in one picker (composer). Picking a model of another program switches the conversation
 * to it; the history goes along. The effort part only exists when the program supports it (onEffortChange set).
 */
export function ModelEffortPicker(props: {
  groups: ModelGroup[];
  backendId: AgentBackendId | null;
  /** "" = the inherited model, or the program's default. */
  value: string;
  onChange: (model: string, backendId: AgentBackendId | null) => void;
  inherited?: InheritedModel & { backendId: AgentBackendId | null };
  effort: EffortLevel | "";
  onEffortChange?: (effort: EffortLevel | "") => void;
}) {
  const group = props.groups.find((candidate) => candidate.backendId === props.backendId);
  const usesInherited = Boolean(props.inherited && !props.value && props.inherited.backendId === props.backendId);
  const inheritedFits = !group || group.models.some((model) => model.value === props.inherited?.model);
  const displayedModel = props.value || (usesInherited && inheritedFits ? props.inherited!.model : group?.defaultModel) || "";
  const modelName = group?.models.find((model) => model.value === displayedModel)?.label ?? modelLabel(displayedModel);
  const effortName = props.onEffortChange && props.effort ? effortChoices.find((choice) => choice.value === props.effort)?.label : null;
  const inheritedGroup = props.groups.find((candidate) => candidate.backendId === props.inherited?.backendId);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-7 max-w-64 items-center gap-1.5 rounded-md px-2 text-[12px] whitespace-nowrap transition-colors hover:bg-foreground/5 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          title={props.onEffortChange ? t("Modell und Denkaufwand") : t("Modell")}
        >
          <span className="truncate">{modelName}</span>
          {effortName && <span className="text-muted-foreground">· {effortName}</span>}
          <ChevronDown className="size-3.5 shrink-0 opacity-50" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[min(70vh,32rem)] w-64 overflow-y-auto">
        {props.inherited && (
          <PickerItem selected={usesInherited} onSelect={() => props.onChange("", props.inherited!.backendId)}>
            {modelLabel(inheritedGroup && !inheritedGroup.models.some((model) => model.value === props.inherited!.model) ? inheritedGroup.defaultModel : props.inherited.model)}{" "}
            <span className="text-muted-foreground">· {props.inherited.source}</span>
          </PickerItem>
        )}
        {props.groups.map((candidate) => (
          <Fragment key={candidate.backendId}>
            <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">{props.groups.length > 1 ? candidate.name : t("Modell")}</DropdownMenuLabel>
            {candidate.models.map((model) => (
              <PickerItem
                key={model.value}
                selected={candidate.backendId === props.backendId && (props.value === model.value || (!props.value && !usesInherited && model.value === displayedModel))}
                onSelect={() => props.onChange(model.value, candidate.backendId)}
              >
                {model.label}
              </PickerItem>
            ))}
          </Fragment>
        ))}
        {props.onEffortChange && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">{t("Denkaufwand")}</DropdownMenuLabel>
            {effortChoices.map((choice) => (
              <PickerItem key={choice.value || "default"} selected={props.effort === choice.value} onSelect={() => props.onEffortChange!(choice.value)}>
                {choice.label}
              </PickerItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
