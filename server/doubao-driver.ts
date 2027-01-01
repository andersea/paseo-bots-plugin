import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, readlink, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { createSpeech, Source } from "./doubao.ts";
import type { MeetingDriver, MeetingSegment } from "./meetings.ts";

const execute = promisify(execFile);
async function engine(home: string) {
  try {
    const config = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    const live = config.plugins?.["paseo-voicekey"];
    const binary =
      process.env.PASEO_BOTS_VOICEKEY ||
      (live?.source === "directory" && isAbsolute(live.path) && join(live.path, "bin/voicekey"));
    if (!binary || !isAbsolute(binary)) throw Error();
    await access(binary, constants.X_OK);
    for (const file of ["model.flute", "libaudioeffect.so", "libc++_shared.so", "libiesapplogger.so"]) {
      await access(join(dirname(binary), "offline", file), constants.R_OK);
    }
    const local = join(home, "plugin-data/personal-assistants/meeting-worker");
    const resources = await readlink(join(local, "offline")).catch(() => undefined);
    if (resources && binary === join(dirname(resources), "voicekey")) {
      const worker = join(local, "voicekey");
      await access(worker, constants.X_OK);
      return worker;
    }
    return binary as string;
  } catch {
    throw Error("model");
  }
}

async function helper(directory: string, data: string) {
  const source = join(directory, "server/meeting-capture.swift");
  const plist = join(directory, "server/meeting-capture.plist");
  const digest = createHash("sha256")
    .update(await readFile(source))
    .update(await readFile(plist))
    .digest("hex");
  const path = join(data, "capture-" + digest);
  try {
    await access(path, constants.X_OK);
  } catch {
    const temp = path + "." + process.pid;
    try {
      await execute("/usr/bin/swiftc", [
        "-target", "arm64-apple-macosx13.0", source, "-o", temp,
        "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", plist,
      ], { timeout: 60000 });
      await rename(temp, path);
    } catch {
      await rm(temp, { force: true });
      throw Error("unsupported");
    }
  }
  return path;
}

export function audioTrack(source: Source, speech: ReturnType<typeof createSpeech>) {
  let generation = -1;
  let tail = Buffer.alloc(0);
  let next: number | undefined;
  let spoken = -Infinity;
  return {
    get last() {
      return next;
    },
    get spoken() {
      return spoken;
    },
    receive(token: number, time: number, pcm: Buffer) {
      if (token < generation || !pcm.length) return;
      generation = token;
      if (next === undefined) next = time;
      const delta = time - next;
      if (delta > 3) {
        this.flush();
        speech.gap({ source, from: Math.round(next), to: time });
        next = time;
      } else if (delta < -1) {
        pcm = pcm.subarray(Math.round(-delta * 16) * 2);
      }
      const data = Buffer.concat([tail, pcm]);
      const start = next - tail.length / 32;
      next += pcm.length / 32;
      let offset = 0;
      for (; offset + 640 <= data.length; offset += 640) {
        const frame = data.subarray(offset, offset + 640);
        const ms = Math.round(start + offset / 32);
        if (speech.push(source, ms, frame)) spoken = ms;
      }
      tail = Buffer.from(data.subarray(offset));
    },
    flush() {
      if (tail.length && next !== undefined) {
        const frame = Buffer.alloc(640);
        tail.copy(frame);
        speech.push(source, Math.round(next - tail.length / 32), frame);
        tail = Buffer.alloc(0);
      }
    },
  };
}

export function recoveryDue(now: number, last: number, requested?: number) {
  return now - last > 1500 && (requested === undefined || last > requested || now - requested >= 12000);
}

