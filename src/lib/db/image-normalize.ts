/**
 * Converts HEIC/HEIF to JPEG so it can be displayed and stored; other formats
 * pass through unchanged. Returns null when conversion fails.
 */
export async function normalizeImage(file: File): Promise<File | null> {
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
