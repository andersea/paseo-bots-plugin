import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { doubaoDriver } from "../server/doubao-driver.ts";
import { createMeetings } from "../server/meetings.ts";

const home = process.env.PASEO_HOME;
assert.ok(home && process.env.PASEO_BOTS_REPLAY_AUDIO, "Use a test home and synthetic meeting samples");
const replay = join(import.meta.dirname, "fixtures/doubao-replay.mjs");
process.env.PASEO_BOTS_MEETING_REPLAY = replay;
const driver = doubaoDriver(home);
assert.ok(driver.simulated);
const meeting = createMeetings(driver);
const owner = { agentId: "test", botId: "test", name: "Test", turnId: "turn" };
const { id } = meeting.propose(owner, undefined, "local");
const workers = [];
let producer;
const faults = [];
channel("paseo.bots.doubao.worker").subscribe(event => faults.push(event));
channel("child_process").subscribe(({ process: child }) => {
  child.once("spawn", () => {
    if (child.spawnfile === replay) producer = child;
    if (child.spawnargs.includes("--offline-worker")) workers.push(child);
  });
});

const exec = promisify(execFile);
async function sample(role, pid, second) {
  const { stdout } = await exec("vmmap", ["-summary", String(pid)]);
  const footprint = stdout.match(/Physical footprint:\s+([\d.]+)M/);
  const peak = stdout.match(/Physical footprint \(peak\):\s+([\d.]+)M/);
  assert.ok(footprint && peak);
  const rss = (await exec("ps", ["-o", "rss=", "-p", String(pid)])).stdout.trim();
  const files = (await exec("lsof", ["-p", String(pid), "-Ff"])).stdout.match(/^f\d+$/gm);
  console.log("sample", second, role, pid, footprint[1], peak[1], rss, files?.length ?? 0);
}

let live = 0;
async function readLive() {
  const page = await meeting.read(owner, id, live, 100);
  for (const row of page.lines) assert.equal(row.seq, ++live);
}

async function readOriginal() {
  const signal = new AbortController().signal;
  let phase, seq, final = 0, previous = -1;
  const counts = { mic: 0, system: 0 };
  while (true) {
    const page = await meeting.listen(owner, phase && id, seq, "local", signal, async () => true, phase);
    assert.equal(page.phase, "original");
    for (const row of page.lines) {
      assert.equal(row.seq, ++final);
      assert.ok(row.elapsedMs >= previous);
      previous = row.elapsedMs;
      assert.ok(row.text.includes(row.source === "mic" ? "今天" : "预算"), "Wrong source marker");
      assert.equal(Math.round(previous / 5000), counts[row.source]++);
    }
    if (page.final) {
      assert.ok(page.originalComplete);
      assert.equal(live, final);
      assert.deepEqual(counts, { mic: 120, system: 120 });
      return { final, previous };
    }
    phase = page.nextPhase;
    seq = page.nextSeq;
  }
}

let timer;
try {
  const view = await meeting.act(owner, id, { action: "start", environment: "online", mode: "listen", version: 0 }, "local");
  assert.equal(view.state, "active");
  const start = performance.now();
  const worker = workers[0];
  assert.ok(worker && producer);
  assert.equal(worker.spawnfile, join(home, "plugin-data/personal-assistants/meeting-worker/voicekey"));
  const signals = [];
  meeting.follow(owner, id, async (messageId, reason) => {
    signals.push(reason);
    meeting.bindTurn(owner.agentId, owner.turnId, messageId);
  });
  let maxPending = 0, peakAt = 0, recoveredAt = 0;
  timer = setInterval(() => {
    const pending = meeting.status(owner, id).audio.backlog;
    if (pending > maxPending) {
      maxPending = pending;
      peakAt = performance.now() - start;
      recoveredAt = 0;
    }
    if (!recoveredAt && maxPending && pending < 500) recoveredAt = performance.now() - start;
  }, 20);
  for (let t = 10; t <= 600; t += 10) {
    await wait(Math.max(0, start + t * 1000 - 1500 - performance.now()));
    await readLive();
    assert.deepEqual(signals, []);
    assert.deepEqual(faults, []);
    assert.equal(workers.length, 1);
    await Promise.all([sample("worker", worker.pid, t), sample("driver", process.pid, t), sample("replay", producer.pid, t)]);
  }
  await wait(Math.max(0, start + 600000 - performance.now()));
  clearInterval(timer);
  const end = await meeting.act(owner, id, { action: "end", version: view.version }, "local");
  await readLive();
  assert.deepEqual(signals, ["recap"]);
  const { final, previous } = await readOriginal();
  assert.ok(!end.gap);
  assert.ok(meeting.skillLoaded(owner, id));
  const preview = meeting.preview(owner, id, "local", {
    title: "Test", topics: [{ heading: "Test", items: [{ seq: final, label: "Tail", text: "Test" }] }],
  });
  assert.deepEqual(preview.data.times, [previous]);
  preview.commit();
  assert.deepEqual(faults, []);
  assert.equal(workers.length, 1);
  assert.ok(worker.exitCode !== null || worker.signalCode !== null);
  console.log({ live, final, previous, signals, maxPending, peakAt, recoveredAt, pid: worker.pid });
} finally {
  clearInterval(timer);
  await meeting.dispose();
}
