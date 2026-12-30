import { readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type TranscriptRow = {
  seq: number; segment: number; line: number; elapsedMs: number; text: string; original?: string; source?: "mic" | "system"; native?: string;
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

async function writeAt(file: FileHandle, data: Buffer, position: number) {
  let offset = 0;
  while (offset < data.length) {
    const result = await file.write(data, offset, data.length - offset, position + offset);
    if (!result.bytesWritten) throw Error("Incomplete write");
    offset += result.bytesWritten;
  }
}

export function createTranscript(openFile: () => Promise<FileHandle> = privateFile) {
  let file: FileHandle | undefined;
  let closed = false;
  let failed = false;
  let readFailed = false;
  let count = 0;
  let chars = 0;
  const recent: TranscriptRow[] = [];
  let index: FileHandle | undefined;
  let edits: FileHandle | undefined;
  const slot = 4096;
  let position = 0;
  let committed = 0;
  let pending: TranscriptRow[] = [];

  const stride = 24;

  function time(seq: number, rejected: Set<number>) {
    if (!index || closed || !Number.isSafeInteger(seq) || seq < 1 || seq > committed) return;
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
    const revisions = edits;
    edits = undefined;
    await revisions?.close().catch(() => { failed = true; });
    const offsets = index;
    index = undefined;
    await offsets?.close().catch(() => { failed = true; });
    await handle?.close().catch(() => { failed = true; });
  }

  // The meeting's capture queue awaits each append before polling the next page.
  async function append(rows: TranscriptRow[]) {
    if (closed || (!rows.length && !pending.length)) return;
    if (committed + pending.length === count) {
      const batch = pending.concat(rows);
      let offset = position;
      try {
        file ??= await openFile();
        index ??= await privateFile();
        if (closed) return await release();
        let chunk = "";
        let size = 0;
        const entries = Buffer.alloc(stride * batch.length);
        for (const [i, row] of batch.entries()) {
          const line = JSON.stringify(row) + "\n";
          const length = Buffer.byteLength(line);
          if (size && size + length > writeBytes) {
            await writeAt(file, Buffer.from(chunk), offset - size);
            chunk = "";
            size = 0;
          }
          chunk += line;
          size += length;
          offset += length;
          entries.writeDoubleLE(offset, i * stride);
          entries.writeDoubleLE(row.elapsedMs, i * stride + 8);
          entries.writeDoubleLE(row.native ? row.segment : 0, i * stride + 16);
        }
        await writeAt(file, Buffer.from(chunk), offset - size);
        await writeAt(index, entries, committed * stride);
        position = offset;
        committed += batch.length;
        pending = [];
        failed = readFailed;
      } catch {
        failed = true;
        pending = !closed && batch.length <= 500 && batch.reduce((n, row) => n + row.text.length + (row.native?.length ?? 0), 0) <= 32000
          ? batch : [];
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
    count = rows.at(-1)?.seq ?? count;
  }

  function availableFrom() {
    return failed ? recent[0]?.seq ?? 1 : 1;
  }

  async function originalPage(after: number, limit: number, before?: number, fromFile = false): Promise<TranscriptRow[]> {
    if (closed || !count) return [];
    const first = recent[0].seq;
    const end = before === undefined ? Math.min(count, after + limit) : Math.min(count, before - 1);
    let start = before === undefined ? after : Math.max(0, end - limit);
    if (end <= start) return [];
    if (file && index && (!failed || (fromFile && after < committed))) {
      try {
        let stop = Math.min(end, committed);
        const base = Math.max(0, start - 1);
        const entries = Buffer.alloc((stop - base) * stride);
        const result = await index.read(entries, 0, entries.length, base * stride);
        if (result.bytesRead !== entries.length) throw Error("Incomplete index");
        const offset = (seq: number) => seq ? entries.readDoubleLE((seq - base - 1) * stride) : 0;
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
        readFailed = true;
        failed = true;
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

  async function correct(seq: number, text: string) {
    if (closed || failed || seq < 1 || seq > committed || !text || Buffer.byteLength(text) >= slot) return false;
    edits ??= await privateFile();
    if (closed) { await release(); return false; }
    const data = Buffer.alloc(slot);
    data.write(text);
    await writeAt(edits, data, (seq - 1) * slot);
    return true;
  }

  async function page(after: number, limit: number, before?: number, fromFile = false): Promise<TranscriptRow[]> {
    const rows = await originalPage(after, limit, before, fromFile);
    if (closed) return [];
    if (!edits || !rows.length) return rows;
    const data = Buffer.alloc(rows.length * slot);
    await edits.read(data, 0, data.length, (rows[0].seq - 1) * slot);
    let bytes = 0;
    for (let i = 0; i < rows.length; i++) {
      const j = before === undefined ? i : rows.length - i - 1;
      const start = j * slot;
      if (data[start]) {
        const text = data.toString("utf8", start, data.indexOf(0, start));
        if (text !== rows[j].text) rows[j] = { ...rows[j], original: rows[j].text, text };
      }
      bytes += Buffer.byteLength(JSON.stringify(rows[j])) + 1;
      if (i && bytes > pageBytes) return before === undefined ? rows.slice(0, i) : rows.slice(-i);
    }
    return rows;
  }

  async function close() {
    closed = true;
    recent.length = 0;
    pending = [];
    await release();
  }

  return { time, append, page, correct, close, get committed() { return committed; }, get count() { return count; }, get last() { return recent.at(-1); },
    get availableFrom() { return availableFrom(); }, get failed() { return failed; } };
}
