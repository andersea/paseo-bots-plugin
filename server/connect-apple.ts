import { createRequire } from "node:module";
import { join } from "node:path";
import { mcpSdk } from "#server-dependencies";
import { discover, type McpOperation, prepareTool, withMcp } from "./connect-mcp.ts";
import { ConnectError, type ConnectProvider } from "./connect-provider.ts";
import { proxyEnvName } from "./http-proxy.ts";

const readTools = new Set([
  "list-emails", "read-email", "search-emails", "list-folders", "list-calendars", "list-events",
  "list-contacts", "search-contacts", "read-contact", "list-contact-accounts", "list-contact-groups",
  "list-reminder-lists", "list-reminders", "search-reminders", "list-note-folders", "list-notes", "read-note",
  "search-notes", "list-chats", "read-messages", "list-safari-tabs", "get-current-safari-url",
]);

async function appleSession<T>(pluginDirectory: () => Promise<string>, signal: AbortSignal, run: McpOperation<T>) {
  if (process.platform !== "darwin") throw new ConnectError("failed");
  signal.throwIfAborted();
  const resolveModule = createRequire(join(await pluginDirectory(), "package.json")).resolve;
  const proxy = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) =>
    proxyEnvName.test(name) && value !== undefined ? [[name, value]] : []));
  const { StdioClientTransport } = mcpSdk();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolveModule("mcp-icloud")],
    env: { ...proxy, USE_LOCAL_MODE: "true", ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
    stderr: "ignore",
  });
  return withMcp(transport, signal, run);
}

export function createAppleAppsProvider(pluginDirectory: () => Promise<string>): ConnectProvider {
  return {
    allowsTool: name => readTools.has(name),
    async inspect() {
      return process.platform === "darwin" ? "ready" : "platform_unsupported";
    },
    async authorize({ signal, commit }) {
      await appleSession(pluginDirectory, signal, discover);
      await commit({ kind: "apple-apps", account: "macOS" });
    },
    async tools(_credential, { signal }) {
      const tools = await appleSession(pluginDirectory, signal, discover);
      return tools.filter(({ name }) => readTools.has(name));
    },
    async read(_credential, name, args, { signal }) {
      if (!readTools.has(name)) throw new Error("CONNECT_TOOL_DENIED");
      return appleSession(pluginDirectory, signal, async (client) => {
        const call = await prepareTool(client, name, signal);
        const result = await call(args);
        if (result.isError) {
          if (/-1743|not authorized to send apple events/i.test(JSON.stringify(result))) throw new ConnectError("permission");
          throw new ConnectError("failed");
        }
        return { content: result.content, structuredContent: result.structuredContent };
      });
    },
  };
}
