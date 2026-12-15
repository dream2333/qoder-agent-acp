import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelInfo, PermissionMode, Query, SDKPermissionPolicy } from "@qoder-ai/qoder-agent-sdk";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";
import {
  canToggleThinking,
  contextWindows,
  defaultContextWindow,
  defaultThinking,
  modelChoices,
  reasoningEfforts,
} from "./model-catalog.js";
import { permissionModeId, type PermissionModeCatalog } from "./permission-modes.js";

type ConfigOption = Pick<v2.SessionConfigOption, "configId" | "name" | "category"> &
  (
    | ({ type: "select"; options: v2.SessionConfigSelectOption[] } & Omit<v2.SessionConfigSelect, "options">)
    | ({ type: "boolean" } & v2.SessionConfigBoolean)
  );

export interface ModelParameters {
  contextWindow?: number;
  thinking?: boolean;
  effort?: string;
}

/** The configuration and launch overrides for one session. */
export class SessionConfig {
  private mode: PermissionMode | undefined;
  private planning: boolean | undefined;
  private planModeAvailable = true;
  private disabledModes = new Set<PermissionMode>();
  private model: ModelInfo | undefined;
  private modelSelected = false;
  private contextWindow: number | undefined;
  private thinking: boolean | undefined;
  private effort: string | undefined;

  constructor(
    private models: ModelInfo[] = [],
    private readonly permissionModes?: PermissionModeCatalog,
  ) {
    const override = process.env.QODER_ACP_PERMISSION_MODE;
    this.mode = override ? permissionModeId(override) : permissionModes?.currentMode;
    this.selectModel(undefined, false);
  }

  seed(
    models: ModelInfo[],
    currentModel: string | undefined,
    mode: PermissionMode | undefined,
    policy?: SDKPermissionPolicy,
  ): void {
    this.models = models;
    this.selectModel(this.modelOverride(), this.modelSelected, currentModel);
    if (mode) this.mode = permissionModeId(mode);
    if (policy) this.updatePermissionPolicy(policy);
  }

  updatePermissionPolicy(policy: SDKPermissionPolicy): void {
    this.disabledModes = new Set(policy.disabledModes.map(permissionModeId));
    // Let Qoder select an allowed mode when policy revokes the current choice.
    if (this.mode && this.disabledModes.has(this.mode)) this.mode = undefined;
  }

  updateModels(models: ModelInfo[]): void {
    const currentModel = this.model?.value;
    this.models = models;
    this.selectModel(currentModel, this.modelSelected);
  }

