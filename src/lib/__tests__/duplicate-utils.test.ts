import { describe, it, expect, vi } from "vitest";
import type { BlobRepo } from "@/lib/db";
import { duplicateCardImages } from "../duplicate-utils";

/**
 * Fake blob store. `copy` mirrors the real adapters: the returned key is the
 * new scope joined with the original filename, or null when the copy fails.
 */
function makeBlobs(copyImpl?: (key: string, scope: string) => Promise<string | null>) {
  const copy = vi.fn(
    copyImpl ??
      ((key: string, scope: string) =>
        Promise.resolve(`${scope}/${key.split("/").pop()}`)),
  );
  const blobs = {
    copy,
    put: vi.fn(),
    url: vi.fn(),
  } as unknown as BlobRepo;
  return { blobs, copy };
}

describe("duplicateCardImages", () => {
  it("returns content unchanged and never copies when there are no images", async () => {
    const { blobs, copy } = makeBlobs();
    const content = "Just some text\n---\nand a back";
    const result = await duplicateCardImages(blobs, content, "new");
    expect(result).toBe(content);
    expect(copy).not.toHaveBeenCalled();
  });

  it("copies each local image once and rewrites paths to the new scope", async () => {
    const { blobs, copy } = makeBlobs();
    const content = "Look: ![alt](userId/cardId/file.png) done";
    const result = await duplicateCardImages(blobs, content, "newCard");

    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith("userId/cardId/file.png", "newCard");
    expect(result).toBe("Look: ![alt](newCard/file.png) done");
  });

  it("ignores absolute http(s) image URLs", async () => {
    const { blobs, copy } = makeBlobs();
    const content =
      "![a](https://cdn.example.com/x.png) and ![b](http://h.com/y.png)";
    const result = await duplicateCardImages(blobs, content, "new");
    expect(copy).not.toHaveBeenCalled();
    expect(result).toBe(content);
  });

  it("copies a repeated local path only once and rewrites every occurrence", async () => {
    const { blobs, copy } = makeBlobs();
    const content = "![a](u/c/file.png) middle ![b](u/c/file.png)";
    const result = await duplicateCardImages(blobs, content, "new");

    // The source path is deduped before copying, so even though it appears
    // twice in the content it is copied exactly once, and both occurrences are
    // rewritten to the single new path.
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith("u/c/file.png", "new");
    expect(result).toBe("![a](new/file.png) middle ![b](new/file.png)");
  });

  it("leaves the original path unchanged when the copy fails", async () => {
    const { blobs, copy } = makeBlobs(() => Promise.resolve(null));
    const content = "![a](u/c/file.png)";
    const result = await duplicateCardImages(blobs, content, "new");

    expect(copy).toHaveBeenCalledTimes(1);
    expect(result).toBe(content);
  });
});
