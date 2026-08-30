import "server-only";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { SCHEMA_SQL } from "./schema";

/**
 * The vault directory holds the user's data. Point KOKU_VAULT_DIR at a synced
 * folder (Google Drive, Dropbox, Syncthing) to share a collection between
 * machines.
 */
export function vaultDir(): string {
  return process.env.KOKU_VAULT_DIR ?? path.join(homedir(), ".koku", "vault");
}

export function blobsDir(): string {
  return path.join(vaultDir(), "blobs");
}

let db: DatabaseSync | null = null;

/** Opens the local database, creating and migrating it on first use. */
export function getVaultDb(): DatabaseSync {
  if (db) return db;

  mkdirSync(blobsDir(), { recursive: true });

  const instance = new DatabaseSync(path.join(vaultDir(), "koku.sqlite"));
  instance.exec("PRAGMA journal_mode = WAL");
  instance.exec("PRAGMA foreign_keys = ON");
  instance.exec(SCHEMA_SQL);

  db = instance;
  return db;
}
