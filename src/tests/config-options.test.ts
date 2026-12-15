import type { ModelInfo } from "@qoder-ai/qoder-agent-sdk";
import { describe, expect, it } from "vite-plus/test";
import { SessionConfig } from "../config-options.js";
import { permissionModes } from "./harness.js";

const planMode = { configId: "planMode", category: "collaboration_mode", currentValue: "default" };
const basic: ModelInfo = { value: "basic", displayName: "Basic", description: "" };
const reasoning: ModelInfo = {
  value: "reasoning",
  displayName: "Reasoning",
  description: "",
  efforts: ["low", "high"],
};

describe("SessionConfig", () => {
  it("offers permission and interaction modes without a model catalogue", () => {
    const config = new SessionConfig([], permissionModes);

    config.seed([], undefined, "acceptEdits");

    expect(config.options()).toMatchObject([{ configId: "mode", currentValue: "acceptEdits" }, planMode]);
  });

  it("falls back to the first model and its first effort without declared defaults", () => {
    const config = new SessionConfig([], permissionModes);

    config.seed([reasoning, basic], undefined, undefined);

    expect(config.options()).toMatchObject([
      { configId: "model", currentValue: "reasoning" },
      { configId: "effort", currentValue: "low" },
      { configId: "mode", currentValue: "default" },
      planMode,
    ]);
  });

  it("offers the declared default effort and removes the option when the model is removed", () => {
    const config = new SessionConfig([], permissionModes);
    config.seed([basic, { ...reasoning, isDefault: true, defaultEffort: "high" }], undefined, undefined);

    expect(config.options()).toMatchObject([
      { configId: "model", currentValue: "reasoning" },
      { configId: "effort", currentValue: "high" },
      { configId: "mode", currentValue: "default" },
      planMode,
    ]);
    config.updateModels([basic]);
    expect(config.options()).toMatchObject([
      { configId: "model", currentValue: "basic" },
      { configId: "mode", currentValue: "default" },
      planMode,
    ]);
  });

  it("rejects an unsupported effort without changing the selected value", async () => {
    const config = new SessionConfig();
    config.seed([reasoning], undefined, undefined);
    const before = config.options();

    await expect(
      config.set({ sessionId: "test-session", configId: "effort", type: "id", value: "medium" }, undefined),
    ).rejects.toMatchObject({ code: -32602 });
    expect(config.options()).toEqual(before);
  });

  it("clears an unsupported override when switching models or refreshing the catalog", async () => {
    const config = new SessionConfig();
    const other = { ...reasoning, value: "other", efforts: ["low"] };
    config.seed([reasoning, other], reasoning.value, undefined);
    const set = (configId: string, value: string) =>
      config.set({ sessionId: "test-session", configId, type: "id", value }, undefined);

    await set("effort", "high");
    await set("model", other.value);
    expect(config.currentEffort()).toBeUndefined();
    expect(config.options()[1]).toMatchObject({ configId: "effort", currentValue: "low" });

    await set("effort", "low");
    config.updateModels([{ ...other, efforts: ["medium"], defaultEffort: "invalid" }]);
    expect(config.currentEffort()).toBeUndefined();
    expect(config.options()[1]).toMatchObject({ configId: "effort", currentValue: "medium" });

    config.seed([basic], "missing", undefined);
    expect(config.modelOverride()).toBe(basic.value);
    expect(config.options()[0]).toMatchObject({ configId: "model", currentValue: basic.value });
  });

  it("labels enabled models with their Qoder source and published multipliers in catalog order", async () => {
    const config = new SessionConfig(
      [
        { ...basic, value: "disabled", isDefault: true, isEnabled: false },
        { ...reasoning, source: "organization", isEnabled: true },
        { ...basic, source: "system", priceFactor: 0 },
        { ...basic, value: "legacy", displayName: "Legacy", serverScene: "byok_enterprise" },
        { ...basic, value: "custom", displayName: "Custom model", source: "custom" },
        { ...basic, value: "user", displayName: "User model", source: "user" },
      ],
      permissionModes,
    );
    expect(config.options()[0]).toMatchObject({
      configId: "model",
      currentValue: "reasoning",
      options: [
        { value: "reasoning", name: "Reasoning · organization" },
        { value: "basic", name: "Basic · system · 0×" },
        { value: "legacy", name: "Legacy" },
        { value: "custom", name: "Custom model · custom" },
        { value: "user", name: "User model · user" },
      ],
    });
    expect(config.modelOverride()).toBe("reasoning");
    const disabled = { configId: "model", type: "id" as const, value: "disabled" };
    await config.applyInitial([disabled]);
    await expect(config.set({ sessionId: "test-session", ...disabled }, undefined)).rejects.toMatchObject({
      code: -32602,
      data: "Unavailable model: disabled",
    });
    config.updateModels([{ ...basic, isEnabled: false }]);
    expect(config.options().map((option) => option.configId)).toEqual(["mode", "planMode"]);
    expect(() => config.assertModelAvailable()).toThrow();
  });

  it("uses Qoder's model-specific context tiers and thinking metadata", async () => {
    const config = new SessionConfig(
      [
        {
          ...reasoning,
          efforts: ["high", "off", "low"],
          defaultEffort: "off",
          thinking_config: {
            disabled: {},
            enabled: { is_default: false, efforts: { high: { is_default: true, description: "Deep reasoning" } } },
          },
          context_config: { "400K": { token_count: 400_000, is_default: true }, "200K": { token_count: 200_000 } },
          availableContextWindows: [400_000, 200_000, 1_000_000],
        },
        { ...basic, availableContextWindows: [200_000] },
      ],
      permissionModes,
    );
    const option = (configId: string) => config.options().find((option) => option.configId === configId);
    expect(option("contextWindow")).toMatchObject({
      currentValue: "400000",
      options: [
        { value: "200000", name: "200K" },
        { value: "400000", name: "400K" },
        { value: "1000000", name: "1M" },
      ],
    });
    expect(option("thinking")).toMatchObject({ type: "boolean", currentValue: false });
    expect(option("effort")).toBeUndefined();
    expect(config.modelParameters()).toEqual({});
    await config.applyInitial([{ configId: "thinking", type: "boolean", value: true }]);
    expect(option("effort")).toMatchObject({
      currentValue: "high",
      options: [{ value: "low" }, { value: "high", description: "Deep reasoning" }],
    });
    await config.applyInitial([
      { configId: "effort", type: "id", value: "high" },
      { configId: "contextWindow", type: "id", value: "200000" },
    ]);
    const set = (configId: string, value: string) =>
      config.set({ sessionId: "test-session", configId, type: "id", value }, undefined);
    await expect(set("contextWindow", "800000")).rejects.toMatchObject({ code: -32602 });
    await expect(set("thinking", "false")).rejects.toMatchObject({ code: -32602 });
    expect(config.modelParameters()).toEqual({ contextWindow: 200_000, thinking: true, effort: "high" });
    expect(config.modelOverride()).toBe("reasoning");
    await set("model", "basic");
    expect(config.options().map((option) => option.configId)).toEqual(["model", "mode", "planMode"]);
    expect(config.modelParameters()).toEqual({});
  });

  it("applies the SDK permission policy to the choices supplied by the CLI", async () => {
    const config = new SessionConfig([], permissionModes);
    const mode = (value: string) => ({ sessionId: "test-session", configId: "mode", type: "id" as const, value });
    await config.set(mode("dontAsk"), undefined);
    expect(config.permissionMode()).toBe("dontAsk");
    config.seed([], undefined, "yolo", { disabledModes: ["yolo", "auto"] });
    expect(config.options()).toMatchObject([
      {
        configId: "mode",
        currentValue: "default",
        options: [{ value: "default" }, { value: "acceptEdits" }, { value: "dontAsk" }],
      },
      planMode,
    ]);
    expect(config.permissionMode()).toBeUndefined();
    await expect(config.set(mode("bypassPermissions"), undefined)).rejects.toMatchObject({ code: -32602 });
  });

  it("omits the permission picker when Qoder reports a current mode without a catalogue", () => {
    const config = new SessionConfig();
    config.seed([], undefined, "auto");
    expect(config.options()).toMatchObject([planMode]);
    expect(config.permissionMode()).toBe("auto");
  });
});
