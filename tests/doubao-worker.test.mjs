import test from "node:test";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineWorker } from "../server/doubao.ts";

const events = channel("paseo.bots.doubao.worker");

for (const [reason, fault] of [
  ["exit", "process.exit(7)"],
  ["signal", "process.kill(process.pid, 'SIGTERM')"],
  ["protocol", "console.log('private malformed text')"],
  ["protocol", "console.log(JSON.stringify({ok:true,id:999,text:'private response'}))"],
  ["timeout", "return"],
]) {
  test(`worker identifies ${reason} and retries on a fresh process`, async t => {
    const root = await mkdtemp(join(tmpdir(), "doubao-worker-"));
    const path = join(root, "worker");
    const received = [];
    const observe = event => received.push(event);
    events.subscribe(observe);
    const worker = offlineWorker(path);
    t.after(async () => {
      await worker.close();
      events.unsubscribe(observe);
      await rm(root, { recursive: true, force: true });
    });
    const install = body => writeFile(path, `#!${process.execPath}
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id,op} = JSON.parse(line);
  if (op === "chunk") { ${body} }
  console.log(JSON.stringify({id,ok:true,text:op === "end" ? "private response" : ""}));
});
`, { mode: 0o700 });
    await install(fault);
    const pcm = Buffer.alloc(640, 27);
    const recognize = async () => {
      await worker.begin();
      await worker.chunk(pcm);
      return worker.end();
    };
    await assert.rejects(recognize(), /engine/);
    assert.equal(received.length, 1);
    const failure = received[0];
    assert.equal(failure.reason, reason);
    assert.equal(failure.op, "chunk");
    if (reason === "exit") assert.equal(failure.code, 7);
    if (reason === "signal") assert.equal(failure.signal, "SIGTERM");
    if (reason === "timeout") {
      assert.ok(failure.elapsedMs >= 4900);
      assert.equal(failure.signal, "SIGKILL");
    }
    await install("");
    assert.equal(await recognize(), "private response");
    assert.equal(await recognize(), "private response");
    await worker.close();
    assert.equal(received.length, 1);
    assert.ok(!JSON.stringify(received).includes("private"));
    assert.ok(!JSON.stringify(received).includes(pcm.toString("base64").slice(0, 12)));
  });
}
