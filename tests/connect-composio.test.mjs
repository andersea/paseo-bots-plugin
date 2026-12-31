import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { registerConnectAgent } from "../server/connect-agent.ts";
import { createConnect } from "../server/connect.ts";
import { createComposioProvider } from "../server/connect-composio.ts";

const readTool = "GITHUB_GET_THE_AUTHENTICATED_USER";
const origin = "https://backend.composio.dev";
const mcp = "https://app.composio.dev/tool_router/v3/trs_demo/mcp";
const credentials = { "x-user-api-key": "fake-private-key", "x-org-id": "org_personal", "x-project-id": "proj_personal" };

async function fixture(t, { expiresIn = 60_000 } = {}) {
  const root = await mkdtemp(join(tmpdir(), "composio-connect-"));
  const lifetime = new AbortController();
  t.after(async () => { lifetime.abort(); await rm(root, { recursive: true, force: true }); });
  const controls = { linked: false, expired: false, appsDown: false, expiresIn, mcpUrl: mcp, calls: [], requests: [] };
  let challenge;
  const provider = createComposioProvider(async (url, options) => {
    options.signal.throwIfAborted();
    const target = new URL(url);
    const headers = new Headers(options.headers);
    const path = target.pathname.replace(/^\/api\/v3\.1/, "");
    controls.requests.push(path);
    if (path === controls.failedPath) return Response.json({ error: "private payload with fake-private-key" }, { status: 422 });
    function scoped() {
      for (const [key, value] of Object.entries(credentials)) assert.equal(headers.get(key), value);
    }
    if (target.href === controls.mcpUrl) {
      scoped();
      if (options.method === "DELETE") return new Response(null, { status: 405 });
      const req = JSON.parse(options.body);
      if (req.id === undefined) return new Response(null, { status: 202 });
      if (controls.expired) return new Response(null, { status: 401 });
      const result = {
        initialize: { protocolVersion: req.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } },
        "tools/list": { tools: (controls.catalog ?? [readTool, "SLACK_LIST_CHANNELS", "SLACK_POST_MESSAGE", "GITHUB_DELETE_A_REPOSITORY", "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_PROXY_EXECUTE"])
          .map((name) => ({ name, inputSchema: { type: "object", additionalProperties: false }, annotations: name === "SLACK_POST_MESSAGE" ? {} : { readOnlyHint: true, destructiveHint: name === "GITHUB_DELETE_A_REPOSITORY" } })) },
        "tools/call": { isError: controls.error, content: [{ type: "text", text: "demo-user" }] },
      }[req.method];
      if (req.method === "tools/call") {
        controls.calls.push(req.params.name);
        if (controls.hold) await controls.hold(options.signal);
      }
      return Response.json({ jsonrpc: "2.0", id: req.id, result });
    }
    assert.equal(target.origin, origin);
    if (path === "/cli/create-session") {
      const request = JSON.parse(options.body);
      assert.equal(request.scope, "user");
      assert.equal(request.code_challenge_method, "S256");
      challenge = request.code_challenge;
      return Response.json({ id: "fake-login", code: "demo", code_challenge_method: "S256", expiresAt: new Date(Date.now() + controls.expiresIn).toISOString() });
    }
    if (path === "/cli/get-session") {
      assert.equal(target.searchParams.get("id"), "fake-login");
      assert.equal(createHash("sha256").update(headers.get("x-cli-session-secret")).digest("base64url"), challenge);
      return Response.json(controls.linked ? { status: "linked", api_key: credentials["x-user-api-key"] } : { status: "pending" });
    }
    if (path === "/auth/session/info") {
      if (controls.expired) return Response.json({}, { status: 401 });
      assert.equal(headers.get("x-user-api-key"), credentials["x-user-api-key"]);
      return Response.json({ project: { org: { id: "org_personal", name: "Demo", slug: "demo-workspace" } },
        org_member: { email: "demo@example.test" } });
    }
    if (path === "/org/consumer/project/resolve") {
      assert.equal(headers.get("x-org-id"), "org_personal");
      return Response.json({ project_nano_id: "proj_personal", consumer_user_id: "demo-user", org_id: "org_personal" });
    }
    if (path === "/tool_router/session") {
      scoped();
      const config = JSON.parse(options.body);
      assert.equal(config.user_id, "demo-user");
      controls.session = config;
      if (controls.sessionDelay) await delay(controls.sessionDelay);
      assert.equal(config.manage_connections.enable, false);
      assert.equal(config.workbench.enable, false);
      assert.equal(config.proxy_execute.enable, false);
      assert.equal(config.execute.enable_multi_execute, false);
      return Response.json({ session_id: "trs_demo", mcp: { type: "http", url: controls.mcpUrl } });
    }
    if (path === "/org/consumer/connected_toolkits") {
      scoped();
      assert.equal(target.searchParams.get("user_id"), "demo-user");
      if (controls.appsDown || controls.expired) return Response.json({}, { status: 401 });
      return Response.json({
        ...(!controls.omitListScope && { project_nano_id: controls.listProject ?? "proj_personal", user_id: "demo-user" }),
        toolkits: controls.apps ?? ["github", "GitHub", "notion"],
      });
    }
    if (path.startsWith("/toolkits/")) {
      const slug = path.split("/").at(-1);
      return Response.json({ slug, name: slug === "github" ? "GitHub" : "Notion" });
    }
    assert.fail("Unexpected route: " + path);
  }, 5);
  const connect = createConnect(root, lifetime.signal, { composio: provider });
  async function state(kind) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const status = await connect.state("composio");
      if (status.kind === kind) return status;
      await delay(5);
    }
    assert.fail("Missing state " + kind);
  }
  return { root, controls, connect, state };
}