async function capture(path: string, args: string[], binary: string, signal?: AbortSignal): Promise<MeetingSegment> {
  const { createSpeech, offlineWorker } = await import("./doubao.ts");
  signal?.throwIfAborted();
  const worker = offlineWorker(binary);
  await worker.prepare();
  if (signal?.aborted) {
    await worker.close();
    throw Error("disconnected");
  }
  let onChange: ((final: boolean) => void) | undefined;
  const speech = createSpeech(worker, final => onChange?.(final));
  const sources: Source[] = args.length ? ["mic", "system"] : ["mic"];
  const tracks = { mic: audioTrack("mic", speech), system: audioTrack("system", speech) };
  const child = spawn(path, args, { stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.stdin.on("error", () => {});
  const input = createInterface({ input: child.stdout });
  let mic = "";
  let output = "";
  let origin: number | undefined;
  let started = 0;
  let exited = false;
  let stopping = false;
  let clock = 0;
  const elapsed = () => Math.round(performance.now() - clock);
  const stalled = (source: Source) => exited || elapsed() - (tracks[source].last ?? 0) > 1500;
  const ready = new Promise<void>((resolve, reject) => {
    const fail = (issue: string) => reject(Error(issue));
    child.once("error", () => fail("source"));
    child.once("close", () => {
      exited = true;
      fail("source");
    });
    input.on("line", (line) => {
      try {
        const event = JSON.parse(line);
        if (event.error) return fail(event.error);
        if (event.mic) mic = event.mic;
        if (event.output) output = event.output;
        const source: Source = event.source;
        if (!sources.includes(source)) return;
        if (origin === undefined) {
          origin = Number(event.time);
          started = Date.now();
          clock = performance.now();
        }
        const track = tracks[source];
        const time = event.time - origin;
        if (track.last === undefined && time > 20) speech.gap({ source, from: 0, to: time });
        track.receive(event.generation, time, Buffer.from(event.pcm, "base64"));
        if (sources.every((s) => tracks[s].last !== undefined && !stalled(s))) resolve();
      } catch {
        fail("source");
      }
    });
  });
  const abort = () => {
    child.kill("SIGKILL");
    speech.discard();
    void worker.close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, 30000);
  try {
    await ready;
  } catch (error) {
    signal?.removeEventListener("abort", abort);
    child.kill("SIGKILL");
    await closed;
    speech.discard();
    await worker.close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  const requested: Partial<Record<Source, number>> = {};
  const watch = setInterval(() => {
    for (const source of sources) {
      if (exited || !recoveryDue(elapsed(), tracks[source].last ?? 0, requested[source])) continue;
      tracks[source].flush();
      speech.interrupt(source);
      if (!child.stdin.writableNeedDrain) {
        requested[source] = elapsed();
        child.stdin.write(source[0]);
      }
    }
  }, 2000);
  return {
    model: "Doubao",
    started,
    get device() {
      return mic;
    },
    audio: () => ({
      output: output || undefined,
      backlog: speech.backlog(),
      retrying: speech.retrying(),
      mic: stalled("mic") ? "recovering" : elapsed() - tracks.mic.spoken < 1200 ? "speaking" : "quiet",
      system: !args.length
        ? undefined
        : stalled("system")
          ? "recovering"
          : elapsed() - tracks.system.spoken < 1200
            ? "speaking"
            : "quiet",
    }),
    partial: speech.partial,
    onChange(listener) { onChange = listener; },
    gaps: speech.gaps,
    incomplete: speech.incomplete,
    async read() {
      if (exited && !stopping) throw Error("source");
      return speech.read();
    },
    async readFinal() {
      return speech.read();
    },
    async stop(_retry, discard) {
      signal?.removeEventListener("abort", abort);
      stopping = true;
      clearInterval(watch);
      const end = elapsed();
      const kill = setTimeout(() => child.kill("SIGKILL"), 1000);
      if (discard) child.kill("SIGKILL");
      else child.stdin.end();
      await closed;
      clearTimeout(kill);
      for (const source of sources) {
        const track = tracks[source];
        track.flush();
        if (end - (track.last ?? 0) > 150) speech.gap({ source, from: Math.round(track.last ?? 0), to: end });
      }
      if (discard) {
        speech.discard();
        await worker.close();
        return true;
      }
      const deadline = setTimeout(() => {
        speech.discard(true);
        void worker.close();
      }, 25000);
      try {
        await speech.finish();
      } finally {
        clearTimeout(deadline);
        await worker.close();
      }
      return true;
    },
  };
}

export function doubaoDriver(home: string, directory: () => Promise<string>, data: Promise<string>,
  replay = process.env.PASEO_BOTS_MEETING_REPLAY): MeetingDriver {
  async function prepare(environment: string) {
    if (process.platform !== "darwin" || process.arch !== "arm64") throw Error("unsupported");
    if (replay && !isAbsolute(replay)) throw Error("source");
    const binary = await engine(home);
    const path = replay || (await helper(await directory(), await data));
    return { path, binary, args: environment === "online" ? ["--online"] : [] };
  }
  return {
    simulated: !!replay,
    local: true,
    async model() {
      return "Doubao";
    },
    async check(environment) {
      const { path, args } = await prepare(environment);
      await execute(path, [...args, "--check"], { timeout: 5000 }).catch((error) => {
        throw Error(error.code === 2 ? "permission" : "source");
      });
    },
    async start(environment, _id, _language, _title, signal) {
      const { path, args, binary } = await prepare(environment);
      return capture(path, args, binary, signal);
    },
  };
}
