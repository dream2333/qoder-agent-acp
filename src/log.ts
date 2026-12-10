import * as fs from "node:fs";

export function log(...args: unknown[]): void {
  console.error("[qoder-agent-acp]", ...args);
  const file = process.env.QODER_ACP_DEBUG_LOG;
  if (!file) return;
  try {
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) return;
      fs.appendFileSync(
        fd,
        `${new Date().toISOString()} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`,
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // logging must never break the adapter
  }
}
