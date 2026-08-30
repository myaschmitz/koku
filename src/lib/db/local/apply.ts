import "server-only";
import type { DatabaseSync } from "node:sqlite";
import {
  ENTITY_SPECS,
  SETTINGS_KEY,
  type Entity,
  type EntitySpec,
  type Op,
} from "./oplog";

/**
 * `pending` means the op is well-formed but its parent row has not arrived yet
 * — sync services do deliver a device's segments out of order. It is buffered
 * and retried after every later ingest.
 */
export type ApplyResult = "applied" | "skipped" | "pending";

type Row = Record<string, unknown>;

/**
 * SQLite binds null, numbers and strings. Anything else in an op — a nested
 * object from a corrupted line, or a type a future Koku uses — is dropped, so
 * one odd value costs one field instead of wedging the whole log.
 */
function toSqlite(value: unknown): unknown | undefined {
  if (value === null || typeof value === "number" || typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  return undefined;
}

/** Newer wins, comparing the same `(lamport, ts, device)` triple the fold sorts by. */
function isNewer(op: Op, row: Row | undefined): boolean {
  if (!row) return true;
  const lamport = Number(row.lamport);
  if (op.lamport !== lamport) return op.lamport > lamport;
  const ts = String(row.ts);
  if (op.ts !== ts) return op.ts > ts;
  return op.device > String(row.device);
}

function tombstoneOf(db: DatabaseSync, entity: Entity, key: string) {
  return db
    .prepare("SELECT lamport, ts, device FROM tombstones WHERE entity = ? AND key = ?")
    .get(entity, key) as Row | undefined;
}

function rowExists(db: DatabaseSync, table: string, key: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(key) !== undefined
  );
}

/**
 * Folds one op into the cache.
 *
 * The fold is order-independent and idempotent: every column carries the stamp
 * of the op that last wrote it, and a write only lands if its own stamp is
 * newer. Re-ingesting a segment, or receiving a device's ops long after a peer's
 * later edits, therefore cannot change the outcome.
 */
export function applyOp(db: DatabaseSync, op: Op): ApplyResult {
  const spec = ENTITY_SPECS[op.entity];
  if (!spec) return "skipped";
  if (op.entity === "settings" && op.key !== SETTINGS_KEY) return "skipped";

  if (op.op === "delete") return applyDelete(db, spec, op);
  return applyWrite(db, spec, op);
}

function applyDelete(db: DatabaseSync, spec: EntitySpec, op: Op): ApplyResult {
  if (!spec.deletable) return "skipped";

  const existing = tombstoneOf(db, op.entity, op.key);
  if (!isNewer(op, existing)) return "skipped";

  db.prepare(
    `INSERT INTO tombstones (entity, key, lamport, ts, device) VALUES (?,?,?,?,?)
     ON CONFLICT(entity, key) DO UPDATE SET lamport = excluded.lamport,
       ts = excluded.ts, device = excluded.device`,
  ).run(op.entity, op.key, op.lamport, op.ts, op.device);

  // Tombstones are absolute rather than KeePass's "newest write wins": once a
  // record is deleted, no op can bring it back. Ids are UUIDs, so a legitimate
  // later create can never reuse a tombstoned key.
  db.prepare(`DELETE FROM ${spec.table} WHERE id = ?`).run(op.key);
  db.prepare("DELETE FROM field_stamps WHERE entity = ? AND key = ?").run(
    op.entity,
    op.key,
  );
  return "applied";
}

function applyWrite(db: DatabaseSync, spec: EntitySpec, op: Op): ApplyResult {
  if (tombstoneOf(db, op.entity, op.key)) return "skipped";

  const fields: Row = {};
  for (const [key, value] of Object.entries(op.fields ?? {})) {
    if (!spec.columns.includes(key)) continue;
    const bound = toSqlite(value);
    if (bound !== undefined) fields[key] = bound;
  }

  const exists = rowExists(db, spec.table, op.key);

  if (spec.parent) {
    // The op's own value first: an op that moves a card to another deck must be
    // checked against the deck it is moving to, not the one it is leaving.
    const parentKey = (fields[spec.parent.column] ??
      (exists
        ? (
            db
              .prepare(
                `SELECT ${spec.parent.column} AS p FROM ${spec.table} WHERE id = ?`,
              )
              .get(op.key) as Row
          ).p
        : undefined)) as string | undefined;

    if (!parentKey) return "pending";
    const parentSpec = ENTITY_SPECS[spec.parent.entity];
    if (!rowExists(db, parentSpec.table, parentKey)) {
      // A deleted parent is final; an absent one may still be in transit.
      return tombstoneOf(db, spec.parent.entity, parentKey) ? "skipped" : "pending";
    }
  }

  if (!exists) {
    const missing = spec.required.filter((c) => fields[c] === undefined);
    if (missing.length > 0) return "pending";

    const seed: Row = { ...spec.skeleton };
    for (const c of spec.required) seed[c] = fields[c];

    const cols = Object.keys(seed);
    const columnList = ["id", ...cols].join(", ");
    const holes = ["?", ...cols.map(() => "?")].join(",");
    db.prepare(
      `INSERT INTO ${spec.table} (${columnList}) VALUES (${holes})`,
    ).run(op.key, ...(cols.map((c) => seed[c]) as never[]));
    // Skeleton values are deliberately left unstamped, so the real create op
    // still wins for them whenever it turns up.
  }

  const stampOf = db.prepare(
    "SELECT lamport, ts, device FROM field_stamps WHERE entity = ? AND key = ? AND field = ?",
  );
  const writeStamp = db.prepare(
    `INSERT INTO field_stamps (entity, key, field, lamport, ts, device) VALUES (?,?,?,?,?,?)
     ON CONFLICT(entity, key, field) DO UPDATE SET lamport = excluded.lamport,
       ts = excluded.ts, device = excluded.device`,
  );

  let wrote = false;
  for (const [field, value] of Object.entries(fields)) {
    const current = stampOf.get(op.entity, op.key, field) as Row | undefined;
    if (!isNewer(op, current)) continue;

    db.prepare(`UPDATE ${spec.table} SET ${field} = ? WHERE id = ?`).run(
      value as never,
      op.key,
    );
    writeStamp.run(op.entity, op.key, field, op.lamport, op.ts, op.device);
    wrote = true;
  }

  return wrote || !exists ? "applied" : "skipped";
}
