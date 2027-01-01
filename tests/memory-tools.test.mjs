import { operation, operations } from "./fixtures/agent-tools.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadPlugin, pluginHost } from "./fixtures/agent-host.mjs";
import { tempDir } from "./fixtures/temp-dir.mjs";

const { default: contribute } = await loadPlugin();
const { createStore } = await import("../server/store.ts");

test("scheduled runs receive read-only bot_mem_* tools while interactive bots receive all 6 tools and RPC reset-cache", async (t) => {
  const { home, start } = await pluginHost(t);
  const { hooks, handlers } = start(contribute, {
    settings: { approveSkillChanges: false, approveTaskChanges: true, autoExtractMemories: false },
  });
  const rpc = handlers.get("assistants");
  const assistantStore = createStore(join(home, "plugin-data", "personal-assistants"));
  await assistantStore.list();
  const saved = await rpc({
    op: "memory",
    id: "primary",
    change: { action: "save", category: "preferences", l0: "回复简短直接", l2: "输出始终保持简短直接，附带行动项。", pinned: true, importance: 5 },
  }, { paseo: {} });
  assert.equal(saved.error, undefined);
  assert.equal(saved.memories.length, 1);
  assert.equal(saved.memories[0].l0, "回复简短直接");

  const botsDir = join(home, "plugin-data", "personal-assistants", "bots");
  const botWorkspace = join(botsDir, "primary", "workspace");
  async function open(input) {
    const request = { purpose: "interactive", labels: {}, ...input, tools: [] };
    await hooks.get("agent.open.before")({ request }, { paseo: {} });
    return request;
  }
  const interactive = await open({
    agentId: "interactive-1", cwd: botWorkspace, background: false, metadata: { "personal-assistants.bot-id": "primary" },
  });
  const readers = ["bot_mem_ls", "bot_mem_search", "bot_mem_overview", "bot_mem_read"];
  const memoryTools = req => operations(req).filter(name => name.startsWith("bot_mem_")).sort();
  assert.deepEqual(memoryTools(interactive), [...readers, "bot_mem_upsert", "bot_mem_forget"].sort());
  assert.ok(!interactive.tools.some(tool => tool.name === "bot_memory"));
  assert.match(interactive.appendSystemPrompt.join("\n"), /回复简短直接/);

  await assistantStore.setSchedule("primary", "sched-1", true);
  const scheduledReq = await open({
    agentId: "sched-agent-1", cwd: botsDir, background: true, metadata: {},
    labels: { "paseo.schedule-run": "run-1", "paseo.schedule-id": "sched-1" },
  });
  assert.deepEqual(memoryTools(scheduledReq), readers.sort());
  assert.ok(operation(scheduledReq, "bot_read_skill"));

  // Scheduled agent can execute bot_mem_read
  const readTool = operation(scheduledReq, "bot_mem_read");
  const readRes = await readTool.execute({ target: saved.memories[0].uri }, {
    agent: { id: "sched-agent-1", cwd: botsDir, background: true, metadata: {} },
    paseo: {},
  });
  assert.equal(readRes.isError, undefined);
  assert.equal(readRes.structuredContent.entry.l2, "输出始终保持简短直接，附带行动项。");

  async function enable(memoryEnabled) {
    const { bot } = await rpc({ op: "update", id: "primary", profile: { memoryEnabled } }, { paseo: {} });
    assert.equal(bot.memoryEnabled, memoryEnabled);
  }
  await enable(false);
  for (const session of [interactive, scheduledReq]) {
    const disabled = await open({ ...session, appendSystemPrompt: [] });
    assert.deepEqual(memoryTools(disabled), []);
    assert.doesNotMatch(disabled.appendSystemPrompt.join("\n"), /回复简短直接/);
  }
  await enable(true);
  assert.match((await open({ ...interactive, appendSystemPrompt: [] })).appendSystemPrompt.join("\n"), /回复简短直接/);

  // Single-bot reset-cache RPC clears cache without deleting memories
  const afterReset = await rpc({ op: "memory", id: "primary", change: { action: "reset-cache" } }, { paseo: {} });
  assert.equal(afterReset.error, undefined);
  assert.equal(afterReset.memories.length, 1);
});

