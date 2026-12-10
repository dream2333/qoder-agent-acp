import { execFileSync } from "node:child_process";

export function resolveCliPath(): string | undefined {
  if (process.env.QODERCLI_PATH) return process.env.QODERCLI_PATH;
  for (const name of ["qodercli", "qoder"]) {
    try {
      const found = execFileSync("which", [name], { encoding: "utf8" }).trim();
      if (found) return found;
    } catch {
      // Try the next executable name.
    }
  }
  return undefined;
}
