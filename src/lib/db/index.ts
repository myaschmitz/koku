import { BACKEND } from "./backend";
import { createLocalClientRepository } from "./local-adapter";
import { createSupabaseRepository } from "./supabase-adapter";
import type { Repository } from "./repository";

export * from "./repository";
export { BACKEND } from "./backend";
export { DEFAULT_SETTINGS } from "./shared";

let instance: Repository | null = null;

/**
 * The active repository. Created lazily so the underlying client is only
 * constructed in the browser, and so the backend is chosen in one place.
 */
export function getDb(): Repository {
  if (!instance) {
    instance =
      BACKEND === "supabase"
        ? createSupabaseRepository()
        : createLocalClientRepository();
  }
  return instance;
}
