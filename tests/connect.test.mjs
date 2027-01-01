import { serviceDir } from "./fixtures/temp-dir.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { createConnect } from "../server/connect.ts";
import { connectApps } from "../shared/connect.ts";
import { connectIcons } from "../shared/connect-icons.ts";

test("authorization is only initiated by begin, and disconnect denies old callers", async (t) => {
  const { root, signal } = await serviceDir(t);
  const credential = { kind: "composio", account: "demo@example.test", userKey: "private-token",
    orgId: "org", projectId: "project", userId: "user", dashboardSpace: "demo", mcpUrl: "https://example.test/mcp" };
  let launches = 0;
  let finish;
  const adapter = {
    inspect: async () => "ready",
    authorize: async (context) => {
      launches++;
      context.onUrl("https://example.test/authorize");
      const credential = await new Promise((resolve) => { finish = resolve; });
      await context.commit(credential);
    },
    tools: async () => [
      { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
      { name: "COMPOSIO_GET_TOOL_SCHEMAS", inputSchema: { type: "object" } },
    ],
    read: async () => ({ source: "https://example.test/doc" }),
  };
  const connect = createConnect(root, signal, { composio: adapter });
  assert.equal((await connect.state("composio")).kind, "connect");
  assert.equal(launches, 0);
  assert.equal((await connect.begin("composio")).kind, "waiting");
  const waiting = await connect.state("composio");
  assert.equal(waiting.kind, "waiting");
  await connect.cancel("composio");
  finish({ ...credential, account: "cancelled@example.test" });
  assert.equal((await connect.state("composio")).kind, "cancelled");
  await connect.begin("composio");
  finish(credential);
  await t.waitFor(async () => assert.equal((await connect.state("composio")).kind, "connected"));
  const state = await connect.state("composio");
  assert.equal(state.kind, "connected");
  assert.equal(state.account, "demo@example.test");
  assert.doesNotMatch(JSON.stringify(state), /private-token/);
  assert.deepEqual((await connect.tools("composio")).map(({ name }) => name), ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS"]);
  assert.deepEqual(await connect.read("composio", "COMPOSIO_SEARCH_TOOLS", {}), { source: "https://example.test/doc" });
  await connect.disconnect("composio");
  await assert.rejects(connect.read("composio", "COMPOSIO_SEARCH_TOOLS", {}), /CONNECT_UNAVAILABLE/);
});

test("the catalog lists current apps without probing provider prerequisites", async (t) => {
  const { root, signal } = await serviceDir(t);

  let larkInstalled = false, checks = 0;
  const adapter = {
    async inspect() { checks++; return larkInstalled ? "ready" : "install_required"; },
    authorize: () => assert.fail("These requests must not start authorization"),
  };
  const apps = ["composio", "feishu-docs", "apple-apps", "obsidian"];
  const connect = createConnect(root, signal, Object.fromEntries(apps.map(id => [id, adapter])));
  const list = await connect.list();
  assert.deepEqual(Object.keys(list).sort(), apps.sort());
  for (const id of apps) {
    assert.deepEqual(list[id], { kind: "connect" });
    const uri = connectIcons[connectApps[id].icon];
    assert.ok(PNG.sync.read(Buffer.from(uri.split(",")[1], "base64")).width > 0, id);
  }
  assert.equal(checks, 0);

  assert.equal((await connect.begin("feishu-docs")).kind, "install_required");
  assert.equal(checks, 1);

  larkInstalled = true;
  assert.equal((await connect.list())["feishu-docs"].kind, "install_required");
  assert.equal(checks, 1);

  assert.equal((await connect.recheck("feishu-docs")).kind, "connect");
  assert.equal((await connect.state("feishu-docs")).kind, "connect");
  assert.equal(checks, 2);
});

test("Minutes defaults to English and remembers explicit language choices across restarts", async (t) => {
  const { root, signal } = await serviceDir(t);
  const adapter = {
    inspect: async () => "ready",
    authorize: async ({ commit }) => commit({ kind: "minutes", account: "minutes 0.43.1" }),
  };
  const providers = { minutes: adapter };
  const connect = createConnect(root, signal, providers);
  assert.equal((await connect.state("minutes")).kind, "connect");
  await connect.begin("minutes");
  await t.waitFor(async () => assert.equal((await connect.state("minutes")).kind, "connected"));
  const connected = await connect.state("minutes");
  assert.deepEqual(connected.minutesLanguage, { recognition: "en", output: "english" });
  const saved = await connect.updateMinutesLanguage({ recognition: "zh", output: "traditional" });
  assert.equal(saved.revision, connected.revision);
  const restarted = createConnect(root, signal, providers);
  assert.deepEqual((await restarted.state("minutes")).minutesLanguage, { recognition: "zh", output: "traditional" });
  await restarted.updateMinutesLanguage({ recognition: "auto", output: "original" });
  assert.deepEqual((await connect.state("minutes")).minutesLanguage, { recognition: "auto", output: "original" });
});
