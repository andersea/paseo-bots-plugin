import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { mcpSdk } from "#server-dependencies";
import type { Client } from "./mcp-sdk.ts";
import { z } from "zod";
import { discover, type McpOperation, prepareTool, withMcp } from "./connect-mcp.ts";
import { createSerialQueue } from "./serial-queue.ts";
import { proxyFetch, proxyUrlForHttp } from "./http-proxy.ts";
import { ConnectError, type ConnectArgs, type ConnectCredential, type ConnectProvider } from "./connect-provider.ts";
import type { ConnectedApp } from "../shared/connect.ts";

const api = "https://backend.composio.dev/api/v3.1";
const dashboard = "https://dashboard.composio.dev";
const signInRoutes = new Set([
  "/cli/create-session", "/cli/get-session", "/auth/session/info", "/org/consumer/project/resolve", "/tool_router/session",
]);
const mcpOrigins = new Set(["https://app.composio.dev", "https://backend.composio.dev", "https://mcp.composio.dev"]);
const nonEmpty = z.string().min(1);
const slug = z.string().max(100).regex(/^[a-z0-9_-]+$/i);
const toolkitInfo = z.object({ name: nonEmpty.max(200) });
const toolkitList = z.object({
  toolkits: z.array(slug.toLowerCase()), project_nano_id: z.string().optional(), user_id: z.string().optional(),
});
type Credential = Extract<ConnectCredential, { kind: "composio" }>;
type Identity = Pick<Credential, "userId" | "userKey" | "orgId" | "projectId">;

