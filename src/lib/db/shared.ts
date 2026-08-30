import type { Card, Deck, DeckWithCounts, UserSettings } from "@/lib/types";

/** Settings used when a user has no stored row yet. */
export const DEFAULT_SETTINGS: Omit<UserSettings, "user_id"> = {
  again_interval_hours: 24,
  hard_interval_hours: 48,
  good_interval_hours: 120,
  easy_interval_hours: 192,
  max_new_cards_per_day: 20,
  theme: "system",
  accent_color: "#3b82f6",
  font_size: 16,
  font_family: "sans",
  default_template: "flashcard",
  wrap_up_count: 10,
  vacation_mode: false,
  vacation_started_at: null,
  created_at: "",
  updated_at: "",
};

/** Card fields needed to compute deck counts. */
type CountableCard = Pick<Card, "deck_id" | "state" | "suspended" | "due">;

/**
 * Aggregates per-deck counts client-side from a flat card list, avoiding
 * four count queries per deck. Pinned decks sort first.
 */
export function withDeckCounts(
  decks: Deck[],
  cards: CountableCard[],
  now = Date.now(),
): DeckWithCounts[] {
  const agg = new Map<
    string,
    { card: number; newC: number; learn: number; reviewDue: number }
  >();

  for (const c of cards) {
    let a = agg.get(c.deck_id);
    if (!a) {
      a = { card: 0, newC: 0, learn: 0, reviewDue: 0 };
      agg.set(c.deck_id, a);
    }
    a.card++;
    if (c.suspended) continue;
    const due = new Date(c.due).getTime() <= now;
    if (c.state === 0) a.newC++;
    else if ((c.state === 1 || c.state === 3) && due) a.learn++;
    else if (c.state === 2 && due) a.reviewDue++;
  }

  return decks.map((deck) => {
    const a = agg.get(deck.id) ?? { card: 0, newC: 0, learn: 0, reviewDue: 0 };
    return {
      ...deck,
      card_count: a.card,
      due_count: a.newC + a.learn + a.reviewDue,
      new_count: a.newC,
      learn_count: a.learn,
    };
  });
}

/** Sorts pinned decks first, preserving the incoming order otherwise. */
export function pinnedFirst<T extends { pinned: boolean }>(decks: T[]): T[] {
  return [...decks].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return 0;
  });
}
