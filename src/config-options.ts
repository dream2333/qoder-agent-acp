import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelInfo, PermissionMode, Query } from "@qoder-ai/qoder-agent-sdk";
import { RequestError } from "@agentclientprotocol/sdk/experimental/v2";

const MODES: Array<{ value: PermissionMode; name: string; description: string }> = [
  { value: "default", name: "Default", description: "Ask for permission on sensitive operations" },
  { value: "acceptEdits", name: "Accept edits", description: "Auto-approve file edits" },
  { value: "auto", name: "Auto", description: "Model-classified approvals" },
  { value: "bypassPermissions", name: "Full access", description: "Skip permission checks" },
];

type SelectOption = v2.SessionConfigOption & { type: "select"; options: v2.SessionConfigSelectOption[] };

/** The model and mode config options of one session. */
export class SessionConfig {
  private mode = (process.env.QODER_ACP_PERMISSION_MODE ?? "default") as PermissionMode;
  private currentModel: string | undefined;
  private modelSelected = false;
  private modeSelected = false;
  private effort: string | undefined;

  constructor(private models: ModelInfo[] = []) {
    this.selectModel(undefined, false);
  }

  seed(models: ModelInfo[], currentModel: string | undefined, mode: PermissionMode | undefined): void {
    this.models = models;
    this.selectModel(this.modelOverride(), this.modelSelected, currentModel);
    if (mode && !this.modeSelected) this.mode = mode;
  }

  updateModels(models: ModelInfo[]): void {
    this.models = models;
    this.selectModel(this.currentModel, this.modelSelected);
  }

  async applyInitial(entries: v2.InitialSessionConfigOption[]): Promise<void> {
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.configId)) throw RequestError.invalidParams(`Duplicate config option: ${entry.configId}`);
      seen.add(entry.configId);
      if (entry.type !== "id" || typeof entry.value !== "string") continue;
      const option = this.options().find((option) => option.configId === entry.configId);
      if (option?.options.some((item) => item.value === entry.value)) {
        await this.apply(entry.configId, entry.value, undefined);
      }
    }
  }

  private selectModel(value: string | undefined, explicit: boolean, reportedModel?: string): void {
    const preferred = this.models.find((model) => model.value === value);
    const model =
      preferred ??
      this.models.find((item) => item.value === reportedModel) ??
      this.models.find((item) => item.isDefault) ??
      this.models[0];
    this.currentModel = model?.value;
    this.modelSelected = preferred !== undefined && explicit;
    if (this.effort !== undefined && !model?.efforts?.includes(this.effort)) this.effort = undefined;
  }

  options(): SelectOption[] {
    const options: SelectOption[] = [];
    const [firstModel] = this.models;
    if (firstModel) {
      options.push({
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: this.currentModel ?? firstModel.value,
        options: this.models.map((m) => ({
          value: m.value,
          name: m.displayName,
          ...(m.description ? { description: m.description } : {}),
        })),
      });
    }
    const model = this.models.find((m) => m.value === this.currentModel);
    const efforts = model?.efforts ?? [];
    const [firstEffort] = efforts;
    if (firstEffort !== undefined) {
      const declaredDefault = model?.defaultEffort;
      options.push({
        configId: "effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue:
          this.effort ??
          (declaredDefault !== undefined && efforts.includes(declaredDefault) ? declaredDefault : firstEffort),
        options: efforts.map((e) => ({ value: e, name: e })),
      });
    }
    options.push({
      configId: "mode",
      name: "Permission mode",
      category: "mode",
      type: "select",
      currentValue: this.mode,
      options: MODES.map((m) => ({ value: m.value, name: m.name, description: m.description })),
    });
    return options;
  }

  currentEffort(): string | undefined {
    return this.effort;
  }

  permissionMode(): PermissionMode {
    return this.mode;
  }

  modelOverride(): string | undefined {
    return this.modelSelected ? this.currentModel : undefined;
  }

  modelCatalog(): ModelInfo[] {
    return this.models;
  }

  async set(params: v2.SetSessionConfigOptionRequest, query: Query | undefined): Promise<v2.SessionConfigOption[]> {
    if (params.type !== "id" || typeof params.value !== "string") {
      throw RequestError.invalidParams(`Unsupported config value type: ${params.type}`);
    }
    await this.apply(params.configId, params.value, query);
    return this.options();
  }

  private async apply(configId: string, value: string, query: Query | undefined): Promise<void> {
    if (configId === "model") {
      if (!this.models.some((m) => m.value === value)) {
        throw RequestError.invalidParams(`Unknown model: ${value}`);
      }
      await query?.setModel(value);
      this.selectModel(value, true);
    } else if (configId === "effort") {
      const model = this.models.find((m) => m.value === this.currentModel);
      if (!(model?.efforts ?? []).includes(value)) {
        throw RequestError.invalidParams(`Unknown effort for ${this.currentModel}: ${value}`);
      }
      this.effort = value;
    } else if (configId === "mode") {
      const mode = MODES.find((m) => m.value === value);
      if (!mode) throw RequestError.invalidParams(`Unknown mode: ${value}`);
      await query?.setPermissionMode(mode.value);
      this.mode = mode.value;
      this.modeSelected = true;
    } else {
      throw RequestError.invalidParams(`Unknown config option: ${configId}`);
    }
  }
}
