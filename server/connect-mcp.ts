import { mcpSdk } from "#server-dependencies";
import type { Client, StdioClientTransport, StreamableHTTPClientTransport } from "./mcp-sdk.ts";
import { ConnectError, type ConnectArgs } from "./connect-provider.ts";

export type McpOperation<T> = (client: Client, signal: AbortSignal) => Promise<T>;

export async function withMcp<T>(transport: StdioClientTransport | StreamableHTTPClientTransport,
  signal: AbortSignal, use: McpOperation<T>, elicitation = false) {
  const { Client, StreamableHTTPClientTransport, StreamableHTTPError } = mcpSdk();
  const http = transport instanceof StreamableHTTPClientTransport;
  const client = new Client({ name: "Paseo Bots", version: "1.0.0" },
    elicitation ? { capabilities: { elicitation: { form: {} } } } : undefined);
  try {
    await client.connect(transport, { signal, timeout: http ? 25_000 : 15_000 });
    return await use(client, signal);
  } catch (error) {
    if (http && error instanceof StreamableHTTPError) {
      if (error.code === 401) throw new ConnectError("reauthorize");
      if (error.code === 403) throw new ConnectError("permission");
      if (error.code === 407) throw new ConnectError("proxy_failed");
    }
    throw error;
  } finally {
    if (http && !signal.aborted) await transport.terminateSession().catch(() => undefined);
    await client.close();
  }
}

export async function discover(client: Client, signal: AbortSignal) {
  const tools = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: 25_000 });
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor && (cursors.has(cursor) || cursors.size >= 20)) throw new ConnectError("failed");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return tools;
}

export async function prepareTool(client: Client, name: string, signal: AbortSignal) {
  const tool = (await discover(client, signal)).find(({ name: candidate }) => candidate === name);
  if (!tool) throw new Error("CONNECT_TOOL_DENIED");
  const { AjvJsonSchemaValidator } = mcpSdk();
  const validator = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  return (args: ConnectArgs) => {
    if (!validator(args).valid) throw new Error("CONNECT_INVALID_ARGUMENTS");
    return client.callTool({ name, arguments: args }, undefined, { signal, timeout: 25_000 });
  };
}
