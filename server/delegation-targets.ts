import type { PaseoApi } from "@getpaseo/client";

type Directory = Awaited<ReturnType<PaseoApi["hosts"]["list"]>>;
type Target = { id: string; name: string; delegationNote?: string; archivedAt?: string | null };

export async function delegationTargets(directory: Directory, local: Target[], list: (id: string) => Promise<Target[]>) {
  const tag = (bots: Target[], hostId: string, label?: string | null) => bots.filter(bot => !bot.archivedAt)
    .map(({ id, name, delegationNote }) => ({ id, name, delegationNote: delegationNote ?? "", hostId, hostLabel: label ?? hostId }));
  const { self, hosts } = directory;
  const peers = await Promise.all(hosts.map(async host => {
    const id = host.serverId;
    if (!id || id === self.serverId || !host.enabled || host.status !== "online") return [];
    try {
      return tag(await list(id), id, host.label);
    } catch (error) {
      console.warn("Could not list delegation targets on host", id, error);
      return [];
    }
  }));
  return [...tag(local, self.serverId, self.label), ...peers.flat()];
}

export function selectTarget(bots: Awaited<ReturnType<typeof delegationTargets>>, value: string, hostId?: string) {
  const name = (/^@.+\.bot$/u.test(value) ? value.slice(1, -4) : value).normalize("NFC");
  const matches = bots.filter(bot => (!hostId || bot.hostId === hostId) && bot.name.normalize("NFC") === name);
  if (matches.length > 1) throw new Error("BOT_DELEGATION_AMBIGUOUS_TARGET");
  if (!matches.length) throw new Error("BOT_DELEGATION_TARGET_NOT_FOUND");
  return matches[0];
}