test("Composio keeps the consumer credential on the host and shares scoped MCP access", async (t) => {
  const { root, controls, connect, state } = await fixture(t);
  await connect.begin("composio", "en");
  const waiting = await state("waiting");
  assert.equal(waiting.url, "https://dashboard.composio.dev/?cliKey=fake-login");
  controls.linked = true;
  const connected = await state("connected");
  assert.equal(connected.account, "demo@example.test");
  assert.doesNotMatch(JSON.stringify(await connect.list()), /fake-private-key|trs_demo/);
  const file = join(root, "connect/composio.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.match(await readFile(file, "utf8"), /fake-private-key/);
  await assert.rejects(connect.details("composio", "previous-revision"), /CONNECT_UNAVAILABLE/);
  const details = await connect.details("composio", connected.revision);
  assert.equal(details.manageUrl, "https://dashboard.composio.dev/demo-workspace/~/connect/apps");
  assert.deepEqual(details.apps.map(({ name }) => name), ["GitHub", "Notion"]);
  controls.appsDown = true;
  await assert.rejects(connect.details("composio", connected.revision));
  controls.appsDown = false;
  const [botOne, botTwo] = await Promise.all([connect.tools("composio"), connect.tools("composio")]);
  assert.deepEqual(botOne.map(({ name }) => name), [readTool, "GITHUB_DELETE_A_REPOSITORY"]);
  assert.deepEqual(botTwo.map(({ name }) => name), [readTool, "GITHUB_DELETE_A_REPOSITORY"]);
  for (const denied of [
    "GMAIL_SEND_EMAIL", "GMAIL_DELETE_EMAIL",
    "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_PROXY_EXECUTE",
  ]) {
    await assert.rejects(connect.read("composio", denied, {}), /CONNECT_TOOL_DENIED/);
  }
  assert.deepEqual((await connect.read("composio", readTool, {})).content, [{ type: "text", text: "demo-user" }]);
  assert.deepEqual(controls.calls, [readTool]);
  controls.expired = true;
  await assert.rejects(connect.tools("composio"), /reauthorize/);
  assert.equal((await state("reauthorize")).saved, true);
});

test("Composio cancels a pending sign-in and invalidates all operations at local disconnect", async (t) => {
  const { controls, connect, state } = await fixture(t);
  await connect.begin("composio", "en");
  await state("waiting");
  await connect.cancel("composio");
  controls.linked = true;
  await state("cancelled");
  await connect.begin("composio", "en");
  await state("connected");
  const entered = Promise.withResolvers();
  controls.hold = async (signal) => {
    entered.resolve();
    await delay(3_000, undefined, { signal });
  };
  const read = connect.read("composio", readTool, {});
  const aborted = assert.rejects(read);
  await entered.promise;
  assert.equal((await connect.disconnect("composio")).kind, "connect");
  await aborted;
  await assert.rejects(connect.tools("composio"), /CONNECT_UNAVAILABLE/);
  assert.ok(!controls.requests.includes("/revoke"));
});

test("Composio reports browser approval timeout and allows an explicit retry", async (t) => {
  const { controls, connect, state } = await fixture(t, { expiresIn: 50 });
  await connect.begin("composio", "en");
  await state("timed_out");
  controls.expiresIn = 60_000;
  controls.linked = true;
  await connect.begin("composio", "en");
  await state("connected");
});

test("two verified Bot chats read one Composio connection, stage writes and lose access on disconnect", async (t) => {
  const { root, controls, connect, state } = await fixture(t);
  const handlers = new Map();
  const agents = [{ id: "bot-one", provider: "pi" }, { id: "bot-two", provider: "future-provider" }];
  const paseo = { agents: { ref: (id) => ({ refresh: async () => ({ agent: agents.find((agent) => agent.id === id) }) }) } };
  const { tool } = registerConnectAgent({ handle: ({ name }, handler) => handlers.set(name, handler) },
    Promise.resolve(root), Promise.resolve(connect), async (agent) => agents.includes(agent) ? { botId: agent.id, reviewAgentId: agent.id } : undefined);
  const rpc = (input) => handlers.get("connect-apps")(input, { paseo });
  const call = (agent, action, extra = {}) => tool.execute({ app: "composio", action, task: "Read my account", ...extra }, { agent, paseo });
  controls.linked = true;
  await rpc({ action: "begin", app: "composio", locale: "en" });
  await state("connected");
  for (const agent of agents) {
    const listing = await call(agent, "discover");
    assert.deepEqual(JSON.parse(listing.text).tools.map(({ name }) => name), [readTool, "GITHUB_DELETE_A_REPOSITORY"]);
    const result = await call(agent, "call", { tool: readTool, args: {} });
    assert.equal(JSON.parse(result.text).content[0].text, "demo-user");
    const staged = await call(agent, "call", { tool: "GITHUB_DELETE_A_REPOSITORY", args: {} });
    assert.match(staged.text, /awaiting confirmation/);
  }
  await rpc({ action: "disconnect", app: "composio" });
  for (const agent of agents) {
    assert.match((await call(agent, "discover")).text, /connection card/);
  }
  assert.deepEqual(controls.calls, [readTool, readTool]);
});

test("Composio distinguishes a failed app list from an expired login", async (t) => {
  const { controls, connect, state } = await fixture(t);
  controls.linked = true;
  await connect.begin("composio", "en");
  const connected = await state("connected");
  controls.appsDown = true;
  await assert.rejects(connect.details("composio", connected.revision), { message: "failed" });
  assert.equal((await connect.state("composio")).kind, "connected");
  controls.expired = true;
  await assert.rejects(connect.details("composio", connected.revision), { message: "reauthorize" });
  assert.equal((await connect.state("composio")).kind, "reauthorize");
});

test("failed Composio browser sign-in logs the failing stage and status without credentials", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const { controls, connect, state } = await fixture(t);
  controls.linked = true;
  controls.failedPath = "/tool_router/session";
  await connect.begin("composio", "en");
  await state("failed");
  const messages = warning.mock.calls.map(({ arguments: args }) => args.join(" "));
  assert.deepEqual(messages, ["[Composio] /tool_router/session: HTTP 422"]);
  assert.doesNotMatch(messages.join(" "), /fake-private-key|fake-login|private payload/);
});

