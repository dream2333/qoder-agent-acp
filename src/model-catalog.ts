import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { ModelInfo } from "@qoder-ai/qoder-agent-sdk";

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
const DISABLED_EFFORTS = new Set(["disabled", "off", "none"]);

export function reasoningEfforts(model: ModelInfo | undefined): string[] {
  const efforts = model?.efforts ?? Object.keys(model?.thinking_config?.enabled?.efforts ?? {});
  const enabled = new Set(efforts.filter((effort) => !DISABLED_EFFORTS.has(effort)));
  return [...EFFORT_ORDER.filter((effort) => enabled.delete(effort)), ...enabled];
}

export function canToggleThinking(model: ModelInfo | undefined): boolean {
  return model?.supportsDisabled ?? model?.thinking_config?.disabled !== undefined;
}

export function defaultThinking(model: ModelInfo | undefined): boolean {
  return model?.thinking_config?.enabled?.is_default ?? !DISABLED_EFFORTS.has(model?.defaultEffort ?? "");
}

export function defaultContextWindow(model: ModelInfo | undefined): number | undefined {
  const tokens = model?.defaultContextWindow;
  if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0) return tokens;
  return Object.values(model?.context_config ?? {}).find((tier) => tier.is_default && tier.token_count > 0)
    ?.token_count;
}

export function contextWindows(model: ModelInfo | undefined): Array<{ value: string; name: string }> {
  const tiers = new Map<number, string>();
  for (const [name, { token_count }] of Object.entries(model?.context_config ?? {})) {
    if (Number.isSafeInteger(token_count) && token_count > 0) tiers.set(token_count, name);
  }
  for (const tokens of model?.availableContextWindows ?? []) {
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tiers.has(tokens)) continue;
    const name =
      tokens % 1_000 !== 0
        ? tokens.toLocaleString("en-US")
        : tokens >= 1_000_000
          ? `${tokens / 1_000_000}M`
          : `${tokens / 1_000}K`;
    tiers.set(tokens, name);
  }
  return [...tiers].sort(([left], [right]) => left - right).map(([tokens, name]) => ({ value: String(tokens), name }));
}

export function modelChoices(models: ModelInfo[]): v2.SessionConfigSelectOptions {
  const groups = {
    default: { groupId: "default", name: "Default", options: new Array<v2.SessionConfigSelectOption>() },
    enterprise: { groupId: "enterprise", name: "Enterprise", options: new Array<v2.SessionConfigSelectOption>() },
    custom: { groupId: "custom", name: "Custom", options: new Array<v2.SessionConfigSelectOption>() },
  };
  for (const model of models) {
    const enterprise =
      model.source === "organization" || (model.source === undefined && model.serverScene === "byok_enterprise");
    const custom = model.source === "user" || model.source === "custom";
    const group = enterprise ? groups.enterprise : custom ? groups.custom : groups.default;
    const source = model.source ? ` · ${model.source}` : "";
    const factor = model.priceFactor;
    const multiplier = factor !== undefined && Number.isFinite(factor) && factor >= 0 ? ` · ${factor}×` : "";
    group.options.push({
      value: model.value,
      name: `${model.displayName}${source}${multiplier}`,
      ...(model.description ? { description: model.description } : {}),
    });
  }
  const populated = Object.values(groups).filter(({ options }) => options.length > 0);
  return populated.length > 1 ? populated : (populated[0]?.options ?? []);
}
