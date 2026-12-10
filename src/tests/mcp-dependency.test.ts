import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";

it("declares the MCP SDK as a direct runtime dependency", () => {
  const manifest: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(manifest).toMatchObject({
    dependencies: { "@modelcontextprotocol/sdk": expect.any(String) },
  });
});
