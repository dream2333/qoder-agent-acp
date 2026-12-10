import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { diffContent, editDiff } from "../diff.js";

it("distinguishes edits to an empty file from creating a new file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "qoder-acp-diff-"));
  try {
    await writeFile(join(cwd, "empty.txt"), "");
    const existing = editDiff("Write", { file_path: "empty.txt", content: "new" }, cwd);
    const missing = editDiff("Write", { file_path: "missing.txt", content: "new" }, cwd);
    expect(existing && diffContent(existing)).toMatchObject({
      changes: [{ operation: "modify", path: join(cwd, "empty.txt") }],
    });
    expect(missing && diffContent(missing)).toMatchObject({
      changes: [{ operation: "add", path: join(cwd, "missing.txt") }],
    });
    expect(editDiff("Write", { file_path: cwd, content: "new" }, cwd)).toBeUndefined();
    expect(editDiff("Edit", { file_path: "missing.txt", old_string: "", new_string: "new" }, cwd)).toBeUndefined();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
