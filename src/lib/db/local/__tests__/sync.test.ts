import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  cleanup,
  countOps,
  deliverDevice,
  makeDevice,
  makeRoot,
  rebuildCache,
  snapshot,
  sync,
  syncBoth,
  type Device,
} from "./harness";

/**
 * Two devices sharing one vault through a file-sync service. Each has its own
 * replica of the folder and its own cache; `sync()` moves whole op files the
 * way Drive or Syncthing would.
 */

let root: string;
let laptop: Device;
let phone: Device;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  root = makeRoot();
  laptop = makeDevice(root, "laptop");
  phone = makeDevice(root, "phone", laptop);
});

afterEach(() => {
  laptop.vault.close();
  phone.vault.close();
  cleanup(root);
});

/** Reviews a card the way study-session does: log the answer, then save FSRS state. */
async function review(
  device: Device,
  cardId: string,
  rating: number,
  state: { stability: number; due: string },
) {
  await device.repo.reviewLogs.create({ card_id: cardId, rating, state: 2 });
  await device.repo.cards.update(cardId, {
    stability: state.stability,
    state: 2,
    reps: 1,
    due: state.due,
    last_review: new Date().toISOString(),
  });
}

describe("vault layout", () => {
  it("keeps only append-only files in the vault and the database outside it", () => {
    expect(existsSync(path.join(laptop.vault.vaultDir, "vault.json"))).toBe(true);
    expect(existsSync(path.join(laptop.vault.opsDir, "dev_laptop"))).toBe(true);
    expect(existsSync(path.join(laptop.vault.blobsDir))).toBe(true);

    // The SQLite cache must never live in the synced directory.
    expect(laptop.vault.cachePath.startsWith(laptop.vault.vaultDir)).toBe(false);
    expect(existsSync(path.join(laptop.vault.vaultDir, "koku.sqlite"))).toBe(false);
  });

  it("gives each device its own segment directory", async () => {
    await laptop.repo.decks.create({ name: "Rust" });
    sync(laptop, phone);
    await phone.repo.decks.create({ name: "Go" });

    expect(existsSync(path.join(phone.vault.opsDir, "dev_laptop"))).toBe(true);
    expect(existsSync(path.join(phone.vault.opsDir, "dev_phone"))).toBe(true);
    // The laptop never writes under the phone's prefix, so the sync service has
    // no file with two writers.
    expect(existsSync(path.join(laptop.vault.opsDir, "dev_phone"))).toBe(false);
  });
});

