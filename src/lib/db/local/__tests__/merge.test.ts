import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SEGMENT_MAX_BYTES, type Op } from "@/lib/db/local/oplog";
import { cleanup, makeDevice, makeRoot, pull, snapshot, type Device } from "./harness";

/**
 * Ingestion against hand-written logs, covering the things a real sync service
 * does to files: duplicating them, half-copying them, and delivering them out
 * of order.
 */

let root: string;
let device: Device;

const REMOTE = "dev_remote";
const TS = "2026-01-01T00:00:00.000Z";

let counter = 0;

function op(o: Partial<Op> & Pick<Op, "entity" | "op" | "key">): string {
  const full: Op = {
    id: o.id ?? `op-${++counter}`,
    device: o.device ?? REMOTE,
    ts: o.ts ?? TS,
    lamport: o.lamport ?? 1,
    entity: o.entity,
    op: o.op,
    key: o.key,
    fields: o.fields,
  };
  return `${JSON.stringify(full)}\n`;
}

/** Writes raw bytes into a segment, as another device's sync client would. */
function land(target: Device, file: string, text: string, deviceDir = REMOTE) {
  const dir = path.join(target.vault.opsDir, deviceDir);
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, file), text);
}

const deckOp = (key: string, name: string, lamport: number) =>
  op({
    entity: "deck",
    op: "create",
    key,
    lamport,
    fields: { name, description: null, pinned: false, created_at: TS, updated_at: TS },
  });

const cardOp = (key: string, deckId: string, content: string, lamport: number) =>
  op({
    entity: "card",
    op: "create",
    key,
    lamport,
    fields: { deck_id: deckId, content, due: TS, created_at: TS, updated_at: TS },
  });

beforeEach(() => {
  root = makeRoot();
  device = makeDevice(root, "local");
});

afterEach(() => {
  device.vault.close();
  cleanup(root);
});

describe("malformed input", () => {
  it("skips unparseable lines and applies the rest of the file", () => {
    land(
      device,
      "000001.jsonl",
      [
        deckOp("deck-1", "Rust", 1),
        "{ this is not json\n",
        "\n",
        JSON.stringify({ id: "x", device: REMOTE }) + "\n", // missing required keys
        cardOp("card-1", "deck-1", "ownership", 2),
      ].join(""),
    );

    pull(device);

    expect(snapshot(device).decks).toHaveLength(1);
    expect(snapshot(device).cards).toHaveLength(1);
  });

  it("ignores ops for entities and fields it does not know", () => {
    land(
      device,
      "000001.jsonl",
      [
        op({ entity: "sticker" as never, op: "create", key: "s1", lamport: 1 }),
        op({
          entity: "deck",
          op: "create",
          key: "deck-1",
          lamport: 2,
          fields: { name: "Rust", colour: "purple", created_at: TS, updated_at: TS },
        }),
      ].join(""),
    );

    pull(device);

    const [deck] = snapshot(device).decks as { name: string }[];
    expect(deck.name).toBe("Rust");
  });

  it("waits for the rest of a half-copied line", () => {
    const complete = deckOp("deck-1", "Rust", 1);
    const split = Math.floor(complete.length / 2);

    land(device, "000001.jsonl", complete.slice(0, split));
    pull(device);
    expect(snapshot(device).decks).toHaveLength(0);

    land(device, "000001.jsonl", complete.slice(split));
    pull(device);
    expect(snapshot(device).decks).toHaveLength(1);
  });
});

describe("sync artifacts", () => {
  it("dedupes conflicted copies of a segment", () => {
    land(
      device,
      "000001.jsonl",
      [
        deckOp("deck-1", "Rust", 1),
        cardOp("card-1", "deck-1", "ownership", 2),
        op({
          entity: "review_log",
          op: "create",
          key: "log-1",
          lamport: 3,
          fields: { card_id: "card-1", rating: 3, state: 1, reviewed_at: TS },
        }),
      ].join(""),
    );

    // What Drive and Dropbox actually leave behind.
    const dir = path.join(device.vault.opsDir, REMOTE);
    copyFileSync(path.join(dir, "000001.jsonl"), path.join(dir, "000001 (1).jsonl"));
    copyFileSync(path.join(dir, "000001.jsonl"), path.join(dir, "000001.conflict.jsonl"));

    pull(device);

    const state = snapshot(device);
    expect(state.decks).toHaveLength(1);
    expect(state.cards).toHaveLength(1);
    // Review logs union by op id, so the duplicates collapse.
    expect(state.reviewLogs).toHaveLength(1);
  });

  it("replays a segment that was replaced with a shorter file", () => {
    land(device, "000001.jsonl", deckOp("deck-1", "Rust", 1) + cardOp("card-1", "deck-1", "x", 2));
    pull(device);
    const before = snapshot(device);

    // A sync client rolls the file back to an earlier version.
    const file = path.join(device.vault.opsDir, REMOTE, "000001.jsonl");
    writeFileSync(file, deckOp("deck-1", "Rust", 1));
    pull(device);

    // The card is still there: the cache keeps what it already folded in.
    expect(snapshot(device).cards).toEqual(before.cards);
  });
});

