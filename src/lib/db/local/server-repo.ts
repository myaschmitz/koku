import "server-only";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { getCardTitle } from "@/lib/card-utils";
import type {
  Card,
  CardTemplate,
  Deck,
  ReviewLog,
  UserSettings,
} from "@/lib/types";
import { DEFAULT_SETTINGS, pinnedFirst, withDeckCounts } from "../shared";
import type {
  DeckInput,
  DeckOrder,
  Repository,
  ReviewLogInput,
  TemplateInput,
  UpdateOptions,
} from "../repository";
import { blobsDir, getVaultDb } from "./vault";

type Row = Record<string, unknown>;

const nowIso = () => new Date().toISOString();
const newId = () => crypto.randomUUID();

/** SQLite has no boolean, so 0/1 round-trips through these. */
const toBool = (v: unknown) => v === 1 || v === true;
const fromBool = (v: unknown) => (v ? 1 : 0);

function rowToDeck(r: Row): Deck {
  return { ...r, pinned: toBool(r.pinned) } as unknown as Deck;
}

function rowToCard(r: Row): Card {
  return { ...r, suspended: toBool(r.suspended) } as unknown as Card;
}

function rowToSettings(r: Row): UserSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...r,
    vacation_mode: toBool(r.vacation_mode),
  } as unknown as UserSettings;
}

/** Builds `SET a = ?, b = ?` plus values, skipping undefined fields. */
function setClause(fields: Record<string, unknown>, boolKeys: string[] = []) {
  const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
  const assignments = keys.map((k) => `${k} = ?`).join(", ");
  const values = keys.map((k) =>
    boolKeys.includes(k) ? fromBool(fields[k]) : (fields[k] as never),
  );
  return { assignments, values, keys };
}

