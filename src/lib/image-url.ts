/**
 * Expands a stored image key into a loadable URL.
 *
 * Kept dependency-free so it can be used during render without pulling in a
 * database client; the blob repository delegates here.
 */
export function resolveImageUrl(src: string): string {
  if (src.startsWith("http://") || src.startsWith("https://")) return src;
  const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  return `${baseUrl}/storage/v1/object/public/card-images/${src}`;
}