test("memory extraction choices with cleared overrides pass the host settings write contract", async () => {
  const { settingsRpc } = await import("@getpaseo/plugin");
  const { approvalSettings } = await import("../shared/approval-settings.ts");
  const { write } = settingsRpc(approvalSettings.id);
  for (const choice of [
    { provider: "pi", model: "org/model" },
    { provider: "future", model: "other", options: { enabled: false }, thinkingOptionId: "high" },
    { provider: "pi" },
  ]) {
    const values = approvalSettings.schema.parse({
      memoryExtractorModel: { model: undefined, thinkingOptionId: undefined, modeId: undefined, options: undefined, ...choice },
    });
    const input = write.input.parse({ revision: "1", values });
    assert.deepEqual(input.values.memoryExtractorModel, choice);
  }
});

test("host memory extraction stays automatic for existing settings and cleared choices", async () => {
  const { approvalSettings } = await import("../shared/approval-settings.ts");
  const parse = (memoryExtractorModel) => approvalSettings.schema.parse({ memoryExtractorModel }).memoryExtractorModel;
  assert.deepEqual(parse({ profileId: "work" }), { profileId: "work" });
  assert.deepEqual(parse("future/org/model"), { provider: "future", model: "org/model" });
  for (const values of [{}, { autoExtractMemories: false }, { memoryExtractorModel: null }, { memoryExtractorModel: "" }]) {
    const settings = approvalSettings.schema.parse(values);
    assert.equal(settings.memoryExtractorModel, null);
    assert.equal(settings.autoExtractMemories, values.autoExtractMemories ?? true);
  }
});