describe("arrival order", () => {
  it("holds a review log whose card has not arrived, then applies it", () => {
    const logOp = op({
      entity: "review_log",
      op: "create",
      key: "log-1",
      lamport: 5,
      fields: { card_id: "card-1", rating: 3, state: 1, reviewed_at: TS },
    });

    land(device, "000002.jsonl", logOp);
    pull(device);

    expect(snapshot(device).reviewLogs).toHaveLength(0);
    expect(
      device.vault.db.prepare("SELECT COUNT(*) AS n FROM pending_ops").get(),
    ).toEqual({ n: 1 });

    land(device, "000001.jsonl", deckOp("deck-1", "Rust", 1) + cardOp("card-1", "deck-1", "x", 2));
    pull(device);

    expect(snapshot(device).reviewLogs).toHaveLength(1);
    expect(
      device.vault.db.prepare("SELECT COUNT(*) AS n FROM pending_ops").get(),
    ).toEqual({ n: 0 });
  });

  it("lets the newest op win a field no matter which order it lands in", () => {
    const setup = deckOp("deck-1", "Rust", 1);
    const early = op({
      entity: "deck",
      op: "update",
      key: "deck-1",
      lamport: 4,
      device: "dev_a",
      fields: { name: "early" },
    });
    const late = op({
      entity: "deck",
      op: "update",
      key: "deck-1",
      lamport: 9,
      device: "dev_b",
      fields: { name: "late" },
    });

    const other = makeDevice(root, "other");
    land(device, "000001.jsonl", setup + early);
    pull(device);
    land(device, "000002.jsonl", late);
    pull(device);

    land(other, "000001.jsonl", setup + late);
    pull(other);
    land(other, "000002.jsonl", early);
    pull(other);

    expect(snapshot(device).decks).toEqual(snapshot(other).decks);
    expect((snapshot(device).decks[0] as { name: string }).name).toBe("late");
    other.vault.close();
  });

  it("breaks a lamport and timestamp tie by device id, the same way everywhere", () => {
    const setup = deckOp("deck-1", "Rust", 1);
    const fromA = op({
      entity: "deck",
      op: "update",
      key: "deck-1",
      lamport: 7,
      device: "dev_aaa",
      fields: { name: "from a" },
    });
    const fromZ = op({
      entity: "deck",
      op: "update",
      key: "deck-1",
      lamport: 7,
      device: "dev_zzz",
      fields: { name: "from z" },
    });

    const other = makeDevice(root, "other");
    land(device, "000001.jsonl", setup + fromA + fromZ);
    land(other, "000001.jsonl", setup + fromZ + fromA);
    pull(device);
    pull(other);

    expect((snapshot(device).decks[0] as { name: string }).name).toBe("from z");
    expect(snapshot(device).decks).toEqual(snapshot(other).decks);
    other.vault.close();
  });

  it("keeps a tombstone final even when the delete arrives last", () => {
    land(
      device,
      "000001.jsonl",
      deckOp("deck-1", "Rust", 1) +
        cardOp("card-1", "deck-1", "x", 2) +
        op({
          entity: "card",
          op: "update",
          key: "card-1",
          lamport: 20,
          fields: { content: "edited much later" },
        }),
    );
    pull(device);
    expect(snapshot(device).cards).toHaveLength(1);

    land(device, "000002.jsonl", op({ entity: "card", op: "delete", key: "card-1", lamport: 3 }));
    pull(device);

    expect(snapshot(device).cards).toHaveLength(0);
    // And it stays gone if the edit is somehow re-delivered.
    device.vault.db.exec("DELETE FROM ingest_files");
    pull(device);
    expect(snapshot(device).cards).toHaveLength(0);
  });
});

describe("segments", () => {
  it("rotates to a new file once the current one is large", async () => {
    const deck = await device.repo.decks.create({ name: "Rust" });
    const dir = path.join(device.vault.opsDir, device.vault.deviceId);
    expect(readdirSync(dir)).toEqual(["000001.jsonl"]);

    appendFileSync(path.join(dir, "000001.jsonl"), `${"x".repeat(SEGMENT_MAX_BYTES)}\n`);
    await device.repo.cards.create({ deck_id: deck.id, content: "after rotation" });

    expect(readdirSync(dir).sort()).toEqual(["000001.jsonl", "000002.jsonl"]);
    // The junk line is skipped, and the card in the new segment still applies.
    expect(await device.repo.cards.listAll()).toHaveLength(1);
  });
});

