import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ElicitRequestSchema, StreamableHTTPError } from "#server-dependencies";
import { z } from "zod";
import { callDiscoveredTool, discover, withConnectMcp } from "./connect-mcp.ts";
import { createSerialQueue } from "./serial-queue.ts";
import { connectFetch } from "./connect-oauth.ts";
import { ConnectError, composioCredential, type ConnectArgs, type ConnectCredential, type ConnectProvider } from "./connect-provider.ts";
import type { ConnectedApp } from "../shared/connect.ts";

const api = "https://backend.composio.dev/api/v3.1";
const dashboard = "https://dashboard.composio.dev";
const signInRoutes = new Set([
  "/cli/create-session", "/cli/get-session", "/auth/session/info", "/org/consumer/project/resolve", "/tool_router/session",
]);
const mcpOrigins = new Set(["https://app.composio.dev", "https://backend.composio.dev", "https://mcp.composio.dev"]);
const nonEmpty = z.string().min(1);
const slug = z.string().max(100).regex(/^[a-z0-9_-]+$/i);
type Credential = z.infer<typeof composioCredential>;
type Identity = Pick<Credential, "userId" | "userKey" | "orgId" | "projectId">;

const execute = "COMPOSIO_MULTI_EXECUTE_TOOL";
const metaTools = new Set(["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", execute]);
const writeHints = ["createHint", "updateHint", "destructiveHint"];
const actionHints = ["readOnlyHint", ...writeHints];
const batch = z.array(z.strictObject({ tool_slug: slug, arguments: z.record(z.string(), z.unknown()) })).min(1).max(50);

function executionSucceeded(result: Awaited<ReturnType<typeof callDiscoveredTool>>) {
  let payload = result.structuredContent;
  if (!payload && Array.isArray(result.content)) {
    const text = result.content.find(item => item.type === "text")?.text;
    try { payload = JSON.parse(text); } catch { return false; }
  }
  const status = z.object({ successful: z.boolean().optional(), error: z.unknown().optional() });
  const parsed = status.extend({ data: z.object({
    results: z.array(status.extend({ response: status.optional() })).length(1),
  }) }).safeParse(payload);
  if (!parsed.success) return false;
  const item = parsed.data.data.results[0];
  return [parsed.data, item, item.response].every(part => !part?.error && part?.successful !== false) &&
    (item.response?.successful ?? item.successful) === true;
}

export class ComposioReviewRequired extends Error {
  readonly pending: ConnectArgs[];
  readonly results: unknown[];
  constructor(pending: ConnectArgs[], results: unknown[]) {
    super("COMPOSIO_REVIEW_REQUIRED");
    this.pending = pending;
    this.results = results;
  }
}

function scope(credential: Pick<Credential, "userKey" | "orgId" | "projectId">) {
  return { "x-user-api-key": credential.userKey, "x-org-id": credential.orgId, "x-project-id": credential.projectId };
}

function composio(raw: ConnectCredential): Credential {
  if (raw.kind !== "composio") throw new ConnectError("reauthorize");
  return raw;
}

