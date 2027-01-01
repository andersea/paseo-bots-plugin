import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createPeerBotList, mergeHostBots } from "../server/aggregate.ts";
import { createHostCache } from "../server/host-cache.ts";
import { tempDir } from "./fixtures/temp-dir.mjs";

test("the host cache updates archived Teams even when no Bot changes", async (t) => {
  const root = await tempDir(t);
  const cache = createHostCache(root);
  const team = { id: "4958df5c-8696-4e3b-ad71-f56ef45d52fc", name: "Studio", members: ["primary", "other"] };
  await cache.put("office", [], [team]);
  const archived = { ...team, archivedAt: "2026-12-14T00:00:00.000Z" };
  await cache.put("office", [], [{ ...archived, instructions: "Private", firstTask: "Private" }]);
  assert.deepEqual((await createHostCache(root).get("office")).teamPreviews, [archived]);
  await cache.put("office", [], []);
  assert.deepEqual((await cache.get("office")).teamPreviews, []);
});

test("an unavailable plugin shares concurrent probes and is retried after ten minutes", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const list = t.mock.fn(async () => {
    if (now < 600_000) return null;
    return ["peer bot"];
  });
  const peers = createPeerBotList(list);
  assert.deepEqual(await Promise.all([peers.get("peer"), peers.get("peer")]), [null, null]);
  now = 599_999;
  assert.equal(await peers.get("peer"), null);
  assert.equal(list.mock.callCount(), 1);
  now = 600_000;
  assert.deepEqual(await peers.get("peer"), ["peer bot"]);
  assert.equal(list.mock.callCount(), 2);
});

test("a host observed offline is probed when it comes back", async (t) => {
  const list = t.mock.fn(async () => null);
  const peers = createPeerBotList(list);
  assert.equal(await peers.get("peer"), null);
  peers.retainOnlineHosts(new Set(["peer"]));
  assert.equal(await peers.get("peer"), null);
  assert.equal(list.mock.callCount(), 1);
  peers.retainOnlineHosts(new Set());
  assert.equal(await peers.get("peer"), null);
  assert.equal(list.mock.callCount(), 2);
});

test("other errors escape and the next list can retry immediately", async (t) => {
  const error = new Error("Peer disconnected");
  const list = t.mock.fn(async () => { throw error; });
  const peers = createPeerBotList(list);
  await assert.rejects(peers.get("peer"), error);
  await assert.rejects(peers.get("peer"), error);
  assert.equal(list.mock.callCount(), 2);
});

test("merging hosts preserves offline state, skips empty hosts and sorts peers even without a local entry", () => {
  const self = { hostId: "self", hostLabel: "MacBook", bots: [{ id: "primary", name: "LocalBot" }] };
  const peers = [
    { hostId: "remote-a", hostLabel: "Server", bots: [{ id: "custom", name: "ServerBot" }] },
    { hostId: "empty", hostLabel: "Offline", bots: [] },
    { hostId: "remote-b", hostLabel: "Home", bots: [{ id: "primary", name: "HomeBot", offline: true }] },
  ];
  const expected = [
    { id: "primary", hostId: "remote-b", hostLabel: "Home", name: "HomeBot", offline: true },
    { id: "custom", hostId: "remote-a", hostLabel: "Server", name: "ServerBot" },
  ];
  assert.deepEqual(mergeHostBots(peers, "self"), expected);
  assert.deepEqual(mergeHostBots([...peers, self], "self"), [
    { id: "primary", hostId: "self", hostLabel: "MacBook", name: "LocalBot" }, ...expected,
  ]);
});