test("memory extractor skips explicit memory and Bot creation tools and processes eligible turns", async (t) => {
  const root = await tempDir(t);
  const { createMemoryStore } = await import("../server/memory.ts");
  const { extractTurnMemories } = await import("../server/memory-extractor.ts");

  const store = createStore(root);
  const memory = createMemoryStore(root, store);

  const workspaceId = "shared-bot-workspace";
  const scope = { memory, botId: "primary", agentId: "agent-1", workspaceId, cwd: join(root, "bots", "primary", "workspace") };
  let helperRuns = 0;
  let archivedHelper = false;
  const mockPaseo = (entries, responseText) => ({
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "codex", available: true }] }),
      listModels: async () => ({ models: [{ id: "mini", isDefault: true }] }),
    },
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({ entries }),
        },
      }),
    },
    workspaces: {
      ref: (id) => ({ agents: { create: async (options) => {
        assert.equal(id, workspaceId);
        assert.equal(options.background, true);
        assert.equal(options.config.provider, entries[0]?.turnId === "custom" ? "future/org/model" : "codex/mini");
        helperRuns++;
        return {
          id: "helper-1",
          run: async (prompt) => {
            if (typeof responseText === "function") responseText = await responseText(prompt);
            return { status: "idle" };
          },
          timeline: {
            refetch: async () => ({ entries: [{ turnId: "h1", item: { type: "assistant_message", text: responseText } }] }),
          },
          archive: async () => { archivedHelper = true; },
        };
      } } }),
    },
  });

  for (const [name, type, shouldRun, mcp, op] of [
    ["paseo.bot_action", "tool_call", false, null, "bot_mem_upsert"],
    ["mcp__paseo__bot_action", "tool_call", false, null, "bot_create"],
    ["bot_action", "tool_use", true, null, "bot_tasks"],
    ["bot_action", "tool_call", true, { server: "external", tool: "bot_action" }, "bot_import"],
    ["bot_mem_upsert", "tool_call", false],
    ["bot_import", "tool_call", false],
    ["paseo.bot_export", "tool_call", false],
    ["mcp__paseo__bot_import_file", "tool_call", false],
    ["bot_create", "tool_call", false],
    ["paseo.bot_mem_upsert", "tool_call", false],
    ["mcp__paseo__bot_mem_forget", "tool_use", false],
    ["paseo_bot_mem_upsert", "tool_call", false],
    ["paseo-bot_mem_upsert", "tool_call", true],
    ["external_bot_mem_upsert", "tool_call", true],
    ["bot_mem_upsert", "tool_call", true, { server: "external", tool: "bot_mem_upsert" }],
    ["external-name", "tool_call", false, { server: "paseo", tool: "bot_mem_upsert" }],
    ["mcp__external__bot_mem_upsert", "tool_call", true],
    ["external.bot_import", "tool_call", true],
    ["paseo-notes.bot_create", "tool_call", true],
    ["paseo:bot_mem_upsert", "tool_call", true],
    ["paseo/bot_mem_upsert", "tool_call", true],
    ["external__bot_mem_forget", "tool_use", true],
  ]) {
    const before = helperRuns;
    await extractTurnMemories({
      paseo: mockPaseo([
        { turnId: "tools", item: { type: "user_message", text: "Please remember my preference for English briefs." } },
        { turnId: "tools", item: { type, name, ...(mcp && { mcp }), detail: { input: { op } } } },
        { turnId: "tools", item: { type: "assistant_message", text: "I'll use English for briefs." } },
      ], '{"operations":[{"action":"noop"}]}'),
      ...scope, turnId: "tools",
      memoryExtractorModel: { provider: "codex", model: "mini" },
    });
    assert.equal(helperRuns - before, Number(shouldRun), name);
  }

  helperRuns = 0;
  for (const text of ["好的", "Thanks!"]) {
    await extractTurnMemories({
      ...scope, turnId: "t2",
      paseo: mockPaseo([
        { turnId: "t2", item: { type: "user_message", text } },
        { turnId: "t2", item: { type: "assistant_message", text: "不客气" } },
      ], "{}"),
    });
  }
  assert.equal(helperRuns, 0);

  // Extract durable fact on real turn
  const changed = await extractTurnMemories({
    paseo: mockPaseo(
      [
        { turnId: "t3", item: { type: "user_message", text: "以后给客户发周报都用英文，不要带内部禅道编号" } },
        { turnId: "t3", item: { type: "assistant_message", text: "收到，后续对外周报会使用英文并隐去内部编号。" } },
      ],
      '```json\n{"operations":[{"action":"add","category":"preferences","l0":"对外客户周报使用英文并隐去内部禅道编号","l2":"给客户发送的周报必须使用英文，不得包含内部禅道编号。","tags":["周报","客户"],"importance":4,"reason":"用户明确表达的对外周报格式偏好"}]}\n```',
    ),
    ...scope, turnId: "t3",
    memoryExtractorModel: null,
  });

  assert.equal(helperRuns, 1);
  assert.equal(archivedHelper, true);
  assert.equal(changed, true);

  // An unavailable pinned model must not fall back to the provider default.
  const beforeUnavailableModel = helperRuns;
  const unavailableModelResult = await extractTurnMemories({
    paseo: mockPaseo([
      { turnId: "missing-model", item: { type: "user_message", text: "Remember that I prefer short reports." } },
    ], '{"operations":[{"action":"noop"}]}'),
    ...scope, turnId: "missing-model",
    memoryExtractorModel: { provider: "codex", model: "not-installed" },
  });
  assert.equal(unavailableModelResult, false);
  assert.equal(helperRuns, beforeUnavailableModel);
  const custom = mockPaseo([
    { turnId: "custom", item: { type: "user_message", text: "I prefer short reports." } },
  ], '{"operations":[]}');
  custom.providers.listAvailable = async () => ({ providers: [{ provider: "future", available: true }] });
  custom.providers.listModels = async () => ({ models: [{ id: "default", isDefault: true }, { id: "org/model" }] });
  const input = { ...scope, paseo: custom, cwd: root,
    turnId: "custom", memoryExtractorModel: { provider: "future", model: "org/model" } };
  await extractTurnMemories(input);
  assert.equal(helperRuns, beforeUnavailableModel + 1);
  const profile = { id: "work", provider: "future", model: "org/model" };
  custom.config = { get: async () => ({ config: { agentProfiles: [profile] } }) };
  const linked = { ...input, memoryExtractorModel: { profileId: "work" } };
  await extractTurnMemories(linked);
  assert.equal(helperRuns, beforeUnavailableModel + 2);
  profile.model = "removed";
  assert.equal(await extractTurnMemories(linked), false);
  custom.config.get = async () => ({ config: { agentProfiles: [] } });
  assert.equal(await extractTurnMemories(linked), false);
  custom.providers.listAvailable = async () => ({ providers: [] });
  assert.equal(await extractTurnMemories(input), false);
  assert.equal(helperRuns, beforeUnavailableModel + 2);
  const items = await memory.listEntries("primary");
  assert.equal(items.length, 1);
  assert.equal(items[0].category, "preferences");
  assert.equal(items[0].l0, "对外客户周报使用英文并隐去内部禅道编号");

  await t.test("memory extraction isolates invalid operations and logs only field names", async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args));
    const extract = (operations) => extractTurnMemories({
      ...input, botId: "mixed", turnId: "mixed", memoryExtractorModel: null,
      paseo: mockPaseo([
        { turnId: "mixed", item: { type: "user_message", text: "I prefer weekly reports." } },
      ], JSON.stringify({ operations })),
    });
    const valid = { action: "add", category: "preferences", l0: "Weekly reports", l2: "Send weekly reports." };
    const invalid = { action: "add", category: "private-category", l0: "private-text" };
    assert.equal(await extract([invalid, valid, { ...valid, tags: Array(11).fill("private-tag") }]), true);
    assert.deepEqual((await memory.listEntries("mixed")).map(item => item.l0), ["Weekly reports"]);
    const log = JSON.stringify(warnings);
    for (const field of ["category", "l2", "tags"]) assert.ok(log.includes(field));
    assert.doesNotMatch(log, /private-|reports/);
    assert.equal(await extract([invalid]), false);
    assert.equal(await extract([...Array(6).fill({ action: "noop" }), { ...valid, l0: "Extra", l2: "Extra" }]), false);
    assert.equal((await memory.listEntries("mixed")).length, 1);
  });

  for (const action of ["update", "merge"]) {
    await t.test(`automatic ${action} sees complete details and cannot replace omitted details`, async () => {
      const botId = `backup-${action}`;
      const seed = async (l0, l2) => (await memory.upsert(botId, {
        mode: "add", category: "facts", l0, l1: l0, l2,
      })).entry;
      const short = await seed("Backup schedule", "Backup at 02:00. Skip Sundays.");
      const long = await seed("Backup storage", "Offline copy. ".repeat(2000));
      const paseo = mockPaseo([
        { turnId: "backup", item: { type: "user_message", text: "Move backup to 03:00" } },
      ], (prompt) => {
        assert.ok(prompt.includes(short.id) && prompt.includes(long.id));
        assert.ok(!prompt.includes("Offline copy."));
        const l2 = prompt.includes(short.l2) ? short.l2.replace("02:00", "03:00") : "Backup at 03:00.";
        return JSON.stringify({ operations: [long, short].map(({ id }) => ({
          action, targetId: id, category: "facts", l2,
        })) });
      });
      assert.equal(await extractTurnMemories({
        ...input, botId, paseo, turnId: "backup", memoryExtractorModel: null,
      }), true);
      const saved = await memory.listEntries(botId);
      assert.equal(saved.find(item => item.id === short.id).l2, "Backup at 03:00. Skip Sundays.");
      assert.equal(saved.find(item => item.id === long.id).revision, 1);
    });
  }

  // Extractor does not overwrite concurrent user edit (revision conflict) and isolates errors per operation
  const userEdited = await memory.upsert("primary", {
    id: items[0].id,
    revision: items[0].revision,
    category: "preferences",
    l0: "用户手动修改后的最新偏好",
    l2: "用户手动编辑的最新完整偏好。",
    mode: "update",
  }, "user");
  assert.equal(userEdited.entry.revision, 2);

  // Edit after the helper receives its snapshot, before it returns the stale update.
  const secondChanged = await extractTurnMemories({
    ...scope, turnId: "t4", memoryExtractorModel: { provider: "codex", model: "mini" },
    paseo: mockPaseo([
      { turnId: "t4", item: { type: "user_message", text: "顺便也记住我每天早上九点查看待办，同时更新一下对外周报格式" } },
      { turnId: "t4", item: { type: "assistant_message", text: "好的。" } },
    ], async () => {
      await memory.upsert("primary", {
        id: items[0].id, revision: userEdited.entry.revision, category: "preferences", mode: "update",
        l0: "并发修改后必须保留的偏好", l2: "并发修改后必须保留的偏好正文",
      }, "user");
      return JSON.stringify({ operations: [
        { action: "update", targetId: items[0].id, category: "preferences", l0: "旧抽取覆盖", l2: "不应该覆盖用户并发编辑" },
        { action: "add", category: "events", l0: "每天早上九点查看待办", l2: "每天 09:00 查看当日待办清单。", importance: 4 },
      ] });
    }),
  });
  assert.equal(secondChanged, true, "second op (add) still succeeds even when first op hits MEMORY_CONFLICT");
  const finalList = await memory.listEntries("primary");
  assert.equal(finalList.find((item) => item.id === items[0].id)?.l0, "并发修改后必须保留的偏好");
  assert.ok(finalList.some((item) => item.l0 === "每天早上九点查看待办"));
});

