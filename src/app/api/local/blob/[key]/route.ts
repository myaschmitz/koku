import { NextResponse } from "next/server";
import { readBlob } from "@/lib/db/local/server-repo";

export const runtime = "nodejs";

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const { key } = await params;
  const bytes = readBlob(key);
  if (!bytes) return new NextResponse("Not found", { status: 404 });

  const ext = key.split(".").pop() ?? "";
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
      // Content-addressed, so the bytes for a key can never change.
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
