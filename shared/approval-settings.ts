import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { botAgentConfig } from "./bots";
import { globalContextValue } from "./global-context";

export const approvalSettings = defineSettings({
  id: "approvals",
  scope: "host",
  version: 1,
  schema: z.object({
    meetings: z.boolean().default(true),
    chatMail: z.boolean().default(true),
    approveTaskChanges: z.boolean().default(true),
    approveMcpChanges: z.boolean().default(true),
    autoExtractMemories: z.boolean().default(true),
    memoryExtractorModel: z.preprocess((value) => {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
      }
      if (typeof value !== "string") return value;
      const [provider, ...model] = value.trim().split("/");
      return value.trim() ? { provider, model: model.join("/") } : null;
    }, botAgentConfig.nullable().default(null)),
    globalContext: globalContextValue.optional(),
  }),
});
