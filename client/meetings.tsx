import { useSyncExternalStore, useLayoutEffect, useRef, useState, type ComponentType, type ReactElement, useEffect } from "react";
import { ActivityIndicator, Animated, Easing, Platform, Pressable, useWindowDimensions, View, type ScrollView as NativeScrollView, type ViewStyle } from "react-native";
import { QueryClientProvider, type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSubscription, useTranslation, type PluginClientContext, type PluginHostProps, type PluginPopoverProps, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import * as HostUI from "@getpaseo/plugin/client/ui";
import { luminance } from "./colors";
import { clock, meetingDocument, recapContent } from "./meeting-document";
import { meetingEnvironment, meetingMode, meetingRpc, meetingConsole, pendingMeetingRecap, transcriptChanges, type MeetingAction, type MeetingRecap, type MeetingSnapshot } from "../shared/meetings";
import { Text } from "./rnr/text";
import { Select, SelectField } from "./rnr/select";
import { MinutesLanguageFields } from "./minutes-language";
import { MinutesConnectRow } from "./connect";
import { meetingOutputCopy, messages } from "./strings";
import { ActionBar, Button, Disclosure, Field, FormCard, ModalLoading, ModalText, Muted, Status, UiMetrics,
  row, wrapRow, useReducedMotion, useUiMetrics, type Theme } from "./ui";

const { Icon, Modal, ScrollView } = HostUI;
const HtmlFrame = (HostUI as typeof HostUI & { HtmlFrame?: ComponentType<{
  html: string; autoHeight: { max: number }; csp: { resourceDomains: string[]; connectDomains: string[] }; onError(): void;
}> }).HtmlFrame;

const environments = { online: "minutesOnline", offline: "minutesOffline" } as const;
const modes = { listen: "minutesListen", called: "minutesCalled" } as const;
const issues = {
  busy: "minutesBusy", disconnected: "minutesDisconnected", unsupported: "minutesUnsupported", model: "minutesModel",
  source: "minutesSource", binding: "minutesBinding", stale: "minutesStale",
  interrupted: "minutesInterrupted", stop: "minutesStopFailed",
} as const;
function primaryTheme(theme: Theme): Theme {
  return { ...theme, colors: { ...theme.colors, accent: theme.colors.foreground, accentForeground: theme.colors.surface0 } };
}

const footer = { ...wrapRow, justifyContent: "flex-end", marginTop: 2 } satisfies ViewStyle;

function gapText(t: (key: "meetingMic" | "meetingSystem") => string, copy: ReturnType<typeof meetingOutputCopy>, gaps: MeetingSnapshot["gaps"]) {
  return copy.gap + " " + (gaps ?? [null]).map(range =>
    range ? (range.source ? t(range.source === "mic" ? "meetingMic" : "meetingSystem") + " " : "") + clock(range.from) + "–" + clock(range.to) + (range.source ? " (" + (range.to - range.from) + " ms)" : "") : copy.unknown).join(" · ");
}

function GapNotice({ theme, copy, gaps }: {
  theme: Theme; copy: ReturnType<typeof meetingOutputCopy>; gaps: MeetingSnapshot["gaps"];
}) {
  const { t } = useTranslation(messages);
  const detail = <Muted theme={theme}>{gapText(t, copy, gaps)}</Muted>;
  if (!gaps || gaps.length <= 1) return detail;
  return <Disclosure theme={theme} title={t("meetingGapDetails")} icon="CircleAlert">{detail}</Disclosure>;
}

function MeetingProgress({ theme, label }: { theme: Theme; label: string }) {
  return <View style={{ ...row, gap: 6 }}>
    <ActivityIndicator size={14} color={theme.colors.foregroundMuted} accessibilityLabel={label} />
    <View style={{ flexShrink: 1 }}><Muted theme={theme}>{label}</Muted></View>
  </View>;
}

function shortClock(ms: number) {
  return clock(ms).replace(/^00:/, "");
}

function Timecode({ theme, ms, hours, muted }: { theme: Theme; ms: number; hours?: boolean; muted?: boolean }) {
  const { monoFontFamily, fontSize } = useUiMetrics();
  return <Text style={{ fontFamily: monoFontFamily, fontSize: muted ? fontSize - 2 : fontSize, lineHeight: Math.ceil(fontSize * 1.5),
    fontVariant: ["tabular-nums"], color: muted ? theme.colors.foregroundMuted : theme.colors.foreground }}>
    {hours ? clock(ms) : shortClock(ms)}
  </Text>;
}

function TextAction({ theme, label, onPress, danger, disabled }: {
  theme: Theme; label: string; onPress(): void; danger?: boolean; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}
    hitSlop={8} style={({ pressed }) => ({ minHeight: 30, justifyContent: "center", opacity: pressed || disabled ? 0.55 : 1 })}>
    <ModalText theme={theme} color={danger ? theme.colors.statusDanger : theme.colors.foregroundMuted}>{label}</ModalText>
  </Pressable>;
}

function TranscriptLine({ theme, line, draft, hours }: {
  theme: Theme; line: { text: string; elapsedMs: number; source?: "mic" | "system" | null }; draft?: boolean; hours: boolean;
}) {
  const { t } = useTranslation(messages);
  const { fontSize } = useUiMetrics();
  const mic = line.source === "mic";
  return <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
    <Timecode theme={theme} ms={line.elapsedMs} hours={hours} muted />
    {line.source && <View accessible accessibilityRole="image" accessibilityLabel={t(mic ? "meetingMic" : "meetingSystem")}
      style={{ height: Math.ceil(fontSize * 1.5), justifyContent: "center" }}>
      <Icon name={mic ? "Mic" : "Volume2"} size={fontSize} color={theme.colors.foregroundMuted} />
    </View>}
    <View style={{ flex: 1, minWidth: 0 }}>
      <ModalText theme={theme} wrap muted={draft}>{line.text}</ModalText>
    </View>
  </View>;
}

export function Transcript({ theme, agentId, id, meeting, close, inline }: {
  inline?: boolean;
  theme: Theme; agentId: string; id: string; meeting?: MeetingSnapshot | null; close(): void;
}) {
  const { t } = useTranslation(messages);
  const invoke = useRpc(meetingRpc);
  const cache = useQueryClient();
  const scroll = useRef<NativeScrollView>(null);
  const follow = useRef(true);
  const [history, setHistory] = useState(false);
  const [cursor, setCursor] = useState<{ beforeSeq?: number; afterSeq: number }>();
  const key = ["minutes-transcript", agentId, id, meeting?.state === "done", cursor];
  const changes = useSubscription(transcriptChanges, { id, agentId }, () => {
    if (!cursor && !history) void cache.invalidateQueries({ queryKey: key });
  });
  const query = useQuery({
    queryKey: key, gcTime: 0,
    refetchInterval: !cursor && !history && changes.status !== "live" ? 1500 : false, refetchOnWindowFocus: false,
    queryFn: () => invoke({ id, agentId, read: {
      ...(cursor ?? { afterSeq: 0, beforeSeq: Number.MAX_SAFE_INTEGER }), limit: 100,
    } }),
  });
  const page = meeting?.connected && !query.isError && (meeting.state !== "done" || meeting.transcriptAvailable)
    ? query.data?.transcript : undefined;
  const state = meeting?.state;
  const hours = (meeting?.elapsedMs ?? 0) >= 3600000;
  const partial = state === "active" && !cursor ? page?.partial : undefined;
  const notice = !meeting ? "minutesExpired" : !meeting.connected ? "minutesDisconnected"
    : state === "done" && !meeting.transcriptAvailable ? "minutesExpired"
    : state === "paused" ? "minutesStopped"
    : state === "stopping" ? "minutesStopping" : state === "stopFailed" ? "minutesStopFailed"
    : state === "interrupted" ? "minutesInterrupted"
    : query.isError ? "connectUnavailable" : query.isPending ? undefined
    : !query.data?.meeting ? "minutesExpired" : !query.data.meeting.connected ? "minutesDisconnected"
    : !page ? "connectUnavailable" : state !== "done" && meeting.listener === "interrupted" ? "minutesListenerLost"
    : !page.lines.length && !partial ? "minutesWaiting" : undefined;
  const navigate = (next?: typeof cursor) => {
    follow.current = !next || !!next.beforeSeq;
    setHistory(false);
    setCursor(next);
  };
  const followLatest = () => { if (follow.current) scroll.current?.scrollToEnd({ animated: false }); };
  const title = t(state === "done" ? "minutesTranscript" : "minutesLiveTitle");
  const PageAction = inline ? TextAction : Button;
  const pagination = page && (page.hasEarlier || cursor) && <View style={inline ? { ...row, gap: 16 } : wrapRow}>
    {page.hasEarlier && <PageAction theme={theme} quiet label={t("minutesEarlier")}
      onPress={() => navigate({ afterSeq: 0, beforeSeq: page.lines[0].seq })} />}
    {cursor && page.hasMore && <PageAction theme={theme} quiet label={t("minutesLater")}
      onPress={() => navigate({ afterSeq: page.nextSeq })} />}
    {cursor && <PageAction theme={theme} quiet label={t("minutesLatest")} onPress={() => navigate()} />}
  </View>;
  const content = <>
      {notice === "minutesStopping" ? <MeetingProgress theme={theme} label={t(notice)} />
        : notice && <Muted theme={theme}>{t(notice)}</Muted>}
      {!!meeting?.citations?.length && meeting.transcriptAvailable &&
        <SelectField theme={theme} label={t("meetingCitations")} placeholder={t("minutesLatest")}
          value={cursor && !cursor.beforeSeq ? String(cursor.afterSeq + 1) : ""}
          choices={meeting.citations.map(({ seq, elapsedMs, label }) => ({ value: String(seq), label: clock(elapsedMs) + " · " + label }))}
          onChange={seq => navigate({ afterSeq: Number(seq) - 1 })} />}
      {!inline && pagination}
      <ScrollView key={JSON.stringify(cursor)} ref={scroll} testID="minutes-transcript" style={inline ? { flexGrow: 0, flexShrink: 1 } : { flex: 1 }} contentContainerStyle={{ gap: 10 }}
        scrollEventThrottle={16} onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
          follow.current = contentSize.height - layoutMeasurement.height - contentOffset.y <= 1;
          if (follow.current && history && !cursor) void query.refetch();
          setHistory(!follow.current);
        }}
        onLayout={followLatest} onContentSizeChange={followLatest}>
        {page?.lines.map(line => <TranscriptLine hours={hours} key={line.seq} theme={theme} line={line} />)}
        {partial && <TranscriptLine hours={hours} theme={theme} line={partial} draft />}
      </ScrollView>
  </>;
  if (inline) return <View style={{ flexShrink: 1, minHeight: 0, padding: 16, gap: 12 }}>
    <View style={{ ...row, gap: 16 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <ModalText theme={theme} strong numberOfLines={1}>{cursor ? t("minutesHistoryTitle") : title}</ModalText>
      </View>
      {pagination}
      <TextAction theme={theme} label={t("meetingBack")} onPress={close} />
    </View>
    {content}
  </View>;
  return <Modal open title={title} onOpenChange={open => { if (!open) close(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 16 }}>{content}</Modal.Content>
  </Modal>;
}

// A frame isolates wheel events from the chat. Shadow DOM isolates only the styles.
function WebRecap({ html }: { html: string }) {
  const element = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = element.current!;
    const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    root.innerHTML = html;
    // Keep the compact chat's gesture handler from capturing taps on the timeline.
    root.querySelector(".markers")?.addEventListener("pointerdown", event => event.stopPropagation());
  }, [html]);
  return <div data-meeting-document="" ref={element} />;
}

