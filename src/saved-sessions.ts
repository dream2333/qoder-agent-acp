import {
  getSessionInfo,
  getSessionMessages,
  listSessions,
  type DaemonSessionInfo,
  type SessionMessage,
} from "@qoder-ai/qoder-agent-sdk";

// Goal kickoffs are internal messages and T3 can prepend an instruction block.
// Neither supplies a summary, so the SDK may omit a real session from its index.
async function readTranscript(sessionId: string, dir?: string, replay = false) {
  const messages = await getSessionMessages(sessionId, {
    dir,
    view: "historical",
    ...(replay ? {} : { limit: 1 }),
  });
  const first = messages[0];
  if (!first || (first.session_id && first.session_id !== sessionId)) return;
  const message = first.message;
  if (!message || typeof message !== "object" || !("content" in message)) return;
  if (typeof message.content !== "string" && !Array.isArray(message.content)) return;
  return messages;
}

export async function findSavedSession(
  sessionId: string,
  dir?: string,
  replay = false,
): Promise<{ cwd?: string; history?: SessionMessage[] } | undefined> {
  const info = await getSessionInfo(sessionId, { dir });
  if (info) return info;
  const history = await readTranscript(sessionId, dir, replay);
  if (!history) return undefined;
  return { cwd: dir, history: replay ? history : undefined };
}

interface Listing {
  sessionId: string;
  cwd: string;
  title: string | null;
  lastModified: number;
}

/** Merge before pagination. The daemon also lists empty and sidechain files. */
export async function listSavedSessions(
  dir: string | undefined,
  daemonIndex: Promise<DaemonSessionInfo[]>,
  offset: number,
  limit: number,
): Promise<Listing[]> {
  const [indexed, candidates] = await Promise.all([listSessions({ dir }), daemonIndex]);
  const rows = new Map<string, Listing>();
  for (const info of indexed) {
    rows.set(info.sessionId, {
      sessionId: info.sessionId,
      cwd: info.cwd ?? dir ?? "",
      title: info.customTitle ?? info.summary ?? null,
      lastModified: info.lastModified,
    });
  }
  for (const item of candidates) {
    const sessionId = item.localSessionId;
    const cwd = item.cwd || dir;
    const lastModified = Date.parse(item.updatedAt);
    if (!cwd || rows.has(sessionId) || !Number.isFinite(lastModified)) continue;
    rows.set(sessionId, { sessionId, cwd, title: null, lastModified });
  }

  const sorted = [...rows.values()].sort(
    (a, b) => b.lastModified - a.lastModified || a.sessionId.localeCompare(b.sessionId),
  );
  const page: Listing[] = [];
  for (const row of sorted) {
    // Only probe daemon-only entries as far as the requested page.
    if (row.title === null && !(await readTranscript(row.sessionId, dir ?? row.cwd))) continue;
    if (offset > 0) {
      offset--;
      continue;
    }
    page.push(row);
    if (page.length >= limit) break;
  }
  return page;
}
