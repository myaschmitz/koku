import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The vault location is read at open time, so it must be set before the
// modules under test are imported.
const dir = mkdtempSync(path.join(tmpdir(), "koku-test-"));
process.env.KOKU_VAULT_DIR = path.join(dir, "vault");
process.env.KOKU_HOME = path.join(dir, "home");

const { createLocalRepository } = await import("@/lib/db/local/server-repo");
const { getCacheDb } = await import("@/lib/db/local/vault");

const db = createLocalRepository();

afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
  await db.maintenance.deleteAllData();
});

const past = () => new Date(Date.now() - 86_400_000).toISOString();
const future = () => new Date(Date.now() + 86_400_000).toISOString();

describe("decks", () => {
  it("round-trips a deck and reports pinned as a boolean", async () => {
    const deck = await db.decks.create({ name: "Rust", description: "notes" });

    expect(deck.name).toBe("Rust");
    // SQLite stores 0/1; the repository must hand back real booleans or the
    // UI's truthiness checks misbehave.
    expect(deck.pinned).toBe(false);

    await db.decks.update(deck.id, { pinned: true });
    expect((await db.decks.get(deck.id))?.pinned).toBe(true);
  });

  it("orders by name on request", async () => {
    const a = await db.decks.create({ name: "Zebra" });
    const b = await db.decks.create({ name: "Alpha" });

    expect((await db.decks.list("name")).map((d) => d.id)).toEqual([b.id, a.id]);
  });

  it("sorts pinned decks first in listWithCounts", async () => {
    await db.decks.create({ name: "Alpha" });
    const b = await db.decks.create({ name: "Beta" });
    await db.decks.update(b.id, { pinned: true });

    const decks = await db.decks.listWithCounts("name");
    expect(decks[0].id).toBe(b.id);
  });

  it("cascades deletes to its cards", async () => {
    const deck = await db.decks.create({ name: "D" });
    await db.cards.create({ deck_id: deck.id, content: "x" });

    await db.decks.remove(deck.id);
    expect(await db.cards.listAll()).toHaveLength(0);
  });
});

describe("cards", () => {
  it("counts new, due and suspended cards per deck", async () => {
    const deck = await db.decks.create({ name: "D" });
    await db.cards.create({ deck_id: deck.id, content: "new" });
    await db.cards.create({
      deck_id: deck.id,
      content: "due review",
      state: 2,
      due: past(),
    });
    await db.cards.create({
      deck_id: deck.id,
      content: "suspended",
      state: 2,
      due: past(),
      suspended: true,
    });
    await db.cards.create({
      deck_id: deck.id,
      content: "not yet",
      state: 2,
      due: future(),
    });

    const [counts] = await db.decks.listWithCounts();
    expect(counts.card_count).toBe(4);
    expect(counts.new_count).toBe(1);
    expect(counts.due_count).toBe(2); // the new card plus the due review
    expect(await db.cards.countByDeck(deck.id)).toBe(4);
  });

  it("excludes suspended and not-yet-due cards from listDue", async () => {
    const deck = await db.decks.create({ name: "D" });
    await db.cards.create({ deck_id: deck.id, content: "ready", due: past() });
    await db.cards.create({
      deck_id: deck.id,
      content: "suspended",
      due: past(),
      suspended: true,
    });
    await db.cards.create({ deck_id: deck.id, content: "later", due: future() });

    const due = await db.cards.listDue();
    expect(due.map((c) => c.content)).toEqual(["ready"]);
    expect(due[0].suspended).toBe(false);
  });

  it("scopes listDue to a deck when asked", async () => {
    const a = await db.decks.create({ name: "A" });
    const b = await db.decks.create({ name: "B" });
    await db.cards.create({ deck_id: a.id, content: "in a", due: past() });
    await db.cards.create({ deck_id: b.id, content: "in b", due: past() });

    expect(await db.cards.listDue(a.id)).toHaveLength(1);
    expect(await db.cards.listDue()).toHaveLength(2);
  });

  it("honours a caller-supplied id so blobs can be scoped up front", async () => {
    const deck = await db.decks.create({ name: "D" });
    const card = await db.cards.create({
      id: "fixed-id",
      deck_id: deck.id,
      content: "x",
    });
    expect(card.id).toBe("fixed-id");
  });

  it("applies bulk updates and deletes", async () => {
    const deck = await db.decks.create({ name: "D" });
    const a = await db.cards.create({ deck_id: deck.id, content: "a" });
    const b = await db.cards.create({ deck_id: deck.id, content: "b" });

    await db.cards.updateMany([a.id, b.id], { suspended: true });
    expect((await db.cards.listAll()).every((c) => c.suspended)).toBe(true);

    await db.cards.removeMany([a.id, b.id]);
    expect(await db.cards.listAll()).toHaveLength(0);
  });

  it("skips a stale write guarded by ifUnmodifiedSince", async () => {
    const deck = await db.decks.create({ name: "D" });
    const card = await db.cards.create({ deck_id: deck.id, content: "fresh" });

    // A queued offline op created before the card's last edit must not win.
    await db.cards.update(
      card.id,
      { content: "stale" },
      { ifUnmodifiedSince: new Date(Date.now() - 60_000).toISOString() },
    );
    expect((await db.cards.get(card.id))?.content).toBe("fresh");

    await db.cards.update(
      card.id,
      { content: "applied" },
      { ifUnmodifiedSince: new Date(Date.now() + 60_000).toISOString() },
    );
    expect((await db.cards.get(card.id))?.content).toBe("applied");
  });

  describe("findDuplicate", () => {
    it("matches on title text and can exclude the card being edited", async () => {
      const deck = await db.decks.create({ name: "D" });
      const card = await db.cards.create({
        deck_id: deck.id,
        content: "# ownership\n\n---\n\nmoves",
      });

      expect(await db.cards.findDuplicate(deck.id, "ownership")).toEqual({
        id: card.id,
        title: "ownership",
      });
      expect(
        await db.cards.findDuplicate(deck.id, "ownership", card.id),
      ).toBeNull();
      expect(await db.cards.findDuplicate(deck.id, "borrowing")).toBeNull();
    });

    it("treats LIKE wildcards in user text literally", async () => {
      const deck = await db.decks.create({ name: "D" });
      await db.cards.create({
        deck_id: deck.id,
        content: "# plain\n\n---\n\nx",
      });

      // Without ESCAPE these would match anything.
      expect(await db.cards.findDuplicate(deck.id, "%")).toBeNull();
      expect(await db.cards.findDuplicate(deck.id, "_____")).toBeNull();
    });

    it("ignores a leading list number when comparing", async () => {
      const deck = await db.decks.create({ name: "D" });
      const card = await db.cards.create({
        deck_id: deck.id,
        content: "# ownership\n\n---\n\nx",
      });
      expect(await db.cards.findDuplicate(deck.id, "12. ownership")).toEqual({
        id: card.id,
        title: "ownership",
      });
    });
  });
});