function RecapContent({ theme, data, listener, reconnect, embedded }: {
  theme: Theme; data: MeetingRecap; listener?: MeetingSnapshot["listener"]; reconnect?: () => void; embedded?: boolean;
}) {
  const { t, locale } = useTranslation(messages);
  const { fontSize } = useUiMetrics();
  const [failed, setFailed] = useState(false);
  const { notes } = data;
  const copy = meetingOutputCopy(data.output, locale, notes?.title);
  const inline = Platform.OS === "web" && typeof HTMLElement !== "undefined" &&
    typeof HTMLElement.prototype.attachShadow === "function" && globalThis.CSS?.supports("container-type", "inline-size");
  const offsets = data.times;
  const replay = data.replay && offsets && notes?.topics[0]?.items.length === offsets.length && notes.topics[0];
  const html = notes && !replay && (inline || HtmlFrame) && !failed
    ? meetingDocument(notes, data, fontSize, theme.colors, copy, luminance(theme.colors.surface0) < 0.5, inline)
    : undefined;
  const text = notes && !replay && !html ? recapContent(notes, data) : undefined;
  return <FormCard embedded={embedded} theme={theme} icon="CircleCheck" title={notes?.title ?? copy.excerpts} testID="minutes-recap"
    headingAction={<Muted theme={theme}>{copy.done} · {clock(data.elapsedMs)}</Muted>}>
    {data.availableFrom && <Muted theme={theme}>{t("minutesStorage", { seq: data.availableFrom })}</Muted>}
    {data.pauses.map(({ from, to }) => <Muted key={from} theme={theme}>{copy.paused} {clock(from)}–{clock(to)}</Muted>)}
    {data.gap && <GapNotice theme={theme} copy={copy} gaps={data.gaps} />}
    {data.fallback && <Muted theme={theme}>{t("minutesFallback")}</Muted>}
    {data.titleSyncFailed && <Status theme={theme} text={t("minutesTitleFailed")} />}
    {data.originalMissing && <Status theme={theme} text={t("minutesOriginalMissing")} />}
    {replay ? <View style={{ gap: 10 }}>
      {replay.items.map((item, i) => <TranscriptLine key={item.seq} theme={theme} hours={data.elapsedMs >= 3600000}
        line={{ text: item.text, elapsedMs: offsets[i], source: data.replaySources?.[i] }} />)}
    </View> : html && inline ? <WebRecap html={html} /> : html && HtmlFrame ?
      <HtmlFrame html={html}
        autoHeight={{ max: 100_000 }} csp={{ resourceDomains: [], connectDomains: [] }}
        onError={() => setFailed(true)} /> :
      notes && text ? <>
        {notes.overview && <View style={{ gap: 6 }}>
          <ModalText theme={theme} strong wrap>{notes.overview.headline}</ModalText>
          <ModalText theme={theme} wrap>{notes.overview.summary} {data.overviewMs !== undefined && clock(data.overviewMs)}</ModalText>
        </View>}
        {text.topics.map((topic, i) => <View key={i} style={{ gap: 6 }}>
          {topic.section && <ModalText theme={theme} strong wrap>{topic.section}</ModalText>}
          <ModalText theme={theme} strong wrap>{topic.heading}</ModalText>
          {[...topic.points, ...topic.asides].map((item, j) => <ModalText theme={theme} key={j} wrap>
            {item.kind === "verify" ? copy.verify + " · " : ""}{item.label} · {item.text} {item.ms !== undefined && clock(item.ms)}
          </ModalText>)}
        </View>)}
        {!!text.actions.length && <View style={{ gap: 6 }}>
          <ModalText theme={theme} strong wrap>{copy.actions}</ModalText>
          {text.actions.map((action, i) => <ModalText theme={theme} key={i} wrap>
            {action.label} · {action.text} {action.ms !== undefined && clock(action.ms)}
          </ModalText>)}
        </View>}
      </> :
      data.hasText === false ? <Muted theme={theme}>{copy.empty}</Muted> :
      listener === "interrupted" ? <View style={wrapRow}>
        <Status theme={theme} text={t(reconnect ? "minutesListenerLost" : "minutesExpired")} />
        {reconnect && <Button theme={theme} label={t("minutesResumeNotes")} onPress={reconnect} />}
      </View> :
      listener && <MeetingProgress theme={theme} label={t(listener === "finished" ? "minutesTailRead" : "minutesTail")} />}
  </FormCard>;
}

