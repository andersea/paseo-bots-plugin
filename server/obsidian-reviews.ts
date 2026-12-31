import { join } from "node:path";
import { z } from "zod";
import { obsidianReviewState, reviewChange, type ObsidianReviewState } from "../shared/obsidian.ts";
import { readJson, writeJson } from "./json-file.ts";
import { createKeyedSerialQueue } from "./serial-queue.ts";

const savedReview = z.object({
  agentId: z.string(), revision: z.uuid(), change: reviewChange,
  more: z.array(reviewChange).optional(), results: z.array(obsidianReviewState).default([]),
  state: z.union([obsidianReviewState, z.literal("applying")]),
});

export function createObsidianReviews(root: Promise<string>) {
  const queue = createKeyedSerialQueue<string>();
  const file = async (id: string) => join(await root, "connect", "obsidian-reviews", z.uuid().parse(id) + ".json");

  return {
    async stage(id: string, agentId: string, revision: string, change: z.infer<typeof reviewChange>, more?: z.infer<typeof reviewChange>[]) {
      await writeJson(await file(id), { agentId, revision, change, more, state: "pending" }, { flush: true });
    },
    resolve(id: string, agentId: string, action: "status" | "confirm" | "cancel",
      write: (revision: string, change: z.infer<typeof reviewChange>) => Promise<ObsidianReviewState>, botId: string, index?: number) {
      return queue(id)(async () => {
        const path = await file(id);
        const saved = savedReview.nullable().parse(await readJson(path, null));
        if (!saved || saved.agentId !== agentId) return undefined;
        const changes = [saved.change, ...(saved.more ?? [])];
        if (changes.some(change => change.operation === "composio" && change.botId !== botId)) return undefined;
        const results = saved.results;
        const status = () => {
          const state = saved.state === "applying" ? "unknown" as const : saved.state;
          return changes.length === 1 ? { state } : { state, index: results.length, results };
        };
        if (saved.state === "applying") results.push("unknown");
        else if (saved.state !== "pending" || action === "status" || (index ?? 0) !== results.length) return status();
        else if (action === "cancel") results.push("cancelled");
        else {
          await writeJson(path, { ...saved, state: "applying" }, { flush: true });
          results.push(await write(saved.revision, changes[results.length]).catch(() => "unknown" as const));
        }
        saved.state = results.length < changes.length ? "pending" : results[results.length - 1];
        await writeJson(path, saved, { flush: true });
        return status();
      });
    },
  };
}