describe("deck membership is mutable, so it is never cascaded", () => {
  it("keeps but hides a card moved into a deck that was deleted elsewhere", async () => {
    land(
      device,
      "000001.jsonl",
      deckOp("deck-1", "Rust", 1) +
        deckOp("deck-2", "Go", 2) +
        cardOp("card-1", "deck-1", "ownership", 3),
    );
    pull(device);

    land(
      device,
      "000002.jsonl",
      op({ entity: "deck", op: "delete", key: "deck-2", lamport: 4 }) +
        op({
          entity: "card",
          op: "update",
          key: "card-1",
          lamport: 5,
          fields: { deck_id: "deck-2" },
        }),
    );
    pull(device);

    // The move applies — the card's deck is decided by the merge like any other
    // field — but the card is no longer part of the collection, because the
    // deck it now names is gone.
    const [card] = snapshot(device).cards as { deck_id: string; content: string }[];
    expect(card).toMatchObject({ deck_id: "deck-2", content: "ownership" });
    expect(await device.repo.cards.get("card-1")).toBeNull();
    expect(await device.repo.cards.listAll()).toHaveLength(0);
  });

  it("shows a card again once the deck it was moved to arrives", async () => {
    land(device, "000001.jsonl", deckOp("deck-1", "Rust", 1) + cardOp("card-1", "deck-1", "x", 2));
    land(
      device,
      "000002.jsonl",
      op({
        entity: "card",
        op: "update",
        key: "card-1",
        lamport: 5,
        fields: { deck_id: "deck-2" },
      }),
    );
    pull(device);
    // The move landed, but there is nothing to show it in yet.
    expect((snapshot(device).cards[0] as { deck_id: string }).deck_id).toBe("deck-2");
    expect(await device.repo.cards.listAll()).toHaveLength(0);

    land(device, "000003.jsonl", deckOp("deck-2", "Go", 3));
    pull(device);
    expect(await device.repo.cards.listByDeck("deck-2")).toHaveLength(1);
  });

  it("keeps a card that was moved out of a deck before that deck was deleted", () => {
    // Folded in one batch, the delete is processed while the card still points
    // at the doomed deck. Folded incrementally, it is not. Both must agree.
    const ops =
      deckOp("deck-1", "Rust", 1) +
      deckOp("deck-2", "Go", 2) +
      cardOp("card-1", "deck-1", "important content", 3) +
      op({ entity: "deck", op: "delete", key: "deck-1", lamport: 5 }) +
      op({
        entity: "card",
        op: "update",
        key: "card-1",
        lamport: 7,
        fields: { deck_id: "deck-2", updated_at: TS },
      });

    const incremental = makeDevice(root, "incremental");
    land(device, "000001.jsonl", ops);
    pull(device);

    // Same ops, delivered in three deliveries instead of one.
    const parts = ops.trimEnd().split("\n").map((l) => `${l}\n`);
    land(incremental, "000001.jsonl", parts[0] + parts[1] + parts[2]);
    pull(incremental);
    land(incremental, "000002.jsonl", parts[4]);
    pull(incremental);
    land(incremental, "000003.jsonl", parts[3]);
    pull(incremental);

    expect(snapshot(device).cards).toEqual(snapshot(incremental).cards);
    const [card] = snapshot(device).cards as { deck_id: string; content: string }[];
    expect(card).toMatchObject({ deck_id: "deck-2", content: "important content" });
    incremental.vault.close();
  });
});

describe("hostile values", () => {
  it("drops fields it cannot bind instead of failing the whole log", () => {
    land(
      device,
      "000001.jsonl",
      op({
        entity: "deck",
        op: "create",
        key: "deck-1",
        lamport: 1,
        fields: {
          name: "Rust",
          description: { nested: "object" },
          pinned: true,
          created_at: TS,
          updated_at: TS,
        },
      }) + cardOp("card-1", "deck-1", "still applied", 2),
    );

    pull(device);

    const [deck] = snapshot(device).decks as { name: string; description: unknown; pinned: number }[];
    expect(deck.name).toBe("Rust");
    expect(deck.description).toBeNull();
    // JSON booleans still land as SQLite 0/1.
    expect(deck.pinned).toBe(1);
    expect(snapshot(device).cards).toHaveLength(1);
  });
});