export function MeetingRecapCard({ theme, item, layout }: PluginTimelineItemProps<MeetingRecap>) {
  return <UiMetrics compact={layout.compact || layout.platform !== "web"}>
    <RecapContent theme={theme} data={item.data} />
  </UiMetrics>;
}

type MeetingProps = PluginHostProps & { agentId: string; id: string };
type ConsoleProps = PluginPopoverProps & { agentId: string };
type PillProps = PluginHostProps & { agentId: string; openPopover(content: ComponentType<ConsoleProps>): void };

function RecordingIcon({ size }: { size: number }) {
  return <Icon name="AudioLines" size={size} color="#e04b44" />;
}

const ComposerPill = (HostUI as typeof HostUI & { ComposerPill?: ComponentType<{
  icon: string | typeof RecordingIcon; title: string; label: string | ReactElement; onPress(): void;
}> }).ComposerPill;

export function registerMeetingConsole(client: PluginClientContext, cache: QueryClient) {
  const host = client as PluginClientContext & {
    addComposerPillItem?(item: { id: string; title: ReturnType<typeof messages.message>; Component: ComponentType<PillProps> }): () => void;
  };
  if (!ComposerPill || !host.addComposerPillItem) return;
  const mounted = new Set<MeetingProps>();
  const listeners = new Set<() => void>();
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  function mount(target: MeetingProps) {
    mounted.add(target);
    listeners.forEach(listener => listener());
    return () => {
      mounted.delete(target);
      listeners.forEach(listener => listener());
    };
  }
  function Card(props: PluginTimelineItemProps<{ id: string }>) {
    const visible = () => Array.from(mounted).some(target => target.host.id === props.host.id &&
      target.agentId === props.agentId && target.id === props.item.data.id);
    const mountedHere = useSyncExternalStore(subscribe, visible, visible);
    return <MeetingCard {...props} consoleState={mountedHere ? "visible" : "fallback"} />;
  }
  function Entry(props: PillProps) {
    return <Subscription {...props} key={JSON.stringify([props.host.id, props.agentId])} />;
  }
  function Subscription(props: PillProps) {
    const [delivery, setDelivery] = useState<{ id: string; live: boolean }>();
    const { status } = useSubscription(meetingConsole, { agentId: props.agentId }, event =>
      setDelivery(event.id ? { id: event.id, live: false } : undefined));
    if (!delivery) return null;
    if (status !== "live") {
      if (delivery.live || status !== "connecting") setDelivery(undefined);
      return null;
    }
    if (!delivery.live) setDelivery({ ...delivery, live: true });
    const { id } = delivery;
    return <QueryClientProvider client={cache}>
      <MeetingPill {...props} mount={mount} key={id} id={id} cache={cache} />
    </QueryClientProvider>;
  }
  const remove = host.addComposerPillItem({ id: "meeting-console", title: messages.message("meetingConsole"), Component: Entry });
  return { Card, remove };
}

