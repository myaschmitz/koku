import "server-only";
import { appendFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** Entities in the log. These map one-to-one onto the cache's tables. */
export type Entity = "deck" | "card" | "review_log" | "card_template" | "settings";
export type OpKind = "create" | "update" | "delete";

export interface Op {
  id: string;
  device: string;
  ts: string;
  /** Logical clock; the primary sort key for the merge fold. */
  lamport: number;
  entity: Entity;
  op: OpKind;
  key: string;
  /** Sparse for updates — only the fields that actually changed. */
  fields?: Record<string, unknown>;
}

/** An op before the log assigns it an identity. */
export type OpInput = Pick<Op, "entity" | "op" | "key"> & {
  fields?: Record<string, unknown>;
};

export interface EntitySpec {
  table: string;
  /** Writable columns. Anything else in `fields` is ignored, so a newer Koku's ops degrade gracefully. */
  columns: readonly string[];
  /** Columns a row cannot be created without, and which have no usable default. */
  required: readonly string[];
  /** Values used when an update arrives before its create and a skeleton row must stand in. */
  skeleton: Record<string, unknown>;
  /**
   * Referential guard, checked before the row is touched. Only valid where the
   * pointer is immutable, since a mutable one would make the guard's answer
   * depend on fold order.
   */
  parent?: { entity: Entity; column: string };
  /** Settings is a fixed singleton row and is never tombstoned. */
  deletable: boolean;
}

export const ENTITY_SPECS: Record<Entity, EntitySpec> = {
  deck: {
    table: "decks",
    columns: ["name", "description", "pinned", "created_at", "updated_at"],
    required: [],
    skeleton: { name: "" },
    deletable: true,
  },
  card: {
    table: "cards",
    columns: [
      "deck_id",
      "content",
      "stability",
      "difficulty",
      "elapsed_days",
      "scheduled_days",
      "reps",
      "lapses",
      "state",
      "suspended",
      "due",
      "last_review",
      "created_at",
      "updated_at",
    ],
    required: ["deck_id"],
    skeleton: {},
    // No parent guard: which deck a card belongs to is itself decided by the
    // merge, so refusing an op because the deck is missing or deleted would
    // make the fold depend on arrival order. Card ops always apply; a card
    // whose deck does not exist is simply not part of the collection, and
    // becomes part of it again if a later op moves it somewhere that is.
    deletable: true,
  },
  review_log: {
    table: "review_logs",
    columns: [
      "card_id",
      "rating",
      "state",
      "reviewed_at",
      "elapsed_days",
      "scheduled_days",
    ],
    required: ["card_id", "rating", "state"],
    skeleton: {},
    parent: { entity: "card", column: "card_id" },
    deletable: true,
  },
  card_template: {
    table: "card_templates",
    columns: ["name", "content", "icon", "created_at", "updated_at"],
    required: [],
    skeleton: { name: "" },
    deletable: true,
  },
  settings: {
    table: "user_settings",
    columns: [
      "again_interval_hours",
      "hard_interval_hours",
      "good_interval_hours",
      "easy_interval_hours",
      "max_new_cards_per_day",
      "wrap_up_count",
      "theme",
      "accent_color",
      "font_size",
      "font_family",
      "default_template",
      "vacation_mode",
      "vacation_started_at",
      "created_at",
      "updated_at",
    ],
    required: [],
    skeleton: {},
    deletable: false,
  },
};

/** The single settings row, addressed by a fixed key in the log. */
export const SETTINGS_KEY = "1";

const OP_KINDS = new Set<string>(["create", "update", "delete"]);

/**
 * Total order for the fold: `(lamport, ts, device)`. Every device sorts the
 * same ops the same way, so they converge no matter what order files arrive in.
 */
export function compareOps(a: Op, b: Op): number {
  return (
    a.lamport - b.lamport ||
    (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0) ||
    (a.device < b.device ? -1 : a.device > b.device ? 1 : 0)
  );
}

/** Parses one log line, returning null for anything malformed rather than throwing. */
export function parseOpLine(line: string): Op | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  const o = raw as Record<string, unknown>;
  if (
    typeof o.id !== "string" ||
    typeof o.device !== "string" ||
    typeof o.ts !== "string" ||
    typeof o.lamport !== "number" ||
    !Number.isFinite(o.lamport) ||
    typeof o.key !== "string" ||
    typeof o.entity !== "string" ||
    typeof o.op !== "string" ||
    !OP_KINDS.has(o.op) ||
    !(o.entity in ENTITY_SPECS)
  ) {
    return null;
  }

  const fields =
    o.fields && typeof o.fields === "object" && !Array.isArray(o.fields)
      ? (o.fields as Record<string, unknown>)
      : undefined;

  return {
    id: o.id,
    device: o.device,
    ts: o.ts,
    lamport: o.lamport,
    entity: o.entity as Entity,
    op: o.op as OpKind,
    key: o.key,
    fields,
  };
}

export function serializeOp(op: Op): string {
  return `${JSON.stringify(op)}\n`;
}

// ── Segments ──────────────────────────────────────────────────────────

/** Rotating at 1 MiB keeps each individual upload small and quick to sync. */
export const SEGMENT_MAX_BYTES = 1024 * 1024;

const segmentName = (n: number) => `${String(n).padStart(6, "0")}.jsonl`;

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Lists every op file in the vault, in a deliberately loose way: sync services
 * leave artifacts like `000002 (1).jsonl` and `000002.conflict.jsonl` behind,
 * and those hold real ops. Ordering here is only a hint — the fold sorts.
 */
export function listOpFiles(opsDir: string): string[] {
  let devices: string[];
  try {
    devices = readdirSync(opsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const device of devices) {
    let names: string[];
    try {
      names = readdirSync(path.join(opsDir, device))
        .filter((n) => n.toLowerCase().endsWith(".jsonl"))
        .sort();
    } catch {
      continue;
    }
    for (const name of names) files.push(path.join(device, name));
  }
  return files;
}

/** Highest segment number already present in this device's directory. */
function currentSegment(dir: string): number {
  let highest = 1;
  try {
    for (const name of readdirSync(dir)) {
      const match = /^(\d{6})/.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
  } catch {
    // Directory does not exist yet; segment 1 it is.
  }
  return highest;
}

/**
 * Appends ops to this device's current segment, rotating when it grows past the
 * threshold. Only this device ever writes under `ops/<device-id>/`, so no lock
 * is needed and the sync service never sees two writers on one file.
 */
export function appendOps(opsDir: string, device: string, ops: Op[]): string {
  const dir = path.join(opsDir, device);
  mkdirSync(dir, { recursive: true });

  let segment = currentSegment(dir);
  if (sizeOf(path.join(dir, segmentName(segment))) >= SEGMENT_MAX_BYTES) {
    segment += 1;
  }

  const file = path.join(dir, segmentName(segment));
  // One O_APPEND write for the whole batch: a reader either sees all of these
  // bytes or none of them.
  appendFileSync(file, ops.map(serializeOp).join(""));
  return path.join(device, segmentName(segment));
}
