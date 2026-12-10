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
});