  async applyInitial(entries: v2.InitialSessionConfigOption[]): Promise<void> {
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.configId)) throw RequestError.invalidParams(`Duplicate config option: ${entry.configId}`);
      seen.add(entry.configId);
      await this.apply(entry);
    }
  }

  async bindPlanMode(query: Query, capabilities: ReadonlySet<string>): Promise<void> {
    if (!capabilities.has("plan_mode_v1") || !query.getPlanMode || !query.setPlanMode) {
      this.planModeAvailable = false;
      const requested = this.planning;
      this.planning = undefined;
      if (requested) throw new Error("This Qoder CLI does not support Plan Mode.");
      return;
    }
    this.planModeAvailable = true;
    const initial = this.planning;
    const current = await query.getPlanMode();
    if (initial === undefined || initial === current.active) this.planning = current.active;
    else await this.setPlanMode(initial, query);
  }

  private async setPlanMode(active: boolean, query?: Query): Promise<void> {
    if (query && (!query.setPlanMode || (await query.setPlanMode(active)).active !== active))
      throw new Error("Qoder did not accept the requested Plan Mode setting.");
    this.planning = active;
  }

  updatePlanMode(active: boolean): boolean {
    if (this.planning === active) return false;
    this.planning = active;
    return true;
  }

  planMode(): boolean | undefined {
    return this.planning;
  }

  private selectableModels(): ModelInfo[] {
    return this.models.filter((model) => model.isEnabled !== false);
  }

  private selectModel(value: string | undefined, explicit: boolean, reportedModel?: string): void {
    const selectable = this.selectableModels();
    const preferred = selectable.find((model) => model.value === value);
    const defaultModel =
      this.models.find((item) => item.value === reportedModel) ?? this.models.find((item) => item.isDefault);
    this.model =
      preferred ??
      selectable.find((item) => item.value === defaultModel?.value) ??
      selectable.find((item) => item.isDefault) ??
      selectable[0];
    // Pin the fallback so the CLI does not resume with a model the catalog removed or disabled.
    this.modelSelected =
      this.model !== undefined &&
      (explicit || defaultModel?.isEnabled === false || (value !== undefined && preferred === undefined));
    if (!canToggleThinking(this.model)) this.thinking = undefined;
    if (this.effort !== undefined && !reasoningEfforts(this.model).includes(this.effort)) this.effort = undefined;
    if (this.contextWindow !== undefined) {
      const windows = contextWindows(this.model);
      if (windows.length < 2 || !windows.some((tier) => tier.value === String(this.contextWindow))) {
        this.contextWindow = undefined;
      }
    }
  }

  private thinkingEnabled(): boolean | undefined {
    if (!canToggleThinking(this.model)) return undefined;
    return this.thinking ?? defaultThinking(this.model);
  }

  options(): ConfigOption[] {
    const options: ConfigOption[] = [];
    const model = this.model;
    if (model) {
      options.push({
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model.value,
        options: modelChoices(this.selectableModels()),
      });
    }
    const thinking = this.thinkingEnabled();
    const efforts = reasoningEfforts(model);
    const [firstEffort] = efforts;
    if (thinking !== false && firstEffort !== undefined) {
      const richEfforts = model?.thinking_config?.enabled?.efforts;
      const defaultEffort = model?.defaultEffort;
      const declaredDefault =
        defaultEffort !== undefined && efforts.includes(defaultEffort)
          ? defaultEffort
          : efforts.find((effort) => richEfforts?.[effort]?.is_default);
      options.push({
        configId: "effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: this.effort ?? declaredDefault ?? firstEffort,
        options: efforts.map((effort) => {
          const description = richEfforts?.[effort]?.description;
          return { value: effort, name: effort, ...(description ? { description } : {}) };
        }),
      });
    }
    const windows = contextWindows(model);
    const [firstWindow] = windows;
    if (firstWindow && windows.length > 1) {
      const preferred = String(this.contextWindow ?? defaultContextWindow(model));
      options.push({
        configId: "contextWindow",
        name: "Context window",
        category: "model_config",
        type: "select",
        currentValue: windows.some((tier) => tier.value === preferred) ? preferred : firstWindow.value,
        options: windows,
      });
    }
    if (thinking !== undefined) {
      options.push({
        configId: "thinking",
        name: "Thinking",
        category: "model_config",
        type: "boolean",
        currentValue: thinking,
      });
    }
    const modes = this.permissionModes?.options.filter(({ value }) => !this.disabledModes.has(value));
    const mode = this.mode ?? this.permissionModes?.currentMode;
    if (mode && modes?.some(({ value }) => value === mode)) {
      options.push({
        configId: "mode",
        name: "Permission mode",
        category: "mode",
        type: "select",
        currentValue: mode,
        options: modes,
      });
    }
    // T3 selects the interaction mode before the first query starts.
    if (this.planModeAvailable) {
      options.push({
        configId: "planMode",
        name: "Interaction mode",
        category: "collaboration_mode",
        type: "select",
        currentValue: this.planning ? "plan" : "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan Mode" },
        ],
      });
    }
    return options;
  }

  currentEffort(): string | undefined {
    return this.thinkingEnabled() === false ? undefined : this.effort;
  }

  modelParameters(): ModelParameters {
    const effort = this.currentEffort();
    return {
      ...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
      ...(this.thinking !== undefined ? { thinking: this.thinking } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
  }

  permissionMode(): PermissionMode | undefined {
    return this.mode;
  }

  modelOverride(): string | undefined {
    const hasParameters =
      this.contextWindow !== undefined || this.thinking !== undefined || this.currentEffort() !== undefined;
    return this.modelSelected || hasParameters ? this.model?.value : undefined;
  }

  assertModelAvailable(): void {
    if (!this.model && this.models.length > 0)
      throw RequestError.invalidParams("No Qoder model is currently available");
  }

  modelCatalog(): ModelInfo[] {
    return this.models;
  }

  async set(params: v2.SetSessionConfigOptionRequest, query: Query | undefined): Promise<v2.SessionConfigOption[]> {
    if (!(await this.apply(params, query))) {
      const unavailable =
        params.configId === "model" &&
        this.models.some((model) => model.value === params.value && model.isEnabled === false);
      throw RequestError.invalidParams(
        unavailable
          ? `Unavailable model: ${String(params.value)}`
          : `Invalid value for config option: ${params.configId}`,
      );
    }
    return this.options();
  }

  private async apply(
    { configId, type, value }: { configId: string; type: string; value?: unknown },
    query?: Query,
  ): Promise<boolean> {
    const option = this.options().find((item) => item.configId === configId);
    if (option?.type === "boolean" && type === "boolean" && typeof value === "boolean") {
      this.thinking = value;
      return true;
    }
    if (option?.type !== "select" || type !== "id" || typeof value !== "string") return false;
    const selected = configId === "mode" ? permissionModeId(value) : value;
    const allowed = option.options.some((item) => item.value === selected);
    if (!allowed) return false;
    if (configId === "model") {
      await query?.setModel(value);
      this.selectModel(value, true);
    } else if (configId === "effort") {
      this.effort = value;
    } else if (configId === "contextWindow") {
      this.contextWindow = Number(value);
    } else if (configId === "planMode") {
      await this.setPlanMode(value === "plan", query);
    } else if (configId === "mode") {
      const mode = permissionModeId(value);
      await query?.setPermissionMode(mode);
      this.mode = this.disabledModes.has(mode) ? undefined : mode;
    } else {
      return false;
    }
    return true;
  }
}
