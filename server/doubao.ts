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
  async function recognize(pcm: Buffer) {
    if (stopped) throw Error("engine");
    const current = (worker ??= launch());
    try {
      await current.call("begin", 0);
      let seq = 1;
      for (let i = 0; i < pcm.length; i += 6400) {
        await current.call("chunk", seq++, pcm.subarray(i, i + 6400));
        await delay(50);
      }
      return await current.call("end", seq);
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
    recognize,
    prepare,
    async close() {
      stopped = true;
      await reset();
    },
  };
}

export type Source = "mic" | "system";
type Turn = { source: Source; start: number; end: number; frames: Buffer[]; quiet: number; ready: boolean };
export type Gap = { source: Source; from: number; to: number };

export function createSpeech(recognize: (pcm: Buffer) => Promise<string>) {
  const pending: Turn[] = [];
  const tracks = {
    mic: { pre: [] as Buffer[], current: undefined as Turn | undefined, count: 0 },
    system: { pre: [] as Buffer[], current: undefined as Turn | undefined, count: 0 },
  };
  let line = 0;
  const rows: TranscriptLine[] = [];
  const gaps: Gap[] = [];
  let lost = false;
  let running: Promise<void> | undefined;
  let finishing = false;
  let retrying = false;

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
    if (track.current) track.current.ready = true;
    track.current = undefined;
    track.pre = [];
    pump();
  }

  function remove(turn: Turn) {
    pending.splice(pending.indexOf(turn), 1);
    tracks[turn.source].count -= turn.frames.length;
  }

  async function drain() {
    while (pending[0]?.ready) {
      const turn = pending[0];
      const { source, start: offsetMs, end } = turn;
      try {
        const text = (await recognize(Buffer.concat(turn.frames))).trim().slice(0, 4000);
        retrying = false;
        if (!pending.includes(turn)) continue;
        if (text) {
          if (rows.length >= 500) {
            rows.shift();
            lost = true;
          }
          rows.push({
            source,
            line: ++line,
            text,
            offsetMs,
            native: JSON.stringify({ source, offset_ms: offsetMs, end_ms: end, text }),
          });
        }
      } catch {
        if (!pending.includes(turn)) continue;
        if (!retrying || !finishing) {
          retrying = true;
          await delay(500);
          continue;
        }
        recordGap({ source, from: offsetMs, to: end });
      }
      remove(turn);
    }
  }

  function pump() {
    if (!running && pending[0]?.ready)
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
    const quiet = energy < 320 * 120 ** 2;
    if (!track.current && quiet) {
      track.pre.push(frame);
      if (track.pre.length > 10) track.pre.shift();
      return;
    }
    if (track.count + track.pre.length >= 3000) {
      const oldest = pending.find((t) => t.source === source)!;
      remove(oldest);
      recordGap({ source, from: oldest.start, to: oldest.end });
    }
    if (!track.current) {
      const start = Math.max(0, ms - track.pre.length * 20);
      track.current = { source, start, end: ms, frames: track.pre, quiet: 0, ready: false };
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
    if (turn.quiet >= 20 || turn.frames.length >= 250) {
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
    read: () => rows.splice(0),
    gaps: () => gaps.splice(0),
    incomplete: () => lost,
    backlog: () => Math.max(tracks.mic.count, tracks.system.count) * 20,
    retrying: () => retrying,
    discard(report = false) {
      if (report) for (const turn of pending) recordGap({ source: turn.source, from: turn.start, to: turn.end });
      finishing = true;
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
