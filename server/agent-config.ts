import type { PaseoAgent, PaseoAgentConfig, PaseoApi, PaseoProviderActions } from "@getpaseo/client";
import type { BotAgentConfig, ManualBotAgent, TaskAgent } from "../shared/bots";

export type PreferredAgentConfig = {
  provider: string;
  model?: string | null;
  thinkingOptionId?: string | null;
  modeId?: string | null;
};

type ProviderCatalog = Pick<PaseoProviderActions, "listAvailable" | "listModels"> &
  Partial<Pick<PaseoProviderActions, "listModes" | "listControls">>;

export function preferredAgentConfig(
  agent?: Pick<PaseoAgent, "provider" | "model" | "thinkingOptionId" | "effectiveThinkingOptionId" | "currentModeId" | "runtimeInfo"> | null,
): PreferredAgentConfig | null {
  if (!agent?.provider) return null;
  return {
    provider: agent.provider,
    model: agent.runtimeInfo?.model ?? agent.model ?? null,
    thinkingOptionId: agent.effectiveThinkingOptionId ?? agent.runtimeInfo?.thinkingOptionId ?? agent.thinkingOptionId ?? null,
    modeId: agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null,
  };
}

async function modelCatalog(providers: ProviderCatalog, provider: string, cwd: string, requested?: string | null) {
  const { models, error } = await providers.listModels(provider, { cwd });
  const selectable = models?.filter((model) => model.isSelectable !== false) ?? [];
  const match = requested ? selectable.find((item) => item.id === requested || item.aliases?.includes(requested)) : undefined;
  const preferred = match ?? selectable.find((item) => item.isDefault) ?? selectable[0];
  return { selectable, model: requested ? match : preferred, preferred, error };
}

export async function listAgentModes(providers: ProviderCatalog, provider: string, cwd: string,
  unavailable: "BOT_AGENT_UNAVAILABLE" | "TASK_AGENT_UNAVAILABLE" = "BOT_AGENT_UNAVAILABLE") {
  let result;
  try {
    result = await providers.listModes?.(provider, { cwd });
  } catch {
    throw new Error(unavailable);
  }
  if (result?.error || !Array.isArray(result?.modes)) throw new Error(unavailable);
  return result.modes;
}

async function agentControls(providers: ProviderCatalog, provider: string, cwd: string,
  { modeId, thinkingOptionId, options }: ManualBotAgent) {
  try {
    const result = await providers.listControls?.({ provider, cwd, modeId, thinkingOptionId, providerOptions: options });
    if (!result?.error) return result;
  } catch {
    // Drafts can still list models. Explicit options must be validated before launch.
  }
}

export async function selectAgentConfig(
  providers: ProviderCatalog,
  cwd: string,
  preferred?: PreferredAgentConfig | null,
): Promise<PaseoAgentConfig> {
  const catalog = await providers.listAvailable();
  if (catalog.error) throw new Error("BOT_AGENT_UNAVAILABLE");
  const available = new Set(catalog.providers.filter((item) => item.available).map((item) => item.provider));
  if (preferred?.provider && available.has(preferred.provider)) {
    const { provider } = preferred;
    const { preferred: model, error } = await modelCatalog(providers, provider, cwd, preferred.model?.trim());
    if (!error && model) {
      const config: PaseoAgentConfig = { provider: `${provider}/${model.id}` };
      const thinking = preferred.thinkingOptionId?.trim();
      if (thinking && model.thinkingOptions?.some((item) => item.id === thinking)) config.thinkingOptionId = thinking;
      const mode = preferred.modeId?.trim();
      if (mode && providers.listModes) {
        const { modes, error } = await providers.listModes(provider, { cwd });
        if (!error && modes?.some((item) => item.id === mode)) config.modeId = mode;
      }
      return config;
    }
    // Retry a failed lookup in host order, but skip a confirmed empty catalog.
    if (!error) available.delete(provider);
  }
  for (const provider of available) {
    const { model, error } = await modelCatalog(providers, provider, cwd);
    if (!error && model) return { provider: `${provider}/${model.id}` };
  }
  throw new Error("BOT_AGENT_UNAVAILABLE");
}

async function validateModel(
  providers: ProviderCatalog, cwd: string, candidate: TaskAgent, catalogError = "BOT_MODEL_UNAVAILABLE",
) {
  const { model, error } = await modelCatalog(providers, candidate.provider, cwd, candidate.model);
  if (error) throw new Error(catalogError);
  if (!model) throw new Error("BOT_MODEL_UNAVAILABLE");
  if (candidate.thinkingOptionId && !model.thinkingOptions?.some((item) => item.id === candidate.thinkingOptionId)) {
    throw new Error("BOT_THINKING_UNAVAILABLE");
  }
  return model;
}