describe("two devices", () => {
  it("carries a deck and its cards to the other device", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust", description: "notes" });
    await laptop.repo.cards.create({ deck_id: deck.id, content: "ownership" });
    await laptop.repo.cards.create({ deck_id: deck.id, content: "borrowing" });

    sync(laptop, phone);

    expect((await phone.repo.decks.get(deck.id))?.name).toBe("Rust");
    expect((await phone.repo.cards.listByDeck(deck.id)).map((c) => c.content)).toEqual(
      ["ownership", "borrowing"],
    );
  });

  it("keeps both devices' reviews and resolves card state to the later one", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust" });
    const card = await laptop.repo.cards.create({ deck_id: deck.id, content: "x" });
    sync(laptop, phone);

    // Both devices study the same card while offline from each other.
    await review(laptop, card.id, 3, { stability: 5, due: "2026-09-05T00:00:00.000Z" });
    await sleep(5);
    await review(phone, card.id, 1, { stability: 1, due: "2026-09-01T00:00:00.000Z" });

    syncBoth(laptop, phone);

    for (const device of [laptop, phone]) {
      const logs = device.vault.db
        .prepare("SELECT rating FROM review_logs ORDER BY rating")
        .all() as { rating: number }[];
      // Nothing is discarded: the log is a union.
      expect(logs.map((l) => l.rating)).toEqual([1, 3]);

      const merged = await device.repo.cards.get(card.id);
      expect(merged?.stability).toBe(1);
      expect(merged?.due).toBe("2026-09-01T00:00:00.000Z");
    }

    expect(snapshot(laptop)).toEqual(snapshot(phone));
  });

  it("merges edits to different fields of the same card", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust" });
    const card = await laptop.repo.cards.create({ deck_id: deck.id, content: "old" });
    sync(laptop, phone);

    await laptop.repo.cards.update(card.id, { content: "rewritten" });
    await sleep(5);
    await phone.repo.cards.update(card.id, { suspended: true });

    syncBoth(laptop, phone);

    for (const device of [laptop, phone]) {
      const merged = await device.repo.cards.get(card.id);
      // Per-field last-writer-wins: neither edit clobbers the other.
      expect(merged?.content).toBe("rewritten");
      expect(merged?.suspended).toBe(true);
    }
  });

  it("merges settings field by field", async () => {
    await laptop.repo.settings.update({ theme: "dark" });
    await sleep(5);
    await phone.repo.settings.update({ font_size: 20 });

    syncBoth(laptop, phone);

    const settings = await laptop.repo.settings.get();
    expect(settings.theme).toBe("dark");
    expect(settings.font_size).toBe(20);
    expect(snapshot(laptop)).toEqual(snapshot(phone));
  });

  it("does not resurrect a card deleted on the other device", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust" });
    const card = await laptop.repo.cards.create({ deck_id: deck.id, content: "x" });
    sync(laptop, phone);

    await laptop.repo.cards.remove(card.id);
    // The phone has not seen the delete yet and edits the card anyway.
    await sleep(5);
    await phone.repo.cards.update(card.id, { content: "edited offline" });

    syncBoth(laptop, phone);

    expect(await laptop.repo.cards.get(card.id)).toBeNull();
    expect(await phone.repo.cards.get(card.id)).toBeNull();
  });

  it("does not resurrect cards of a deck deleted on the other device", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust" });
    const card = await laptop.repo.cards.create({ deck_id: deck.id, content: "x" });
    sync(laptop, phone);

    await laptop.repo.decks.remove(deck.id);
    await sleep(5);
    await phone.repo.cards.update(card.id, { suspended: true });
    // A card created on the phone in a deck the laptop just deleted is dropped
    // rather than left orphaned.
    await phone.repo.cards.create({ deck_id: deck.id, content: "late arrival" });

    syncBoth(laptop, phone);

    for (const device of [laptop, phone]) {
      expect(await device.repo.decks.get(deck.id)).toBeNull();
      expect(await device.repo.cards.listAll()).toHaveLength(0);
    }
  });

  it("survives a card moved into a deck the other device deleted", async () => {
    const keep = await laptop.repo.decks.create({ name: "Keep" });
    const doomed = await laptop.repo.decks.create({ name: "Doomed" });
    const card = await laptop.repo.cards.create({ deck_id: keep.id, content: "x" });
    sync(laptop, phone);

    await phone.repo.decks.remove(doomed.id);
    await sleep(5);
    // The laptop has not seen the delete and files the card into that deck.
    await laptop.repo.cards.updateMany([card.id], { deck_id: doomed.id });

    syncBoth(laptop, phone);

    for (const device of [laptop, phone]) {
      // The card followed the move, so it went down with the deck. Both
      // devices agree, and ingestion is not wedged by a card whose deck is gone.
      expect(await device.repo.cards.get(card.id)).toBeNull();
      expect(await device.repo.cards.listAll()).toHaveLength(0);
      expect(await device.repo.decks.list()).toHaveLength(1);
    }
    expect(snapshot(laptop)).toEqual(snapshot(phone));

    // The row itself is retained, so recreating that deck would bring it back,
    // and a cold rebuild agrees with the incremental result.
    const before = snapshot(laptop);
    laptop = rebuildCache(laptop);
    expect(snapshot(laptop)).toEqual(before);
    expect(snapshot(laptop).cards).toHaveLength(1);
  });

  it("does not shift, or write ops for, a card whose deck is gone", async () => {
    const keep = await laptop.repo.decks.create({ name: "Keep" });
    const doomed = await laptop.repo.decks.create({ name: "Doomed" });
    const visible = await laptop.repo.cards.create({
      deck_id: keep.id,
      content: "visible",
      due: "2026-09-01T00:00:00.000Z",
    });
    const orphan = await laptop.repo.cards.create({
      deck_id: keep.id,
      content: "orphaned",
      due: "2026-09-01T00:00:00.000Z",
    });
    syncBoth(laptop, phone);

    // The only way to orphan a card rather than delete it: the phone deletes a
    // deck it sees as empty while the laptop concurrently moves a card in.
    await phone.repo.decks.remove(doomed.id);
    await sleep(5);
    await laptop.repo.cards.updateMany([orphan.id], { deck_id: doomed.id });
    syncBoth(laptop, phone);

    expect(await laptop.repo.cards.get(orphan.id)).toBeNull();

    const orphanDueBefore = (
      laptop.vault.db.prepare("SELECT due FROM cards WHERE id = ?").get(orphan.id) as {
        due: string;
      }
    ).due;

    await laptop.repo.settings.update({
      vacation_mode: true,
      vacation_started_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    });

    const opsBefore = countOps(laptop);
    await laptop.repo.maintenance.endVacationMode();

    // The visible card is shifted by the vacation length.
    const shifted =
      new Date((await laptop.repo.cards.get(visible.id))!.due).getTime() -
      new Date("2026-09-01T00:00:00.000Z").getTime();
    expect(shifted).toBeGreaterThan(2.9 * 86_400_000);

    // The orphan is left alone, and cost no ops: it is invisible to the user
    // and its deck is tombstoned, so it can never come back to be studied.
    expect(
      (
        laptop.vault.db.prepare("SELECT due FROM cards WHERE id = ?").get(orphan.id) as {
          due: string;
        }
      ).due,
    ).toBe(orphanDueBefore);
    // endVacationMode wrote one op for the visible card and one to clear the
    // vacation flags. Nothing for the orphan.
    expect(countOps(laptop) - opsBefore).toBe(2);
  });

  it("converges on the same state regardless of which device's log arrives first", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust" });
    const card = await laptop.repo.cards.create({ deck_id: deck.id, content: "x" });
    sync(laptop, phone);

    await laptop.repo.cards.update(card.id, { content: "laptop edit" });
    await laptop.repo.decks.update(deck.id, { pinned: true });
    await sleep(5);
    await review(phone, card.id, 2, { stability: 3, due: "2026-09-04T00:00:00.000Z" });
    await phone.repo.cards.create({ deck_id: deck.id, content: "from phone" });

    // Two fresh devices receive the same two logs in opposite orders. The
    // second one sees the phone's ops before the deck they depend on exists.
    const forwards = makeDevice(root, "forwards", laptop);
    deliverDevice(laptop, forwards, "dev_laptop");
    deliverDevice(phone, forwards, "dev_phone");

    const backwards = makeDevice(root, "backwards", laptop);
    deliverDevice(phone, backwards, "dev_phone");
    deliverDevice(laptop, backwards, "dev_laptop");

    expect(snapshot(backwards)).toEqual(snapshot(forwards));
    expect((await forwards.repo.cards.listAll()).map((c) => c.content).sort()).toEqual([
      "from phone",
      "laptop edit",
    ]);

    forwards.vault.close();
    backwards.vault.close();
  });
});