function MeetingPill({ cache, openPopover, mount, ...props }: MeetingProps & PillProps & { cache: QueryClient; mount(target: MeetingProps): () => void }) {
  const { t } = useTranslation(messages);
  const { monoFontFamily } = useUiMetrics();
  const meeting = useMeeting(props).query.data;
  const visible = !!meeting && meeting.state !== "cancelled" && (meeting.state !== "done" || pendingMeetingRecap(meeting));
  useEffect(() => visible ? mount(props) : undefined, [visible, mount, props.host.id, props.agentId, props.id]);
  if (!ComposerPill || !visible) return null;
  const { state } = meeting;
  const title = meeting.title || t("meetingConsole");
  const label = state === "draft" ? t("meetingConfirm") : state === "checking" ? t("minutesChecking")
    : state === "done" ? t(meeting.listener === "interrupted" ? "minutesResumeNotes" : meeting.listener === "finished" ? "meetingWriting" : "meetingReading")
    : state === "stopping" ? t("minutesStopping") : state === "processing" ? t("minutesProcessing")
    : state === "stopFailed" ? t("minutesStopFailed") : state === "interrupted" ? t("minutesInterrupted")
    : shortClock(meeting.elapsedMs) + "  " + title;
  const content = state === "active" || state === "paused"
    ? <><Text testID="meeting-pill-time" style={{ fontFamily: Platform.OS === "web" ? `Menlo, ${monoFontFamily}` : monoFontFamily, fontVariant: ["tabular-nums"] }}>{shortClock(meeting.elapsedMs)}</Text>{"  "}{title}</>
    : label;
  const icon = state === "active" ? RecordingIcon : state === "paused" ? "Pause"
    : state === "done" ? meeting.listener === "interrupted" ? "CircleAlert" : "Clock" : "AudioLines";
  return <ComposerPill icon={icon} label={content}
    title={t("meetingConsole") + " · " + (state === "paused" ? t("minutesPaused") + " · " : state === "active" ? t("minutesRecording") + " · " : "") + label}
    onPress={() => openPopover(panel => <QueryClientProvider client={cache}>
      <MeetingPanel {...panel} id={props.id} />
    </QueryClientProvider>)} />;
}

