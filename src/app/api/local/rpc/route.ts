import { NextResponse } from "next/server";
import { createLocalRepository } from "@/lib/db/local/server-repo";

export const runtime = "nodejs";

const repo = createLocalRepository();

/** Repositories reachable over RPC. `blobs` is excluded: it has its own route. */
const ALLOWED = new Set([
  "decks",
  "cards",
  "reviewLogs",
  "settings",
  "templates",
  "maintenance",
]);

export async function POST(request: Request) {
  let body: { path?: unknown; args?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const path = typeof body.path === "string" ? body.path : "";
  const args = Array.isArray(body.args) ? body.args : [];
  const [group, method] = path.split(".");

  if (!ALLOWED.has(group)) {
    return NextResponse.json({ error: "Unknown repository" }, { status: 400 });
  }

  const target = (repo as unknown as Record<string, Record<string, unknown>>)[
    group
  ];
  // Own methods only, so prototype keys like "constructor" can't be reached.
  const fn = target && Object.hasOwn(target, method) ? target[method] : null;
  if (typeof fn !== "function") {
    return NextResponse.json({ error: "Unknown method" }, { status: 400 });
  }

  try {
    const result = await (fn as (...a: unknown[]) => unknown).apply(target, args);
    return NextResponse.json({ result: result ?? null });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Request failed";
    console.error(`[local-rpc] ${path} failed:`, err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
