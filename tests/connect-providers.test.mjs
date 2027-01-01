import { serviceDir } from "./fixtures/temp-dir.mjs";
import { writeNodeCommand } from "./fixtures/commands.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { proxyFetch } from "../server/http-proxy.ts";
import { createConnect } from "../server/connect.ts";
import { createComposioProvider } from "../server/connect-composio.ts";
import { larkCliProvider } from "../server/connect-lark.ts";
import { createAppleAppsProvider } from "../server/connect-apple.ts";
import { obsidianProvider } from "../server/connect-obsidian.ts";

function override(t, key, value) {
  const old = process.env[key];
  process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

async function sandbox(t) {
  const { root, signal } = await serviceDir(t);
  return { root, signal, connect: createConnect(root, signal, {
    composio: createComposioProvider(), "feishu-docs": larkCliProvider, obsidian: obsidianProvider,
    "apple-apps": createAppleAppsProvider(async () => fileURLToPath(new URL("..", import.meta.url))),
  }) };
}

test("Apple apps checks the host and exposes read tools after an explicit connection", async (t) => {
  const { root, signal, connect } = await sandbox(t);
  const provider = createAppleAppsProvider(() => assert.fail("A denied tool must not start iCloud"));
  await assert.rejects(provider.read({ kind: "apple-apps", account: "macOS" }, "send-email", {}, { root, signal }),
    /CONNECT_TOOL_DENIED/);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));
  const app = "apple-apps";
  assert.equal((await connect.list())[app].kind, "connect");
  for (const id of [app, "feishu-docs", "obsidian"]) {
    await assert.rejects(connect.read(id, "send-email", {}), /CONNECT_TOOL_DENIED/);
  }
  if (process.platform !== "darwin") {
    assert.equal((await connect.begin(app)).kind, "platform_unsupported");
    return;
  }
  await connect.begin(app);
  await t.waitFor(async () => assert.equal((await connect.state(app)).kind, "connected"), { interval: 10 });
  assert.equal((await connect.state(app)).account, "macOS");
  const names = (await connect.tools(app)).map(({ name }) => name);
  assert.ok(names.includes("list-calendars"));
  assert.ok(names.includes("list-note-folders"));
  assert.ok(names.includes("list-safari-tabs"));
  assert.ok(!names.includes("send-email"));
  assert.ok(!names.includes("set-mode"));
  await assert.rejects(connect.read(app, "send-email", {}), /CONNECT_TOOL_DENIED/);
  await connect.disconnect(app);
  await assert.rejects(connect.tools(app), /CONNECT_UNAVAILABLE/);
});