const execute = "COMPOSIO_MULTI_EXECUTE_TOOL";
const metaTools = new Set(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", execute]);
const writeHints = ["createHint", "updateHint", "destructiveHint"];
const actionHints = ["readOnlyHint", ...writeHints];
const batch = z.array(z.strictObject({ tool_slug: slug, arguments: z.record(z.string(), z.unknown()) })).min(1).max(50);

const status = z.object({ successful: z.literal(true).optional(), error: z.unknown().refine(error => !error).optional() });
const execution = status.extend({ data: z.object({
  results: z.tuple([status.extend({ response: status.optional() })]),
}) });

function executionSucceeded({ structuredContent, content }: Awaited<ReturnType<Client["callTool"]>>) {
  if (!structuredContent && Array.isArray(content)) {
    const text = content.find(item => item.type === "text")?.text;
    try { structuredContent = JSON.parse(text); } catch { return false; }
  }
  const item = execution.safeParse(structuredContent).data?.data.results[0];
  return !!(item?.response?.successful || item?.successful);
}

export class ComposioReviewRequired extends Error {
  readonly pending: ConnectArgs[] = [];
  readonly results: unknown[] = [];
}

function composio(raw: ConnectCredential): Credential {
  if (raw.kind !== "composio") throw new ConnectError("reauthorize");
  return raw;
}

function mcpEndpoint(value: string, expectedSession: string) {
  const url = new URL(value);
  const session = /^\/tool_router\/(?:v[0-9]+(?:\.[0-9]+)?\/)?(trs_[A-Za-z0-9_-]+)\/mcp\/?$/.exec(url.pathname)?.[1];
  const reason = !mcpOrigins.has(url.origin) ? "unrecognized MCP origin"
    : url.username || url.password || url.search || url.hash ? "unexpected MCP URL components"
    : !session ? "unrecognized MCP route"
    : session !== expectedSession ? "MCP URL does not match the created session"
    : undefined;
  if (reason) {
    console.warn("[Composio] /tool_router/session: " + reason);
    throw new ConnectError("failed");
  }
  return url.href;
}

export function composioManageUrl(space: string) {
  return dashboard + "/" + encodeURIComponent(space) + "/~/connect/apps";
}

async function connectFetch(url: string | URL, init: RequestInit = {}) {
  const timeout = AbortSignal.timeout(25_000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    return await proxyFetch(url, { ...init, signal, redirect: "error" });
  } catch {
    init.signal?.throwIfAborted();
    throw new ConnectError(proxyUrlForHttp(url) ? "proxy_failed" : "failed");
  }
}

export function createComposioProvider(fetcher = connectFetch, pollInterval = 2_000): ConnectProvider {
  async function request<T>(path: string, schema: z.ZodType<T>, init: RequestInit) {
    const route = path.split("?", 1)[0];
    function report(reason: string) {
      if (!init.signal?.aborted && signInRoutes.has(route)) console.warn(`[Composio] ${route}: ${reason}`);
    }
    const response = await fetcher(api + path, init).catch((error: unknown) => {
      report(error instanceof ConnectError && error.state === "proxy_failed" ? "proxy failure" : "request failed");
      throw error;
    });
    if (!response.ok) {
      report("HTTP " + response.status);
      await response.body?.cancel();
      if (response.status === 401) throw new ConnectError("reauthorize");
      if (response.status === 407) throw new ConnectError("proxy_failed");
      throw new ConnectError("failed");
    }
    const payload: unknown = await response.json().catch(() => {
      report("invalid JSON");
      throw new ConnectError("failed");
    });
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(({ path }) => path.join(".")).filter(Boolean);
      report(fields.length ? "invalid response fields " + fields.join(", ") : "invalid response");
      throw new ConnectError("failed");
    }
    return parsed.data;
  }

  async function toolkit(slug: string, headers: HeadersInit, signal: AbortSignal): Promise<ConnectedApp> {
    const metadata = await request("/toolkits/" + slug, toolkitInfo, { signal, headers }).catch((error: unknown) => {
      if (error instanceof ConnectError && error.state === "proxy_failed") throw error;
    });
    signal.throwIfAborted();
    return { slug, name: metadata?.name ?? slug.split(/[-_]/).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(" ") };
  }

  async function connected({ userKey, orgId, projectId, userId }: Identity, signal: AbortSignal) {
    const headers = { "x-user-api-key": userKey, "x-org-id": orgId, "x-project-id": projectId };
    const query = new URLSearchParams({ user_id: userId });
    const { toolkits, project_nano_id = projectId, user_id = userId } = await request("/org/consumer/connected_toolkits?" + query,
      toolkitList, { signal, headers }).catch(async (error: unknown) => {
      if (!(error instanceof ConnectError) || error.state !== "reauthorize") throw error;
      // An app-list permission error can coexist with a valid MCP credential.
      await request("/auth/session/info", z.object({}), { signal, headers });
      throw new ConnectError("failed");
    });
    if (project_nano_id !== projectId || user_id !== userId) throw new ConnectError("failed");
    return { headers, toolkits: [...new Set(toolkits)].sort() };
  }

  const updateSession = createSerialQueue();
  let current: { connection: string; apps: string; url: string } | undefined;

  async function router(credential: Identity & { mcpUrl?: string }, signal: AbortSignal) {
    const { toolkits, headers } = await connected(credential, signal);
    const { mcpUrl: connection } = credential;
    if (connection && !toolkits.length) return;
    const apps = toolkits.join(",");
    const url = await updateSession(async () => {
      if (connection && current?.connection === connection && current.apps === apps) return current.url;
      const session = await request("/tool_router/session", z.object({
        session_id: nonEmpty, mcp: z.object({ url: z.url() }),
        config: z.object({ tags: z.object({
          enable: z.array(z.string()).optional(), enabled: z.array(z.string()).optional(), require_approval: z.array(z.string()),
        }) }),
      }), {
        signal, method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          user_id: credential.userId,
          instant: false,
          ...(toolkits.length && { toolkits }),
          tags: { enable: actionHints, require_approval: writeHints },
          manage_connections: { enable: false, enable_connection_removal: false },
          workbench: { enable: false, enable_proxy_execution: false },
          proxy_execute: { enable: false },
          search: { enable: true },
          execute: { enable_multi_execute: true },
        }),
      });
      const tags = session.config.tags;
      const enabled = tags.enabled ?? tags.enable;
      if (!enabled?.length || enabled.some(tag => !actionHints.includes(tag)) ||
          !writeHints.every(tag => tags.require_approval.includes(tag))) throw new ConnectError("failed");
      const url = mcpEndpoint(session.mcp.url, session.session_id);
      current = { connection: connection ?? url, apps, url };
      return url;
    });
    function run<T>(use: McpOperation<T>, elicitation = false) {
      const { StreamableHTTPClientTransport } = mcpSdk();
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        fetch: (url, init) => fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }),
        requestInit: { redirect: "error", headers },
      });
      return withMcp(transport, signal, use, elicitation);
    }
    return { url, toolkits, run };
  }

  return {
    async inspect() { return "ready"; },
    async authorize({ signal, onUrl, commit }) {
      const verifier = randomBytes(32).toString("base64url");
      const login = await request("/cli/create-session", z.object({
        id: nonEmpty.max(300), expiresAt: z.iso.datetime({ offset: true }), code_challenge_method: z.literal("S256"),
      }), {
        signal, method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: "user", source: "Paseo Bots", code_challenge_method: "S256",
          code_challenge: createHash("sha256").update(verifier).digest("base64url") }),
      });
      const remaining = Date.parse(login.expiresAt) - Date.now();
      if (remaining <= 0) throw new ConnectError("timed_out");
      const timeout = AbortSignal.timeout(Math.min(remaining, 10 * 60_000));
      const approval = AbortSignal.any([signal, timeout]);
      onUrl(dashboard + "/?" + new URLSearchParams({ cliKey: login.id }));
      const loginStatus = z.object({ status: nonEmpty, api_key: nonEmpty.nullish() });
      const path = "/cli/get-session?" + new URLSearchParams({ id: login.id });
      let userKey: string;
      try {
        for (;;) {
          await delay(pollInterval, undefined, { signal: approval });
          const linked = await request(path, loginStatus, { signal: approval, headers: { "x-cli-session-secret": verifier } });
          if (linked.status === "pending") continue;
          if (linked.status === "expired") throw new ConnectError("timed_out");
          if (linked.status !== "linked" || !linked.api_key) {
            console.warn("[Composio] /cli/get-session: terminal response did not contain a linked credential");
            throw new ConnectError("failed");
          }
          userKey = linked.api_key;
          break;
        }
      } catch (error) {
        if (!signal.aborted && timeout.aborted) throw new ConnectError("timed_out");
        throw error;
      }
      const user = { "x-user-api-key": userKey };
      const { project: { org }, org_member } = await request("/auth/session/info", z.object({
        project: z.object({ org: z.object({ id: slug, slug: slug.nullish() }) }),
        org_member: z.object({ email: z.email() }),
      }), { signal, headers: user });
      const consumer = await request("/org/consumer/project/resolve", z.object({
        org_id: slug.optional(), project_nano_id: nonEmpty, consumer_user_id: nonEmpty,
      }), { signal, method: "POST", headers: { ...user, "x-org-id": org.id } });
      const identity = { userKey, orgId: consumer.org_id ?? org.id, projectId: consumer.project_nano_id, userId: consumer.consumer_user_id };
      const mcp = await router(identity, signal);
      if (!mcp) throw new ConnectError("failed");
      await commit({ kind: "composio", account: org_member.email, ...identity,
        dashboardSpace: org.slug ?? org.id, mcpUrl: mcp.url }).catch((error: unknown) => {
        if (!signal.aborted) console.warn("[Composio] Could not save the host connection");
        throw error;
      });
    },
    async details(raw, { signal }) {
      const credential = composio(raw);
      const { toolkits: names, headers } = await connected(credential, signal);
      const apps: ConnectedApp[] = [];
      for (let i = 0; i < names.length; i += 8) {
        apps.push(...await Promise.all(names.slice(i, i + 8).map(name => toolkit(name, headers, signal))));
      }
      return { apps: apps.sort((a, b) => a.name.localeCompare(b.name)), manageUrl: composioManageUrl(credential.dashboardSpace) };
    },
    async tools(raw, { signal }) {
      const mcp = await router(composio(raw), signal);
      if (!mcp) return [];
      return (await mcp.run(discover)).filter(({ name }) => metaTools.has(name));
    },
    async read(raw, name, args, { signal }, confirmed) {
      const mcp = await router(composio(raw), signal);
      if (!mcp || !metaTools.has(name)) throw new Error("CONNECT_TOOL_DENIED");
      const tools = name === execute ? batch.safeParse(args.tools).data : undefined;
      if (name === execute && (!tools || args.sync_response_to_workbench !== false || "input_responses" in args ||
          (confirmed && tools.length !== 1))) throw new Error("CONNECT_INVALID_ARGUMENTS");
      for (const { tool_slug } of tools ?? []) {
        const key = tool_slug.toLowerCase();
        if (key.startsWith("composio_") || !mcp.toolkits.some(app => key.startsWith(app + "_"))) throw new Error("CONNECT_TOOL_DENIED");
      }
      return mcp.run(async client => {
        const { ElicitRequestSchema, StreamableHTTPError } = mcpSdk();
        const prepared = prepareTool(client, name, signal);
        const review = new ComposioReviewRequired("COMPOSIO_REVIEW_REQUIRED");
        const { results, pending } = review;
        let requested = false;
        if (tools) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
          if (params.mode === "url" || !params.requestedSchema.properties.decision || requested) return { action: "decline" };
          requested = true;
          return confirmed ? { action: "accept", content: { decision: "approve" } } : { action: "decline" };
        });
        for (const tool of tools ?? [undefined]) {
          const input = tool ? { ...args, tools: [tool] } : args;
          requested = false;
          try {
            const call = await prepared;
            const result = await call(input);
            if (requested && !confirmed) pending.push(input);
            else if (result.isError || (confirmed && !executionSucceeded(result))) throw new ConnectError("failed");
            else results.push({ content: result.content, structuredContent: result.structuredContent });
          } catch (error) {
            signal.throwIfAborted();
            if (!tool || tools?.length === 1 || error instanceof StreamableHTTPError ||
                (error instanceof ConnectError && error.state !== "failed")) throw error;
            results.push({ tool: tool.tool_slug, error: "Execution failed or result unknown. Check before retrying." });
          }
        }
        if (pending.length) throw review;
        return results.length === 1 ? results[0] : results;
      }, name === execute);
    },
  };
}
