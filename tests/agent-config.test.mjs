import assert from "node:assert/strict";
import { test } from "node:test";
import { listAgentOptions, preferredAgentConfig, resolveAgentSelection, resolveBotConfig, selectAgentConfig } from "../server/agent-config.ts";
import { eventAgent } from "../shared/agent-selection.ts";
import { assistantRpc, botAgentConfig, scheduleAgentDefaults, taskAction } from "../shared/bots.ts";

function providerCatalog(byProvider, requests) {
  return {
    listAvailable: async () => ({
      providers: Object.entries(byProvider).map(([provider, models]) => ({ provider, available: models !== null })),
    }),
    listModels: async (provider, { cwd }) => {
      requests?.push([provider, cwd]);
      return { models: byProvider[provider] };
    },
  };
}

test("checks each available model catalog once when the preferred provider is absent or has no usable models", async () => {
  for (const preference of [undefined, { provider: "empty" }]) {
    const calls = [];
    const providers = providerCatalog({
      offline: null,
      empty: [{ id: "hidden", isSelectable: false }],
      custom: [{ id: "fallback" }, { id: "vendor/default", isDefault: true }],
    }, calls);
    assert.deepEqual(await selectAgentConfig(providers, "/workspace", preference), { provider: "custom/vendor/default" });
    assert.deepEqual(calls, [["empty", "/workspace"], ["custom", "/workspace"]]);
  }
});

test("preserves preferred provider/model/thinking/mode and degrades gracefully when partially unavailable", async () => {
  const providers = {
    ...providerCatalog({
      codex: [{ id: "lite/gpt-6.2-sol", isDefault: true }],
      antigravity: [{ id: "default", isDefault: true }, { id: "gemini-4-hydrogen", thinkingOptions: [{ id: "high" }] }],
    }),
    listModes: async () => ({ modes: [{ id: "default" }, { id: "full-access" }] }),
  };

  const select = (overrides = {}) => selectAgentConfig(providers, "/workspace", {
    provider: "antigravity", model: "gemini-4-hydrogen", thinkingOptionId: "high", modeId: "full-access", ...overrides,
  });
  const provider = "antigravity/gemini-4-hydrogen";
  assert.deepEqual(await select(), { provider, thinkingOptionId: "high", modeId: "full-access" });
  assert.deepEqual(await select({ thinkingOptionId: "removed", modeId: "removed" }), { provider });
  assert.deepEqual(await select({ model: "removed" }), { provider: "antigravity/default", modeId: "full-access" });
  assert.deepEqual(await select({ provider: "missing", model: "some-model" }), { provider: "codex/lite/gpt-6.2-sol" });
});

test("extracts preferred provider/model/thinking/mode from a previous agent snapshot", () => {
  assert.equal(preferredAgentConfig(null), null);
  assert.deepEqual(preferredAgentConfig({
    provider: "antigravity", model: "old", thinkingOptionId: "medium",
    effectiveThinkingOptionId: "high", currentModeId: "full-access",
    runtimeInfo: { model: "gemini-4-hydrogen", thinkingOptionId: "low", modeId: "default" },
  }), { provider: "antigravity", model: "gemini-4-hydrogen", thinkingOptionId: "high", modeId: "full-access" });
});

test("saved Bot config validates explicit settings and schedule defaults exclude permissions and provider options", async () => {
  const providers = {
    ...providerCatalog({ codex: [
      { id: "default", isDefault: true }, { id: "chosen", aliases: ["short"], thinkingOptions: [{ id: "high" }] },
    ] }),
    listModes: async () => ({ modes: [{ id: "auto" }] }),
    listControls: async () => ({ controls: [{ type: "toggle", key: "fast" }] }),
  };
  const saved = { provider: "codex", model: "chosen", thinkingOptionId: "high", modeId: "auto", options: { fast: false } };
  const resolve = (overrides, host = providers) => resolveBotConfig(host, "/workspace", { ...saved, ...overrides });
  assert.deepEqual(await resolve({ model: "short" }), {
    provider: "codex/chosen", thinkingOptionId: "high", modeId: "auto", options: { fast: false },
  });
  assert.deepEqual(scheduleAgentDefaults(saved), { provider: "codex", model: "chosen", thinkingOptionId: "high" });
  await assert.rejects(resolve({ model: "removed" }), /BOT_MODEL_UNAVAILABLE/);
  await assert.rejects(resolve({ provider: "removed" }), /BOT_PROVIDER_UNAVAILABLE/);
  await assert.rejects(resolve({ thinkingOptionId: "removed" }), /BOT_THINKING_UNAVAILABLE/);
  await assert.rejects(resolve({ modeId: "removed" }), /BOT_MODE_UNAVAILABLE/);
  await assert.rejects(resolve({ options: { fast: "false" } }), /BOT_OPTIONS_UNAVAILABLE/);
  await assert.rejects(resolve({}, { ...providers, listControls: undefined }), /BOT_OPTIONS_UNAVAILABLE/);
});

