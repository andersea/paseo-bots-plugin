import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { test } from "node:test";
import { createScheduleReportStore } from "../server/schedule-reports.ts";
import { createStore } from "../server/store.ts";

const repo = new URL("../", import.meta.url).href;
const loader = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./server/schedules") {
    const source = `export * from "${repo}server/schedules.ts";
      export const localDaemon = () => work => work({ scheduleList: async () => ({ schedules: [] }),
        scheduleInspect: async () => ({ schedule: { runs: [{ id: "one", agentId: "one" }, { id: "two", agentId: "two" }] } }) });`;
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
  }
  return next(context.parentURL?.startsWith(repo) && !context.parentURL.includes("/node_modules/") &&
    specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier, context);
} });
const { default: contribute } = await import("../index.server.ts");
loader.deregister();

for (const scenario of ["current", "archived", "deleted", "successor", "private", "background", "foreign", "legacy", "lost reply", "unowned", "forged"]) {
  test("scheduled results with main chat " + scenario, async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "bot-report-")));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
    const prior = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    t.after(() => { if (prior) process.env.PASEO_HOME = prior; else delete process.env.PASEO_HOME; });
    const hooks = new Map();
    const handlers = new Map();
    t.after(contribute({
      registerSettings: () => ({ read: async () => ({ status: "ready", values: {} }) }),
      addHook: (name, handler) => hooks.set(name, handler), handle: (contract, handler) => handlers.set(contract.name, handler),
    }));
    const root = join(home, "plugin-data", "personal-assistants");
    const store = createStore(root, false);
    const bot = await store.create({ name: "Reports" });
    const cwd = store.workspace(bot.id);
    await store.bind(bot.id, "old", true, "workspace");
    if (!["unowned", "forged"].includes(scenario)) await store.setSchedule(bot.id, "weekly", true);
    if (scenario === "private") await store.writeMcp(bot.id, 0, { revision: 1, servers: [] });
    const base = { cwd, workspaceId: "workspace", background: false, metadata: { "personal-assistants.bot-id": bot.id } };
    const sessions = new Map();
    if (scenario !== "deleted") sessions.set("old", { ...base, id: "old",
      archivedAt: ["current", "forged"].includes(scenario) ? null : "2026-01-01T00:00:00Z" });
    if (scenario === "background") sessions.set("old", { ...base, id: "old", background: true });
    if (scenario === "legacy") sessions.set("old", { ...base, id: "old", workspaceId: "legacy",
      background: true, persistence: { provider: "codex", sessionId: "foreign" } });
    sessions.set("team", { ...base, id: "team", metadata: { "personal-assistants.team": "group" } });
    if (scenario === "foreign") sessions.set("old", { ...base, id: "old", metadata: { "personal-assistants.bot-id": "other" } });
    if (scenario === "successor" || scenario === "private") sessions.set("tab", { ...base, id: "tab" });
    sessions.set("runner", { ...base, id: "runner", background: true });
    const created = [];
    const cards = [];
    let fail = scenario === "deleted" || scenario === "lost reply";
    const ref = (id) => ({
      id, refresh: async () => sessions.has(id) ? { agent: sessions.get(id) } : null,
      timeline: {
        refetch: async () => ({ entries: id === "two"
          ? [{ turnId: "turn", item: { type: "assistant_message", text: "Weekly result" } }]
          : cards.filter(card => card.id === id), hasOlder: false }),
        append: async (item) => {
          if (fail && scenario === "deleted") { fail = false; throw new Error("offline"); }
          cards.push({ id, item });
          if (fail) { fail = false; throw new Error("offline"); }
        },
      },
    });
    const workspace = {
      id: "workspace", refresh: async () => ({ id: "workspace", background: true, title: "Bot",
        projectRootPath: join(root, "bots"), workspaceDirectory: cwd }),
      agents: { create: async ({ agentId, metadata }) => {
        created.push(agentId);
        sessions.set(agentId, { ...base, id: agentId, metadata });
        return ref(agentId);
      } },
    };
    const paseo = {
      projects: { list: async () => ({ projects: [{ projectId: "project", projectRootPath: join(root, "bots") }] }) },
      workspaces: { list: async () => ({ entries: [] }), ref: id => id === "legacy" ? { refresh: async () => ({ id }) } : workspace, create: async () => workspace },
      providers: { listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
        listModels: async () => ({ models: [{ id: "model" }] }) },
      agents: { ref, list: async () => ({ entries: Array.from(sessions.values(), agent => ({ agent })) }) },
    };
    if (scenario === "background") {
      await createScheduleReportStore(root).write(bot.id, [{ id: "schedule:previous", agentId: "old",
        at: "2026-01-01T00:00:00Z", data: { state: "completed", name: null, text: "Previous report" } }]);
      const list = await handlers.get("assistants")({ op: "list", local: true }, { paseo });
      assert.equal(list.bots[0].id, bot.id);
    }
    const finish = (runId, id = runId) => hooks.get("agent.turn.after")({
      agent: { id, cwd, background: true, metadata: { "personal-assistants.schedule-run": { botId: bot.id, runId, scheduleId: "weekly" } } },
      turnId: "turn", outcome: runId === "two" ? { kind: "completed" } : { kind: "failed", error: { message: "Run failed" } },
    }, { paseo });
    if (fail) await assert.rejects(finish("one"), /offline/);
    await Promise.all([finish("one"), finish("two"), finish("one", "retry")]);
    if (["unowned", "forged"].includes(scenario)) {
      assert.deepEqual(created, []);
      assert.deepEqual(cards, []);
      return;
    }
    const reuse = scenario === "current" || scenario === "successor";
    assert.equal(created.length, reuse ? 0 : 1);
    const target = reuse ? scenario === "current" ? "old" : "tab" : created[0];
    assert.equal((await store.get(bot.id)).agentId, target);
    assert.equal(cards.find(({ item }) => item.id === "schedule:two").item.data.text, "Weekly result");
    assert.deepEqual(cards.map(({ id, item }) => [id, item.id]).sort(), [[target, "schedule:one"], [target, "schedule:two"]]);
  });
}
