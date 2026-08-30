import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { getCardTitle } from "@/lib/card-utils";
import { resolveImageUrl } from "@/lib/image-url";
import type {
  Card,
  CardTemplate,
  Deck,
  ReviewLog,
  UserSettings,
} from "@/lib/types";
import { DEFAULT_SETTINGS, pinnedFirst, withDeckCounts } from "./shared";
import type {
  CardInput,
  CardUpdate,
  DeckInput,
  DeckOrder,
  DuplicateMatch,
  Repository,
  ReviewLogInput,
  TemplateInput,
  UpdateOptions,
} from "./repository";

const BUCKET = "card-images";

function orderColumn(order: DeckOrder) {
  return order === "name"
    ? { column: "name", ascending: true }
    : { column: "created_at", ascending: false };
}

/** Escapes LIKE wildcards so user text is matched literally. */
function escapeLike(text: string) {
  return text.replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function shortId() {
  return Math.random().toString(36).slice(2, 10);
}

/** Converts HEIC/HEIF to JPEG; other formats pass through unchanged. */
async function normalizeImage(file: File): Promise<File | null> {
  const isHeic =
    file.name?.toLowerCase().endsWith(".heic") ||
    file.type === "image/heic" ||
    file.type === "image/heif";
  if (!isHeic) return file;

  try {
    const heic2any = (await import("heic2any")).default;
    const blob = await heic2any({
      blob: file,
      toType: "image/jpeg",
      quality: 0.85,
    });
    return new File([blob as Blob], "converted.jpg", { type: "image/jpeg" });
  } catch {
    return null;
  }
}

export function createSupabaseRepository(
  client: SupabaseClient = createClient(),
): Repository {
  const supabase = client;

  // Resolved once per page load; every query is scoped to this user.
  let userIdPromise: Promise<string> | null = null;
  function userId(): Promise<string> {
    if (!userIdPromise) {
      userIdPromise = supabase.auth.getUser().then(({ data }) => {
        const id = data.user?.id;
        if (!id) throw new Error("Not authenticated");
        return id;
      });
    }
    return userIdPromise;
  }

  /** Select-all builder already filtered to the current user. */
  function scoped(table: string, uid: string) {
    return supabase.from(table).select("*").eq("user_id", uid);
  }

  return {
    decks: {
      async list(order = "recent") {
        const { column, ascending } = orderColumn(order);
        const { data } = await scoped("decks", await userId()).order(column, {
          ascending,
        });
        return (data ?? []) as Deck[];
      },

      async listWithCounts(order = "recent") {
        const uid = await userId();
        const [decks, countable] = await Promise.all([
          this.list(order),
          supabase
            .from("cards")
            .select("deck_id, state, suspended, due")
            .eq("user_id", uid)
            .then(({ data }) => data ?? []),
        ]);
        return pinnedFirst(withDeckCounts(decks, countable));
      },

      async get(id: string) {
        const { data } = await supabase
          .from("decks")
          .select("*")
          .eq("id", id)
          .single();
        return (data as Deck) ?? null;
      },

      async create(input: DeckInput) {
        const { data, error } = await supabase
          .from("decks")
          .insert({
            user_id: await userId(),
            name: input.name,
            description: input.description ?? null,
          })
          .select()
          .single();
        if (error || !data) throw error ?? new Error("Failed to create deck");
        return data as Deck;
      },

      async update(id, fields) {
        const { error } = await supabase
          .from("decks")
          .update({ ...fields, updated_at: new Date().toISOString() })
          .eq("id", id);
        if (error) throw error;
      },

      async remove(id: string) {
        const { error } = await supabase.from("decks").delete().eq("id", id);
        if (error) throw error;
      },
    },

    cards: {
      async listByDeck(deckId: string) {
        const { data } = await supabase
          .from("cards")
          .select("*")
          .eq("deck_id", deckId)
          .order("created_at", { ascending: true });
        return (data ?? []) as Card[];
      },

      async listAll() {
        const { data } = await scoped("cards", await userId()).order(
          "created_at",
          { ascending: true },
        );
        return (data ?? []) as Card[];
      },

      async listDue(deckId?: string) {
        let query = scoped("cards", await userId())
          .eq("suspended", false)
          .lte("due", new Date().toISOString());
        if (deckId) query = query.eq("deck_id", deckId);

        const { data } = await query
          .order("state", { ascending: true })
          .order("due", { ascending: true });
        return (data ?? []) as Card[];
      },

      async get(id: string) {
        const { data } = await supabase
          .from("cards")
          .select("*")
          .eq("id", id)
          .single();
        return (data as Card) ?? null;
      },

      async countByDeck(deckId: string) {
        const { count } = await supabase
          .from("cards")
          .select("*", { count: "exact", head: true })
          .eq("deck_id", deckId);
        return count ?? 0;
      },

      async findDuplicate(
        deckId: string,
        text: string,
        excludeId?: string,
      ): Promise<DuplicateMatch | null> {
        const normalized = text.replace(/^\d+[.\-\s]+\s*/, "").trim();
        if (!normalized) return null;

        let query = supabase
          .from("cards")
          .select("id, content")
          .eq("deck_id", deckId)
          .ilike("content", `%${escapeLike(normalized)}%`);
        if (excludeId) query = query.neq("id", excludeId);

        const { data } = await query.limit(1).maybeSingle();
        if (!data) return null;
        return { id: data.id, title: getCardTitle(data.content) };
      },

      async create(input: CardInput) {
        const { data, error } = await supabase
          .from("cards")
          .insert({ ...input, user_id: await userId() })
          .select()
          .single();
        if (error || !data) throw error ?? new Error("Failed to create card");
        return data as Card;
      },

      async createMany(inputs: CardInput[]) {
        if (inputs.length === 0) return;
        const uid = await userId();
        const rows = inputs.map((input) => ({ ...input, user_id: uid }));

        // Batched to keep individual requests small on large imports.
        const batchSize = 100;
        for (let i = 0; i < rows.length; i += batchSize) {
          const { error } = await supabase
            .from("cards")
            .insert(rows.slice(i, i + batchSize));
          if (error) throw error;
        }
      },

      async update(id: string, fields: CardUpdate, opts?: UpdateOptions) {
        let query = supabase
          .from("cards")
          .update({ ...fields, updated_at: new Date().toISOString() })
          .eq("id", id);
        if (opts?.ifUnmodifiedSince) {
          query = query.lte("updated_at", opts.ifUnmodifiedSince);
        }
        const { error } = await query;
        if (error) throw error;
      },

      async updateMany(ids: string[], fields: CardUpdate) {
        if (ids.length === 0) return;
        const { error } = await supabase
          .from("cards")
          .update({ ...fields, updated_at: new Date().toISOString() })
          .in("id", ids);
        if (error) throw error;
      },

      async remove(id: string) {
        const { error } = await supabase.from("cards").delete().eq("id", id);
        if (error) throw error;
      },

      async removeMany(ids: string[]) {
        if (ids.length === 0) return;
        const { error } = await supabase.from("cards").delete().in("id", ids);
        if (error) throw error;
      },
    },

    reviewLogs: {
      async create(input: ReviewLogInput) {
        const { error } = await supabase
          .from("review_logs")
          .insert({ ...input, user_id: await userId() });
        if (error) throw error;
      },

      async latestForCard(cardId: string) {
        // Ordered by reviewed_at: review_logs has no created_at column.
        const { data } = await scoped("review_logs", await userId())
          .eq("card_id", cardId)
          .order("reviewed_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        return (data as ReviewLog) ?? null;
      },

      async remove(id: string) {
        const { error } = await supabase
          .from("review_logs")
          .delete()
          .eq("id", id);
        if (error) throw error;
      },
    },

    settings: {
      async get(): Promise<UserSettings> {
        const uid = await userId();
        const { data } = await supabase
          .from("user_settings")
          .select("*")
          .eq("user_id", uid)
          .maybeSingle();
        return { ...DEFAULT_SETTINGS, user_id: uid, ...(data ?? {}) };
      },

      async update(fields: Partial<UserSettings>) {
        const { error } = await supabase
          .from("user_settings")
          .update({ ...fields, updated_at: new Date().toISOString() })
          .eq("user_id", await userId());
        if (error) throw error;
      },
    },

    templates: {
      async list() {
        const { data } = await scoped("card_templates", await userId()).order(
          "created_at",
          { ascending: true },
        );
        return (data ?? []) as CardTemplate[];
      },

      async create(input: TemplateInput) {
        const { data, error } = await supabase
          .from("card_templates")
          .insert({
            user_id: await userId(),
            name: input.name,
            content: input.content,
            icon: input.icon ?? "file",
          })
          .select()
          .single();
        if (error || !data)
          throw error ?? new Error("Failed to create template");
        return data as CardTemplate;
      },

      async remove(id: string) {
        const { error } = await supabase
          .from("card_templates")
          .delete()
          .eq("id", id);
        if (error) throw error;
      },
    },

    blobs: {
      async put(file: File, scope?: string) {
        const processed = await normalizeImage(file);
        if (!processed) return null;

        const ext = processed.type === "image/png" ? "png" : "jpg";
        const prefix = [await userId(), scope].filter(Boolean).join("/");
        const path = `${prefix}/${shortId()}.${ext}`;

        const { error } = await supabase.storage
          .from(BUCKET)
          .upload(path, processed);
        return error ? null : path;
      },

      url(key: string) {
        return resolveImageUrl(key);
      },

      async copy(key: string, scope: string) {
        const filename = key.split("/").pop() ?? `${shortId()}.jpg`;
        const target = `${await userId()}/${scope}/${filename}`;
        const { error } = await supabase.storage
          .from(BUCKET)
          .copy(key, target);
        if (error) {
          console.error(`Failed to copy image ${key} -> ${target}:`, error);
          return null;
        }
        return target;
      },
    },

    maintenance: {
      async endVacationMode() {
        const { error } = await supabase.rpc("end_vacation_mode");
        if (!error) return;

        // Fall back to client-side shifting when the RPC migration is absent.
        const uid = await userId();
        const { data: settings } = await supabase
          .from("user_settings")
          .select("vacation_started_at")
          .eq("user_id", uid)
          .maybeSingle();

        const startedAt = settings?.vacation_started_at;
        if (startedAt) {
          const shiftMs = Date.now() - new Date(startedAt).getTime();
          const { data: cards } = await supabase
            .from("cards")
            .select("id, due")
            .eq("user_id", uid)
            .eq("suspended", false);

          await Promise.all(
            (cards ?? []).map((card: Pick<Card, "id" | "due">) =>
              supabase
                .from("cards")
                .update({
                  due: new Date(
                    new Date(card.due).getTime() + shiftMs,
                  ).toISOString(),
                })
                .eq("id", card.id),
            ),
          );
        }

        await supabase
          .from("user_settings")
          .update({
            vacation_mode: false,
            vacation_started_at: null,
            updated_at: new Date().toISOString(),
          })
          .eq("user_id", uid);
      },

      async deleteAllData() {
        const res = await fetch("/api/account/delete", { method: "POST" });
        if (!res.ok) throw new Error("Failed to delete account");
      },
    },
  };
}