test("saved modes distinguish an unavailable catalog from a confirmed missing mode", async () => {
  const saved = { provider: "custom", model: "chosen", modeId: "limited" };
  const providers = providerCatalog({ custom: [{ id: "chosen" }] });
  providers.listModes = async (provider, options) => {
    assert.equal(provider, "custom");
    assert.equal(options.cwd, "/workspace");
    return { modes: [{ id: "limited" }] };
  };
  const paseo = { providers, config: { get: async () => ({ config: { agentProfiles: [{ id: "work", ...saved }] } }) } };
  const launch = () => resolveAgentSelection(paseo, "/workspace", { profileId: "work" }, true, true);
  assert.deepEqual(await launch(), { provider: "custom/chosen", modeId: "limited" });
  for (const [listModes, message] of [
    [async () => ({ error: "catalog down" }), "BOT_AGENT_UNAVAILABLE"],
    [async () => ({}), "BOT_AGENT_UNAVAILABLE"],
    [async () => { throw new Error("transport down"); }, "BOT_AGENT_UNAVAILABLE"],
    [() => { throw new Error("adapter unavailable"); }, "BOT_AGENT_UNAVAILABLE"],
    [async () => ({ modes: [] }), "BOT_MODE_UNAVAILABLE"],
  ]) {
    providers.listModes = listModes;
    await assert.rejects(resolveBotConfig(providers, "/workspace", saved), { message });
    await assert.rejects(launch(), { message });
  }
  assert.deepEqual(await resolveBotConfig({ ...providers, listModes: undefined }, "/workspace", saved), {
    provider: "custom/chosen", modeId: "limited",
  });
  assert.deepEqual(await resolveBotConfig({
    ...providers, listModes: () => assert.fail("no saved mode to validate"),
  }, "/workspace", { provider: "custom", model: "chosen" }), { provider: "custom/chosen" });
});

test("draft controls use the host default or canonical model ID and keep private options hidden", async () => {
  const calls = [];
  const providers = {
    ...providerCatalog({ codex: [{ id: "first", aliases: ["legacy"] }, { id: "preferred", isDefault: true }] }),
    listModes: async () => assert.fail("model options must load independently of modes"),
    listControls: async ({ provider }) => {
      calls.push(provider);
      return { controls: [{ type: "toggle", key: "fast", label: "Fast", defaultValue: false }], options: { fast: true, privateSetting: "internal" } };
    },
  };
  const draft = model => listAgentOptions({ providers }, "/workspace", { provider: "codex", model });
  assert.deepEqual((await draft()).options, { fast: true });
  assert.deepEqual((await draft("legacy")).options, { fast: true });
  assert.deepEqual(calls, ["codex/preferred", "codex/first"]);
  delete providers.listControls;
  assert.deepEqual(await draft(), { models: [
    { id: "first", aliases: ["legacy"], source: "first" }, { id: "preferred", isDefault: true, source: "preferred" },
  ] });
});

test("a saved Profile reference resolves the latest host settings on each event launch", async () => {
  const saved = { profileId: "work" };
  let profiles = [{ id: "work", name: "Work", provider: "pi", model: "first", options: { fast: false } }];
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    providers: providerCatalog({ pi: [{ id: "first" }, { id: "second" }] }),
  };
  const launch = () => resolveAgentSelection(paseo, "/workspace", saved, true);
  assert.deepEqual(await launch(), { provider: "pi/first", options: { fast: false } });
  profiles = [{ id: "work", name: "Renamed", provider: "pi", model: "second", modeId: "custom" }];
  assert.deepEqual(await launch(), { provider: "pi/second", modeId: "custom" });
  profiles = [{ id: "work", name: "Renamed", provider: "pi" }];
  await assert.rejects(launch(), /BOT_MODEL_UNAVAILABLE/);
  profiles = [];
  await assert.rejects(launch(), /BOT_PROFILE_UNAVAILABLE/);
});

test("configuration inputs reject a reference mixed with manual settings", async () => {
  const manual = { provider: "codex", model: "existing", modeId: "full-access" };
  for (const schema of [botAgentConfig, eventAgent]) {
    assert.deepEqual(schema.parse(manual), manual);
    assert.equal(schema.safeParse({ ...manual, profileId: "work" }).success, false);
  }
  const task = { action: "save", cron: "0 9 * * 1", timezone: "UTC", prompt: "Report" };
  assert.equal(taskAction.safeParse({ ...task, agent: { ...manual, inherit: true } }).success, false);
});

test("the host Profile catalog carries the model fields used to prefill a schedule", async () => {
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: [{
      id: "review", name: "Review", provider: "codex", model: "example", thinkingOptionId: "high",
      modeId: "full-access", options: { fast: true },
    }] } }) },
    providers: providerCatalog({ offline: null, codex: [] }),
  };
  const { agentOptions } = assistantRpc.output.parse({ agentOptions: await listAgentOptions(paseo, "/workspace") });
  assert.deepEqual(agentOptions.providers, ["codex", "offline"]);
  assert.deepEqual(agentOptions.availableProviders, ["codex"]);
  assert.deepEqual(agentOptions.profiles, [{
    id: "review", name: "Review", provider: "codex", model: "example", thinkingOptionId: "high",
  }]);
});
