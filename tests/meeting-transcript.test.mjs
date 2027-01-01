import { test } from "node:test";
import assert from "node:assert/strict";
import { open, writeFile, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./fixtures/temp-dir.mjs";
import { createTranscript } from "../server/meeting-transcript.ts";
import { bindOriginal } from "../server/minutes-original.ts";

const event = (line, text = "會議原文") => ({ line, ts: "2026-12-16T10:00:00.123456789+08:00",
  duration_ms: 700, offset_ms: line * 800, speaker: null, text });

async function fixture(t) {
  const path = join(await tempDir(t), "live-transcript.jsonl");
  const row = event(1);
  await writeFile(path, JSON.stringify(row) + "\n");
  const source = await bindOriginal(path);
  t.after(() => source.close());
  return { path, source, row };
}

const fileFaults = {
  missing: ({ path }) => unlink(path),
  replaced: async ({ path, row }) => {
    await rename(path, path + ".old");
    await writeFile(path, JSON.stringify(row) + "\n");
  },
  "same-size edit": ({ path }) => writeFile(path, JSON.stringify(event(1, "別場會議")) + "\n"),
};

for (const staged of [false, true]) {
  const faults = staged ? { ...fileFaults, truncated: ({ path }) => writeFile(path, "") } : {
    ...fileFaults,
    truncated: ({ path }) => writeFile(path, '{"line":1'),
    offset: ({ row }) => row.offset_ms++,
    duration: ({ row }) => row.duration_ms++,
  };
  for (const [fault, corrupt] of Object.entries(faults)) {
    test(`original rejects ${fault} ${staged ? "after" : "before"} staging`, async t => {
      const file = await fixture(t);
      const { source, row } = file;
      if (staged) {
        assert.deepEqual(await source.snapshot([row], false), [JSON.stringify(row)]);
        await source.close();
      }
      await corrupt(file);
      assert.deepEqual(await source.snapshot(staged ? [] : [row], true), []);
      assert.equal(source.failed, true);
      assert.equal(source.confirmed, false);
    });
  }
}

test("snapshot is taken from the actual file and an unmatched trailing line is flagged", async t => {
  const { path, source, row } = await fixture(t);
  const original = JSON.stringify(row) + "\n" + JSON.stringify(event(2)) + "\n";
  await writeFile(path, original);
  const { ts, ...identity } = row;
  const [raw] = await source.snapshot([identity], true);
  assert.equal(JSON.parse(raw).ts, ts);
  assert.equal(source.failed, true);
  assert.equal(await readFile(path, "utf8"), original);
});

test("an unlinked transcript serves bounded concurrent pages and verified citations after eviction", async t => {
  const path = join(await tempDir(t), "live-transcript.jsonl");
  let handle, opened = 0;
  const log = createTranscript(async () => {
    opened++;
    handle = await open(path + ".log", "wx+", 0o600);
    await unlink(path + ".log");
    return handle;
  });
  t.after(() => log.close());
  const batch = start => Array.from({ length: 100 }, (_, i) => ({
    seq: start + i, segment: 1, line: start + i, elapsedMs: (start + i - 1) * 250,
    text: "文字".repeat(200), native: start + i === 1 ? undefined : "{}",
  }));
  for (let i = 1; i < 2000; i += 100) await log.append(batch(i));
  const [early, later] = await Promise.all([log.page(0, 100), log.page(1700, 50), log.append(batch(2001))]);
  assert.equal(early[0].seq, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(early)) < 50 * 1024);
  assert.equal(later[0].seq, 1701);
  const previous = await log.page(0, 100, later[0].seq);
  assert.equal(previous.at(-1).seq, 1700);
  assert.equal(log.failed, false);
  assert.equal(log.time(5, new Set()), 1000);
  assert.equal(log.time(1, new Set()), undefined);
  assert.equal(log.time(5, new Set([1])), undefined);
  assert.equal(log.time(2101, new Set()), undefined);
  assert.equal(opened, 1);
  assert.equal((await handle.stat()).nlink, 0);
  await log.close();
  assert.equal(handle.fd, -1);
  assert.deepEqual(await log.page(0, 5), []);
});

