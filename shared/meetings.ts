import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { connectLocale } from "./connect.ts";
import { minutesLanguage, minutesOutput } from "./minutes-language.ts";

export const meetingEnvironment = z.enum(["online", "offline"]);
export const meetingMode = z.enum(["listen", "called"]);
export const meetingState = z.enum(["draft", "cancelled", "checking", "active", "interrupted", "stopping", "processing", "stopFailed", "paused", "done"]);
export const meetingIssue = z.enum(["busy", "disconnected", "unsupported", "model", "permission", "source", "binding", "interrupted", "stop", "stale"]);
// Cc is U+0000–U+001F and U+007F–U+009F. Spell it out: tool schemas reject \p{}.
export const meetingTitle = z.string().trim().min(1).max(160).regex(/^[^\u0000-\u001F\u007F-\u009F\u2028\u2029]+$/u);
const glossary = z.string().trim().max(320).optional();
const version = z.int().nonnegative();
export const meetingAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), version, glossary, title: meetingTitle.optional(), defaultTitle: meetingTitle.optional(), environment: meetingEnvironment, mode: meetingMode, language: minutesLanguage.optional() }),
  z.object({ action: z.literal("correct"), version, seq: z.int().positive(), text: z.string().trim().min(1).max(1000).regex(/^[^\u0000-\u001F\u007F]+$/u) }),
  z.object({ action: z.literal("language"), version, language: minutesLanguage }),
  z.object({ action: z.literal("mode"), version, mode: meetingMode }),
  z.object({ action: z.enum(["reconnect", "cancel", "pause", "resume", "end", "retryStop", "recover", "recheck", "reset"]), version }),
]);
const source = z.enum(["mic", "system"]).optional();
const activity = z.enum(["quiet", "speaking", "recovering"]);
const evidence = z.object({ source, segment: z.int().positive(), line: z.int().positive(), elapsedMs: z.int().nonnegative(), text: z.string(), original: z.string().optional() });
const gaps = z.array(z.object({ source, from: z.number(), to: z.number() }).nullable()).optional();
const seq = z.int().positive();
const heading = z.string().trim().min(1).max(160);
const item = z.strictObject({
  kind: z.enum(["action", "verify", "aside"]).optional(),
  label: z.string().trim().min(1).max(60), text: z.string().trim().min(1).max(1200), seq,
});
const topic = z.strictObject({
  heading, startSeq: seq.optional(), items: z.array(item).min(1).max(20),
  marker: z.string().trim().min(1).max(32).optional(), section: heading.optional(),
  layout: z.enum(["feature", "paragraph", "timeline"]).optional(),
});
export const meetingNotes = z.strictObject({
  title: heading, topics: z.array(topic).min(1).max(20),
  overview: z.strictObject({
    headline: heading, summary: z.string().trim().min(1).max(600), seq,
    illustration: z.enum(["document", "inventory"]).optional(),
  }).optional(),
});
export type MeetingNotes = z.infer<typeof meetingNotes>;
export const meetingRecap = z.object({
  replay: z.boolean().optional(), replaySources: z.array(source.unwrap().nullable()).optional(),
  fallback: z.boolean().optional(), titleSyncFailed: z.boolean().optional(),
  overviewMs: version.optional(), topicStarts: z.array(version).optional(),
  notes: meetingNotes.optional(), times: z.array(version).optional(),
  meetingId: z.uuid(), hasText: z.boolean().optional(), originalMissing: z.boolean().optional(), availableFrom: z.int().positive().optional(), gaps, output: minutesOutput, elapsedMs: z.number(),
  pauses: z.array(z.object({ from: z.number(), to: z.number() })), gap: z.boolean(),
});
export const meetingSnapshot = z.object({
  local: z.boolean().optional(), glossary,
  citations: z.array(z.object({ seq, elapsedMs: version, label: heading })).optional(),
  audio: z.object({ mic: activity, system: activity.optional(), output: z.string().optional(),
    backlog: z.number(), retrying: z.boolean() }).optional(),
  transcriptAvailable: z.boolean().optional(), title: meetingTitle.optional(), model: z.string().optional(),
  device: z.string().optional(), resuming: z.boolean().optional(),
  id: z.uuid(), version, name: z.string(), host: z.string(), environment: meetingEnvironment, mode: meetingMode,
  state: meetingState, remoteMissing: z.boolean().optional(), originalMissing: z.boolean().optional(), availableFrom: z.int().positive().optional(), language: minutesLanguage, recovered: z.boolean(), stopRetries: z.int().nonnegative(), issue: meetingIssue.optional(), simulated: z.boolean(), connected: z.boolean().optional(),
  canReconnect: z.boolean().optional(), published: z.boolean().optional(), gaps, gap: z.boolean(), elapsedMs: z.number(), listener: z.enum(["starting", "listening", "interrupted", "finished"]).optional(), recap: meetingRecap.optional(),
});
export const meetingCard = z.object({ id: z.uuid() });
export const meetingCardKind = "bot-minutes-meeting";
export const meetingRecapKind = "bot-minutes-recap";
export const meetingConsole = defineSubscription({
  name: "bot-meeting-console",
  input: z.object({ agentId: z.string().min(1) }),
  event: z.object({ id: z.uuid().optional() }),
});
export const transcriptChanges = defineSubscription({
  name: "bot-meeting-transcript-changes",
  input: meetingCard.extend({ agentId: z.string().min(1) }),
  event: z.object({ changed: z.literal(true) }),
});
export const meetingRpc = defineRpc({
  name: "bot-minutes-meeting",
  input: z.union([
    meetingCard.extend({ agentId: z.string().min(1), control: meetingAction.optional(), locale: connectLocale.optional(),
      read: z.object({ afterSeq: version, beforeSeq: z.int().positive().optional(), limit: z.int().min(1).max(100) }).optional() }),
    z.strictObject({ replayDraft: z.literal(true), agentId: z.string().min(1), environment: meetingEnvironment.optional(), mode: meetingMode.optional() }),
  ]),
  output: z.object({ meeting: meetingSnapshot.optional(), transcript: z.object({
    partial: evidence.pick({ source: true, text: true, elapsedMs: true }).optional(),
    lines: z.array(evidence.extend({ seq: z.int().positive() })), nextSeq: version, hasMore: z.boolean(), hasEarlier: z.boolean(), gaps, gap: z.boolean(),
  }).optional() }),
});
export type MeetingAction = z.infer<typeof meetingAction>;
export type MeetingSnapshot = z.infer<typeof meetingSnapshot>;
export type MeetingRecap = z.infer<typeof meetingRecap>;

export function pendingMeetingRecap(meeting: MeetingSnapshot) {
  return meeting.state === "done" && !!meeting.recap?.hasText && !meeting.published &&
    (meeting.listener !== "interrupted" || !!meeting.canReconnect);
}
