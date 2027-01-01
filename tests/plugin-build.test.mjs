import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

test("loading plugin dependencies defers daemon, mail and MCP clients until first use", async t => {
  const clients = new Set(["@getpaseo/client", "imapflow", "nodemailer"]);
  const loaded = new Set();
  const hooks = registerHooks({ resolve(name, context, next) {
    if (clients.has(name)) loaded.add(name);
    if (name.startsWith("@modelcontextprotocol/sdk/")) loaded.add("mcp");
    return next(name, context);
  } });
  t.after(() => hooks.deregister());
  const deps = await import("#server-dependencies");
  await import("../server/connect-apple.ts");
  await import("../server/connect-composio.ts");
  assert.equal(loaded.size, 0);
  assert.equal(deps.convert("<p>Example</p>"), "Example");
  assert.equal(loaded.size, 0);
  const daemon = deps.daemonSdk();
  assert.deepEqual(loaded, new Set(["@getpaseo/client"]));
  assert.equal(daemon, deps.daemonSdk());
  const mail = deps.mailSdk();
  assert.deepEqual(loaded, clients);
  assert.equal(mail, deps.mailSdk());
  const mcp = deps.mcpSdk();
  assert.deepEqual(loaded, new Set([...clients, "mcp"]));
  assert.equal(mcp, deps.mcpSdk());
});

for (const [target, options, limit] of [
  ["server", { entryPoints: ["index.server.ts"], platform: "node", target: "node20" }, 150],
  ["client", { entryPoints: ["index.client.tsx"], platform: "neutral", target: "es2020",
    mainFields: ["module", "main"], jsx: "automatic" }, 120],
]) {
  test(`the prepared ${target} bundle stays within its input budget`, async () => {
    const result = await build({
      ...options, bundle: true, write: false, format: "cjs", metafile: true,
      external: ["@getpaseo/plugin", "zod", ...(target === "client" ? ["react", "react-native", "@tanstack/react-query"] : [])],
    });
    const inputs = Object.keys(result.metafile.inputs).length;
    assert.ok(inputs < limit, `${target} bundle has ${inputs} inputs`);
    if (target === "server") {
      const bytes = result.outputFiles[0].contents.length;
      assert.ok(bytes < 14 * 1024 * 1024, `Server bundle is ${bytes} bytes`);
    }
  });
}
