import { createSupabaseRepository } from "./supabase-adapter";
import type { Repository } from "./repository";

export * from "./repository";
export { DEFAULT_SETTINGS } from "./shared";

let instance: Repository | null = null;

/**
 * The active repository. Created lazily so the underlying client is only
 * constructed in the browser, and so the adapter can be swapped in one place.
 */
export function getDb(): Repository {
  if (!instance) instance = createSupabaseRepository();
  return instance;
}
