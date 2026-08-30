import { BACKEND } from "@/lib/db/backend";

/**
 * Expands a stored image key into a loadable URL.
 *
 * Kept dependency-free so it can be used during render without pulling in a
 * database client; the blob repositories resolve keys the same way.
 */
export function resolveImageUrl(src: string): string {
  if (src.startsWith("http://") || src.startsWith("https://")) return src;

  if (BACKEND === "supabase") {
    const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    return `${baseUrl}/storage/v1/object/public/card-images/${src}`;
  }
  return `/api/local/blob/${src}`;
}