test("Feishu connects to the host CLI login and only dispatches read-only commands", async (t) => {
  const { root, connect } = await sandbox(t);
  const path = join(root, "lark-cli");
  const terminalConfig = join(root, "terminal-cli");
  const commands = join(root, "commands");
  const identity = join(root, "identity");
  const policyMessage = "The requested scope is blocked by data security policy. Please check your data security settings. Access denied due to platform policy. If you have questions, contact customer support for help.";
  override(t, "PASEO_CONNECT_LARK_CLI", path);
  override(t, "LARKSUITE_CLI_CONFIG_DIR", terminalConfig);
  override(t, "https_proxy", "http://localhost:8888");
  override(t, "no_proxy", "127.0.0.1");
  override(t, "PASEO_TEST_UNRELATED_SECRET", "never-forward");
  await writeFile(identity, "none");
  await writeNodeCommand(path, `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(commands)}, JSON.stringify(args) + "\\n");
if (args[0] === "--version") console.log("lark-cli version 1.0.101");
else if (args.join(" ") === "auth status --json") {
  const user = fs.readFileSync(${JSON.stringify(identity)}, "utf8");
  if (user === "blocked") {
    console.error(JSON.stringify({ ok: false, error: { message: ${JSON.stringify(policyMessage)}, hint: "private-hint" } }));
    process.exit(1);
  }
  const signedIn = user !== "bot" && user !== "none";
  console.log(JSON.stringify({ identity: signedIn ? "user" : user, appId: "private-app",
    identities: { bot: { available: user === "bot" }, user: signedIn ? { available: true, openId: user, userName: "Demo" } : { available: false } } }));
} else if (args[0] === "docs" || args[0] === "drive") {
  if (args.includes("--query=blocked")) {
    console.error(JSON.stringify({ ok: false, error: { message: ${JSON.stringify(policyMessage)} } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ args, config: process.env.LARKSUITE_CLI_CONFIG_DIR, proxy: process.env.HTTPS_PROXY,
    exclude: process.env.NO_PROXY, forwardedSecret: !!process.env.PASEO_TEST_UNRELATED_SECRET }));
} else process.exit(2);
`);

  const app = "feishu-docs";
  assert.equal((await connect.list())[app].kind, "connect");
  for (const id of [app, "feishu-docs", "obsidian"]) {
    await assert.rejects(connect.read(id, "send-email", {}), /CONNECT_TOOL_DENIED/);
  }
  await assert.rejects(readFile(commands), { code: "ENOENT" });
  assert.equal((await connect.begin(app)).kind, "reauthorize");
  await writeFile(identity, "bot");
  const application = await connect.recheck(app);
  assert.equal(application.kind, "connected");
  assert.equal(application.identity, "bot");
  const botSearch = await connect.read(app, "search_feishu_documents", { query: "plan" });
  assert.deepEqual(botSearch.args, ["drive", "+search", "--as", "bot", "--query=plan", "--page-size", "15", "--json"]);
  await connect.disconnect(app);
  await writeFile(identity, "blocked");
  assert.deepEqual((await connect.recheck(app)), { kind: "permission", providerMessage: policyMessage });
  await writeFile(identity, "ou_test");
  const connected = await connect.recheck(app);
  assert.equal(connected.kind, "connected");
  assert.equal(connected.account, "Demo");
  assert.equal(connected.identity, "user");
  assert.equal((await connect.recheck(app)).revision, connected.revision);
  assert.doesNotMatch(await readFile(join(root, "connect", app + ".json"), "utf8"), /private-app/);
  assert.deepEqual((await connect.tools(app)).map(({ name }) => name), ["search_feishu_documents", "read_feishu_document"]);
  await assert.rejects(connect.read(app, "write_feishu_document", { url: "https://demo.feishu.cn/docx/demo" }), /CONNECT_TOOL_DENIED/);

  const result = await connect.read(app, "read_feishu_document", { url: "https://demo.feishu.cn/docx/demo?tracking=yes" });
  assert.deepEqual(result.data, {
    args: ["docs", "+fetch", "--as", "user", "--doc", "https://demo.feishu.cn/docx/demo", "--doc-format", "markdown"],
    config: terminalConfig, proxy: "http://localhost:8888", exclude: "127.0.0.1", forwardedSecret: false,
  });
  const search = await connect.read(app, "search_feishu_documents", { query: "--unsafe; arbitrary text" });
  assert.deepEqual(search.args, ["docs", "+search", "--as", "user", "--query=--unsafe; arbitrary text", "--page-size", "15", "--json"]);
  await assert.rejects(connect.read(app, "search_feishu_documents", { query: "blocked" }), /permission/);
  assert.deepEqual((await connect.list())[app], { ...connected, providerMessage: policyMessage });
  assert.equal((await connect.read(app, "search_feishu_documents", { query: "plan" })).args[0], "docs");
  assert.equal((await connect.recheck(app)).kind, "connected");
  await assert.rejects(connect.read(app, "read_feishu_document", { url: "https://feishu.cn.example.test/docx/demo" }), /CONNECT_INVALID_ARGUMENTS/);
  await writeFile(identity, "ou_different_user");
  await assert.rejects(connect.tools(app), /reauthorize/);
  assert.equal((await connect.state(app)).kind, "reauthorize");
  const reconnected = await connect.recheck(app);
  assert.equal(reconnected.kind, "connected");
  assert.notEqual(reconnected.revision, connected.revision);
  await connect.disconnect(app);
  assert.equal((await connect.state(app)).kind, "connect");
  assert.equal(await readFile(identity, "utf8"), "ou_different_user");
  assert.doesNotMatch(await readFile(commands, "utf8"), /"login"|"logout"|"config"/);
});

test("a localhost exclusion bypasses a failing HTTP proxy while external provider traffic reports it", async (t) => {
  const { connect } = await sandbox(t);
  const proxy = createServer();
  const targets = [];
  proxy.on("connect", (request, socket) => {
    targets.push(request.url);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  for (const key of ["http_proxy", "https_proxy"]) override(t, key, "http://127.0.0.1:" + proxy.address().port);
  override(t, "no_proxy", "127.0.0.1");
  const local = createServer((_req, response) => response.end("loopback"));
  await new Promise((resolve) => local.listen(0, "127.0.0.1", resolve));
  t.after(() => local.close());
  assert.equal(await (await proxyFetch("http://127.0.0.1:" + local.address().port, {})).text(), "loopback");
  assert.deepEqual(targets, []);
  await connect.begin("composio");
  await t.waitFor(async () => assert.equal((await connect.state("composio")).kind, "proxy_failed"), { interval: 10 });
  assert.ok(targets.includes("backend.composio.dev:443"));
});