test("Composio connects and reads from an unversioned Tool Router MCP URL", async (t) => {
  const { controls, connect, state } = await fixture(t);
  controls.linked = true;
  controls.mcpUrl = origin + "/tool_router/trs_demo/mcp";
  await connect.begin("composio", "en");
  await state("connected");
  assert.deepEqual((await connect.read("composio", readTool, {})).content, [{ type: "text", text: "demo-user" }]);
});

test("Composio rejects MCP addresses from a different origin or session", async (t) => {
  for (const url of [
    "https://backend.composio.dev.example.test/tool_router/trs_demo/mcp",
    origin + "/tool_router/trs_different/mcp",
  ]) {
    await t.test(url, async (t) => {
      const { controls, connect, state } = await fixture(t);
      controls.linked = true;
      controls.mcpUrl = url;
      await connect.begin("composio", "en");
      assert.equal((await state("failed")).saved, undefined);
      assert.deepEqual(controls.calls, []);
    });
  }
});

test("Composio lists apps when the API omits echoed project and user IDs", async (t) => {
  const { controls, connect, state } = await fixture(t);
  controls.linked = true;
  controls.omitListScope = true;
  await connect.begin("composio", "en");
  const { revision } = await state("connected");
  const { apps } = await connect.details("composio", revision);
  assert.deepEqual(apps.map(({ name }) => name), ["GitHub", "Notion"]);
  controls.omitListScope = false;
  controls.listProject = "proj_other";
  await assert.rejects(connect.details("composio", revision), { message: "failed" });
});