export async function validateTaskAgent(providers: ProviderCatalog, candidate: TaskAgent, cwd: string) {
  const catalog = await providers.listAvailable();
  if (catalog.error || !catalog.providers.some(({ provider, available }) => provider === candidate.provider && available)) {
    throw new Error("TASK_AGENT_UNAVAILABLE");
  }
  if (!candidate.model && !candidate.thinkingOptionId) return;
  await validateModel(providers, cwd, candidate).catch(() => { throw new Error("TASK_AGENT_UNAVAILABLE"); });
}

export async function resolveBotConfig(providers: ProviderCatalog, cwd: string, saved: ManualBotAgent, retryCatalogErrors = false) {
  const catalog = await providers.listAvailable();
  if (catalog.error) throw new Error("BOT_AGENT_UNAVAILABLE");
  if (!catalog.providers.some((item) => item.available && item.provider === saved.provider)) {
    throw new Error("BOT_PROVIDER_UNAVAILABLE");
  }
  const model = await validateModel(providers, cwd, saved, retryCatalogErrors ? "BOT_AGENT_UNAVAILABLE" : undefined);
  const { modeId, thinkingOptionId, options } = saved;
  const config: PaseoAgentConfig = { provider: `${saved.provider}/${model.id}` };
  if (modeId) {
    if (providers.listModes) {
      const modes = await listAgentModes(providers, saved.provider, cwd);
      if (!modes.some((item) => item.id === modeId)) throw new Error("BOT_MODE_UNAVAILABLE");
    }
    config.modeId = modeId;
  }
  if (thinkingOptionId) config.thinkingOptionId = thinkingOptionId;
  if (options && Object.keys(options).length) {
    const result = await agentControls(providers, config.provider, cwd, saved);
    if (!result || Object.entries(options).some(([key, value]) => !result.controls?.some((control) =>
      control.key === key && (control.type === "toggle" ? typeof value === "boolean" :
        control.choices.some((choice) => choice.value === value))))) {
      throw new Error("BOT_OPTIONS_UNAVAILABLE");
    }
    config.options = options;
  }
  return config;
}

export async function resolveAgentSelection(paseo: Pick<PaseoApi, "config" | "providers">, cwd: string,
  saved: BotAgentConfig, event = false, retryCatalogErrors = false): Promise<PaseoAgentConfig> {
  if (!("profileId" in saved)) return resolveBotConfig(paseo.providers, cwd, saved, retryCatalogErrors);
  const { config } = await paseo.config.get().catch(() => { throw new Error("BOT_AGENT_UNAVAILABLE"); });
  const profile = config.agentProfiles?.find(({ id }) => id === saved.profileId);
  if (!profile) throw new Error("BOT_PROFILE_UNAVAILABLE");
  if (event && !profile.model) throw new Error("BOT_MODEL_UNAVAILABLE");
  const { provider, model, thinkingOptionId, modeId, featureValues, options } = profile;
  const resolved = await resolveBotConfig(paseo.providers, cwd,
    { provider, model, thinkingOptionId, modeId }, retryCatalogErrors);
  const settings = { ...featureValues, ...options };
  if (Object.keys(settings).length) resolved.options = settings;
  return resolved;
}

export async function listAgentOptions(paseo: Pick<PaseoApi, "config" | "providers">, cwd: string, draft?: ManualBotAgent) {
  const { providers } = paseo;
  if (!draft) {
    const [result, settings] = await Promise.all([
      providers.listAvailable(), paseo.config.get().catch(() => undefined),
    ]);
    if (result.error) throw new Error("BOT_AGENT_UNAVAILABLE");
    const availableProviders: string[] = [], unavailable: string[] = [];
    for (const { provider, available } of result.providers) (available ? availableProviders : unavailable).push(provider);
    return { providers: [...availableProviders, ...unavailable], availableProviders,
      profiles: (settings?.config.agentProfiles ?? []).map(({ id, name, provider, model, thinkingOptionId }) => ({ id, name, provider, model, thinkingOptionId })),
      profilesUnavailable: !settings };
  }
  const { provider } = draft;
  const { selectable, model, error } = await modelCatalog(providers, provider, cwd, draft.model);
  if (error) throw new Error("BOT_AGENT_UNAVAILABLE");
  const models = selectable.map((item) => {
    const source = item.metadata?.sourceLabel ?? item.metadata?.source ?? item.metadata?.provider;
    return { ...item, source: typeof source === "string" && source ? source : item.id };
  });
  const selected = model?.id ?? draft.model;
  if (!selected) return { models, controls: [] };
  const result = await agentControls(providers, `${provider}/${selected}`, cwd, draft);
  if (!result) return { models };
  const controls = result.controls ?? [];
  const options = Object.fromEntries(controls.flatMap(({ key }) => {
    const value = result.options?.[key];
    return typeof value === "boolean" || typeof value === "string" ? [[key, value]] : [];
  }));
  return { models, controls, options };
}
