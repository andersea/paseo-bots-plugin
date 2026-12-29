import { readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type TranscriptRow = {
  seq: number; segment: number; line: number; elapsedMs: number; text: string; source?: "mic" | "system"; native?: string;
};

async function privateFile() {
  const path = join(tmpdir(), "paseo-minutes-" + randomUUID() + ".jsonl");
  const file = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    return file;
  } catch (error) {
    await file.close();
    await unlink(path).catch(() => undefined);
    throw error;
  }
}

const pageBytes = 48 * 1024;
const writeBytes = 128 * 1024;

export function createTranscript(openFile: () => Promise<FileHandle> = privateFile) {
  let file: FileHandle | undefined;
  let closed = false;
  let failed = false;
  let count = 0;
  let chars = 0;
  const recent: TranscriptRow[] = [];
  let index: FileHandle | undefined;
  let position = 0;
  const stride = 24;

  function time(seq: number, rejected: Set<number>) {
    if (!index || closed || failed || !Number.isSafeInteger(seq) || seq < 1 || seq > count) return;
    const entry = Buffer.alloc(stride);
    try {
      if (readSync(index.fd, entry, 0, stride, (seq - 1) * stride) !== stride) return;
      const segment = entry.readDoubleLE(16);
      if (segment && !rejected.has(segment)) return entry.readDoubleLE(8);
    } catch { return; }
  }

  async function release() {
    const handle = file;
    file = undefined;
    const offsets = index;
    index = undefined;
    await offsets?.close().catch(() => { failed = true; });
    await handle?.close().catch(() => { failed = true; });
  }

  // The meeting's capture queue awaits each append before polling the next page.
  async function append(rows: TranscriptRow[]) {
    if (closed || !rows.length) return;
    if (!failed) {
      try {
        file ??= await openFile();
        index ??= await privateFile();
        if (closed) return await release();
        let chunk = "";
        let size = 0;
        const entries = Buffer.alloc(stride * rows.length);
        for (const [i, row] of rows.entries()) {
          const line = JSON.stringify(row) + "\n";
          const length = Buffer.byteLength(line);
          if (size && size + length > writeBytes) {
            await file.writeFile(chunk);
            chunk = "";
            size = 0;
          }
          chunk += line;
          size += length;
          position += length;
          entries.writeDoubleLE(position, i * stride);
          entries.writeDoubleLE(row.elapsedMs, i * stride + 8);
          entries.writeDoubleLE(row.native ? row.segment : 0, i * stride + 16);
        }
        await file.writeFile(chunk);
        await index.writeFile(entries);
      } catch {
        failed = true;
        await release();
      }
    }
    if (closed) return;
    for (const { native: _, ...row } of rows) {
      recent.push(row);
      chars += row.text.length;
      while (recent.length > 500 || (recent.length > 1 && chars > 32000)) {
        const removed = recent.shift()!;
        chars -= removed.text.length;
      }
    }
    count = rows.at(-1)!.seq;
  }

  function availableFrom() {
    return failed ? recent[0]?.seq ?? 1 : 1;
  }

  async function page(after: number, limit: number, before?: number, fromFile = false): Promise<TranscriptRow[]> {
    if (closed || !count) return [];
    const first = recent[0].seq;
    const end = before === undefined ? Math.min(count, after + limit) : Math.min(count, before - 1);
    let start = before === undefined ? after : Math.max(0, end - limit);
    if (end <= start) return [];
    if (file && index && !failed) {
      try {
        const base = Math.max(0, start - 1);
        const entries = Buffer.alloc((end - base) * stride);
        const result = await index.read(entries, 0, entries.length, base * stride);
        if (result.bytesRead !== entries.length) throw Error("Incomplete index");
        const offset = (seq: number) => seq ? entries.readDoubleLE((seq - base - 1) * stride) : 0;
        let stop = end;
        while (stop - start > 1 && offset(stop) - offset(start) > pageBytes) {
          if (before === undefined) stop--;
          else start++;
        }
        if (!fromFile && start >= first - 1 && recent[0]?.seq === first) return recent.slice(start - first + 1, stop - first + 1);
        const position = offset(start);
        const bytes = Buffer.allocUnsafe(offset(stop) - position);
        let filled = 0;
        while (filled < bytes.length) {
          const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, position + filled);
          if (!bytesRead) throw new Error("Incomplete transcript");
          filled += bytesRead;
        }
        const lines = bytes.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line) as TranscriptRow);
        if (lines.length !== stop - start || lines.some((row, i) => row.seq !== start + i + 1)) throw new Error("Invalid transcript");
        return lines;
      } catch {
        if (closed) return [];
        failed = true;
        await release();
      }
    }
    if (fromFile) return [];
    const offset = recent[0]?.seq ?? 1;
    const rows = before === undefined ? recent.slice(Math.max(0, after + 1 - offset), Math.max(0, after + 1 - offset) + limit)
      : recent.slice(Math.max(0, start + 1 - offset), Math.max(0, end + 1 - offset));
    let bytes = 0;
    for (let i = 0; i < rows.length; i++) {
      bytes += Buffer.byteLength(JSON.stringify(rows[before === undefined ? i : rows.length - 1 - i])) + 1;
      if (i && bytes > pageBytes) return before === undefined ? rows.slice(0, i) : rows.slice(-i);
    }
    return rows;
  }

  async function close() {
    closed = true;
    recent.length = 0;
    await release();
  }

  return { time, append, page, close, get count() { return count; }, get last() { return recent.at(-1); },
    get availableFrom() { return availableFrom(); }, get failed() { return failed; } };
}
