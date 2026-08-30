/**
 * Which storage backend the app uses.
 *
 * Defaults to the local vault so a fresh clone works with no accounts and no
 * cloud project. Set NEXT_PUBLIC_KOKU_BACKEND=supabase to use hosted Supabase.
 */
export type Backend = "local" | "supabase";

export const BACKEND: Backend =
  process.env.NEXT_PUBLIC_KOKU_BACKEND === "supabase" ? "supabase" : "local";
