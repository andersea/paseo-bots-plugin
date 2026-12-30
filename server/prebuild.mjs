import { build } from "esbuild";

// Limit the install-time worker without changing the daemon's environment.
process.env.GOMAXPROCS ??= "2";

await build({
  entryPoints: ["server/dependencies.ts"],
  outfile: "server/dependencies.js",
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: true,
  external: ["zod"],
});

await build({
  entryPoints: ["client/dependencies.ts"],
  outfile: "client/dependencies.js",
  bundle: true,
  platform: "neutral",
  mainFields: ["module", "main"],
  target: "es2020",
  format: "esm",
  minify: true,
});