export function createLocalRepository(): Repository {
  const db = () => getVaultDb();

  function deckOrderSql(order: DeckOrder) {
    return order === "name"
      ? "ORDER BY name ASC"
      : "ORDER BY created_at DESC";
  }

  const cards: Repository["cards"] = {
    async listByDeck(deckId) {
      return db()
        .prepare("SELECT * FROM cards WHERE deck_id = ? ORDER BY created_at ASC")
        .all(deckId)
        .map(rowToCard);
    },

    async listAll() {
      return db()
        .prepare("SELECT * FROM cards ORDER BY created_at ASC")
        .all()
        .map(rowToCard);
    },

    async listDue(deckId) {
      const sql = `SELECT * FROM cards
        WHERE suspended = 0 AND due <= ?${deckId ? " AND deck_id = ?" : ""}
        ORDER BY state ASC, due ASC`;
      const args = deckId ? [nowIso(), deckId] : [nowIso()];
      return db().prepare(sql).all(...args).map(rowToCard);
    },

    async get(id) {
      const row = db().prepare("SELECT * FROM cards WHERE id = ?").get(id);
      return row ? rowToCard(row) : null;
    },

    async countByDeck(deckId) {
      const row = db()
        .prepare("SELECT COUNT(*) AS n FROM cards WHERE deck_id = ?")
        .get(deckId) as Row;
      return Number(row?.n ?? 0);
    },

    async findDuplicate(deckId, text, excludeId) {
      const normalized = text.replace(/^\d+[.\-\s]+\s*/, "").trim();
      if (!normalized) return null;

      // ESCAPE keeps user text with % or _ matching literally.
      const escaped = normalized.replace(/[\\%_]/g, (c) => `\\${c}`);
      const sql = `SELECT id, content FROM cards
        WHERE deck_id = ? AND content LIKE ? ESCAPE '\\'
        ${excludeId ? "AND id != ?" : ""} LIMIT 1`;
      const args: unknown[] = [deckId, `%${escaped}%`];
      if (excludeId) args.push(excludeId);

      const row = db().prepare(sql).get(...(args as never[])) as Row | undefined;
      if (!row) return null;
      return { id: String(row.id), title: getCardTitle(String(row.content)) };
    },

    async create(input) {
      const id = input.id ?? newId();
      const ts = nowIso();
      db()
        .prepare(
          `INSERT INTO cards (id, deck_id, content, stability, difficulty,
             elapsed_days, scheduled_days, reps, lapses, state, suspended, due,
             last_review, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          input.deck_id,
          input.content,
          input.stability ?? 0,
          input.difficulty ?? 0,
          input.elapsed_days ?? 0,
          input.scheduled_days ?? 0,
          input.reps ?? 0,
          input.lapses ?? 0,
          input.state ?? 0,
          fromBool(input.suspended),
          input.due ?? ts,
          input.last_review ?? null,
          ts,
          ts,
        );
      return (await this.get(id))!;
    },

    async createMany(inputs) {
      if (inputs.length === 0) return;
      const conn = db();
      conn.exec("BEGIN");
      try {
        for (const input of inputs) await this.create(input);
        conn.exec("COMMIT");
      } catch (err) {
        conn.exec("ROLLBACK");
        throw err;
      }
    },

    async update(id, fields, opts?: UpdateOptions) {
      const { assignments, values } = setClause({ ...fields }, ["suspended"]);
      if (!assignments) return;

      const guard = opts?.ifUnmodifiedSince ? " AND updated_at <= ?" : "";
      const args = [...values, nowIso(), id];
      if (opts?.ifUnmodifiedSince) args.push(opts.ifUnmodifiedSince);

      db()
        .prepare(
          `UPDATE cards SET ${assignments}, updated_at = ? WHERE id = ?${guard}`,
        )
        .run(...(args as never[]));
    },

    async updateMany(ids, fields) {
      if (ids.length === 0) return;
      const { assignments, values } = setClause({ ...fields }, ["suspended"]);
      if (!assignments) return;

      const holes = ids.map(() => "?").join(",");
      db()
        .prepare(
          `UPDATE cards SET ${assignments}, updated_at = ? WHERE id IN (${holes})`,
        )
        .run(...([...values, nowIso(), ...ids] as never[]));
    },

    async remove(id) {
      db().prepare("DELETE FROM cards WHERE id = ?").run(id);
    },

    async removeMany(ids) {
      if (ids.length === 0) return;
      const holes = ids.map(() => "?").join(",");
      db().prepare(`DELETE FROM cards WHERE id IN (${holes})`).run(...ids);
    },
  };

  return {
    cards,

    decks: {
      async list(order = "recent") {
        return db()
          .prepare(`SELECT * FROM decks ${deckOrderSql(order)}`)
          .all()
          .map(rowToDeck);
      },

      async listWithCounts(order = "recent") {
        const decks = await this.list(order);
        const countable = (
          db()
            .prepare("SELECT deck_id, state, suspended, due FROM cards")
            .all() as Row[]
        ).map((r) => ({ ...r, suspended: toBool(r.suspended) }));
        return pinnedFirst(withDeckCounts(decks, countable as never));
      },

      async get(id) {
        const row = db().prepare("SELECT * FROM decks WHERE id = ?").get(id);
        return row ? rowToDeck(row) : null;
      },

      async create(input: DeckInput) {
        const id = newId();
        const ts = nowIso();
        db()
          .prepare(
            `INSERT INTO decks (id, name, description, created_at, updated_at)
             VALUES (?,?,?,?,?)`,
          )
          .run(id, input.name, input.description ?? null, ts, ts);
        return (await this.get(id))!;
      },

      async update(id, fields) {
        const { assignments, values } = setClause({ ...fields }, ["pinned"]);
        if (!assignments) return;
        db()
          .prepare(
            `UPDATE decks SET ${assignments}, updated_at = ? WHERE id = ?`,
          )
          .run(...([...values, nowIso(), id] as never[]));
      },

      async remove(id) {
        db().prepare("DELETE FROM decks WHERE id = ?").run(id);
      },
    },

    reviewLogs: {
      async create(input: ReviewLogInput) {
        db()
          .prepare(
            `INSERT INTO review_logs
               (id, card_id, rating, state, reviewed_at, elapsed_days, scheduled_days)
             VALUES (?,?,?,?,?,?,?)`,
          )
          .run(
            newId(),
            input.card_id,
            input.rating,
            input.state,
            nowIso(),
            input.elapsed_days ?? null,
            input.scheduled_days ?? null,
          );
      },

      async latestForCard(cardId) {
        const row = db()
          .prepare(
            `SELECT * FROM review_logs WHERE card_id = ?
             ORDER BY reviewed_at DESC LIMIT 1`,
          )
          .get(cardId);
        return (row as unknown as ReviewLog) ?? null;
      },

      async remove(id) {
        db().prepare("DELETE FROM review_logs WHERE id = ?").run(id);
      },
    },

    settings: {
      async get() {
        const row = db()
          .prepare("SELECT * FROM user_settings WHERE id = 1")
          .get() as Row;
        return rowToSettings(row ?? {});
      },

      async update(fields) {
        // id/user_id are not user-writable columns here.
        const { user_id: _u, ...rest } = fields as Record<string, unknown>;
        void _u;
        const { assignments, values } = setClause(rest, ["vacation_mode"]);
        if (!assignments) return;
        db()
          .prepare(
            `UPDATE user_settings SET ${assignments}, updated_at = ? WHERE id = 1`,
          )
          .run(...([...values, nowIso()] as never[]));
      },
    },

    templates: {
      async list() {
        return db()
          .prepare("SELECT * FROM card_templates ORDER BY created_at ASC")
          .all() as unknown as CardTemplate[];
      },

      async create(input: TemplateInput) {
        const id = newId();
        const ts = nowIso();
        db()
          .prepare(
            `INSERT INTO card_templates (id, name, content, icon, created_at, updated_at)
             VALUES (?,?,?,?,?,?)`,
          )
          .run(id, input.name, input.content, input.icon ?? "file", ts, ts);
        return db()
          .prepare("SELECT * FROM card_templates WHERE id = ?")
          .get(id) as unknown as CardTemplate;
      },

      async remove(id) {
        db().prepare("DELETE FROM card_templates WHERE id = ?").run(id);
      },
    },

    // Blobs are handled by dedicated route handlers; these are the
    // server-side primitives they call.
    blobs: {
      async put() {
        throw new Error("Use the blob route handler to upload files");
      },
      url(key) {
        return `/api/local/blob/${key}`;
      },
      async copy(key) {
        // Content-addressed: a duplicate references the same bytes.
        return key;
      },
    },

    maintenance: {
      async endVacationMode() {
        const conn = db();
        const row = conn
          .prepare("SELECT vacation_started_at FROM user_settings WHERE id = 1")
          .get() as Row;

        conn.exec("BEGIN");
        try {
          const startedAt = row?.vacation_started_at as string | null;
          if (startedAt) {
            const shiftMs = Date.now() - new Date(startedAt).getTime();
            for (const c of conn
              .prepare("SELECT id, due FROM cards WHERE suspended = 0")
              .all() as Row[]) {
              const due = new Date(
                new Date(String(c.due)).getTime() + shiftMs,
              ).toISOString();
              conn
                .prepare("UPDATE cards SET due = ? WHERE id = ?")
                .run(due, c.id as string);
            }
          }
          conn
            .prepare(
              `UPDATE user_settings
                 SET vacation_mode = 0, vacation_started_at = NULL, updated_at = ?
               WHERE id = 1`,
            )
            .run(nowIso());
          conn.exec("COMMIT");
        } catch (err) {
          conn.exec("ROLLBACK");
          throw err;
        }
      },

      async deleteAllData() {
        const conn = db();
        conn.exec(`
          DELETE FROM review_logs;
          DELETE FROM cards;
          DELETE FROM decks;
          DELETE FROM card_templates;
          DELETE FROM user_settings;
        `);
        conn.exec("INSERT OR IGNORE INTO user_settings (id) VALUES (1)");
        rmSync(blobsDir(), { recursive: true, force: true });
        mkdirSync(blobsDir(), { recursive: true });
      },
    },
  };
}

// ── Blob storage (content-addressed) ──────────────────────────────────

function blobPath(key: string) {
  // Keys look like "<sha256>.<ext>"; shard by the first two chars.
  return path.join(blobsDir(), key.slice(0, 2), key);
}

/** Stores bytes under their own hash and returns the key. */
export function putBlob(bytes: Buffer, ext: string): string {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const key = `${hash}.${ext}`;
  const target = blobPath(key);
  if (!existsSync(target)) {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  return key;
}

export function readBlob(key: string): Buffer | null {
  // Reject anything that isn't a bare hash-and-extension filename.
  if (!/^[a-f0-9]{64}\.[a-z0-9]{1,5}$/.test(key)) return null;
  const target = blobPath(key);
  return existsSync(target) ? readFileSync(target) : null;
}
