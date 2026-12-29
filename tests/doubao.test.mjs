import test from "node:test";
import assert from "node:assert/strict";
import { createSpeech } from "../server/doubao.ts";
import { createTranscript } from "../server/meeting-transcript.ts";
import { audioTrack } from "../server/doubao-driver.ts";
import { createMeetings } from "../server/meetings.ts";

test("overlapping speech keeps start order, retries and flushes both tails", async () => {
  const calls = [];
  const speech = createSpeech(async (pcm) => {
    calls.push(pcm.readInt16LE());
    if (calls.length === 1) throw Error();
    return String(calls.at(-1));
  });
  for (let t = 0; t < 1000; t += 20) {
    speech.push("mic", t, Buffer.alloc(640, 2));
    if (t >= 200) speech.push("system", t, Buffer.alloc(640, 3));
  }
  await speech.finish();
  assert.deepEqual(calls, [514, 514, 771]);
  assert.deepEqual(
    speech.read().map((x) => [x.offsetMs, x.text]),
    [
      [0, "514"],
      [200, "771"],
    ],
  );
});

test("citations use private index even after eviction and reject unverified lines", async (t) => {
  const log = createTranscript();
  t.after(() => log.close());
  await log.append(
    Array.from({ length: 700 }, (_, i) => ({
      seq: i + 1,
      line: i + 1,
      segment: 1,
      elapsedMs: i * 250,
      text: "中文",
      native: i ? "{}" : undefined,
    })),
  );
  assert.equal(log.time(5, new Set()), 1000);
  assert.equal(log.time(1, new Set()), undefined);
  assert.equal(log.time(5, new Set([1])), undefined);
  assert.equal(log.time(701, new Set()), undefined);
});

test("handoff trims overlap, ignores retired mic and separates a hardware gap", async () => {
  const sizes = [];
  const speech = createSpeech(async (pcm) => {
    sizes.push(pcm.length);
    return "测试";
  });
  const mic = audioTrack("mic", speech);
  const frame = Buffer.alloc(640, 2);
  mic.receive(1, 0, frame);
  mic.receive(2, 10, Buffer.concat([frame, frame]));
  mic.receive(1, 50, frame);
  mic.receive(3, 250, frame);
  await speech.finish();
  assert.deepEqual(speech.gaps(), [{ source: "mic", from: 50, to: 250 }]);
  assert.deepEqual(sizes, [1920, 640]);
});

test("a partial frame before a dropout survives, and the healthy track continues", async () => {
  const speech = createSpeech(async (pcm) => String(pcm.length));
  const mic = audioTrack("mic", speech);
  const system = audioTrack("system", speech);
  const frame = Buffer.alloc(640, 2);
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
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const speech = createSpeech(async () => {
    await wait;
    return "测试";
  });
  const frame = Buffer.alloc(640, 2);
  for (let t = 0; t < 61000; t += 20) {
    speech.push("mic", t, frame);
    if (t < 1000) speech.push("system", t, frame);
    assert.ok(speech.backlog() <= 60000);
  }
  release();
  await speech.finish();
  assert.deepEqual(speech.gaps(), [{ source: "mic", from: 0, to: 5000 }]);
  assert.equal(speech.read()[0].source, "system");
});

test("stopping discards queued speech immediately after ownership revocation", async () => {
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const speech = createSpeech(async () => {
    calls++;
    await wait;
    return "测试";
  });
  const frame = Buffer.alloc(640, 2);
  for (let t = 0; t < 11000; t += 20) speech.push("mic", t, frame);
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
  let notify;
  const pending = new Promise((resolve) => {
    notify = resolve;
  });
  const meetings = createMeetings({
    local: true,
    simulated: true,
    async start(_env, _id, _lang, _title, abort) {
      signal = abort;
      notify();
      await new Promise((resolve) => setTimeout(resolve, 20));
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

test("frozen Doubao evidence survives publication for the owner until expiry", async (t) => {
  const meetings = createMeetings(
    {
      local: true,
      simulated: false,
      async start() {
        return {
          read: async () => [],
          stop: async () => true,
          readFinal: async () => [
            {
              line: 1,
              text: "不发版",
              offsetMs: 500,
              source: "mic",
              native: JSON.stringify({ source: "mic", text: "不发版" }),
            },
          ],
        };
      },
    },
    { tailMs: 100 },
  );
  t.after(() => meetings.dispose());
  const language = { recognition: "zh", output: "simplified" };
  const draft = meetings.propose(owner, undefined, "local", language);
  const { id } = draft;
  assert.deepEqual(draft.language, { recognition: "auto", output: "original" });
  const view = await meetings.act(owner, id, { ...start, language }, "local");
  assert.deepEqual(view.language, { recognition: "auto", output: "original" });
  const launch = meetings.launch(owner, id);
  meetings.bindTurn(owner.agentId, owner.turnId, launch.messageId);
  await meetings.act(owner, id, { action: "end", version: view.version }, "local");
  const read = (meetingId, seq, phase) =>
    meetings.listen(owner, meetingId, seq, "local", new AbortController().signal, async () => true, phase);
  const live = await read();
  assert.equal(live.lines[0].source, "mic");
  const final = await read(id, live.nextSeq, live.nextPhase);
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
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await meetings.read(owner, id, 0, 1), undefined);
  assert.equal(meetings.status(owner, id).citations, undefined);
});

test("a stalled source releases its pending sentence without blocking the other track", async () => {
  const speech = createSpeech(async () => "测试");
  const frame = Buffer.alloc(640, 2);
  speech.push("mic", 0, frame);
  for (let t = 20; t <= 5000; t += 20) speech.push("system", t, frame);
  speech.interrupt("mic");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    speech.read().map((row) => row.source),
    ["mic", "system"],
  );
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
  const meetings = createMeetings({
    local: true,
    simulated: false,
    async start() {
      return {
        async read() {
          return [
            {
              line: 1,
              text: "陈宇",
              source: "mic",
              offsetMs: 10,
              native: JSON.stringify({ source: "mic", text: "陈宇" }),
            },
          ];
        },
        async readFinal() {
          return [];
        },
        async stop() {
          return true;
        },
      };
    },
  });
  t.after(() => meetings.dispose());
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
  const launch = meetings.launch(owner, id);
  meetings.bindTurn(owner.agentId, owner.turnId, launch.messageId);
  const end = await meetings.act(owner, id, { action: "end", version: edited.version }, "local");
  await meetings.act(owner, id, { ...correct, version: end.version, text: "错误" }, "local");
  const read = (mid, seq, phase) =>
    meetings.listen(owner, mid, seq, "local", new AbortController().signal, async () => true, phase);
  const live = await read();
  const final = await read(id, live.nextSeq, live.nextPhase);
  assert.equal(final.lines[0].text, "陈宇");
  assert.equal(final.lines[0].correction, "陈雨");
  assert.equal(final.lines[0].seq, 1);
});
