import { paseoTool } from "../shared/paseo-tool.ts";
import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { z } from "zod";
import { MAIL_CARD_KIND, address } from "../shared/mail.ts";

const connect = z.object({ action: z.literal("connect") });
const routed = z.object({ op: z.literal("mailbox_manage"), args: connect });
const connectionToolDetail = z.object({
  input: z.unknown(),
  output: z.object({ structuredContent: z.object({
    status: z.literal("awaiting_confirmation"), draftId: z.uuid(), address: address.optional(),
  }) }),
});

export const mailConnectionTimeline: PluginTimelineTransformerContribution<"tool_call"> = {
  id: "mail-connection-card",
  query: { itemType: "tool_call" },
  transform({ item, phase }) {
    if (phase !== "complete" || item.status !== "completed") return;
    const name = paseoTool(item);
    const input = name === "bot_action" ? routed : name === "mailbox_manage" ? connect : undefined;
    if (!input) return;
    const parsed = connectionToolDetail.safeParse(item.detail);
    if (!parsed.success || !input.safeParse(parsed.data.input).success) return;
    const { draftId, address } = parsed.data.output.structuredContent;
    return { items: [{ type: "plugin", kind: MAIL_CARD_KIND, version: 1,
      data: { kind: "connect", id: draftId, ...(address ? { address } : {}) } }] };
  },
};
