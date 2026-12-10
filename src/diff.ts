import * as fs from "node:fs";
import * as path from "node:path";
import { createTwoFilesPatch } from "diff";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

const MAX_BYTES = 1024 * 1024;

export interface DiffPreview {
  path: string;
  exists: boolean;
  oldText: string;
  newText: string;
}

/** The typed v2 diff content: a path change plus the computed git patch. */
export function diffContent(diff: DiffPreview): v2.ToolCallContent {
  const text = createTwoFilesPatch(diff.path, diff.path, diff.oldText, diff.newText, "", "", {
    context: 3,
  });
  return {
    type: "diff",
    changes: [diff.exists ? { operation: "modify", path: diff.path } : { operation: "add", path: diff.path }],
    patch: { format: "git_patch", text },
  };
}

/**
 * The before/after of an Edit/Write call, computed from its input: Qoder's
 * tool output carries no structured patch, and ACP clients render the patch
 * from oldText/newText themselves.
 */
export function editDiff(toolName: string, input: Record<string, unknown>, cwd: string): DiffPreview | undefined {
  if (toolName !== "Edit" && toolName !== "Write" && toolName !== "NotebookEdit") return undefined;
  const filePath = input.file_path ?? input.notebook_path;
  if (typeof filePath !== "string") return undefined;
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  let oldText = "";
  let exists = false;
  try {
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
      oldText = fs.readFileSync(resolved, "utf8");
      exists = true;
    }
  } catch {
    return undefined;
  }
  if (toolName === "Write") {
    const content = input.content;
    if (typeof content !== "string" || content.length > MAX_BYTES) return undefined;
    return { path: resolved, exists, oldText, newText: content };
  }
  if (!exists) return undefined;
  const oldString = input.old_string;
  const newString = input.new_string;
  if (typeof oldString !== "string" || typeof newString !== "string") return undefined;
  if (!oldText.includes(oldString)) return undefined;
  const newText =
    input.replace_all === true ? oldText.split(oldString).join(newString) : oldText.replace(oldString, () => newString);
  if (newText.length > MAX_BYTES) return undefined;
  return { path: resolved, exists, oldText, newText };
}