test("disk failure exposes only available live coverage and never substitutes display text for originals", async () => {
  const log = createTranscript(async () => { throw new Error("ENOSPC"); });
  await log.append(Array.from({ length: 600 }, (_, i) => ({
    seq: i + 1, line: i + 1, segment: 1, elapsedMs: i, text: "会议",
  })));
  assert.equal(log.failed, true);
  assert.equal(log.availableFrom, 101);
  assert.equal((await log.page(0, 50))[0].seq, 101);
  assert.deepEqual(await log.page(0, 50, undefined, true), []);
  await log.append([601, 602, 603].map(seq => ({ seq, line: seq, elapsedMs: 0, segment: 1, text: "会".repeat(10000) })));
  assert.deepEqual((await log.page(600, 50)).map(row => row.seq), [601]);
  assert.deepEqual((await log.page(0, 50, 604)).map(row => row.seq), [603]);
  await log.close();
});

for (const nativeGap of [false, true]) {
  test("verified rows on both sides of a missing event, native gap " + nativeGap, async t => {
    const { path, source } = await fixture(t);
    const rows = [1, 2, 3, 4, 5].map(n => event(n, "原文" + n));
    await writeFile(path, rows.filter(r => !nativeGap || r.line !== 3).map(r => JSON.stringify(r) + "\n").join(""));
    const accepted = [];
    for (const batch of [[1], [2, 4], [5]]) {
      const raw = await source.snapshot(batch.map(n => rows[n - 1]), batch[0] === 5);
      accepted.push(...raw.map(value => JSON.parse(value).line));
    }
    assert.deepEqual(accepted, [1, 2, 4, 5]);
    assert.equal(source.failed, true);
  });
}

test("disk pressure preserves committed evidence and retries the pending batch", async t => {
  const path = join(await tempDir(t), "live-transcript.jsonl");
  const file = await open(path + ".log", "wx+", 0o600);
  const log = createTranscript(async () => file);
  t.after(() => log.close());
  const row = seq => ({ seq, segment: 1, line: seq, text: "原文", native: "{}", elapsedMs: seq * 100 });
  await log.append([row(1)]);
  const write = t.mock.method(file, "write", async () => { throw Error("ENOSPC"); });
  await log.append([row(2)]);
  assert.deepEqual(await log.page(0, 50, undefined, true), [row(1)]);
  assert.equal(log.time(2, new Set()), undefined);
  write.mock.restore();
  await log.append([row(3)]);
  assert.deepEqual(await log.page(0, 50, undefined, true), [row(1), row(2), row(3)]);
  assert.equal(log.failed, false);
});

test("a read fault preserves corrected evidence without restoring full coverage on append", async t => {
  const path = join(await tempDir(t), "live-transcript.jsonl");
  let file;
  const log = createTranscript(async () => file = await open(path + ".log", "w+"));
  t.after(() => log.close());
  const row = seq => ({ seq, segment: 1, line: seq, text: "original", native: "{}", elapsedMs: seq });
  await log.append(Array.from({ length: 501 }, (_, i) => row(i + 1)));
  assert.ok(await log.correct(1, "corrected"));
  const read = t.mock.method(file, "read", async () => { throw Error("EIO"); });
  assert.deepEqual(await log.page(0, 1, undefined, true), []);
  read.mock.restore();
  await log.append([row(502)]);
  assert.equal(log.failed, true);
  assert.equal(log.availableFrom, 3);
  assert.deepEqual(await log.page(0, 1, undefined, true), [{ ...row(1), original: "original", text: "corrected" }]);
  assert.deepEqual(await log.page(500, 2, undefined, true), [row(501), row(502)]);
});
