import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function withWorkspace(test) {
  const cwd = await mkdtemp(join(tmpdir(), "qoder-acp-smoke-"));
  try {
    return await test(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function requireCompletedTurn(update) {
  if (update.stopReason !== "end_turn") {
    throw new Error(update.error?.message ?? `Qoder stopped the turn: ${update.stopReason}`);
  }
}
