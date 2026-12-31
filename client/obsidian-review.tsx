import { View } from "react-native";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc, useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { obsidianReviewRpc, type obsidianReviewCard } from "../shared/obsidian";
import { ConnectionNotice } from "./connect";
import { messages } from "./strings";
import { ActionBar, Button, ModalLoading, ModalText, Status, UiMetrics } from "./ui";

type Props = PluginTimelineItemProps<z.output<typeof obsidianReviewCard>>;

const operations = {
  create: "obsidianCreate", append: "obsidianAppend", replace: "obsidianReplace",
} as const;
const results = {
  done: "obsidianWritten", cancelled: "obsidianCancelled", conflict: "obsidianConflict",
  connection_changed: "obsidianConnectionChanged", unknown: "obsidianUnknown", observed: "obsidianObserved", failed: "obsidianFailed",
} as const;

const composioResults = {
  done: "composioDone", cancelled: "obsidianCancelled", connection_changed: "composioChanged",
  unknown: "composioUnknown", failed: "composioUnknown", conflict: "composioUnknown", observed: "composioUnknown",
} as const;

export function ObsidianReview(props: Props) {
  return <UiMetrics compact={props.layout.compact || props.layout.platform !== "web"}><ObsidianReviewContent {...props} /></UiMetrics>;
}

function ObsidianReviewContent({ theme, host, item: { data: { id, change } }, agentId }: Props) {
  const { t } = useTranslation(messages);
  const invoke = useRpc(obsidianReviewRpc);
  const client = useQueryClient();
  const key = ["obsidian-review", host.id, agentId, id];
  const query = useQuery({
    queryKey: key, queryFn: () => invoke({ action: "status", id, agentId }), retry: false,
    refetchInterval: (request) => request.state.data?.state === "pending" ? 4_000 : false,
  });
  const update = useMutation({
    mutationFn: (action: "confirm" | "cancel") => invoke({ action, id, agentId }),
    onSuccess: (result) => {
      client.setQueryData(key, result);
      void client.invalidateQueries({ queryKey: key });
    },
  });
  const state = query.data?.state;
  const composio = change.operation === "composio";
  return <ConnectionNotice theme={theme} icon={composio ? "composio" : "obsidian"}
    title={t(composio ? "composioReviewTitle" : "obsidianReviewTitle")} testID={composio ? "composio-write-review" : "obsidian-write-review"}>
    <View style={{ gap: 8 }}>
      {change.operation === "composio" ? <>
        <ModalText theme={theme} muted wrap>{change.account}</ModalText>
        <ModalText theme={theme} strong wrap>{change.tool}</ModalText>
      </> : <>
        {change.vault && <ModalText theme={theme} muted wrap>{t("obsidianTarget", { name: change.vault })}</ModalText>}
        <ModalText theme={theme} strong wrap>{change.path}</ModalText>
        <ModalText theme={theme} muted wrap>{t(operations[change.operation])}</ModalText>
      </>}
      {state === "pending" && <View style={{ padding: 12, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <ModalText theme={theme} wrap>{change.operation === "composio" ? change.args : change.markdown}</ModalText>
      </View>}
      {query.isPending ? <ModalLoading theme={theme} label={t("loading")} />
        : query.isError || !state ? <Status theme={theme} text={t("connectUnavailable")} />
        : state !== "pending" && <ModalText theme={theme} wrap>{t((composio ? composioResults : results)[state])}</ModalText>}
      {update.isError && <Status theme={theme} text={t("connectUnavailable")} />}
      {state === "pending" && <ActionBar>
        <Button theme={theme} quiet label={t("cancel")} disabled={update.isPending} onPress={() => update.mutate("cancel")} />
        <Button theme={theme} primary busy={update.isPending} label={t("obsidianConfirm")} onPress={() => update.mutate("confirm")} />
      </ActionBar>}
    </View>
  </ConnectionNotice>;
}
