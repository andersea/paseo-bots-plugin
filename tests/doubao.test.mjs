import test from "node:test";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate as settle } from "node:timers/promises";
import { createSpeech } from "../server/doubao.ts";
import { audioTrack } from "../server/doubao-driver.ts";
import { createMeetings } from "../server/meetings.ts";

const frame = Buffer.alloc(640, 2);

function fakeSpeech(recognize) {
  let chunks;
  return createSpeech({
    async begin() { chunks = []; },
    async chunk(pcm) { chunks.push(pcm); return ""; },
    end: () => recognize(Buffer.concat(chunks)),
  });
}

function mockTimeouts(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
}

async function finishWithRetries(t, speech, retries = 1) {
  mockTimeouts(t);
  const done = speech.finish();
  for (let i = 0; i < retries; i++) {
    await settle();
    assert.equal(speech.retrying(), true);
    t.mock.timers.tick(500);
  }
  await done;
}

test("overlapping speech keeps start order, retries and flushes both tails", async t => {
  const calls = [];
  const speech = fakeSpeech(async (pcm) => {
    calls.push(pcm.readInt16LE());
    if (calls.length === 1) throw Error();
    return String(calls.at(-1));
  });
  for (let t = 0; t < 1000; t += 20) {
    speech.push("mic", t, frame);
    if (t >= 200) speech.push("system", t, Buffer.alloc(640, 3));
  }
  await finishWithRetries(t, speech);
  assert.deepEqual(calls, [514, 514, 771]);
  assert.deepEqual(speech.read().map(x => [x.offsetMs, x.text]), [[0, "514"], [200, "771"]]);
});

test("handoff trims overlap, ignores retired mic and separates a hardware gap", async () => {
  const sizes = [];
  const speech = fakeSpeech(async (pcm) => {
    sizes.push(pcm.length);
    return "测试";
  });
  const mic = audioTrack("mic", speech);
  mic.receive(1, 0, frame);
  mic.receive(2, 10, Buffer.concat([frame, frame]));
  mic.receive(1, 50, frame);
  mic.receive(3, 250, frame);
  await speech.finish();
  assert.deepEqual(speech.gaps(), [{ source: "mic", from: 50, to: 250 }]);
  assert.deepEqual(sizes, [1920, 640]);
});

test("a partial frame before a dropout survives, and the healthy track continues", async () => {
  const speech = fakeSpeech(async (pcm) => String(pcm.length));
  const mic = audioTrack("mic", speech);
  const system = audioTrack("system", speech);
  mic.receive(1, 0, frame.subarray(0, 320));
  for (let t = 0; t < 500; t += 20) system.receive(1, t + 20, frame);
  mic.receive(2, 500, frame);
  await speech.finish();
  assert.deepEqual(
    speech.read().map((r) => [r.source, r.text]),
    [
      ["mic", "640"],
      ["system", "16000"],
      ["mic", "640"],
    ],
  );
  assert.deepEqual(speech.gaps(), [{ source: "mic", from: 10, to: 500 }]);
});

test("stalled recognition evicts only the oldest turn of the full track", async () => {
  const { promise: wait, resolve: release } = Promise.withResolvers();
  const speech = fakeSpeech(async () => {
    await wait;
    return "测试";
  });
  for (let t = 0; t < 61000; t += 20) {
    speech.push("mic", t, frame);
    if (t === 4980) speech.interrupt("mic");
    if (t < 1000) speech.push("system", t, frame);
    assert.ok(speech.backlog() <= 60000);
  }
  release();
  await speech.finish();
  assert.deepEqual(speech.gaps(), [{ source: "mic", from: 0, to: 5000 }]);
  assert.equal(speech.read()[0].source, "system");
});

test("stopping discards queued speech immediately after ownership revocation", async () => {
  const { promise: wait, resolve: release } = Promise.withResolvers();
  let calls = 0;
  const speech = fakeSpeech(async () => {
    calls++;
    await wait;
    return "测试";
  });
  for (let t = 0; t < 11000; t += 20) speech.push("mic", t, frame);
  speech.interrupt("mic");
  await settle();
  release();
  speech.discard();
  await speech.finish();
  assert.equal(calls, 1);
  assert.deepEqual(speech.read(), []);
});

const owner = { agentId: "agent", botId: "bot", name: "Bot", turnId: "turn" };
const start = { action: "start", version: 0, mode: "listen", environment: "online" };

