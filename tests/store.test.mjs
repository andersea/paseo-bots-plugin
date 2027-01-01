import { strict as assert } from "node:assert";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createStore } from "../server/store.ts";
import { assistantRpc } from "../shared/bots.ts";
import { tempDir } from "./fixtures/temp-dir.mjs";

test("a peer can inspect an uninitialized host without seeding it, and only the first initialization wins", async t => {
  const root = await tempDir(t);
  const store = createStore(root, false);
  assert.equal(await store.snapshot(), null);
  assert.deepEqual(await Promise.all([store.snapshot(false), store.snapshot(true)]), [[], []]);
  assert.deepEqual(await createStore(root).list(), []);
});

test("initializes Ally once and keeps it deleted after the store reopens", async (t) => {
  const root = await tempDir(t);
  const store = createStore(root);
  const [primary] = await store.list();
  assert.equal(primary.name, "Ally");
  assert.equal(primary.portrait, "square");
  assert.equal(primary.color, "#83CBAC");
  assert.equal(primary.primary, true);
  await store.writeMcp(primary.id, 0, { revision: 1, servers: [] });
  assert.deepEqual(await store.lookup(primary.id), primary);
  await store.update(primary.id, { name: "小爱" });
  assert.deepEqual((await createStore(root).list()).map((bot) => bot.name), ["小爱"]);
  await store.remove(primary.id);
  assert.equal(await store.lookup(primary.id), undefined);
  assert.deepEqual(await createStore(root).list(), []);
});

test("serializes creation and creates isolated assistant records", async (t) => {
  const root = await tempDir(t);
  const store = createStore(root);
  const [first, second] = await Promise.all([store.create({ name: "周报" }), store.create({ name: "研究" })]);
  assert.notEqual(first.id, second.id);
  assert.equal((await store.list()).length, 3);
});

test("updates the memory setting without resubmitting the assistant profile", async (t) => {
  const root = await tempDir(t);
  const store = createStore(root);
  const bot = await store.create({ name: "编辑助手", role: "整理资料" });
  const update = assistantRpc.input.parse({ op: "update", id: bot.id, profile: { memoryEnabled: false } });
  await store.update(update.id, update.profile);
  const updated = await createStore(root).get(bot.id);
  assert.equal(updated.memoryEnabled, false);
  assert.equal(updated.name, "编辑助手");
  assert.equal(updated.role, "整理资料");
});

test("replaces retired avatar IDs without losing the saved colors", async (t) => {
  const root = await tempDir(t);
  const store = createStore(root);
  const [primary] = await store.list();
  await writeFile(join(root, "assistants.json"), JSON.stringify([
    { ...primary, portrait: "sprout", color: "#F0AD75" },
    { ...primary, id: "second", portrait: "pebble", color: "#80B9E8" },
    { ...primary, id: "third", portrait: "capsule", color: "#89D3AE" },
  ]));
  assert.deepEqual((await store.list()).map(({ portrait, color }) => [portrait, color]),
    [["bun", "#F0AD75"], ["riverStone", "#80B9E8"], ["pudding", "#89D3AE"]]);
});

test("keeps a completed turn unread until that result is viewed", async (t) => {
  const root = await tempDir(t);
  const store = createStore(root);
  await store.bind("primary", "chat");
  await store.recordResult("primary", "chat", false);
  const { unread: first } = await createStore(root).get("primary");
  assert.ok(first);
  await store.recordResult("primary", "chat", true);
  const file = join(root, "assistants.json");
  const current = await stat(file);
  assert.equal(await store.markViewed("primary", "chat", first.id), false);
  assert.equal((await stat(file)).ino, current.ino);
  const { unread: latest } = await store.get("primary");
  assert.ok(latest?.failed);
  await store.markViewed("primary", "chat", latest.id);
  assert.equal((await store.get("primary")).unread, undefined);
  await store.bind("primary", "new-chat");
  await store.recordResult("primary", "chat", false);
  assert.equal((await store.get("primary")).unread, undefined);
});
