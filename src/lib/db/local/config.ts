import "server-only";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Koku's private directory: device identity and the rebuildable SQLite cache. Never synced. */
export function kokuHome(): string {
  return process.env.KOKU_HOME ?? path.join(homedir(), ".koku");
}

export function cacheDir(): string {
  return process.env.KOKU_CACHE_DIR ?? path.join(kokuHome(), "cache");
}

function configPath(): string {
  return path.join(kokuHome(), "config.json");
}

/** Writes via a temp file and rename so a crash can never leave a half-written config. */
export function writeJsonAtomic(target: string, value: unknown): void {
  mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, target);
}

function newDeviceId(): string {
  return `dev_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * The device id is stored outside the vault on purpose: copying a vault folder
 * to another machine must never produce two devices claiming the same id, since
 * a device's exclusive ownership of `ops/<device-id>/` is what makes the log
 * conflict-free.
 */
export function loadDeviceId(): string {
  const override = process.env.KOKU_DEVICE_ID;
  if (override) return override;

  const file = configPath();
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        deviceId?: unknown;
      };
      if (typeof parsed.deviceId === "string" && parsed.deviceId) {
        return parsed.deviceId;
      }
    } catch {
      // Fall through and rewrite a usable config.
    }
  }

  const deviceId = newDeviceId();
  writeJsonAtomic(file, { deviceId });
  return deviceId;
}