function mcpEndpoint(value: string, expectedSession?: string) {
  const url = new URL(value);
  const session = /^\/tool_router\/(?:v[0-9]+(?:\.[0-9]+)?\/)?(trs_[A-Za-z0-9_-]+)\/mcp\/?$/.exec(url.pathname)?.[1];
  const reason = !mcpOrigins.has(url.origin) ? "unrecognized MCP origin"
    : url.username || url.password || url.search || url.hash ? "unexpected MCP URL components"
    : !session ? "unrecognized MCP route"
    : expectedSession !== undefined && session !== expectedSession ? "MCP URL does not match the created session"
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

  async function toolkit(name: string, credential: Credential, signal: AbortSignal): Promise<ConnectedApp> {
    const label = name.split(/[-_]/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
    const headers = scope(credential);
    const metadata = await request("/toolkits/" + name,
      z.object({ name: nonEmpty.max(200) }), { signal, headers }).catch((error: unknown) => {
      if (error instanceof ConnectError && error.state === "proxy_failed") throw error;
    });
    signal.throwIfAborted();
    return { slug: name, name: metadata?.name ?? label };
  }

  async function connected(credential: Identity, signal: AbortSignal) {
    const headers = scope(credential);
    const page = await request("/org/consumer/connected_toolkits?" + new URLSearchParams({ user_id: credential.userId }),
      z.object({ toolkits: z.array(slug), project_nano_id: nonEmpty.optional(), user_id: nonEmpty.optional() }), { signal, headers }).catch(async (error: unknown) => {
      if (!(error instanceof ConnectError) || error.state !== "reauthorize") throw error;
      // An app-list permission error can coexist with a valid MCP credential.
      await request("/auth/session/info", z.object({}), { signal, headers });
      throw new ConnectError("failed");
    });
    if ((page.project_nano_id !== undefined && page.project_nano_id !== credential.projectId) ||
        (page.user_id !== undefined && page.user_id !== credential.userId)) throw new ConnectError("failed");
    return [...new Set(page.toolkits.map((name) => name.toLowerCase()))].sort();
  }

  const updateSession = createSerialQueue();
  let current: { connection: string; apps: string; url: string } | undefined;

  async function session(identity: Identity, signal: AbortSignal, toolkits: string[]) {
    const session = await request("/tool_router/session", z.object({
      session_id: nonEmpty, mcp: z.object({ url: z.url() }),
      config: z.object({ tags: z.object({
        enable: z.array(z.string()).optional(), enabled: z.array(z.string()).optional(), require_approval: z.array(z.string()),
      }) }),
    }), {
      signal, method: "POST", headers: { ...scope(identity), "content-type": "application/json" },
      body: JSON.stringify({
        user_id: identity.userId,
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
    return mcpEndpoint(session.mcp.url, session.session_id);
  }

  async function router(raw: ConnectCredential, signal: AbortSignal) {
    const credential = composio(raw);
    const names = await connected(credential, signal);
    if (!names.length) return;
    const apps = names.join(",");
    const url = await updateSession(async () => {
      if (current?.connection !== credential.mcpUrl || current.apps !== apps) {
        current = { connection: credential.mcpUrl, apps, url: await session(credential, signal, names) };
      }
      return current.url;
    });
    const allowed = (name: string) => !/^COMPOSIO_/i.test(name) && names.some(app => name.toLowerCase().startsWith(app + "_"));
    return { url, headers: scope(credential), allowed };
  }

  return {
    async inspect() { return "ready"; },
    async authorize(_app, { signal, onUrl, commit }) {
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
      let userKey: string;
      try {
        for (;;) {
          await delay(pollInterval, undefined, { signal: approval });
          const linked = await request("/cli/get-session?" + new URLSearchParams({ id: login.id }),
            z.object({ status: nonEmpty, api_key: nonEmpty.nullish() }), { signal: approval, headers: { "x-cli-session-secret": verifier } });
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
      const names = await connected(identity, signal);
      const mcpUrl = await session(identity, signal, names);
      current = { connection: mcpUrl, apps: names.join(","), url: mcpUrl };
      await commit({ kind: "composio", account: org_member.email, ...identity,
        dashboardSpace: org.slug ?? org.id, mcpUrl }).catch((error: unknown) => {
        if (!signal.aborted) console.warn("[Composio] Could not save the host connection");
        throw error;
      });
    },
    async details(raw, { signal }) {
      const credential = composio(raw);
      const names = await connected(credential, signal);
      const apps: ConnectedApp[] = [];
      for (let i = 0; i < names.length; i += 8) {
        apps.push(...await Promise.all(names.slice(i, i + 8).map((name) => toolkit(name, credential, signal))));
      }
      return { apps: apps.sort((a, b) => a.name.localeCompare(b.name)), manageUrl: composioManageUrl(credential.dashboardSpace) };
    },
    async tools(_app, raw, { signal }) {
      const mcp = await router(raw, signal);
      if (!mcp) return [];
      return withConnectMcp(mcp.url, mcp.headers, signal, async (client) =>
        (await discover(client, signal)).filter(({ name }) => metaTools.has(name)), fetcher);
    },
    async read(_app, raw, name, args, { signal }, confirmed) {
      const mcp = await router(raw, signal);
      if (!mcp || !metaTools.has(name)) throw new Error("CONNECT_TOOL_DENIED");
      let calls = [args];
      if (name === execute) {
        const parsed = batch.safeParse(args.tools);
        if (!parsed.success || args.sync_response_to_workbench !== false || "input_responses" in args ||
            (confirmed && parsed.data.length !== 1)) {
          throw new Error("CONNECT_INVALID_ARGUMENTS");
        }
        if (parsed.data.some(tool => !mcp.allowed(tool.tool_slug))) throw new Error("CONNECT_TOOL_DENIED");
        calls = parsed.data.map(tool => ({ ...args, tools: [tool] }));
      }
      return withConnectMcp(mcp.url, mcp.headers, signal, async client => {
        const results = [];
        const pending = [];
        let requested = false;
        if (name === execute) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
          if (params.mode === "url" || !params.requestedSchema.properties.decision || requested) return { action: "decline" };
          requested = true;
          return confirmed ? { action: "accept", content: { decision: "approve" } } : { action: "decline" };
        });
        for (const call of calls) {
          requested = false;
          try {
            const result = await callDiscoveredTool(client, name, call, signal);
            if (requested && !confirmed) pending.push(call);
            else {
              if (result.isError || (confirmed && !executionSucceeded(result))) throw new ConnectError("failed");
              results.push({ content: result.content, structuredContent: result.structuredContent });
            }
          } catch (error) {
            signal.throwIfAborted();
            if (calls.length === 1 || error instanceof StreamableHTTPError ||
                (error instanceof ConnectError && error.state !== "failed")) throw error;
            results.push({ tool: batch.parse(call.tools)[0].tool_slug, error: "Execution failed or result unknown. Check before retrying." });
          }
        }
        if (pending.length) throw new ComposioReviewRequired(pending, results);
        return results.length === 1 ? results[0] : results;
      }, fetcher, name === execute);
    },
  };
}
