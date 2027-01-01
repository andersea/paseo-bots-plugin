import type { PaseoAgentTimelineHandle, PaseoAgentTimelineRefetchOptions } from "@getpaseo/client";

type Timeline = Pick<PaseoAgentTimelineHandle, "refetch">;
type Page = Awaited<ReturnType<Timeline["refetch"]>>;
export type TimelineEntry = Page["entries"][number];

// A broken cursor chain cannot prove a delivery is missing. Retry from a fresh tail.
export async function* timelinePages(timeline: Timeline,
  options: Pick<PaseoAgentTimelineRefetchOptions, "projection" | "limit" | "wholeTurns"> = {}) {
  let cursor: Page["startCursor"] = null;
  for (;;) {
    const page: Page = await timeline.refetch({
      projection: "canonical", ...options, ...(cursor ? { direction: "before", cursor } : { direction: "tail" }),
    });
    if (page.error) throw new Error(page.error);
    if (cursor && (page.reset || page.staleCursor || (cursor.epoch && page.epoch && page.epoch !== cursor.epoch) ||
        (page.hasOlder && page.startCursor && page.startCursor.seq >= cursor.seq))) {
      throw new Error("The timeline changed during pagination");
    }
    yield page;
    if (!page.hasOlder) return;
    if (!page.startCursor) throw new Error("The timeline changed during pagination");
    cursor = page.startCursor;
  }
}

const messagePrefix = "paseo-agent-message:";
export function messageIds({ item }: TimelineEntry) {
  if (item.type === "user_message") return [item.clientMessageId, item.messageId];
  if (item.type === "tool_call" && item.callId?.startsWith(messagePrefix)) return [item.callId.slice(messagePrefix.length)];
  return [];
}

export async function messageTurns(timeline: Timeline, ids: Set<string>) {
  const turns = new Map<string, string | undefined>();
  if (!ids.size) return turns;
  try {
    for await (const { entries } of timelinePages(timeline, { limit: 100 })) {
      for (const entry of entries) for (const id of messageIds(entry)) {
        if (id && ids.has(id) && !turns.has(id)) turns.set(id, entry.turnId);
      }
      if (turns.size === ids.size) break;
    }
    // An absent key means history is incomplete. Only a complete scan proves absence.
    for (const id of ids) if (!turns.has(id)) turns.set(id, undefined);
  } catch (error) {
    console.warn("Message history", error);
  }
  return turns;
}

export async function missingTimelineItems<T extends { id: string }>(
  timeline: Timeline, kind: string, rows: T[],
  matches?: (saved: T, data: unknown) => boolean,
) {
  const missing = new Map(rows.map((row) => [row.id, row]));
  if (!missing.size) return [];
  for await (const page of timelinePages(timeline)) {
    for (const { item } of page.entries) {
      if (item.type !== "plugin" || item.kind !== kind) continue;
      const saved = missing.get(item.id);
      if (saved && (!matches || matches(saved, item.data))) missing.delete(item.id);
    }
    if (!missing.size) break;
  }
  return [...missing.values()];
}
