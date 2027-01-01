import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function tempDir(t) {
  const root = await mkdtemp(join(tmpdir(), "paseo-bots-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return realpath(root);
}

export async function serviceDir(t) {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  return { root: await tempDir(t), signal: lifetime.signal };
}
