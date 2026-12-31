import { View } from "react-native";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRpc, useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { obsidianReviewRpc, type obsidianReviewCard } from "../shared/obsidian";
import { ConnectionNotice } from "./connect";
import { messages } from "./strings";
import { ActionBar, Button, FieldGroup, ReadField, ModalLoading, ModalText, Status, UiMetrics } from "./ui";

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

const actions = new Map([
  ["GMAIL_SEND_EMAIL", ["reviewSendMail", "mailConfirmSend"]],
  ["SLACK_SEND_MESSAGE", ["reviewSendMessage", "mailConfirmSend"]],
  ["GOOGLECALENDAR_CREATE_EVENT", ["reviewCreateEvent", "reviewConfirmCreate"]],
] as const);
const fields = new Map([
  ["recipient_email", "mailRecipient"], ["subject", "mailSubject"], ["body", "mailBody"],
  ["summary", "reviewEventTitle"], ["start_datetime", "reviewEventStart"], ["timezone", "reviewTimezone"],
  ["text", "reviewMessage"], ["channel", "reviewChannel"],
] as const);

function ObsidianReviewContent({ theme, host, item: { data: { id, change: first, more = [] } }, agentId }: Props) {
  const { t } = useTranslation(messages);
  const invoke = useRpc(obsidianReviewRpc);
  const client = useQueryClient();
  const key = ["obsidian-review", host.id, agentId, id];
  const query = useQuery({
    queryKey: key, queryFn: () => invoke({ action: "status", id, agentId }), retry: false,
    refetchInterval: (request) => request.state.data?.state === "pending" ? 4_000 : false,
  });
  const items = [first, ...more];
  const index = query.data?.index ?? 0;
  const change = items[index] ?? first;
  const update = useMutation({
    mutationFn: (action: "confirm" | "cancel") => invoke({ action, id, agentId, index }),
    onSuccess: (result) => {
      client.setQueryData(key, result);
      void client.invalidateQueries({ queryKey: key });
    },
  });
  const state = query.data?.state;
  const composio = change.operation === "composio";
  const describe = (item: typeof first) => {
    if (item.operation !== "composio") return { title: item.path };
    try {
      const call = JSON.parse(item.args).tools?.[0];
      if (item.tool === "COMPOSIO_MULTI_EXECUTE_TOOL" && typeof call?.tool_slug === "string" && call.arguments) {
        const labels = actions.get(call.tool_slug);
        return { title: labels ? t(labels[0]) : call.tool_slug, confirm: labels?.[1], args: call.arguments };
      }
    } catch {}
    return { title: item.tool };
  };
  const current = describe(change);
  const summary = query.data?.results;
  const complete = summary?.length === items.length;
  const multiple = items.length > 1;
  const title = complete ? t("reviewComplete") : current.args ? current.title : t(composio ? "composioReviewTitle" : "obsidianReviewTitle");
  return <ConnectionNotice theme={theme} icon={composio ? "composio" : "obsidian"} title={title}
    actions={multiple && !complete && <ModalText theme={theme} muted>{(index + 1) + " / " + items.length}</ModalText>}
    testID={composio ? "composio-write-review" : "obsidian-write-review"}>
    {complete ? <View style={{ gap: 12 }}>{items.map((item, i) => {
      const value = summary[i];
      const { title, args } = describe(item);
      const target = args?.recipient_email ?? args?.channel ?? args?.summary;
      const label = value === "cancelled" ? "reviewTaskSkipped" : value === "done" ? "reviewItemConfirmed"
        : (item.operation === "composio" ? composioResults : results)[value as keyof typeof results];
      return <View key={i} style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
        <View style={{ flexShrink: 1 }}><ModalText theme={theme} wrap>{title}{typeof target === "string" ? " · " + target : ""}</ModalText></View>
        <View style={{ maxWidth: "50%" }}><ModalText theme={theme} muted wrap>{t(label)}</ModalText></View>
      </View>;
    })}</View> : <View style={{ gap: 8 }}>
      {change.operation === "composio" ? <FieldGroup theme={theme}>
        <ReadField theme={theme} label={t("connectComposioAccount")}><ModalText theme={theme} wrap>{change.account}</ModalText></ReadField>
        {!current.args && <ModalText theme={theme} strong wrap>{change.tool}</ModalText>}
        {state === "pending" && (current.args ? Object.entries(current.args).map(([name, value]) => {
          const label = fields.get(name as Parameters<typeof fields.get>[0]);
          return <ReadField key={name} theme={theme} label={label ? t(label) : name}>
            <ModalText theme={theme} wrap>{typeof value === "string" ? value : JSON.stringify(value)}</ModalText>
          </ReadField>;
        }) : <ModalText theme={theme} wrap>{change.args}</ModalText>)}
      </FieldGroup> : <>
        {change.vault && <ModalText theme={theme} muted wrap>{t("obsidianTarget", { name: change.vault })}</ModalText>}
        <ModalText theme={theme} strong wrap>{change.path}</ModalText>
        <ModalText theme={theme} muted wrap>{t(operations[change.operation])}</ModalText>
        {state === "pending" && <View style={{ padding: 12, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
          <ModalText theme={theme} wrap>{change.markdown}</ModalText>
        </View>}
      </>}
      {query.isPending ? <ModalLoading theme={theme} label={t("loading")} />
        : query.isError || !state ? <Status theme={theme} text={t("connectUnavailable")} />
        : state !== "pending" && <ModalText theme={theme} wrap>{t((composio ? composioResults : results)[state])}</ModalText>}
      {update.isError && <Status theme={theme} text={t("connectUnavailable")} />}
      {state === "pending" && <ActionBar>
        <Button theme={theme} quiet label={t(multiple ? "reviewSkipItem" : "cancel")} disabled={update.isPending} onPress={() => update.mutate("cancel")} />
        <Button theme={theme} primary busy={update.isPending} label={t(current.confirm ?? "obsidianConfirm")} onPress={() => update.mutate("confirm")} />
      </ActionBar>}
    </View>}
  </ConnectionNotice>;
}
