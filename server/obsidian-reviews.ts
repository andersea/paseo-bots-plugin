import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { obsidianReviewCard, obsidianReviewKind, obsidianReviewRpc, obsidianReviewState, type ObsidianReviewState } from "../shared/obsidian.ts";
import { readJson, writeJson } from "./json-file.ts";
import { createKeyedSerialQueue } from "./serial-queue.ts";

type Change = z.infer<typeof obsidianReviewCard>["change"];
const savedReview = obsidianReviewCard.omit({ id: true }).extend({
  agentId: z.string(), revision: z.uuid(), results: z.array(obsidianReviewState).default([]),
  state: z.union([obsidianReviewState, z.literal("applying")]),
});

export function createObsidianReviews(root: Promise<string>) {
  const queue = createKeyedSerialQueue<string>();
  const file = async (id: string) => join(await root, "connect", "obsidian-reviews", z.uuid().parse(id) + ".json");

  return {
    async stage(agentId: string, revision: string, [change, ...more]: Change[]) {
      const id = randomUUID();
      const data = obsidianReviewCard.parse({ id, change, ...(more.length && { more }) });
      await writeJson(await file(id), { agentId, revision, change: data.change, more: data.more, state: "pending" }, { flush: true });
      return { type: "plugin", kind: obsidianReviewKind, id, version: 1, data } as const;
    },
    resolve({ id, agentId, action, index = 0 }: z.infer<typeof obsidianReviewRpc.input>, botId: string,
      write: (revision: string, change: Change) => Promise<ObsidianReviewState>) {
      return queue(id)(async () => {
        const path = await file(id);
        const saved = savedReview.nullable().parse(await readJson(path, null));
        if (!saved || saved.agentId !== agentId) return undefined;
        const changes = [saved.change, ...(saved.more ?? [])];
        if (changes.some(change => change.operation === "composio" && change.botId !== botId)) return undefined;
        const { results } = saved;
        if (saved.state === "applying" || (saved.state === "pending" && action !== "status" && index === results.length)) {
          if (saved.state === "applying") results.push("unknown");
          else if (action === "cancel") results.push("cancelled");
          else {
            await writeJson(path, { ...saved, state: "applying" }, { flush: true });
            results.push(await write(saved.revision, changes[index]).catch(() => "unknown" as const));
          }
          saved.state = results.length < changes.length ? "pending" : results[results.length - 1];
          await writeJson(path, saved, { flush: true });
        }
        return changes.length === 1 ? { state: saved.state } : { state: saved.state, index: results.length, results };
      });
    },
  };
}
