import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import { extractCwdFromLine, inferProjectPathFromTranscriptPath } from "./projects";
import {
  initialCodexScanState, mightCarryUsage, parseClaudeLine, parseCodexLine, parsePiLine,
  type CodexScanState,
} from "./transcripts";
import type { UsageProviderKind, UsageRecord } from "./types";

export interface TranscriptCheckpoint {
  identity: string;
  offset: number;
  digest: string;
  codex: CodexScanState;
  cwd: string;
}

const SAMPLE_BYTES = 2048;

async function checkpointDigest(file: FileHandle, offset: number): Promise<string> {
  const size = Math.min(offset, SAMPLE_BYTES);
  const buffer = Buffer.alloc(size);
  const hash = createHash("sha256");
  const starts = new Set([0, Math.max(0, Math.floor(offset / 2) - size / 2), offset - size]);
  for (const start of starts) {
    const { bytesRead } = await file.read(buffer, 0, size, Math.floor(start));
    hash.update(buffer.subarray(0, bytesRead));
  }
  return hash.digest("hex");
}

export async function readTranscriptFile(
  path: string,
  provider: UsageProviderKind,
  size: number,
  previous?: { size: number; checkpoint?: TranscriptCheckpoint },
): Promise<{ records: UsageRecord[]; checkpoint: TranscriptCheckpoint; start: number } | null> {
  let file: FileHandle | undefined;
  try {
    file = await open(path, "r");
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < size) return null;
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    const saved = previous?.checkpoint;
    const resume = saved && previous && size > previous.size && saved.identity === identity &&
      saved.offset > 0 && saved.offset <= previous.size &&
      await checkpointDigest(file, saved.offset) === saved.digest;
    const start = resume ? saved.offset : 0;
    let offset = start;
    let position = start;
    let cwd = resume ? saved.cwd : "";
    const codex = resume ? { ...saved.codex } : initialCodexScanState();
    const fallback = basename(path, ".jsonl");
    const records: UsageRecord[] = [];
    let pending: Buffer[] = [];

    if (size > start) {
      const stream = file.createReadStream({ start, end: size - 1, autoClose: false });
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        let lineStart = 0;
        for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, lineStart)) {
          const fragment = chunk.subarray(lineStart, index);
          const line = (pending.length ? Buffer.concat([...pending, fragment]) : fragment).toString("utf8");
          pending = [];
          lineStart = index + 1;
          offset = position + lineStart;
          if (!cwd) cwd = extractCwdFromLine(line);
          if (!mightCarryUsage(line, provider)) continue;
          const record = provider === "codex" ? parseCodexLine(line, codex) :
            provider === "claude" ? parseClaudeLine(line) : parsePiLine(line, fallback);
          if (record) records.push(record);
        }
        if (lineStart < chunk.length) pending.push(chunk.subarray(lineStart));
        position += chunk.length;
      }
    }
    if (position !== size || (await file.stat()).size < size) return null;
    const projectPath = cwd || inferProjectPathFromTranscriptPath(path);
    for (const record of records) record.projectPath = projectPath;
    return {
      records, start,
      checkpoint: { identity, offset, digest: await checkpointDigest(file, offset), codex, cwd },
    };
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => undefined);
  }
}