function MeetingPanel(props: ConsoleProps & { id: string }) {
  const { height: viewport } = useWindowDimensions();
  const [height, setHeight] = useState<Animated.Value>();
  const reducedMotion = useReducedMotion();
  function resize(next: number) {
    if (!next) return;
    if (!height) return setHeight(new Animated.Value(next));
    if (reducedMotion()) return height.setValue(next);
    Animated.timing(height, { toValue: next, duration: 180, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start();
  }
  // The host's bottom sheet already animates changes to its content height.
  const { compact } = props.layout;
  return <Animated.View testID="meeting-console-panel" style={{ height: compact ? undefined : height,
    flexShrink: 1, minHeight: 0, overflow: "hidden", width: compact ? "100%" : 360 }}>
    <View onLayout={compact ? undefined : ({ nativeEvent }) => resize(nativeEvent.layout.height)}
      style={{ flexShrink: 0, maxHeight: Math.min(420, viewport * 0.6) }}>
      <MeetingView {...props} />
    </View>
  </Animated.View>;
}

export function MeetingCard(props: PluginTimelineItemProps<{ id: string }> & { consoleState?: "visible" | "fallback" }) {
  return <MeetingView {...props} id={props.item.data.id} />;
}

function useMeeting({ agentId, host, id }: MeetingProps) {
  const invoke = useRpc(meetingRpc);
  const key = ["minutes", agentId, id, host.id];
  const target = { id, agentId };
  const query = useQuery({
    queryKey: key, queryFn: async () => (await invoke(target)).meeting ?? null,
    refetchInterval: ({ state }) => {
      const value = state.data;
      if (!value || value.state === "cancelled") return false;
      if (value.published) return value.transcriptAvailable ? 15000 : false;
      if (value.state === "done" && !pendingMeetingRecap(value)) return false;
      return 1000;
    },
  });
  return { query, invoke, target, key };
}

function MeetingView(props: MeetingProps & { consoleState?: "visible" | "fallback"; close?: () => void }) {
  const { theme, agentId, host, layout, id, close } = props;
  const { t, locale } = useTranslation(messages);
  const cache = useQueryClient();
  const { query, invoke, target, key } = useMeeting(props);
  const [showTranscript, setShowTranscript] = useState(false);
  const [showingConnection, setShowingConnection] = useState(false);
  const control = useMutation({
    mutationFn: async (control: MeetingAction) => (await invoke({ ...target, control, locale: locale.toLowerCase().startsWith("zh") ? "zh" : "en" })).meeting ?? null,
    onSuccess: (meeting) => { cache.setQueryData(key, meeting); },
    onSettled: () => { void cache.invalidateQueries({ queryKey: key }); },
  });
  const stopping = !close && control.isPending && control.variables.version === query.data?.version &&
    ["pause", "end", "retryStop"].includes(control.variables.action);
  const meeting = stopping && query.data ? { ...query.data, state: "stopping" as const } : query.data;
  const finished = meeting?.state === "cancelled" || meeting === null || (meeting?.state === "done" && meeting.published);
  const toast = HostUI.useToast();
  useEffect(() => {
    if (close && meeting?.published) toast.show(t(meeting.local && meeting.simulated ? "meetingReplayPosted" : "meetingPosted"));
  }, [close, meeting?.published]);
  useEffect(() => { if (finished && close) close(); }, [finished, close]);
  if (finished && close) return null;
  if (props.consoleState && meeting?.state !== "done" && (props.consoleState === "visible" || finished)) return null;
  const viewer = showTranscript && <Transcript inline={!!close} key={meeting?.state === "done" ? "final" : "live"} theme={theme} agentId={agentId} id={id} meeting={meeting} close={() => setShowTranscript(false)} />;
  const retryReplay = meeting?.state === "done" && meeting.local && meeting.simulated && meeting.recap?.hasText && !meeting.published &&
    <Button theme={theme} label={t("retry")} busy={control.isPending} onPress={() => control.mutate({ action: "end", version: meeting.version })} />;
  if (meeting?.state === "done" && close) return <UiMetrics compact={layout.compact}>
    <ScrollView style={{ flexGrow: 0 }}>
      <View style={{ ...row, paddingHorizontal: 16, paddingTop: 12, justifyContent: "space-between" }}>
        <ModalText theme={theme} strong>{t("minutesStopped")}</ModalText>
        <TextAction theme={theme} label={t("reviewClose")} onPress={close} />
      </View>
      {meeting.recap && <RecapContent embedded theme={theme} data={meeting.recap} listener={meeting.listener}
        reconnect={meeting.canReconnect ? () => control.mutate({ action: "reconnect", version: meeting.version }) : undefined} />}
      {retryReplay}
    </ScrollView>
  </UiMetrics>;
  if (meeting?.state === "done") return !meeting.recap || (meeting.published && !meeting.transcriptAvailable) ? (viewer || null) :
    <UiMetrics compact={layout.compact || layout.platform !== "web"}>
      {!meeting.published && <RecapContent theme={theme} data={meeting.recap} listener={meeting.listener}
        reconnect={meeting.canReconnect ? () => control.mutate({ action: "reconnect", version: meeting.version }) : undefined} />}
      {retryReplay}
      {meeting.transcriptAvailable && <ActionBar>
        <Button theme={theme} quiet label={t("minutesTranscript")} onPress={() => setShowTranscript(true)} />
      </ActionBar>}
      {viewer}
    </UiMetrics>;
  const controls = meeting?.state === "draft" && (!meeting.connected || showingConnection)
      ? <MinutesConnectRow theme={theme} hostId={host.id} connected={meeting.connected} onConnecting={() => setShowingConnection(true)}
        onReturn={() => { setShowingConnection(false); void query.refetch(); }} />
      : meeting ? <MeetingControls close={close} agentId={agentId} theme={theme} onTranscript={() => setShowTranscript(true)} meeting={meeting} busy={control.isPending}
        failed={control.isError || query.isError} send={control.mutate} />
        : <FormCard embedded={!!close} theme={theme} title={t("minutesStart")} icon="AudioLines" testID="minutes-meeting">
          {query.isPending ? <ModalLoading theme={theme} label={t("loading")} /> : query.isError
            ? <><Status theme={theme} text={t("connectUnavailable")} /><View style={footer}>
              <Button theme={theme} label={t("retry")} onPress={() => void query.refetch()} />
            </View></> : <Muted theme={theme}>{t("minutesExpired")}</Muted>}
        </FormCard>;
  return <UiMetrics compact={layout.compact || layout.platform !== "web"}>
    {close ? <ScrollView style={{ flexGrow: 0, flexShrink: 1, display: viewer ? "none" : "flex" }}>{controls}</ScrollView> : controls}
    {viewer}
  </UiMetrics>;
}

type Control = MeetingAction extends infer Action ? Action extends MeetingAction ? Omit<Action, "version"> : never : never;

function LatestSpeech({ theme, agentId, meeting }: { theme: Theme; agentId: string; meeting: MeetingSnapshot }) {
  const invoke = useRpc(meetingRpc);
  const cache = useQueryClient();
  const id = meeting.id;
  const key = ["meeting-latest", agentId, id];
  const changes = useSubscription(transcriptChanges, { id, agentId }, () => {
    void cache.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
  });
  const { data, isError } = useQuery({
    queryKey: key, gcTime: 0,
    refetchInterval: meeting.state === "active" ? (changes.status === "live" ? 3000 : 600) : false,
    queryFn: async () => {
      const { transcript } = await invoke({ agentId, id,
        read: { afterSeq: 0, beforeSeq: Number.MAX_SAFE_INTEGER, limit: 1 } });
      return transcript?.partial ?? transcript?.lines.at(-1) ?? null;
    },
  });
  useEffect(() => {
    if (meeting.state === "paused") void cache.invalidateQueries({ queryKey: key });
  }, [meeting.state]);
  const { t } = useTranslation(messages);
  const { fontSize } = useUiMetrics();
  const text = isError ? "" : data?.text ?? "";
  const [shown, setShown] = useState(text);
  useEffect(() => {
    if (shown === text) return;
    if (!text.startsWith(shown) || text.length - shown.length > 24 || !shown ||
        (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches)) {
      setShown(text);
      return;
    }
    const rest = Array.from(text.slice(shown.length));
    const timer = setTimeout(() => setShown(shown + rest.slice(0, Math.ceil(rest.length / 3)).join("")), 30);
    return () => clearTimeout(timer);
  }, [text, shown]);
  return <View testID="meeting-preview" style={{ maxHeight: Math.ceil(fontSize * 1.5) * 2, overflow: "hidden", justifyContent: "flex-end" }}>
    <View style={{ flexShrink: 0 }}>
      <ModalText theme={theme} muted={!text} wrap>
        {text ? shown : t(isError ? "connectUnavailable" : "minutesWaiting")}
      </ModalText>
    </View>
  </View>;
}

function MeetingControls({ close, agentId, theme, meeting, busy, failed, send, onTranscript }: {
  agentId?: string; close?(): void;
  onTranscript(): void;
  theme: Theme; meeting: MeetingSnapshot; busy: boolean; failed: boolean; send(value: MeetingAction): void;
}) {
  const { t, locale } = useTranslation(messages);
  const [title, setTitle] = useState(meeting.title ?? "");
  const [date] = useState(() => new Date());
  const [environment, setEnvironment] = useState(meeting.environment);
  const defaultTitle = date.toLocaleDateString(locale, { month: "short", day: "numeric" }) + " " +
    date.toTimeString().slice(0, 5) + " " + t(environments[environment]);
  const [mode, setMode] = useState(meeting.mode);
  const { fontSize } = useUiMetrics();
  const [selecting, setSelecting] = useState(false);
  const [ending, setEnding] = useState(false);
  const [reselect, setReselect] = useState(false);
  const [inspect, setInspect] = useState(false);
  const { state, issue } = meeting;
  const beforeRecording = state === "draft" && Boolean(issue && issue !== "stale") && !reselect;
  const paused = state === "paused";
  const lost = state === "interrupted";
  const recording = state === "active";
  const blocked = paused && Boolean(issue);
  const audio = t(meeting.environment === "online" ? "minutesMixedAudio" : "minutesMicOnly");
  const status = t(paused ? "meetingPausedShort" : lost ? "minutesRecordingUnknown" : "minutesRecording");
  const copy = meetingOutputCopy(meeting.language.output, locale);
  const submit = (action: Control) => send({ ...action, version: meeting.version });
  const stop = () => submit({ action: "end" });
  const { statusDanger, surface0 } = theme.colors;
  const endTheme = { ...theme, colors: { ...theme.colors, border: statusDanger + "55",
    surface1: statusDanger + (luminance(surface0) < 0.5 ? "29" : "1f"), surface2: statusDanger + "40" } };
  const end = <Button theme={endTheme} danger label={t("minutesEnd")} minTouchHeight={44} disabled={busy} onPress={() => setEnding(true)}
    icon={<View style={{ width: 11, height: 11, borderRadius: 2, backgroundColor: statusDanger }} />} />;
  const choices = meetingMode.options.map(value => ({ value, label: t(modes[value]) }));
  const error = failed && <Status theme={theme} text={t("connectUnavailable")} />;
  const demo = meeting.simulated ? " · " + t("minutesDemo") : "";
  const device = t(meeting.simulated ? "minutesReplayInput" : "minutesUnverifiedDevice");

  if (state === "draft" && !beforeRecording) return (
    <FormCard embedded={!!close} theme={theme} icon="AudioLines" title={t("minutesStart")} testID="minutes-meeting"
      headingAction={<Muted theme={theme}>{meeting.simulated ? t("minutesReplayInput") : t("minutesDevice") + " · " + meeting.host}</Muted>}>
      <View style={{ gap: 8 }}>
        <Field theme={theme} label={t("minutesTitle")} placeholder={defaultTitle} value={title}
          maxLength={160} onChangeText={setTitle} />
        <View style={wrapRow}>
          <SelectField<typeof environment> inline theme={theme} label={t("minutesEnvironment")} disabled={busy} value={environment}
            choices={meetingEnvironment.options.map(value => ({ value, label: t(environments[value]) }))} onChange={setEnvironment} />
          <SelectField<typeof mode> inline theme={theme} label={t("minutesMode")} disabled={busy}
            value={mode} choices={choices} onChange={setMode} />
        </View>
        <Muted theme={theme}>{t(environment === "online" ? "minutesOnlineHint" : "minutesOfflineHint")}</Muted>
        {!meeting.local && meeting.model && <Muted theme={theme}>{t("minutesModelName")} · {meeting.model}</Muted>}
        {!meeting.local && <MinutesLanguageFields theme={theme} value={meeting.language} disabled={busy}
          onChange={(language) => submit({ action: "language", language })} />}
      </View>
      {issue === "stale" && <Status theme={theme} text={t(issues.stale)} />}
      {error}
      <View style={footer}>
        <Button theme={theme} quiet label={t("cancel")} disabled={busy} onPress={() => submit({ action: "cancel" })} />
        <Button theme={primaryTheme(theme)} primary label={t("minutesStart")} busy={busy}
          onPress={() => { setReselect(false); submit({ action: "start", title: title.trim() || undefined, defaultTitle, environment, mode, language: meeting.local ? undefined : meeting.language }); }} />
      </View>
    </FormCard>
  );

  const confirmation = <View style={{ gap: 12, padding: state === "checking" ? 16 : 0, paddingTop: 12, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
    <ModalText theme={theme} strong>{t("meetingConfirmEnd")}</ModalText>
    <Muted theme={theme}>{t(meeting.simulated && meeting.local ? "meetingReplayHint" : "meetingEndHint")}</Muted>
    {busy && <MeetingProgress theme={theme} label={t("minutesStopping")} />}
    {error}
    <ActionBar>
      <Button theme={theme} quiet label={t("cancel")} disabled={busy} onPress={() => setEnding(false)} />
      <Button theme={endTheme} danger label={t(meeting.local && meeting.simulated ? "meetingReplayEnd" : "meetingEndNow")} onPress={stop} busy={busy} />
    </ActionBar>
  </View>;

  if (ending && state === "checking") return confirmation;

  const online = meeting.environment === "online";
  const hint = issue === "permission"
    ? t(online ? "minutesPermissionHint" : "minutesMicrophoneHint", { host: meeting.host })
    : issue && t(online && beforeRecording && issue === "source" ? "minutesSourceHint" : issues[issue]);

  if (beforeRecording || state === "cancelled") {
    const permission = issue === "permission";
    const title = state === "cancelled" ? "minutesCancelled"
      : permission ? (online ? "minutesPermissionTitle" : "minutesMicrophoneDenied")
      : issue === "source" ? "minutesSourceTitle" : "minutesUnavailable";
    return <FormCard embedded={!!close} theme={theme} icon={state === "cancelled" ? "CircleCheck" : "CircleAlert"} title={t(title)} testID="minutes-meeting"
      headingAction={beforeRecording && <Muted theme={theme}>{t("minutesNotRecording")}</Muted>}>
      {state === "cancelled" ? <ModalText theme={theme} wrap>{t("minutesNoRecording")}</ModalText> : <>
        {hint && <ModalText theme={theme} wrap>{hint}</ModalText>}
        <Muted theme={theme}>{meeting.host} · {t(environments[meeting.environment])} · {t("minutesNamedMode", { mode: t(modes[meeting.mode]) })}{demo}</Muted>
      </>}
      {error}
      {state === "cancelled" ? <View style={footer}>
        <Button theme={primaryTheme(theme)} primary label={t("minutesChooseAgain")} onPress={() => submit({ action: "reset" })} />
      </View> : <View style={footer}>
        {online && (permission || issue === "source") && <Button theme={theme} quiet label={t("minutesUseOffline")}
          disabled={busy} onPress={() => { setEnvironment("offline"); setReselect(true); }} />}
        <Button theme={primaryTheme(theme)} primary label={t("minutesRecheck")} busy={busy} onPress={() => submit({ action: "recheck" })} />
      </View>}
    </FormCard>;
  }

  if (state === "processing") return <FormCard embedded={!!close} theme={theme} icon="Clock" title={meeting.title ?? t("minutesProcessing")}>
    <MeetingProgress theme={theme} label={t("minutesProcessing")} />
    <Button theme={theme} quiet label={t("minutesTranscript")} onPress={onTranscript} />
  </FormCard>;

  if (state === "stopping" || state === "stopFailed") return <FormCard embedded={!!close} theme={theme} testID="minutes-meeting"
    icon={state === "stopping" ? "Clock" : "CircleAlert"} title={t(state === "stopping" ? "minutesStopping" : "minutesStopFailed")}>
    {state === "stopping" ? <MeetingProgress theme={theme} label={t("minutesStopCheck")} />
      : <ModalText theme={theme} wrap>{t("minutesStillRecording", { host: meeting.host }) + demo}</ModalText>}
    {inspect && <Muted theme={theme}>{t("minutesInspectHint", { host: meeting.host })}</Muted>}
    {state === "stopFailed" && meeting.stopRetries > 0 && <Muted theme={theme}>{t("minutesStopRetryFailed")}</Muted>}
    {error}
    {state === "stopFailed" && <View style={footer}>
      {!inspect && <Button theme={theme} quiet label={t("minutesInspect")} onPress={() => setInspect(true)} />}
      <Button theme={primaryTheme(theme)} primary label={t("minutesRetryStop")} busy={busy}
        onPress={() => submit({ action: "retryStop" })} />
    </View>}
  </FormCard>;

  if (state === "checking" || blocked) return <FormCard embedded={!!close} theme={theme} icon="AudioLines" testID="minutes-meeting"
    title={t(blocked ? "minutesCannotContinue" : "minutesChecking")}
    headingAction={<Muted theme={theme}>{t(blocked || meeting.resuming ? "minutesStopped" : "minutesNotRecording")}</Muted>}>
    <Muted theme={theme}>{meeting.host}{!blocked && " · " + device}{demo}</Muted>
    <View style={row}>
      {!blocked && <ActivityIndicator size={16} color={theme.colors.accent} accessibilityLabel={t("minutesChecking")} />}
      <ModalText theme={theme} wrap>{blocked && hint ? hint : t("minutesCheckHint")}</ModalText>
    </View>
    {error}
    <View style={footer}>
      {blocked && <Button theme={primaryTheme(theme)} primary label={t("minutesRecheck")} busy={busy} onPress={() => submit({ action: "resume" })} />}
      {end}
    </View>
  </FormCard>;

  const between = { ...row, justifyContent: "space-between" } satisfies ViewStyle;
  const section = { borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 12, gap: 8 };
  return <View testID="minutes-live" style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, gap: 12 }}>
    <View style={{ gap: 5 }}>
      <View style={between}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <ModalText theme={theme} strong numberOfLines={2}>{meeting.title ?? t("minutesActive")}</ModalText>
        </View>
        {close && <TextAction theme={theme} label={t("reviewClose")} onPress={close} />}
      </View>
      <View style={between}>
        <View style={{ ...row, flexShrink: 1 }}>
          <ModalText theme={theme}>{status}</ModalText>
          <Timecode theme={theme} ms={meeting.elapsedMs} />
        </View>
        {!lost && <View style={{ width: Math.ceil(fontSize * (locale.startsWith("zh") ? 3 : 6.5)) + 40, maxWidth: "52%" }}>
          <Select compact theme={theme} label={t("minutesMode")} disabled={busy || ending}
            value={meeting.mode} choices={choices} expanded={selecting} minPopupWidth={140}
            onToggle={() => setSelecting(!selecting)} onClose={() => setSelecting(false)}
            onChange={value => submit({ action: "mode", mode: value })} />
        </View>}
      </View>
      {paused ? <ModalText theme={theme} size="caption" muted>{t("minutesPauseHint")}</ModalText> : meeting.audio ? <>
        <View style={{ ...row, gap: 16 }} testID="meeting-devices">
          <View accessible accessibilityLabel={t("meetingMic") + " · " + (meeting.device || device)}
            style={{ ...row, flexShrink: 1, minWidth: 0, gap: 5 }}>
            <Icon name="Mic" size={14} color={theme.colors.foregroundMuted} />
            <ModalText theme={theme} muted size="caption" numberOfLines={1}>{meeting.device || device}</ModalText>
          </View>
          {meeting.audio.system && <View accessible accessibilityLabel={t("meetingOutput") + " · " + (meeting.audio.output || device)}
            style={{ ...row, flexShrink: 1, minWidth: 0, gap: 5 }}>
            <Icon name="Volume2" size={14} color={theme.colors.foregroundMuted} />
            <ModalText theme={theme} muted size="caption" numberOfLines={1}>{meeting.audio.output || device}</ModalText>
          </View>}
        </View>
        {(meeting.audio.mic === "recovering" || meeting.audio.system === "recovering") &&
          <Status theme={theme} text={t("meetingRecovering")} />}
        {(meeting.audio.retrying || meeting.audio.backlog >= 10000) && <Status theme={theme} text={t("meetingDelayed")} />}
      </> : !meeting.local && <Muted theme={theme}>{meeting.host}{meeting.model && " · " + meeting.model} · {audio}{meeting.device && " · " + t("minutesNamedMicrophone", { device: meeting.device })}{recording ? " · " + t(meeting.recovered ? "minutesRestored" : "minutesTranscriptNormal") : ""}{demo}</Muted>}
    </View>
    {ending && confirmation}
    <View style={{ ...section, display: ending ? "none" : "flex" }}>
      <View style={between}>
        <ModalText theme={theme}>{t("minutesLiveTitle")}</ModalText>
        <Pressable accessibilityRole="button" onPress={onTranscript} hitSlop={8} style={{ ...row, gap: 4, minHeight: 30 }}>
          <ModalText theme={theme} muted>{t("meetingExpand")}</ModalText>
          <Icon name="ChevronRight" color={theme.colors.foregroundMuted} size={13} />
        </Pressable>
      </View>
      {meeting.listener === "starting" && <Muted theme={theme}>{t("minutesListenerStarting")}</Muted>}
      {meeting.listener === "interrupted" && <Status theme={theme} text={t(recording ? "minutesListenerRecording" : "minutesListenerLost")} />}
      {meeting.canReconnect && <Button theme={theme} quiet label={t("minutesReconnect")} disabled={busy}
        onPress={() => submit({ action: "reconnect" })} />}
      {agentId && meeting.connected && (recording || paused) && <LatestSpeech theme={theme} agentId={agentId} meeting={meeting} />}
      {lost && <ModalText theme={theme} wrap>{t("minutesLostHint")}</ModalText>}
      {meeting.originalMissing && <Status theme={theme} text={t("minutesOriginalMissing")} />}
      {meeting.availableFrom && <Muted theme={theme}>{t("minutesStorage", { seq: meeting.availableFrom })}</Muted>}
      {recording && meeting.remoteMissing && <ModalText theme={theme} wrap>{t("minutesSilent")}</ModalText>}
      {meeting.gap && <GapNotice theme={theme} copy={copy} gaps={meeting.gaps} />}
      {error}
    </View>
    <View style={{ ...section, ...between, flexWrap: "wrap", display: ending ? "none" : "flex" }}>
      <TextAction theme={theme} danger label={t("minutesEnd")} disabled={busy} onPress={() => setEnding(true)} />
      <Button theme={primaryTheme(theme)} primary label={t(lost ? "minutesRecover" : paused ? "minutesResume" : "minutesPause")} busy={busy}
        onPress={() => submit({ action: lost ? "recover" : paused ? "resume" : "pause" })} />
    </View>
  </View>;
}