test("revocation cancels preparation before capture can start", async () => {
  let signal;
  const { promise: pending, resolve: notify } = Promise.withResolvers();
  const meetings = createMeetings({
    local: true,
    simulated: true,
    async start(_env, _id, _lang, _title, abort) {
      signal = abort;
      notify();
      await settle();
      throw Error("source");
    },
  });
  const { id } = meetings.propose(owner, undefined, "local");
  const action = meetings.act(owner, id, start, "local");
  await pending;
  await Promise.all([meetings.revokeBot(owner.botId), action]);
  assert.equal(signal.aborted, true);
  assert.equal(meetings.status(owner, id), undefined);
  await meetings.dispose();
});

function localMeeting(t, { text, offsetMs, final = false }) {
  const row = { line: 1, text, offsetMs, source: "mic", native: JSON.stringify({ source: "mic", text }) };
  const meetings = createMeetings({
    local: true, simulated: false,
    start: async () => ({
      read: async () => final ? [] : [row],
      readFinal: async () => final ? [row] : [],
      stop: async () => true,
    }),
  }, final ? { tailMs: 100 } : {});
  t.after(() => meetings.dispose());
  const listen = (id, seq, phase) =>
    meetings.listen(owner, id, seq, "local", new AbortController().signal, async () => true, phase);
  async function end({ id, version }) {
    const launch = meetings.launch(owner, id);
    meetings.bindTurn(owner.agentId, owner.turnId, launch.messageId);
    return meetings.act(owner, id, { action: "end", version }, "local");
  }
  return { meetings, listen, end };
}

test("frozen Doubao evidence survives publication for the owner until expiry", async t => {
  mockTimeouts(t);
  const { meetings, listen, end } = localMeeting(t, { text: "不发版", offsetMs: 500, final: true });
  const language = { recognition: "zh", output: "simplified" };
  const draft = meetings.propose(owner, undefined, "local", language);
  const { id } = draft;
  assert.deepEqual(draft.language, { recognition: "auto", output: "original" });
  const view = await meetings.act(owner, id, { ...start, language }, "local");
  assert.deepEqual(view.language, { recognition: "auto", output: "original" });
  await end(view);
  const live = await listen();
  assert.equal(live.lines[0].source, "mic");
  const final = await listen(id, live.nextSeq, live.nextPhase);
  assert.equal(final.originalComplete, true);
  assert.equal(final.lines[0].text, "不发版");
  assert.ok(meetings.skillLoaded(owner, id));
  const preview = (seq) =>
    meetings.preview(owner, id, "local", {
      title: "评审",
      topics: [{ heading: "发布", items: [{ seq, label: "决定", text: "不发版" }] }],
    });
  assert.equal(preview(2), undefined);
  const summary = preview(1);
  assert.deepEqual(summary.data.times, [500]);
  summary.commit();
  assert.deepEqual(meetings.status(owner, id).citations, [{ seq: 1, elapsedMs: 500, label: "决定" }]);
  assert.deepEqual(preview(1), { published: true });
  assert.equal((await meetings.read(owner, id, 0, 1)).lines[0].text, "不发版");
  assert.equal(await meetings.read({ ...owner, botId: "other" }, id, 0, 1), undefined);
  t.mock.timers.tick(100);
  assert.equal(await meetings.read(owner, id, 0, 1), undefined);
  assert.equal(meetings.status(owner, id).citations, undefined);
});

test("a stalled source releases its pending sentence without blocking the other track", async () => {
  const speech = fakeSpeech(async () => "测试");
  speech.push("mic", 0, frame);
  for (let t = 20; t <= 5000; t += 20) speech.push("system", t, frame);
  speech.interrupt("mic");
  speech.interrupt("system");
  await settle();
  assert.deepEqual(speech.read().map(row => row.source), ["mic", "system"]);
  assert.deepEqual(speech.gaps(), []);
});

test("a recovering stream gets time to deliver its first frame", async () => {
  const { recoveryDue } = await import("../server/doubao-driver.ts");
  assert.equal(recoveryDue(2100, 0, undefined), true);
  assert.equal(recoveryDue(4100, 0, 2100), false);
  assert.equal(recoveryDue(6100, 4000, 2100), true);
  assert.equal(recoveryDue(15100, 0, 2100), true);
});

