import "server-only";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { cacheDir, loadDeviceId, writeJsonAtomic } from "./config";
import { ensureIngested, ingestVault, watchVault } from "./ingest";
import { MERGE_SQL, SCHEMA_SQL } from "./schema";

/**
 * The vault directory holds the user's data. Point KOKU_VAULT_DIR at a synced
 * folder (Google Drive, Dropbox, iCloud Drive, Syncthing) to share a collection
 * between machines.
 *
 * Everything in it is immutable or append-only and written by exactly one
 * device, which is what makes whole-file sync safe. The SQLite database
 * deliberately lives elsewhere.
 */
export function defaultVaultDir(): string {
  return process.env.KOKU_VAULT_DIR ?? path.join(homedir(), ".koku", "vault");
}

const FORMAT_VERSION = 1;

interface VaultManifest {
  formatVersion: number;
  vaultId: string;
  createdAt: string;
}

export interface VaultContext {
  vaultDir: string;
  opsDir: string;
  blobsDir: string;
  cachePath: string;
  vaultId: string;
  deviceId: string;
  db: DatabaseSync;
  close(): void;
}

function readOrCreateManifest(dir: string): VaultManifest {
  const file = path.join(dir, "vault.json");

  if (existsSync(file)) {
    let parsed: Partial<VaultManifest>;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<VaultManifest>;
    } catch {
      throw new Error(`Vault manifest at ${file} is unreadable`);
    }
    if (typeof parsed.vaultId !== "string" || !parsed.vaultId) {
      throw new Error(`Vault manifest at ${file} has no vaultId`);
    }
    if ((parsed.formatVersion ?? 0) > FORMAT_VERSION) {
      throw new Error(
        `Vault at ${dir} was written by a newer version of Koku (format ${parsed.formatVersion})`,
      );
    }
    return {
      formatVersion: parsed.formatVersion ?? FORMAT_VERSION,
      vaultId: parsed.vaultId,
      createdAt: parsed.createdAt ?? "",
    };
  }

  writeJsonAtomic(file, {
    formatVersion: FORMAT_VERSION,
    vaultId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  } satisfies VaultManifest);

  // Re-read, in case another process created it first and won the rename.
  return readOrCreateManifest(dir);
}

export interface OpenVaultOptions {
  vaultDir?: string;
  deviceId?: string;
  cacheDir?: string;
  /** Watch for other devices' ops. Off in tests, which ingest explicitly. */
  watch?: boolean;
}

/** Opens a vault and its cache, replaying anything the cache has not seen. */
export function openVault(opts: OpenVaultOptions = {}): VaultContext {
  const dir = opts.vaultDir ?? defaultVaultDir();
  const opsDir = path.join(dir, "ops");
  const blobs = path.join(dir, "blobs");
  const deviceId = opts.deviceId ?? loadDeviceId();

  mkdirSync(path.join(opsDir, deviceId), { recursive: true });
  mkdirSync(blobs, { recursive: true });

  const manifest = readOrCreateManifest(dir);
  const caches = opts.cacheDir ?? cacheDir();
  mkdirSync(caches, { recursive: true });
  const cachePath = path.join(caches, `${manifest.vaultId}.sqlite`);

  const db = new DatabaseSync(cachePath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA_SQL);
  db.exec(MERGE_SQL);

  ingestVault(db, opsDir);
  const unwatch = opts.watch ? watchVault(db, opsDir) : () => {};

  return {
    vaultDir: dir,
    opsDir,
    blobsDir: blobs,
    cachePath,
    vaultId: manifest.vaultId,
    deviceId,
    db,
    close() {
      unwatch();
      db.close();
    },
  };
}

let vault: VaultContext | null = null;

/** The process-wide vault, opened on first use. */
export function getVault(): VaultContext {
  if (!vault) vault = openVault({ watch: true });
  return vault;
}

export function blobsDir(): string {
  return getVault().blobsDir;
}

/** The cache, guaranteed to have seen anything already landed in the vault. */
export function getCacheDb(): DatabaseSync {
  const v = getVault();
  ensureIngested(v.db, v.opsDir);
  return v.db;
}
