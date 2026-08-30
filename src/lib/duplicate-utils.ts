import type { BlobRepo } from "@/lib/db";

/** Regex to find image references in markdown: ![alt](path) */
const IMAGE_REGEX = /!\[([^\]]*)\]\(([^)]+)\)/g;

/**
 * Extracts image keys from markdown, skipping absolute URLs which are
 * external and not ours to copy.
 */
function extractImagePaths(content: string): string[] {
  const paths: string[] = [];
  for (const match of content.matchAll(IMAGE_REGEX)) {
    const src = match[2];
    if (!src.startsWith("http://") && !src.startsWith("https://")) {
      paths.push(src);
    }
  }
  return paths;
}

/**
 * Copies every image referenced by a card into a new scope and returns the
 * content rewritten to point at the copies.
 */
export async function duplicateCardImages(
  blobs: BlobRepo,
  content: string,
  newScope: string,
): Promise<string> {
  const imagePaths = extractImagePaths(content);
  if (imagePaths.length === 0) return content;

  const pathMap = new Map<string, string>();

  // Dedupe before copying: under Promise.all all callbacks start before any
  // pathMap.set runs, so an in-flight has() guard cannot prevent a repeated
  // image from being copied multiple times. A unique set guarantees one copy
  // per distinct source path.
  const uniquePaths = [...new Set(imagePaths)];

  await Promise.all(
    uniquePaths.map(async (oldPath) => {
      const result = await blobs.copy(oldPath, newScope);
      if (result) pathMap.set(oldPath, result);
    }),
  );

  let updatedContent = content;
  for (const [oldPath, newPath] of pathMap) {
    updatedContent = updatedContent.replaceAll(oldPath, newPath);
  }

  return updatedContent;
}
