import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPaseoApi } from "@getpaseo/client";
import { createLocalClient } from "../server/schedules.ts";

const home = process.env.PASEO_HOME;
assert.ok(home, "Set PASEO_HOME to the isolated test host");
const client = await createLocalClient(home);
const call = (method, input) => client.invokePluginRpc("personal-assistants", method, input);
const meeting = (agentId, input) => call("bot-minutes-meeting", { agentId, ...input });
const connect = (action) => call("connect-apps", { action, app: "minutes", ...(action === "begin" && { locale: "en" }) });
await client.connect();
try {
  const paseo = createPaseoApi(client);
  const bots = [];
  const existing = (await call("assistants", { op: "list" })).bots;
  const scenarios = process.env.PASEO_BOTS_MEETING_REPLAY ? [
    { name: "中文评审", environment: "online", mode: "listen" },
    { name: "Workshop", environment: "offline", mode: "called" },
  ] : [
    { name: "Da5id", environment: "online", mode: "listen" },
    { name: "Minutes QA observer", environment: "offline", mode: "called" },
  ];
  if (process.argv.includes("--new-defaults")) {
    scenarios.push({ name: "Minutes QA defaults", environment: "online", mode: "listen" });
  }
  for (const { name, environment, mode } of scenarios) {
    const bot = existing.find((entry) => entry.name === name) ?? (await call("assistants", { op: "create", profile: { name } })).bot;
    assert.ok(bot);
    const opened = await call("assistants", { op: "open", id: bot.id });
    assert.ok(opened.agent, opened.error);
    const agentId = opened.agent.id;
    const { meeting: draft } = await meeting(agentId, { replayDraft: true, environment, mode });
    assert.ok(draft?.simulated);
    if (process.env.PASEO_BOTS_MEETING_REPLAY) {
      assert.ok(draft.local);
      assert.deepEqual(draft.language, { recognition: "auto", output: "original" });
    }
    bots.push({ name, agentId, draftId: draft.id });
  }
  const [first, second] = bots;
  assert.deepEqual(await meeting(second.agentId, { id: first.draftId, read: { afterSeq: 0, limit: 10 } }), {});
  const { state } = await connect("status");
  assert.ok(state.kind === "connect" || state.kind === "connected");
  if (process.argv.includes("--check-language")) {
    assert.equal(state.kind, "connected");
    assert.deepEqual(state.minutesLanguage, { recognition: "zh", output: "simplified" });
    console.log("PASS saved zh recognition and simplified output survived plugin reload");
  }
  assert.equal((await paseo.agents.ref(first.agentId).refresh()).agent.archivedAt, null);
  await writeFile(join(home, "demo-bots.json"), JSON.stringify(bots));
  console.log("PASS replay-only draft publication and cross-chat RPC isolation on the isolated host");
} finally {
  await client.close();
}