test("only the owner can correct a final line, and the verified page retains both readings", async (t) => {
  const { meetings, listen, end } = localMeeting(t, { text: "陈宇", offsetMs: 10 });
  const { id } = meetings.propose(owner, undefined, "local");
  const active = await meetings.act(owner, id, { ...start, glossary: "陈雨" }, "local");
  await meetings.poll();
  const correct = { action: "correct", version: active.version, seq: 1, text: "陈雨" };
  assert.equal(await meetings.act({ ...owner, botId: "other" }, id, correct, "local"), undefined);
  await meetings.act(owner, id, correct, "stale");
  assert.equal((await meetings.read(owner, id, 0, 10)).lines[0].text, "陈宇");
  const edited = await meetings.act(owner, id, correct, "local");
  const view = (await meetings.read(owner, id, 0, 10)).lines[0];
  assert.equal(view.original, "陈宇");
  assert.equal(view.text, "陈雨");
  assert.equal(view.elapsedMs, 10);
  const stopped = await end(edited);
  await meetings.act(owner, id, { ...correct, version: stopped.version, text: "错误" }, "local");
  const live = await listen();
  const final = await listen(id, live.nextSeq, live.nextPhase);
  assert.equal(final.lines[0].text, "陈宇");
  assert.equal(final.lines[0].correction, "陈雨");
  assert.equal(final.lines[0].seq, 1);
});

