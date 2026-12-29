#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";

if (process.argv.includes("--check")) process.exit(0);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
const sources = process.argv.includes("--online") ? ["mic", "system"] : ["mic"];
const audio = sources.map(source => {
  const data = readFileSync(join(process.env.PASEO_BOTS_REPLAY_AUDIO, source + ".wav"));
  const offset = data.indexOf("data");
  if (offset < 0 || data.readUInt32LE(24) !== 16000 || data.readUInt16LE(22) !== 1 || data.readUInt16LE(34) !== 16)
    throw Error("Expected 16 kHz mono PCM16 WAV");
  return data.subarray(offset + 8, offset + 8 + data.readUInt32LE(offset + 4));
});
const start = performance.now();
for (let time = 0; ; time += 20) {
  await wait(Math.max(0, start + time - performance.now()));
  const generation = Math.floor(time / 5000);
  if (!(time % 5000)) console.log(JSON.stringify({ mic: generation % 2 ? "Headset" : "Mac microphone", output: "Headphones" }));
  for (const [index, source] of sources.entries()) {
    const frame = Buffer.alloc(640);
    const offset = time % 5000 * 32;
    if (offset < audio[index].length) audio[index].copy(frame, 0, offset, offset + 640);
    const line = JSON.stringify({ source, generation, time, pcm: frame.toString("base64") });
    if (!process.stdout.write(line + "\n")) await once(process.stdout, "drain");
  }
}
