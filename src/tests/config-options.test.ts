import type { ModelInfo } from "@qoder-ai/qoder-agent-sdk";
import { describe, expect, it, vi } from "vite-plus/test";
import { SessionConfig } from "../config-options.js";

const basic: ModelInfo = { value: "basic", displayName: "Basic", description: "" };
const reasoning: ModelInfo = {
  value: "reasoning",
  displayName: "Reasoning",
  description: "",
  efforts: ["low", "high"],
};

describe("SessionConfig", () => {
  it("only offers permission mode when there are no models", () => {
    const onChange = vi.fn();
    const config = new SessionConfig(onChange);

    config.seed([], undefined, "acceptEdits");

    expect(config.options()).toMatchObject([{ configId: "mode", currentValue: "acceptEdits" }]);
    expect(onChange).toHaveBeenCalledWith(config.options());
  });

  it("falls back to the first model and its first effort without declared defaults", () => {
    const config = new SessionConfig(vi.fn());

    config.seed([reasoning, basic], undefined, undefined);

    expect(config.options()).toMatchObject([
      { configId: "model", currentValue: "reasoning" },
      { configId: "effort", currentValue: "low" },
      { configId: "mode", currentValue: "default" },
    ]);
  });

  it("offers the declared default effort and removes the option when the model is removed", () => {
    const config = new SessionConfig(vi.fn());
    config.seed([basic, { ...reasoning, isDefault: true, defaultEffort: "high" }], undefined, undefined);

    expect(config.options()).toMatchObject([
      { configId: "model", currentValue: "reasoning" },
      { configId: "effort", currentValue: "high" },
      { configId: "mode", currentValue: "default" },
    ]);
    config.updateModels([basic]);
    expect(config.options()).toMatchObject([
      { configId: "model", currentValue: "basic" },
      { configId: "mode", currentValue: "default" },
    ]);
  });

  it("rejects an unsupported effort without changing the selected value", async () => {
    const config = new SessionConfig(vi.fn());
    config.seed([reasoning], undefined, undefined);
    const before = config.options();

    await expect(
      config.set({ sessionId: "test-session", configId: "effort", type: "id", value: "medium" }, undefined),
    ).rejects.toMatchObject({ code: -32602 });
    expect(config.options()).toEqual(before);
  });

  it("clears an unsupported override when switching models or refreshing the catalog", async () => {
    const config = new SessionConfig(vi.fn());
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
    expect(config.modelOverride()).toBeUndefined();
    expect(config.options()[0]).toMatchObject({ configId: "model", currentValue: basic.value });
  });
});
