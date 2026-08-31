import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Repository } from "@/lib/db/repository";
import { createLocalRepository } from "@/lib/db/local/server-repo";
import { ingestVault } from "@/lib/db/local/ingest";
import { listOpFiles } from "@/lib/db/local/oplog";
import { openVault, type VaultContext } from "@/lib/db/local/vault";

export interface Device {
  name: string;
  vault: VaultContext;
  repo: Repository;
}

export function makeRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "koku-sync-"));
}

export function cleanup(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

/**
 * A device gets its own copy of the vault directory and its own cache, which is
 * what the real world looks like: each machine has a local replica of the
 * synced folder. `sameVaultAs` copies the manifest so both replicas agree on
 * the vault id.
 */
export function makeDevice(
  root: string,
  name: string,
  sameVaultAs?: Device,
): Device {
  const vaultDir = path.join(root, name, "vault");
  mkdirSync(vaultDir, { recursive: true });
  if (sameVaultAs) {
    copyFileSync(
      path.join(sameVaultAs.vault.vaultDir, "vault.json"),
      path.join(vaultDir, "vault.json"),
    );
  }

  const vault = openVault({
    vaultDir,
    deviceId: `dev_${name}`,
    cacheDir: path.join(root, name, "cache"),
  });
  return { name, vault, repo: createLocalRepository(vault) };
}

/**
 * Copies op segments the way a file-sync daemon would: whole files, in one
 * direction. A device's own directory is skipped, since only that device
 * writes it and its copy is always the authoritative one.
 */
export function sync(from: Device, to: Device): void {
  for (const rel of listOpFiles(from.vault.opsDir)) {
    if (rel.startsWith(`${to.vault.deviceId}${path.sep}`)) continue;
    const target = path.join(to.vault.opsDir, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(from.vault.opsDir, rel), target);
  }
  pull(to);
}

/** Re-reads the vault into the cache without any file movement. */
export function pull(device: Device): void {
  ingestVault(device.vault.db, device.vault.opsDir);
}

/** Delivers just one device's segments, for controlling arrival order. */
export function deliverDevice(from: Device, to: Device, deviceId: string): void {
  for (const rel of listOpFiles(from.vault.opsDir)) {
    if (!rel.startsWith(`${deviceId}${path.sep}`)) continue;
    const target = path.join(to.vault.opsDir, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(from.vault.opsDir, rel), target);
  }
  pull(to);
}

export function syncBoth(a: Device, b: Device): void {
  sync(a, b);
  sync(b, a);
}

export interface Snapshot {
  decks: unknown[];
  cards: unknown[];
  reviewLogs: unknown[];
  templates: unknown[];
  settings: unknown[];
}

/** Everything a device would answer queries from, for convergence assertions. */
export function snapshot(device: Device): Snapshot {
  const q = (sql: string) => device.vault.db.prepare(sql).all();
  return {
    decks: q("SELECT * FROM decks ORDER BY id"),
    cards: q("SELECT * FROM cards ORDER BY id"),
    reviewLogs: q("SELECT * FROM review_logs ORDER BY id"),
    templates: q("SELECT * FROM card_templates ORDER BY id"),
    settings: q("SELECT * FROM user_settings"),
  };
}

/** Throws the cache away and rebuilds it from the log alone. */
export function rebuildCache(device: Device): Device {
  device.vault.close();
  rmSync(path.join(device.vault.cachePath), { force: true });
  rmSync(`${device.vault.cachePath}-wal`, { force: true });
  rmSync(`${device.vault.cachePath}-shm`, { force: true });

  const vault = openVault({
    vaultDir: device.vault.vaultDir,
    deviceId: device.vault.deviceId,
    cacheDir: path.dirname(device.vault.cachePath),
  });
  return { name: device.name, vault, repo: createLocalRepository(vault) };
}

/** How many ops this device has appended to its own log. */
export function countOps(device: Device): number {
  const dir = path.join(device.vault.opsDir, device.vault.deviceId);
  let total = 0;
  for (const name of readdirSync(dir)) {
    total += readFileSync(path.join(dir, name), "utf8")
      .split("\n")
      .filter((l) => l.trim()).length;
  }
  return total;
}
