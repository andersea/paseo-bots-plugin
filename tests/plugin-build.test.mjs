import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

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
