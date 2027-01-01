import { paseoTool } from "../shared/paseo-tool.ts";
import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { z } from "zod";
import { DELEGATION_STARTED_KIND } from "../shared/delegation.ts";

const delegationToolDetail = z.object({
  input: z.object({ retryTaskId: z.string().optional() }),
  output: z.object({ structuredContent: z.object({
    status: z.literal("started"), targetName: z.string(), agentId: z.string(), hostId: z.string().optional(),
  }) }),
});

export const delegationTimeline: PluginTimelineTransformerContribution<"tool_call"> = {
  id: "bot-delegation-receipt", query: { itemType: "tool_call" },
  transform({ item, phase }) {
    if (phase !== "complete" || item.status !== "completed" || paseoTool(item) !== "bot_delegate") return;
    const parsed = delegationToolDetail.safeParse(item.detail);
    if (!parsed.success || parsed.data.input.retryTaskId) return;
    const { targetName, agentId, hostId } = parsed.data.output.structuredContent;
    return { items: [{ type: "plugin", kind: DELEGATION_STARTED_KIND, version: 1, data: { name: targetName, agentId, ...(hostId && { hostId }) } }] };
  },
};