test("Composio discovers connected tools and requires one owner confirmation per write", async (t) => {
  const { root, controls, connect, state } = await fixture(t);
  controls.apps = ["slack"];
  controls.linked = true;
  await connect.begin("composio", "en");
  await state("connected");
  const handlers = new Map();
  const cards = [];
  const paseo = { agents: { ref: (id) => ({ refresh: async () => ({ agent: { id } }),
    timeline: { append: async item => cards.push({ ...item, agentId: id }) } }) } };
  let owner = "sender";
  const api = registerConnectAgent({ handle: ({ name }, handler) => handlers.set(name, handler) },
    Promise.resolve(root), Promise.resolve(connect), async ({ id }) => id === "runner" ? { botId: "sender", reviewAgentId: "a" }
      : { botId: id === "a" ? owner : "digest", reviewAgentId: id });
  const call = (id, tool, args = {}) => api.tool.execute({ app: "composio", task: "Demo",
    ...(tool ? { action: "call", tool, args } : { action: "discover" }) }, { agent: { id }, paseo });
  const names = async id => JSON.parse((await call(id)).text).tools.map(tool => tool.name);
  assert.deepEqual(await names("b"), ["SLACK_LIST_CHANNELS", "SLACK_POST_MESSAGE"]);
  assert.deepEqual(controls.session.toolkits, ["slack"]);
  assert.deepEqual(controls.session.preload, { tools: "all" });
  assert.deepEqual(await names("a"), ["SLACK_LIST_CHANNELS", "SLACK_POST_MESSAGE"]);
  assert.equal(controls.session.tags, undefined);
  const write = "SLACK_POST_MESSAGE";
  assert.match((await call("b", write)).text, /awaiting confirmation/);
  assert.equal((await call("a", readTool)).text, "CONNECT_TOOL_DENIED");
  assert.equal((await call("a", write, { bad: true })).text, "CONNECT_INVALID_ARGUMENTS");
  async function stage() {
    assert.match((await call("a", write)).text, /awaiting confirmation/);
    await api.publish(paseo, "a");
    const { id, change } = cards.at(-1).data;
    assert.equal(change.tool, write);
    return (agentId = "a", action = "confirm") => handlers.get("obsidian-review")({ id, agentId, action }, { paseo });
  }
  const approve = await stage();
  assert.deepEqual(await approve("b"), {});
  owner = "digest";
  assert.deepEqual(await approve(), {});
  owner = "sender";
  assert.deepEqual(controls.calls, []);
  assert.deepEqual(await Promise.all([approve(), approve()]), [{ state: "done" }, { state: "done" }]);
  assert.match((await call("runner", write)).text, /awaiting confirmation/);
  const background = cards.at(-1);
  assert.equal(background.agentId, "a");
  assert.equal((await handlers.get("obsidian-review")({ action: "confirm", agentId: "a", id: background.id }, { paseo })).state, "done");
  assert.equal(controls.requests.filter(path => path === "/tool_router/session").length, 1);
  const cancel = await stage();
  await cancel("a", "cancel");
  assert.equal((await cancel()).state, "cancelled");
  const failure = await stage();
  controls.error = true;
  assert.equal((await failure()).state, "unknown");
  assert.equal((await failure()).state, "unknown");
  controls.error = false;
  const stale = await stage();
  await connect.disconnect("composio");
  await connect.begin("composio", "en");
  await state("connected");
  assert.equal((await stale()).state, "connection_changed");
  assert.deepEqual(controls.calls, [write, write, write]);
  controls.catalog = Array.from({ length: 55 }, (_, i) => "SLACK_READ_" + i);
  const first = JSON.parse((await call("b")).text);
  assert.equal(first.nextOffset, 50);
  const more = await api.tool.execute({ app: "composio", task: "Demo", action: "discover", offset: first.nextOffset },
    { agent: { id: "b" }, paseo });
  assert.deepEqual([...first.tools, ...JSON.parse(more.text).tools].map(t => t.name), controls.catalog);
  controls.apps = ["github"];
  controls.catalog = [readTool];
  controls.sessionDelay = 40;
  const before = controls.requests.filter(path => path === "/tool_router/session").length;
  assert.deepEqual(await Promise.all([names("a"), names("b")]), [[readTool], [readTool]]);
  assert.equal(controls.requests.filter(path => path === "/tool_router/session").length, before + 1);
  assert.deepEqual(controls.session.toolkits, ["github"]);
  controls.apps = [];
  assert.deepEqual(await names("a"), []);
});
