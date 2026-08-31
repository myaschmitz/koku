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
import { ensureIngested, ingestVault } from "./ingest";
import { appendOps, SETTINGS_KEY, type Op, type OpInput } from "./oplog";
import { blobsDir, getVault, type VaultContext } from "./vault";

type Row = Record<string, unknown>;

const nowIso = () => new Date().toISOString();
const newId = () => crypto.randomUUID();

/** SQLite has no boolean, so 0/1 round-trips through this on read. */
const toBool = (v: unknown) => v === 1 || v === true;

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

/**
 * A card whose deck has been deleted is kept in the cache — a later op may move
 * it into a deck that still exists — but it is not part of the collection.
 */
const IN_LIVE_DECK = "EXISTS (SELECT 1 FROM decks d WHERE d.id = cards.deck_id)";

/** Drops undefined entries, so update ops stay sparse. */
function defined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, v]) => v !== undefined),
  );
}

export function createLocalRepository(vault?: VaultContext): Repository {
  const ctx = () => vault ?? getVault();

  /** Read handle. Picks up other devices' ops before answering. */
  function db() {
    const v = ctx();
    ensureIngested(v.db, v.opsDir);
    return v.db;
  }

  function nextLamport(v: VaultContext): number {
    const row = v.db
      .prepare("SELECT value FROM meta WHERE key = 'lamport'")
      .get() as Row | undefined;
    return Number(row?.value ?? 0) + 1;
  }

  /**
   * Appends ops to this device's log, then folds them into the cache through
   * the same ingest path remote ops take. The log is written first on purpose:
   * if the process dies in between, the next startup re-ingests and self-heals.
   */
  function commit(inputs: OpInput[], ts = nowIso()): void {
    if (inputs.length === 0) return;
    const v = ctx();
    // Allocate above anything a peer has already landed.
    ensureIngested(v.db, v.opsDir);
    const base = nextLamport(v);
    const ops: Op[] = inputs.map((input, i) => ({
      id: newId(),
      device: v.deviceId,
      ts,
      lamport: base + i,
      ...input,
    }));

    appendOps(v.opsDir, v.deviceId, ops);
    const { pending } = ingestVault(v.db, v.opsDir);

    const stuck = ops.find((op) => pending.includes(op.id));
    if (stuck) {
      throw new Error(
        `Could not apply ${stuck.op} on ${stuck.entity} ${stuck.key}: a parent record is missing`,
      );
    }
  }

  const exists = (table: string, id: string) =>
    db().prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined;

  function requireDeck(deckId: string): void {
    if (!exists("decks", deckId)) throw new Error(`No such deck: ${deckId}`);
  }

  /** Filters a caller's id list down to rows that actually exist. */
  function existingIds(table: string, ids: string[]): string[] {
    const holes = ids.map(() => "?").join(",");
    return (
      db()
        .prepare(`SELECT id FROM ${table} WHERE id IN (${holes})`)
        .all(...(ids as never[])) as Row[]
    ).map((r) => String(r.id));
  }

  function deckOrderSql(order: DeckOrder) {
    return order === "name" ? "ORDER BY name ASC" : "ORDER BY created_at DESC";
  }

  const cards: Repository["cards"] = {
    async listByDeck(deckId) {
      return db()
        .prepare(
          `SELECT * FROM cards WHERE deck_id = ? AND ${IN_LIVE_DECK}
           ORDER BY created_at ASC`,
        )
        .all(deckId)
        .map(rowToCard);
    },

    async listAll() {
      return db()
        .prepare(
          `SELECT * FROM cards WHERE ${IN_LIVE_DECK} ORDER BY created_at ASC`,
        )
        .all()
        .map(rowToCard);
    },

    async listDue(deckId) {
      const sql = `SELECT * FROM cards
        WHERE suspended = 0 AND due <= ? AND ${IN_LIVE_DECK}
        ${deckId ? "AND deck_id = ?" : ""}
        ORDER BY state ASC, due ASC`;
      const args = deckId ? [nowIso(), deckId] : [nowIso()];
      return db().prepare(sql).all(...args).map(rowToCard);
    },

    async get(id) {
      const row = db()
        .prepare(`SELECT * FROM cards WHERE id = ? AND ${IN_LIVE_DECK}`)
        .get(id);
      return row ? rowToCard(row) : null;
    },

    async countByDeck(deckId) {
      const row = db()
        .prepare(
          `SELECT COUNT(*) AS n FROM cards WHERE deck_id = ? AND ${IN_LIVE_DECK}`,
        )
        .get(deckId) as Row;
      return Number(row?.n ?? 0);
    },

    async findDuplicate(deckId, text, excludeId) {
      const normalized = text.replace(/^\d+[.\-\s]+\s*/, "").trim();
      if (!normalized) return null;
      // ESCAPE keeps user text with % or _ matching literally. No IN_LIVE_DECK
      // here: callers pass a deck they are looking at, which is live by
      // definition, so the predicate is already implied.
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
      requireDeck(input.deck_id);
      const id = input.id ?? newId();
      const ts = nowIso();
      commit(
        [{ entity: "card", op: "create", key: id, fields: cardFields(input, ts) }],
        ts,
      );
      return (await this.get(id))!;
    },

    async createMany(inputs) {
      if (inputs.length === 0) return;
      for (const input of inputs) requireDeck(input.deck_id);
      const ts = nowIso();
      commit(
        inputs.map((input) => ({
          entity: "card" as const,
          op: "create" as const,
          key: input.id ?? newId(),
          fields: cardFields(input, ts),
        })),
        ts,
      );
    },

    async update(id, fields, opts?: UpdateOptions) {
      if (typeof fields.deck_id === "string") requireDeck(fields.deck_id);
      const row = db()
        .prepare("SELECT updated_at FROM cards WHERE id = ?")
        .get(id) as Row | undefined;
      if (!row) return;

      // Stops a stale offline write from clobbering a fresher edit.
      if (
        opts?.ifUnmodifiedSince &&
        String(row.updated_at) > opts.ifUnmodifiedSince
      ) {
        return;
      }

      const changed = defined({ ...fields });
      if (Object.keys(changed).length === 0) return;

      const ts = nowIso();
      commit(
        [
          {
            entity: "card",
            op: "update",
            key: id,
            fields: { ...changed, updated_at: ts },
          },
        ],
        ts,
      );
    },

    async updateMany(ids, fields) {
      const changed = defined({ ...fields });
      if (ids.length === 0 || Object.keys(changed).length === 0) return;
      if (typeof changed.deck_id === "string") requireDeck(changed.deck_id);

      const ts = nowIso();
      commit(
        existingIds("cards", ids).map((id) => ({
          entity: "card" as const,
          op: "update" as const,
          key: id,
          fields: { ...changed, updated_at: ts },
        })),
        ts,
      );
    },

    async remove(id) {
      if (!exists("cards", id)) return;
      commit([{ entity: "card", op: "delete", key: id }]);
    },

    async removeMany(ids) {
      if (ids.length === 0) return;
      commit(
        existingIds("cards", ids).map((id) => ({
          entity: "card" as const,
          op: "delete" as const,
          key: id,
        })),
      );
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
            .prepare(
              `SELECT deck_id, state, suspended, due FROM cards
               WHERE ${IN_LIVE_DECK}`,
            )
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
        commit(
          [
            {
              entity: "deck",
              op: "create",
              key: id,
              fields: {
                name: input.name,
                description: input.description ?? null,
                pinned: false,
                created_at: ts,
                updated_at: ts,
              },
            },
          ],
          ts,
        );
        return (await this.get(id))!;
      },

      async update(id, fields) {
        if (!exists("decks", id)) return;
        const changed = defined({ ...fields });
        if (Object.keys(changed).length === 0) return;

        const ts = nowIso();
        commit(
          [
            {
              entity: "deck",
              op: "update",
              key: id,
              fields: { ...changed, updated_at: ts },
            },
          ],
          ts,
        );
      },

      async remove(id) {
        if (!exists("decks", id)) return;
        // Cards are tombstoned explicitly rather than left to the cache's
        // cascade, so another device's in-flight edit cannot recreate one.
        const cardIds = (
          db().prepare("SELECT id FROM cards WHERE deck_id = ?").all(id) as Row[]
        ).map((r) => String(r.id));

        commit([
          ...cardIds.map((cardId) => ({
            entity: "card" as const,
            op: "delete" as const,
            key: cardId,
          })),
          { entity: "deck", op: "delete", key: id },
        ]);
      },
    },

    reviewLogs: {
      async create(input: ReviewLogInput) {
        const ts = nowIso();
        commit(
          [
            {
              entity: "review_log",
              op: "create",
              key: newId(),
              fields: {
                card_id: input.card_id,
                rating: input.rating,
                state: input.state,
                reviewed_at: ts,
                elapsed_days: input.elapsed_days ?? null,
                scheduled_days: input.scheduled_days ?? null,
              },
            },
          ],
          ts,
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
        if (!exists("review_logs", id)) return;
        commit([{ entity: "review_log", op: "delete", key: id }]);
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
        const {
          user_id: _u,
          id: _i,
          ...rest
        } = fields as Record<string, unknown>;
        void _u;
        void _i;

        const changed = defined(rest);
        if (Object.keys(changed).length === 0) return;

        const ts = nowIso();
        commit(
          [
            {
              entity: "settings",
              op: "update",
              key: SETTINGS_KEY,
              fields: { ...changed, updated_at: ts },
            },
          ],
          ts,
        );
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
        commit(
          [
            {
              entity: "card_template",
              op: "create",
              key: id,
              fields: {
                name: input.name,
                content: input.content,
                icon: input.icon ?? "file",
                created_at: ts,
                updated_at: ts,
              },
            },
          ],
          ts,
        );
        return db()
          .prepare("SELECT * FROM card_templates WHERE id = ?")
          .get(id) as unknown as CardTemplate;
      },

      async remove(id) {
        if (!exists("card_templates", id)) return;
        commit([{ entity: "card_template", op: "delete", key: id }]);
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

        const ts = nowIso();
        const ops: OpInput[] = [];
        const startedAt = row?.vacation_started_at as string | null;

        if (startedAt) {
          const shiftMs = Date.now() - new Date(startedAt).getTime();
          // Orphans are excluded, like every other read. A card whose deck was
          // deleted can never return to it, since deck tombstones are absolute,
          // so shifting it would write an op for a row nothing can observe. A
          // card whose deck merely has not synced yet is the same race as a
          // card that arrives a second after the vacation ends: it misses the
          // shift either way.
          for (const c of conn
            .prepare(
              `SELECT id, due FROM cards WHERE suspended = 0 AND ${IN_LIVE_DECK}`,
            )
            .all() as Row[]) {
            ops.push({
              entity: "card",
              op: "update",
              key: String(c.id),
              fields: {
                due: new Date(
                  new Date(String(c.due)).getTime() + shiftMs,
                ).toISOString(),
                updated_at: ts,
              },
            });
          }
        }

        ops.push({
          entity: "settings",
          op: "update",
          key: SETTINGS_KEY,
          fields: {
            vacation_mode: false,
            vacation_started_at: null,
            updated_at: ts,
          },
        });

        commit(ops, ts);
      },

      async deleteAllData() {
        const conn = db();
        const ids = (table: string) =>
          (conn.prepare(`SELECT id FROM ${table}`).all() as Row[]).map((r) =>
            String(r.id),
          );

        const ts = nowIso();
        const ops: OpInput[] = [
          // Unfiltered on purpose, unlike every other path: "delete everything"
          // must reach orphaned cards too, or they would survive a wipe and
          // reappear if their deck ever did.
          // Review logs follow their cards through the cache's cascade.
          ...ids("cards").map((id) => ({
            entity: "card" as const,
            op: "delete" as const,
            key: id,
          })),
          ...ids("decks").map((id) => ({
            entity: "deck" as const,
            op: "delete" as const,
            key: id,
          })),
          ...ids("card_templates").map((id) => ({
            entity: "card_template" as const,
            op: "delete" as const,
            key: id,
          })),
          // Settings is a singleton row, so it is reset rather than tombstoned.
          {
            entity: "settings",
            op: "update",
            key: SETTINGS_KEY,
            fields: { ...settingsDefaults(), updated_at: ts },
          },
        ];

        commit(ops, ts);

        const blobs = ctx().blobsDir;
        rmSync(blobs, { recursive: true, force: true });
        mkdirSync(blobs, { recursive: true });
      },
    },
  };
}

function cardFields(
  input: { deck_id: string; content: string } & Partial<Card>,
  ts: string,
): Record<string, unknown> {
  return {
    deck_id: input.deck_id,
    content: input.content,
    stability: input.stability ?? 0,
    difficulty: input.difficulty ?? 0,
    elapsed_days: input.elapsed_days ?? 0,
    scheduled_days: input.scheduled_days ?? 0,
    reps: input.reps ?? 0,
    lapses: input.lapses ?? 0,
    state: input.state ?? 0,
    suspended: input.suspended ?? false,
    due: input.due ?? ts,
    last_review: input.last_review ?? null,
    created_at: ts,
    updated_at: ts,
  };
}

function settingsDefaults(): Record<string, unknown> {
  const { created_at: _c, updated_at: _u, ...rest } = DEFAULT_SETTINGS;
  void _c;
  void _u;
  return rest as Record<string, unknown>;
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