describe("the cache is disposable", () => {
  it("rebuilds byte-identical state from the log alone", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust" });
    const card = await laptop.repo.cards.create({ deck_id: deck.id, content: "x" });
    await laptop.repo.templates.create({ name: "Cloze", content: "a---b" });
    await laptop.repo.settings.update({ theme: "dark", wrap_up_count: 5 });
    sync(laptop, phone);

    await review(phone, card.id, 4, { stability: 9, due: "2026-10-01T00:00:00.000Z" });
    await phone.repo.cards.update(card.id, { suspended: true });
    await laptop.repo.decks.update(deck.id, { name: "Rust, revised" });
    syncBoth(laptop, phone);

    const before = snapshot(laptop);
    laptop = rebuildCache(laptop);

    expect(snapshot(laptop)).toEqual(before);
  });

  it("is unchanged by re-ingesting the same segments", async () => {
    const deck = await laptop.repo.decks.create({ name: "Rust" });
    await laptop.repo.cards.create({ deck_id: deck.id, content: "x" });
    sync(laptop, phone);

    const before = snapshot(phone);

    // Force a full replay by forgetting every watermark.
    phone.vault.db.exec("DELETE FROM ingest_files");
    for (let i = 0; i < 3; i++) {
      phone.vault.db.exec("DELETE FROM ingest_files");
      sync(laptop, phone);
    }

    expect(snapshot(phone)).toEqual(before);
  });
});
