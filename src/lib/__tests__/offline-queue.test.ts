// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";

// Shared, hoisted mock state for the fake repository.
const mockState = vi.hoisted(() => ({
  calls: [] as { method: string; args: unknown[] }[],
  error: null as unknown,
}));

vi.mock("@/lib/db", () => {
  const record = (method: string) => (...args: unknown[]) => {
    mockState.calls.push({ method, args });
    return mockState.error ? Promise.reject(mockState.error) : Promise.resolve();
  };

  return {
    getDb: () => ({
      cards: { update: record("cards.update") },
      reviewLogs: {
        create: record("reviewLogs.create"),
        remove: record("reviewLogs.remove"),
      },
    }),
  };
});

import {
  enqueue,
  peekAll,
  dequeue,
  pendingCount,
  flushQueue,
} from "../offline-queue";

function deleteDB(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase("koku-offline");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value });
}

beforeEach(async () => {
  await deleteDB();
  mockState.calls = [];
  mockState.error = null;
  setOnline(true);
});

describe("enqueue / peekAll / pendingCount", () => {
  it("stores a queued op and reflects it in peekAll and pendingCount", async () => {
    await enqueue({ type: "delete-review-log", logId: "log-1" });

    const all = await peekAll();
    expect(all).toHaveLength(1);
    expect(all[0].op).toEqual({ type: "delete-review-log", logId: "log-1" });
    expect(typeof all[0].createdAt).toBe("string");
    expect(all[0].id).toBeDefined();

    expect(await pendingCount()).toBe(1);
  });
});

describe("dequeue", () => {
  it("removes a queued op by id", async () => {
    await enqueue({ type: "delete-review-log", logId: "log-1" });
    const all = await peekAll();
    await dequeue(all[0].id!);

    expect(await pendingCount()).toBe(0);
    expect(await peekAll()).toHaveLength(0);
  });
});

describe("flushQueue", () => {
  it("replays operations in FIFO order with the correct repository calls", async () => {
    await enqueue({
      type: "update-card",
      cardId: "card-1",
      fields: { content: "new" },
    });
    await enqueue({ type: "insert-review-log", row: { card_id: "c-1", rating: 3, state: 0 } });
    await enqueue({ type: "delete-review-log", logId: "log-9" });

    const queued = await peekAll();
    const updateCreatedAt = queued[0].createdAt;

    const synced = await flushQueue();

    expect(synced).toBe(3);
    expect(await pendingCount()).toBe(0);

    // FIFO order, with the stale-write guard applied to the card update only.
    expect(mockState.calls).toEqual([
      {
        method: "cards.update",
        args: [
          "card-1",
          { content: "new" },
          { ifUnmodifiedSince: updateCreatedAt },
        ],
      },
      {
        method: "reviewLogs.create",
        args: [{ card_id: "c-1", rating: 3, state: 0 }],
      },
      { method: "reviewLogs.remove", args: ["log-9"] },
    ]);
  });

  it("returns 0 and makes no calls when the queue is empty", async () => {
    const synced = await flushQueue();
    expect(synced).toBe(0);
    expect(mockState.calls).toHaveLength(0);
  });

  it("discards (and counts) an op that fails with a non-network error while online", async () => {
    await enqueue({
      type: "update-card",
      cardId: "card-1",
      fields: { content: "x" },
    });
    mockState.error = { message: "permission denied" };
    setOnline(true);

    const synced = await flushQueue();

    expect(synced).toBe(1);
    expect(await pendingCount()).toBe(0);
  });

  it("stops early and keeps ops queued when offline at the time of a failure", async () => {
    await enqueue({
      type: "update-card",
      cardId: "card-1",
      fields: { content: "x" },
    });
    await enqueue({ type: "delete-review-log", logId: "log-2" });
    mockState.error = { message: "network down" };
    setOnline(false);

    const synced = await flushQueue();

    expect(synced).toBe(0);
    expect(await pendingCount()).toBe(2);
  });
});
