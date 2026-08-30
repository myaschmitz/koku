import "server-only";
import { closeSync, openSync, readSync, statSync, watch } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { applyOp } from "./apply";
import { compareOps, listOpFiles, parseOpLine, type Op } from "./oplog";

export interface IngestResult {
  applied: number;
  /** Ops whose parent row has not arrived yet; retried on every later ingest. */
  pending: string[];
  /** Lines that did not parse. Skipped rather than aborting the whole file. */
  malformed: number;
}

type Row = Record<string, unknown>;

interface FileDelta {
  path: string;
  offset: number;
  ops: Op[];
  malformed: number;
}

/** Reads the bytes a file has grown by, stopping at the last complete line. */
function readDelta(file: string, from: number, to: number) {
  const length = to - from;
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(file, "r");
  try {
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, from + read);
      if (n <= 0) break;
      read += n;
    }
    const text = buffer.subarray(0, read).toString("utf8");
    // A torn tail is normal: a sync daemon may be mid-copy. Leave it for later.
    const end = text.lastIndexOf("\n");
    if (end === -1) return { ops: [] as Op[], consumed: 0, malformed: 0 };

    const complete = text.slice(0, end + 1);
    const ops: Op[] = [];
    let malformed = 0;
    for (const line of complete.split("\n")) {
      if (!line.trim()) continue;
      const op = parseOpLine(line);
      if (op) ops.push(op);
      else malformed++;
    }
    return { ops, consumed: Buffer.byteLength(complete, "utf8"), malformed };
  } finally {
    closeSync(fd);
  }
}

function collectDeltas(db: DatabaseSync, opsDir: string): FileDelta[] {
  const watermark = db.prepare(
    "SELECT offset FROM ingest_files WHERE path = ?",
  );
  const deltas: FileDelta[] = [];

  for (const rel of listOpFiles(opsDir)) {
    const abs = path.join(opsDir, rel);
    try {
      const size = statSync(abs).size;
      const row = watermark.get(rel) as Row | undefined;
      // A file that shrank was replaced by the sync service; replay it whole.
      // Re-applying is free because the fold is idempotent.
      let offset = Number(row?.offset ?? 0);
      if (offset > size) offset = 0;
      if (offset === size) continue;

      const { ops, consumed, malformed } = readDelta(abs, offset, size);
      deltas.push({ path: rel, offset: offset + consumed, ops, malformed });
    } catch {
      // Unreadable file (placeholder, permissions, vanished mid-scan): skip it
      // and pick it up on the next pass.
      continue;
    }
  }
  return deltas;
}

function loadPending(db: DatabaseSync): Op[] {
  return (db.prepare("SELECT json FROM pending_ops").all() as Row[])
    .map((r) => parseOpLine(String(r.json)))
    .filter((op): op is Op => op !== null);
}

/**
 * Folds every op the cache has not seen yet into it.
 *
 * Ingestion is incremental: each file carries a byte watermark, so a study
 * session on another device costs one short read rather than a full replay.
 */
export function ingestVault(db: DatabaseSync, opsDir: string): IngestResult {
  const deltas = collectDeltas(db, opsDir);
  const pendingBefore = loadPending(db);
  if (deltas.length === 0 && pendingBefore.length === 0) {
    return { applied: 0, pending: [], malformed: 0 };
  }

  // Dedupe by op id: sync artifacts like `000002 (1).jsonl` duplicate lines
  // wholesale.
  const byId = new Map<string, Op>();
  for (const op of pendingBefore) byId.set(op.id, op);
  for (const delta of deltas) for (const op of delta.ops) byId.set(op.id, op);

  let batch = [...byId.values()].sort(compareOps);
  const malformed = deltas.reduce((n, d) => n + d.malformed, 0);
  let applied = 0;

  db.exec("BEGIN");
  try {
    let progress = true;
    while (batch.length > 0 && progress) {
      progress = false;
      const retry: Op[] = [];
      for (const op of batch) {
        let result: ReturnType<typeof applyOp>;
        try {
          result = applyOp(db, op);
        } catch (err) {
          // One unapplicable op must never wedge the whole log: a single bad
          // line would otherwise fail every future ingest, including a cold
          // rebuild, and the app could not start.
          console.error(`[koku] dropping op ${op.id} (${op.entity}/${op.op}):`, err);
          result = "skipped";
        }
        if (result === "pending") retry.push(op);
        else {
          if (result === "applied") applied++;
          progress = true;
        }
      }
      batch = retry;
    }

    const stillPending = new Set(batch.map((op) => op.id));
    for (const id of byId.keys()) {
      if (!stillPending.has(id)) {
        db.prepare("DELETE FROM pending_ops WHERE op_id = ?").run(id);
      }
    }
    for (const op of batch) {
      db.prepare(
        "INSERT OR REPLACE INTO pending_ops (op_id, json) VALUES (?, ?)",
      ).run(op.id, JSON.stringify(op));
    }

    for (const delta of deltas) {
      db.prepare(
        `INSERT INTO ingest_files (path, offset) VALUES (?, ?)
         ON CONFLICT(path) DO UPDATE SET offset = excluded.offset`,
      ).run(delta.path, delta.offset);
    }

    let highest = 0;
    for (const op of byId.values()) {
      if (op.lamport > highest) highest = op.lamport;
    }
    db.prepare(
      `INSERT INTO meta (key, value) VALUES ('lamport', ?)
       ON CONFLICT(key) DO UPDATE SET value = ?
       WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
    ).run(String(highest), String(highest));

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return { applied, pending: batch.map((op) => op.id), malformed };
}

const lastIngest = new WeakMap<DatabaseSync, number>();
const INGEST_INTERVAL_MS = 1000;

/**
 * Rescans the vault unless it was just checked. `fs.watch` misses events on
 * some network and synced filesystems, so reads poll cheaply as a backstop.
 */
export function ensureIngested(db: DatabaseSync, opsDir: string): void {
  const now = Date.now();
  if (now - (lastIngest.get(db) ?? 0) < INGEST_INTERVAL_MS) return;
  lastIngest.set(db, now);
  try {
    ingestVault(db, opsDir);
  } catch (err) {
    console.error("[koku] vault ingest failed:", err);
  }
}

/** Picks up another device's ops as soon as the sync client lands them. */
export function watchVault(db: DatabaseSync, opsDir: string): () => void {
  let timer: NodeJS.Timeout | null = null;

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      lastIngest.set(db, Date.now());
      try {
        ingestVault(db, opsDir);
      } catch (err) {
        console.error("[koku] vault ingest failed:", err);
      }
    }, 150);
    timer.unref?.();
  };

  try {
    const watcher = watch(
      opsDir,
      { recursive: true, persistent: false },
      schedule,
    );
    watcher.on("error", () => watcher.close());
    return () => {
      if (timer) clearTimeout(timer);
      watcher.close();
    };
  } catch {
    // Watching is an optimisation; the polling backstop still works.
    return () => {};
  }
}
