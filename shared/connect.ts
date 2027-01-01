import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { minutesLanguage } from "./minutes-language.ts";
import { obsidianConnectionIssue } from "./obsidian.ts";

export const feishuScopePolicyMessage = "The requested scope is blocked by data security policy. Please check your data security settings. Access denied due to platform policy. If you have questions, contact customer support for help.";

export const connectApps = {
  minutes: { name: "Minutes", icon: "minutes", description: "connectMinutesDescription" },
  composio: { name: "Composio", icon: "composio", description: "connectComposioDescription" },
  obsidian: { name: "Obsidian", icon: "obsidian", description: "connectObsidianDescription" },
  "feishu-docs": {
    name: "Feishu Docs", icon: "feishu-docs", description: "connectFeishuDescription",
    installUrl: "https://github.com/larksuite/cli/blob/main/README.zh.md#安装与快速开始",
  },
  "apple-apps": { name: "Apple apps", icon: "apple-apps", description: "connectAppleDescription" },
} as const;

export type ConnectApp = keyof typeof connectApps;
const appIds = Object.keys(connectApps) as ConnectApp[];
export const connectSettingsApps = appIds.filter(id => id !== "minutes");
// Historical cards retain their original ID and read-only resume instructions.
export const connectApp = z.enum([...appIds, "notion"]);
export const currentConnectApp = (id: z.infer<typeof connectApp>) => id === "notion" ? "composio" : id;
export const connectLocale = z.enum(["en", "zh"]);
export type ConnectLocale = z.infer<typeof connectLocale>;

const waiting = z.object({ kind: z.literal("waiting"), url: z.url(), saved: z.boolean().optional() });
const errors = ["timed_out", "reauthorize", "cancelled", "failed", "permission", "proxy_failed"] as const;
export const connectState = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["connect", "install_required", "platform_unsupported", "starting", ...errors]), saved: z.boolean().optional(),
    providerMessage: z.literal(feishuScopePolicyMessage).optional() }),
  waiting,
  z.object({ kind: z.literal("connected"), account: z.string(), revision: z.uuid(), vaults: z.array(z.string()).optional(),
    identity: z.enum(["user", "bot"]).optional(), minutesLanguage: minutesLanguage.optional(), manageUrl: z.url().optional(), providerMessage: z.literal(feishuScopePolicyMessage).optional() }),
]);
export type ConnectState = z.infer<typeof connectState>;
export const connectCardKind = "bot-connect-app";
export const connectCard = z.object({ id: z.uuid(), app: connectApp, permission: z.literal(true).optional() });
export const connectReference = connectCard.pick({ id: true, app: true }).extend({ agentId: z.string().min(1) });

export const connectedApp = z.object({ slug: z.string(), name: z.string() });
export type ConnectedApp = z.infer<typeof connectedApp>;

export const connectRpc = defineRpc({
  name: "connect-apps",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("list") }),
    z.object({ action: z.literal("minutes-language"), app: z.literal("minutes"), language: minutesLanguage }),
    z.object({ action: z.literal("composio-apps"), revision: z.uuid() }),
    z.object({ action: z.enum(["status", "cancel", "disconnect", "recheck"]), app: connectApp }),
    z.object({ action: z.literal("begin"), app: connectApp, locale: connectLocale }),
    z.strictObject({ action: z.literal("connect-obsidian"), vaults: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).optional(),
      revision: z.uuid().optional(), card: connectReference.optional() }),
    z.strictObject({ action: z.literal("disconnect-obsidian"), revision: z.uuid(), vault: z.string().min(1) }),
    z.object({ action: z.literal("continue"), card: connectReference, revision: z.uuid(), locale: connectLocale }),
  ]),
  output: z.object({
    states: z.partialRecord(connectApp, connectState).optional(), state: connectState.optional(),
    resumed: z.boolean().optional(), error: z.enum(["CONNECT_UNAVAILABLE", "CONNECT_BUSY", "CONNECT_PROXY_FAILED"]).optional(),
    apps: z.array(connectedApp).optional(),
    vaults: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
    obsidianIssue: obsidianConnectionIssue.optional(),
  }),
});
