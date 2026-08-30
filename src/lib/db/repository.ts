/**
 * Storage-agnostic data access for Koku.
 *
 * Every page and component talks to this interface instead of a database
 * client directly, so the backing store (hosted Supabase, local SQLite vault)
 * is a single swappable implementation.
 *
 * Ownership filtering is the adapter's job: callers never pass a user id.
 */

import type {
  Card,
  CardTemplate,
  Deck,
  DeckWithCounts,
  ReviewLog,
  UserSettings,
} from "@/lib/types";

// ── Inputs ────────────────────────────────────────────────────────────

export interface DeckInput {
  name: string;
  description?: string | null;
}

/** Scheduling/content fields a card update may touch. */
export type CardUpdate = Partial<
  Pick<
    Card,
    | "content"
    | "deck_id"
    | "stability"
    | "difficulty"
    | "elapsed_days"
    | "scheduled_days"
    | "reps"
    | "lapses"
    | "state"
    | "suspended"
    | "due"
    | "last_review"
  >
>;

/** A new card. Scheduling fields default to a fresh/new card. */
export interface CardInput extends CardUpdate {
  /** Optional client-generated id, so related blobs can be scoped up front. */
  id?: string;
  deck_id: string;
  content: string;
}

export interface ReviewLogInput {
  card_id: string;
  rating: number;
  state: number;
  elapsed_days?: number;
  scheduled_days?: number;
}

export interface TemplateInput {
  name: string;
  content: string;
  icon?: string;
}

export type DeckOrder = "recent" | "name";

export interface UpdateOptions {
  /**
   * Skip the write if the record was modified after this timestamp. Used to
   * stop a stale offline queue from clobbering fresher edits from another
   * device.
   */
  ifUnmodifiedSince?: string;
}

/** A card matching a duplicate-title search. */
export interface DuplicateMatch {
  id: string;
  title: string;
}

// ── Repositories ──────────────────────────────────────────────────────

export interface DeckRepo {
  list(order?: DeckOrder): Promise<Deck[]>;
  /** Decks plus aggregated card/due/new/learning counts. */
  listWithCounts(order?: DeckOrder): Promise<DeckWithCounts[]>;
  get(id: string): Promise<Deck | null>;
  create(input: DeckInput): Promise<Deck>;
  update(
    id: string,
    fields: Partial<DeckInput> & { pinned?: boolean },
  ): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface CardRepo {
  listByDeck(deckId: string): Promise<Card[]>;
  /** Every card, oldest first. Used by full-collection export. */
  listAll(): Promise<Card[]>;
  /** Non-suspended cards due now, ordered by state then due date. */
  listDue(deckId?: string): Promise<Card[]>;
  get(id: string): Promise<Card | null>;
  countByDeck(deckId: string): Promise<number>;
  /** Finds an existing card in the deck whose content contains `text`. */
  findDuplicate(
    deckId: string,
    text: string,
    excludeId?: string,
  ): Promise<DuplicateMatch | null>;
  create(input: CardInput): Promise<Card>;
  createMany(inputs: CardInput[]): Promise<void>;
  update(id: string, fields: CardUpdate, opts?: UpdateOptions): Promise<void>;
  updateMany(ids: string[], fields: CardUpdate): Promise<void>;
  remove(id: string): Promise<void>;
  removeMany(ids: string[]): Promise<void>;
}

export interface ReviewLogRepo {
  create(input: ReviewLogInput): Promise<void>;
  /** Most recent log for a card, used to undo a review. */
  latestForCard(cardId: string): Promise<ReviewLog | null>;
  remove(id: string): Promise<void>;
}

export interface SettingsRepo {
  /** Always resolves; falls back to defaults when nothing is stored yet. */
  get(): Promise<UserSettings>;
  update(fields: Partial<UserSettings>): Promise<void>;
}

export interface TemplateRepo {
  list(): Promise<CardTemplate[]>;
  create(input: TemplateInput): Promise<CardTemplate>;
  remove(id: string): Promise<void>;
}

export interface BlobRepo {
  /**
   * Stores an image and returns an opaque key to embed in markdown.
   * `scope` groups related uploads (e.g. a card id); adapters may ignore it.
   */
  put(file: File, scope?: string): Promise<string | null>;
  /** Expands a key into a URL the browser can load. */
  url(key: string): string;
  /** Copies a blob into a new scope, returning the new key. */
  copy(key: string, scope: string): Promise<string | null>;
}

export interface MaintenanceRepo {
  /** Clears vacation mode and shifts due dates by the vacation duration. */
  endVacationMode(): Promise<void>;
  /** Removes all user data. */
  deleteAllData(): Promise<void>;
}

export interface Repository {
  decks: DeckRepo;
  cards: CardRepo;
  reviewLogs: ReviewLogRepo;
  settings: SettingsRepo;
  templates: TemplateRepo;
  blobs: BlobRepo;
  maintenance: MaintenanceRepo;
}
