import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { TranscriptLine } from "./meetings.ts";

const failures = channel("paseo.bots.doubao.worker");

export function offlineWorker(binary: string) {
  function launch() {
    const child = spawn(binary, ["--offline-worker"], {
      env: { HB_PACE_MS: "0", HB_QUIET_MS: "2", MallocSpaceEfficient: "1" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const kill = () => child.kill("SIGKILL");
    let reason: "timeout" | "protocol" | "io" | undefined;
    function fail(cause: NonNullable<typeof reason>) {
      reason ??= cause;
      kill();
    }
    child.once("error", () => fail("io"));
    child.stdin.on("error", () => fail("io"));
    async function call(op: string, id: number, data?: Buffer) {
      const started = performance.now();
      const timeout = setTimeout(() => fail("timeout"), 5000);
      try {
        child.stdin.write(JSON.stringify({ op, id, b64: data?.toString("base64") ?? "" }) + "\n");
        const reply = await replies.next();
        if (reply.done) {
          await closed;
          throw Error("engine");
        }
        const message = JSON.parse(reply.value);
        if (!message.ok || message.id !== id || typeof message.text !== "string") throw Error("engine");
        return message.text as string;
      } catch {
        if (child.exitCode === null && child.signalCode === null) fail("protocol");
        await closed;
        if (!stopped) failures.publish({
          pid: child.pid, op, id, elapsedMs: Math.round(performance.now() - started),
          reason: reason ?? (child.signalCode ? "signal" : "exit"),
          code: child.exitCode, signal: child.signalCode,
        });
        throw Error("engine");
      } finally {
        clearTimeout(timeout);
      }
    }
    return { call, kill, closed };
  }
  let worker: ReturnType<typeof launch> | undefined;
  let stopped = false;
  async function reset() {
    worker?.kill();
    await worker?.closed;
    worker = undefined;
  }
  let seq = 0;
  async function send(op: "begin" | "chunk" | "end", data?: Buffer) {
    if (stopped) throw Error("engine");
    if (op === "begin") seq = 0;
    const current = (worker ??= launch());
    try {
      return await current.call(op, seq++, data);
    } catch {
      await reset();
      throw Error("engine");
    }
  }
  async function prepare() {
    const current = (worker ??= launch());
    try {
      await current.call("begin", 0);
      await current.call("cancel", 1);
    } catch {
      await reset();
      throw Error("model");
    }
  }
  return {
    begin: () => send("begin"),
    chunk: (pcm: Buffer) => send("chunk", pcm),
    end: () => send("end"),
    prepare,
    async close() {
      stopped = true;
      await reset();
    },
  };
}

export type Source = "mic" | "system";
type Turn = {
  source: Source; start: number; end: number; frames: Buffer[]; quiet: number; ready: boolean;
  sent: number; preview: string; retried?: "empty" | "failed";
};
export type Gap = { source: Source; from: number; to: number };

const maxBufferedFrames = 3000;
const endSilenceMs = 1200;

function truncated(previous: string, text: string) {
  const plain = (value: string) => value.replace(/[\s\p{P}]/gu, "");
  const before = plain(previous);
  const next = plain(text);
  const loss = before.length - next.length;
  return loss > 0 && (before.endsWith(next) || (loss >= 3 && loss * 3 >= before.length));
}

type Stream = Pick<ReturnType<typeof offlineWorker>, "begin" | "chunk" | "end">;

export function createSpeech(worker: Stream, changed?: (final: boolean) => void) {
  const pending: Turn[] = [];
  const tracks = {
    mic: { pre: [] as Buffer[], current: undefined as Turn | undefined, count: 0, noise: 65 },
    system: { pre: [] as Buffer[], current: undefined as Turn | undefined, count: 0, noise: 65 },
  };
  let line = 0;
  const rows: Omit<TranscriptLine, "line">[] = [];
  const gaps: Gap[] = [];
  let lost = false;
  let active: Turn | undefined;
  let running: Promise<void> | undefined;
  let finishing = false;

  function recordGap(range: Gap) {
    if (gaps.length < 32) gaps.push(range);
    else lost = true;
  }

  function gap(range: Gap) {
    recordGap(range);
    interrupt(range.source);
  }

  function interrupt(source: Source) {
    const track = tracks[source];
    track.noise = 65;
    if (track.current) track.current.ready = true;
    track.current = undefined;
    track.pre = [];
    pump();
  }

  function remove(turn: Turn) {
    if (active === turn) active = undefined;
    if (tracks[turn.source].current === turn) tracks[turn.source].current = undefined;
    pending.splice(pending.indexOf(turn), 1);
    tracks[turn.source].count -= turn.frames.length;
  }

  function runnable() {
    const turn = active ?? pending[0];
    return turn && (turn.ready || turn.frames.length - turn.sent >= 10);
  }

  async function drain() {
    while (runnable()) {
      const turn: Turn = active ?? pending[0];
      const { source, start: offsetMs } = turn;
      let text: string | undefined;
      try {
        if (active !== turn) {
          active = turn;
          await worker.begin();
        }
        if (active !== turn) continue;
        if (turn.sent < turn.frames.length) {
          const frames = turn.frames.slice(turn.sent, turn.sent + 10);
          const draft = (await worker.chunk(Buffer.concat(frames))).trim().slice(0, 4000);
          if (active !== turn) continue;
          turn.sent += frames.length;
          if (draft && draft !== turn.preview && !truncated(turn.preview, draft)) {
            turn.preview = draft;
            changed?.(false);
          }
          continue;
        }
        text = (await worker.end()).trim().slice(0, 4000);
        if (active !== turn) continue;
        // Two successful empty results retract a provisional draft.
        if (!(text === "" && turn.retried === "empty") && truncated(turn.preview, text)) throw Error("Incomplete transcript");
        const end = turn.end;
        if (text) {
          if (rows.length >= 500) {
            rows.shift();
            lost = true;
          }
          rows.push({
            source,
            text,
            offsetMs,
            native: JSON.stringify({ source, offset_ms: offsetMs, end_ms: end, text }),
          });
        }
      } catch {
        if (active !== turn) continue;
        if (!turn.retried) {
          turn.retried = text === "" ? "empty" : "failed";
          turn.sent = 0;
          active = undefined;
          await delay(500);
          continue;
        }
        recordGap({ source, from: offsetMs, to: turn.end });
      }
      remove(turn);
      changed?.(true);
    }
  }

  function pump() {
    if (!running && runnable())
      running = drain().finally(() => {
        running = undefined;
        pump();
      });
  }

  // Each frame is 20 ms of mono 16 kHz signed PCM.
  function push(source: Source, ms: number, frame: Buffer) {
    if (finishing) return;
    const track = tracks[source];
    let energy = 0;
    for (let i = 0; i < 640; i += 2) energy += frame.readInt16LE(i) ** 2;
    const rms = Math.sqrt(energy / 320);
    const quiet = rms <= Math.max(0.006 * 32768, 3 * track.noise);
    if (quiet) track.noise += (rms - track.noise) * 0.05;
    if (!track.current && quiet) {
      track.pre.push(frame);
      if (track.pre.length > 10) track.pre.shift();
      return;
    }
    if (track.count + track.pre.length >= maxBufferedFrames) {
      const oldest = pending.find((t) => t.source === source)!;
      remove(oldest);
      changed?.(true);
      recordGap({ source, from: oldest.start, to: oldest.end });
    }
    if (!track.current) {
      const start = Math.max(0, ms - track.pre.length * 20);
      track.current = { source, start, end: ms, frames: track.pre, quiet: 0, ready: false, sent: 0, preview: "" };
      track.count += track.pre.length;
      track.pre = [];
      pending.push(track.current);
      pending.sort((a, b) => a.start - b.start);
    }
    const turn = track.current;
    turn.frames.push(frame);
    track.count++;
    turn.end = ms + 20;
    turn.quiet = quiet ? turn.quiet + 1 : 0;
    // Reserve half the replay buffer for incoming audio while a continuous stream finalizes.
    if (turn.quiet * 20 >= endSilenceMs || turn.frames.length >= maxBufferedFrames / 2) {
      turn.ready = true;
      track.current = undefined;
    }
    pump();
    return !quiet;
  }

  return {
    push,
    gap,
    interrupt,
    partial: () => active?.preview ? { text: active.preview, source: active.source, offsetMs: active.start } : undefined,
    read(): TranscriptLine[] {
      // A late frame from the other source may precede a stream already being decoded.
      rows.sort((a, b) => a.offsetMs - b.offsetMs);
      const firstPending = pending[0]?.start ?? Infinity;
      const blocked = rows.findIndex(row => row.offsetMs > firstPending);
      return rows.splice(0, blocked < 0 ? rows.length : blocked).map(row => ({ ...row, line: ++line }));
    },
    gaps: () => gaps.splice(0),
    incomplete: () => lost,
    backlog: () => Math.max(
      active ? 1 : 0,
      tracks.mic.count - (active?.source === "mic" ? active.sent : 0),
      tracks.system.count - (active?.source === "system" ? active.sent : 0),
    ) * 20,
    retrying: () => !!(active ?? pending[0])?.retried,
    discard(report = false) {
      if (report) for (const turn of pending) recordGap({ source: turn.source, from: turn.start, to: turn.end });
      finishing = true;
      active = undefined;
      pending.length = 0;
      if (!report) rows.length = 0;
      for (const track of Object.values(tracks)) {
        track.pre = [];
        track.current = undefined;
        track.count = 0;
      }
    },
    async finish() {
      finishing = true;
      for (const turn of pending) turn.ready = true;
      pump();
      while (running) await running;
    },
  };
}