describe("reviewLogs", () => {
  it("returns the most recent log for a card", async () => {
    const deck = await db.decks.create({ name: "D" });
    const card = await db.cards.create({ deck_id: deck.id, content: "x" });

    await db.reviewLogs.create({ card_id: card.id, rating: 1, state: 0 });
    await new Promise((r) => setTimeout(r, 5));
    await db.reviewLogs.create({ card_id: card.id, rating: 4, state: 1 });

    const latest = await db.reviewLogs.latestForCard(card.id);
    expect(latest?.rating).toBe(4);

    await db.reviewLogs.remove(latest!.id);
    expect((await db.reviewLogs.latestForCard(card.id))?.rating).toBe(1);
  });
});

describe("settings", () => {
  it("returns defaults before anything is saved", async () => {
    const settings = await db.settings.get();
    expect(settings.wrap_up_count).toBe(10);
    expect(settings.font_family).toBe("sans");
    expect(settings.vacation_mode).toBe(false);
  });

  it("persists partial updates and coerces booleans", async () => {
    await db.settings.update({ theme: "dark", vacation_mode: true });

    const settings = await db.settings.get();
    expect(settings.theme).toBe("dark");
    expect(settings.vacation_mode).toBe(true);
    // Untouched fields keep their defaults.
    expect(settings.wrap_up_count).toBe(10);
  });
});

describe("maintenance.endVacationMode", () => {
  it("shifts unsuspended due dates by the vacation length and clears the flags", async () => {
    const deck = await db.decks.create({ name: "D" });
    const dueAt = past();
    const active = await db.cards.create({
      deck_id: deck.id,
      content: "active",
      due: dueAt,
    });
    const paused = await db.cards.create({
      deck_id: deck.id,
      content: "paused",
      due: dueAt,
      suspended: true,
    });

    const startedAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await db.settings.update({
      vacation_mode: true,
      vacation_started_at: startedAt,
    });

    await db.maintenance.endVacationMode();

    const shiftedMs =
      new Date((await db.cards.get(active.id))!.due).getTime() -
      new Date(dueAt).getTime();
    // Roughly the three days spent on vacation.
    expect(shiftedMs).toBeGreaterThan(2.9 * 86_400_000);
    expect(shiftedMs).toBeLessThan(3.1 * 86_400_000);

    // Suspended cards are left where they were.
    expect((await db.cards.get(paused.id))!.due).toBe(dueAt);

    const settings = await db.settings.get();
    expect(settings.vacation_mode).toBe(false);
    expect(settings.vacation_started_at).toBeNull();
  });
});

describe("templates", () => {
  it("creates, lists and removes templates", async () => {
    const template = await db.templates.create({
      name: "Cloze",
      content: "front\n---\nback",
    });
    expect(template.icon).toBe("file");
    expect(await db.templates.list()).toHaveLength(1);

    await db.templates.remove(template.id);
    expect(await db.templates.list()).toHaveLength(0);
  });
});

describe("schema", () => {
  it("enforces foreign keys where the parent cannot change", () => {
    expect(() =>
      getCacheDb()
        .prepare(
          "INSERT INTO review_logs (id, card_id, rating, state) VALUES (?,?,?,?)",
        )
        .run("orphan", "no-such-card", 1, 0),
    ).toThrow();
  });

  it("allows a card whose deck is gone, but hides it from the collection", async () => {
    // A card's deck is mutable, so the merge cannot cascade deck deletes. Such
    // a card is retained in case a later op moves it somewhere that exists.
    const deck = await db.decks.create({ name: "D" });
    const card = await db.cards.create({ deck_id: deck.id, content: "x" });

    getCacheDb().prepare("DELETE FROM decks WHERE id = ?").run(deck.id);

    expect(await db.cards.get(card.id)).toBeNull();
    expect(await db.cards.listAll()).toHaveLength(0);
    expect(await db.cards.listDue()).toHaveLength(0);
    expect(await db.cards.countByDeck(deck.id)).toBe(0);
  });
});
