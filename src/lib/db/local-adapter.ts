import type { Repository } from "./repository";
import { normalizeImage } from "./image-normalize";

async function rpc(path: string, args: unknown[]): Promise<unknown> {
  const res = await fetch("/api/local/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, args }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body.result;
}

/**
 * Forwards any method call on `group` to the server repository, so the method
 * list lives in exactly one place (the interface) rather than being restated
 * here.
 */
function remote<T extends object>(group: string): T {
  return new Proxy({} as T, {
    get(_target, method: string) {
      return (...args: unknown[]) => rpc(`${group}.${method}`, args);
    },
  });
}

/** Repository backed by the local vault, reached through route handlers. */
export function createLocalClientRepository(): Repository {
  return {
    decks: remote("decks"),
    cards: remote("cards"),
    reviewLogs: remote("reviewLogs"),
    settings: remote("settings"),
    templates: remote("templates"),
    maintenance: remote("maintenance"),

    // Files can't go over JSON-RPC, so blobs use their own routes.
    blobs: {
      async put(file: File) {
        const processed = await normalizeImage(file);
        if (!processed) return null;

        const form = new FormData();
        form.append("file", processed);

        const res = await fetch("/api/local/blob", {
          method: "POST",
          body: form,
        });
        if (!res.ok) return null;
        return (await res.json()).key as string;
      },

      url(key: string) {
        if (key.startsWith("http://") || key.startsWith("https://")) return key;
        return `/api/local/blob/${key}`;
      },

      // Content-addressed: a duplicated card reuses the same bytes.
      async copy(key: string) {
        return key;
      },
    },
  };
}