test("Team memory is shared across main tabs and isolated from members, other teams and disabled sessions", async t => {
  const { home, start } = await pluginHost(t);
  const { writeJson } = await import("../server/json-file.ts");
  const { discussion } = await import("../server/team-routing.ts");
  const { assistantRpc } = await import("../shared/bots.ts");
  const { TEAM } = await import("../shared/teams.ts");
  const root = join(home, "plugin-data", "personal-assistants");
  const bots = createStore(root);
  await bots.list();
  const member = await bots.create({ name: "Review" });
  const teams = ["red", "blue"].map(name => ({
    id: crypto.randomUUID(), name, members: ["primary", member.id], instructions: name, version: 1, workspace: name,
  }));
  const [red, blue] = teams;
  const sessions = [discussion(red.id, "main"), discussion(red.id, "other"), discussion(blue.id, "blue")];
  sessions[0].children.primary = "child";
  await writeJson(join(root, "teams.json"), { teams, sessions, drafts: [] });
  const { hooks, handlers } = start(contribute, { settings: { autoExtractMemories: true } });
  const rpc = (id, change = { action: "list" }) =>
    handlers.get("assistants")(assistantRpc.input.parse({ op: "memory", id, change }), { paseo: {} });
  const owner = "team:" + red.id;
  const save = { action: "save", category: "rules", l0: "Red only", l2: "Red only", pinned: true };
  await rpc("primary", { ...save, l0: "Personal only" });
  const saved = await rpc(owner, save);
  assert.equal(saved.memories.length, 1);
  assert.equal((await rpc(owner)).memoryEnabled, true);
  assert.deepEqual((await rpc("team:" + blue.id)).memories, []);
  assert.deepEqual((await rpc("primary")).memories.map(m => m.l0), ["Personal only"]);
  const cwd = join(root, "bots", "teams", red.id);
  const open = async (id, team = red) => {
    const child = id === "child";
    const agent = { id, workspaceId: team.workspace, metadata: { [TEAM]: team.id }, background: child,
      cwd: child ? join(cwd, "main", "primary") : join(root, "bots", "teams", team.id) };
    const request = { ...agent, agentId: id, labels: {}, purpose: "interactive", tools: [] };
    const paseo = { agents: { ref: () => ({ id, refresh: async () => ({ agent }) }) } };
    await hooks.get("agent.open.before")({ request }, { paseo });
    return { agent, paseo, prompt: request.appendSystemPrompt.join("\n"),
      tools: operations(request).filter(name => name.startsWith("bot_mem_")).map(name => operation(request, name)) };
  };
  const main = await open("main");
  assert.match(main.prompt, /Red only/);
  assert.doesNotMatch(main.prompt, /Personal only/);
  assert.equal(main.tools.length, 6);
  const child = await open("child");
  assert.equal(child.tools.length, 0);
  assert.doesNotMatch(child.prompt, /Red only|Personal only/);
  const upsert = main.tools.find(tool => tool.name === "bot_mem_upsert");
  const change = { mode: "add", category: "rules", l0: "All red tabs", l2: "Always use checklists", pinned: true };
  assert.ok((await upsert.execute(change, child)).isError);
  assert.equal((await upsert.execute(change, main)).structuredContent.status, "applied");
  assert.match((await open("other")).prompt, /All red tabs/);
  assert.doesNotMatch((await open("blue", blue)).prompt, /All red tabs|Red only/);
  await rpc(owner, { action: "set-enabled", enabled: false });
  const disabled = await open("other");
  assert.equal(disabled.tools.length, 0);
  assert.doesNotMatch(disabled.prompt, /Red only/);
  assert.ok((await upsert.execute(change, main)).isError);
  assert.equal((await rpc(owner)).memories.length, 2);
  await rpc(owner, { action: "set-enabled", enabled: true });
  assert.match((await open("other")).prompt, /Red only/);
  const { promise, resolve } = Promise.withResolvers();
  const turn = { agent: main.agent, turnId: "user-turn", outcome: { kind: "completed" } };
  const context = { paseo: {
    ...main.paseo,
    agents: { ref: () => ({ refresh: async () => null, timeline: { refetch: async () => {
      resolve();
      return { entries: [] };
    } } }) },
    workspaces: { ref: () => ({ id: "red", refresh: async () => ({
      background: true, workspaceDirectory: cwd, projectRootPath: join(root, "bots"),
    }) }) },
  } };
  await hooks.get("agent.turn.after")(turn, context);
  const timeout = AbortSignal.timeout(3000);
  await Promise.race([promise, new Promise((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)))]);
  assert.equal((await rpc("primary")).memories.length, 1);
  assert.ok((await rpc("team:" + crypto.randomUUID(), save)).error);
  assert.throws(() => assistantRpc.input.parse({ op: "memory", id: "team:../primary", change: save }));
});