test("continuous 100 ms microphone taps stay in one utterance through native resampling", {
  skip: process.platform !== "darwin",
}, async () => {
  const { readFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const capture = readFileSync(new URL("../server/meeting-capture.swift", import.meta.url), "utf8");
  const declarations = capture.slice(0, capture.indexOf("final class SystemAudio"));
  const output = execFileSync("swift", ["-"], { encoding: "utf8", input: declarations + `
let frames = Frames("mic", 1)
let inputFormat = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!
let buffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: 4800)!
buffer.frameLength = 4800
for i in 0..<4800 { buffer.floatChannelData![0][i] = Float(sin(Double(i) * 0.1) * 0.2) }
for i in 0..<40 { frames.send(buffer, i * 100) }
output.sync {}
` });
  const speech = fakeSpeech(async pcm => String(pcm.length));
  const mic = audioTrack("mic", speech);
  for (const line of output.trim().split("\n")) {
    const event = JSON.parse(line);
    mic.receive(event.generation, event.time, Buffer.from(event.pcm, "base64"));
  }
  mic.flush();
  await speech.finish();
  assert.deepEqual(speech.gaps(), []);
  assert.deepEqual(speech.read().map(row => row.text), [String(4000 * 32)]);
});

test("live speech replaces partials before a pause and commits one complete sentence across five seconds", async () => {
  const updates = [];
  const chunks = [];
  let ends = 0;
  const speech = createSpeech({
    async begin() {},
    async chunk(pcm) {
      chunks.push(pcm.length);
      return chunks.length === 1 ? "今天" : "今天讨论预算";
    },
    async end() { ends++; return "今天讨论预算。"; },
  }, () => updates.push(speech.partial()?.text));
  for (let ms = 0; ms < 6200; ms += 20) speech.push("mic", ms, frame);
  await settle();
  assert.deepEqual(updates, ["今天", "今天讨论预算"]);
  assert.equal(ends, 0);
  assert.equal(speech.read().length, 0);
  assert.equal(chunks.reduce((n, len) => n + len, 0), 6200 * 32);
  const quiet = Buffer.alloc(640);
  for (let ms = 6200; ms < 7000; ms += 20) speech.push("mic", ms, quiet);
  await settle();
  assert.equal(ends, 0);
  assert.equal(speech.partial().text, "今天讨论预算");
  for (let ms = 7000; ms < 7400; ms += 20) speech.push("mic", ms, frame);
  for (let ms = 7400; ms < 8600; ms += 20) speech.push("mic", ms, quiet);
  await settle();
  assert.equal(ends, 1);
  assert.equal(speech.partial(), undefined);
  assert.deepEqual(speech.read().map(row => row.text), ["今天讨论预算。"]);
  assert.equal(updates.at(-1), undefined);
});

test("live changes reach only the owner before a scheduled poll and never enter the evidence as drafts", { timeout: 2000 }, async t => {
  let changed, preview, final = [];
  const meetings = createMeetings({ local: true, simulated: true, start: async () => ({
    partial: () => preview, onChange(listener) { changed = listener; },
    read: async () => final.splice(0), readFinal: async () => [], stop: async () => true,
  }) }, { pollMs: 60000 });
  t.after(() => meetings.dispose());
  const { id } = meetings.propose(owner, undefined, "local");
  const active = await meetings.act(owner, id, start, "local");
  let updates = 0;
  const committed = Promise.withResolvers();
  assert.equal(meetings.watch({ ...owner, botId: "wrong" }, id, () => assert.fail()), undefined);
  const unwatch = meetings.watch(owner, id, () => {
    if (++updates === 2) committed.resolve();
  });
  preview = { text: "未完", source: "mic", offsetMs: 20 };
  changed(false);
  assert.equal(updates, 1);
  const live = await meetings.read(owner, id, 0, 100);
  assert.equal(live.partial.text, "未完");
  assert.equal(live.nextSeq, 0);
  assert.equal(await meetings.read({ ...owner, agentId: "other" }, id, 0, 100), undefined);
  preview = undefined;
  final.push({ text: "完成", line: 1, offsetMs: 20, source: "mic", native: '{"text":"完成"}' });
  changed(true);
  await committed.promise;
  assert.equal(updates, 2);
  assert.deepEqual((await meetings.read(owner, id, 0, 100)).lines.map(x => x.text), ["完成"]);
  unwatch();
  changed(false);
  assert.equal(updates, 2);
  await meetings.act(owner, id, { action: "end", version: active.version }, "local");
  assert.equal((await meetings.read(owner, id, 0, 100)).partial, undefined);
});

test("the replay buffer leaves room for speech arriving while a long uninterrupted turn closes", async () => {
  const speech = fakeSpeech(async pcm => String(pcm.length));
  for (let i = 0; i < 3100; i++) {
    speech.push("mic", i * 20, frame);
    if (i % 11 === 10) await settle();
  }
  await speech.finish();
  assert.deepEqual(speech.gaps(), []);
  assert.equal(speech.read().reduce((sum, row) => sum + Number(row.text), 0), 3100 * 640);
});

test("stream retries send the whole utterance once and never publish a truncated final as evidence", async t => {
  const starts = [];
  const speech = createSpeech({
    async begin() { starts.push(0); },
    async chunk(data) { starts[starts.length - 1] += data.length; return "我们今天决定暂时不发布"; },
    async end() { return starts.length === 1 ? "发布" : "我们今天决定暂时不发布。"; },
  });
  for (let ms = 0; ms < 1000; ms += 20) speech.push("mic", ms, frame);
  await finishWithRetries(t, speech);
  assert.deepEqual(starts, [32000, 32000]);
  assert.deepEqual(speech.read().map(row => row.text), ["我们今天决定暂时不发布。"]);
  assert.deepEqual(speech.gaps(), []);
});

test("quiet audio and a retracted draft between sentences leave no missing speech", async t => {
  const finals = ["核对原文。", "", "", "保留手动输入。"];
  const speech = createSpeech({
    async begin() {},
    async chunk() { return "嗯"; },
    async end() { return finals.shift(); },
  });
  const mic = audioTrack("mic", speech);
  const sound = Buffer.alloc(640, 3);
  mic.receive(1, 0, sound);
  mic.receive(1, 20, Buffer.alloc(14000 * 32));
  mic.receive(1, 14020, sound);
  mic.receive(1, 14040, Buffer.alloc(3200 * 32));
  mic.receive(1, 17240, sound);
  await finishWithRetries(t, speech);
  assert.deepEqual(speech.read().map(row => row.text), ["核对原文。", "保留手动输入。"]);
  assert.deepEqual(speech.gaps(), []);
  assert.equal(speech.incomplete(), false);
});

test("a blank first pass can recover speech and an engine failure still reports a gap", async t => {
  const finals = ["", "不发布。"];
  const speech = createSpeech({
    async begin() {},
    async chunk() { return "不发布"; },
    async end() {
      if (!finals.length) throw Error("engine");
      return finals.shift();
    },
  });
  speech.push("mic", 0, Buffer.alloc(640, 3));
  speech.push("system", 40, Buffer.alloc(640, 3));
  await finishWithRetries(t, speech, 2);
  assert.deepEqual(speech.read().map(row => row.text), ["不发布。"]);
  assert.deepEqual(speech.gaps(), [{ source: "system", from: 40, to: 60 }]);
});
