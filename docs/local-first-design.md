# Local-first Koku: design proposal

Status: phases 0, 1 and 2 are implemented; phase 3 is not. Sections marked *as built* record where the implementation diverged from the original proposal. Author: design spike.

## 1. Goal

Let someone clone this repo, run it on their own machine, and have all of their decks, cards, review history, and images stored in a directory they choose — with no Supabase project, no account, and no network dependency. If they point that directory at Google Drive, Dropbox, iCloud Drive, or Syncthing, their devices stay in sync without Koku operating any server.

Non-goals for this design: multi-user collaboration, sharing decks between people, real-time sync, a hosted Koku sync service, and mobile apps. Keeping `koku.cards` running on Supabase is treated as an explicit option, not a requirement.

## 2. What the code looks like today

The refactor is more tractable than it first appears, because the app is already almost entirely client-side.

- Every data-touching page is a `"use client"` component that talks to `@supabase/ssr`'s browser client directly. There is no server-side data layer to unwind.
- Only three server touchpoints exist: `src/app/page.tsx` (landing redirect), `src/app/auth/confirm/route.ts` and `src/app/auth/callback/route.ts` (OTP/OAuth), and `src/app/api/account/delete/route.ts`.
- The query surface is narrow and boring. Across ~38 files: `.from()` on five tables (`cards` 32, `user_settings` 11, `decks` 11, `review_logs` 5, `card_templates` 4), with only `select/insert/update/delete/eq/in/lte/order/limit/single/maybeSingle` and a `count: "exact", head: true`. There is exactly one RPC (`end_vacation_mode`) and one storage bucket (`card-images`).
- `auth.getUser()` appears at 19 call sites, almost always just to obtain `user.id` for a `.eq("user_id", ...)` filter. In a single-user local app every one of those disappears.
- The local-first primitives are already vendored: `sql.js` and `jszip` (for Anki `.apkg` import/export), an IndexedDB write queue in `src/lib/offline-queue.ts`, and a JSON export path.

The important structural finding: `scheduleCard()` in `src/lib/srs.ts` computes the complete post-review FSRS state, and `study-session.tsx` writes all of it (`stability`, `difficulty`, `elapsed_days`, `scheduled_days`, `reps`, `lapses`, `state`, `due`, `last_review`) in one update. Reviews therefore carry their own outcome. A merge algorithm never has to re-run FSRS to reconcile two devices — it only has to order the writes. This is what makes the sync story below simple.

## 3. The trap: do not put the SQLite file in Google Drive

The obvious design — one `koku.db` living in `~/Google Drive/Koku/` — is the one that will corrupt user data, and it should be rejected up front.

- File sync services replicate whole files on a delay. SQLite expects byte-range control over its file plus its `-wal` and `-shm` sidecars. A sync daemon copying those three files at slightly different moments produces a torn, unrecoverable database.
- Even with `journal_mode=DELETE`, two devices that both study offline produce two divergent full-file versions. Drive resolves that as last-writer-wins or a "conflicted copy", silently discarding one device's reviews.
- Google Drive Desktop defaults to *streaming* mode, where files are cloud placeholders that are not on disk. `better-sqlite3` opening a placeholder will stall or fail.

The rule this design follows: **the synced directory contains only immutable, append-only, single-writer files. The SQLite database is a local, disposable cache that never enters the synced directory.**

## 4. Prior art: Obsidian and KeePass

Two well-known local-first apps sync via user-supplied cloud folders, and they take opposite approaches. Both are instructive, and neither is a perfect fit for Koku.

### 4.1 Obsidian: shard the data until file granularity equals edit granularity

An Obsidian vault is a plain folder of Markdown files, one file per note, with no database. This is the entire trick: because each note is an independent file, whole-file last-writer-wins from a dumb sync daemon is *usually* correct. Two devices rarely edit the same note in the same window, so conflicts rarely arise. Obsidian itself contains no merge logic for notes at all — it delegates conflict handling to Dropbox or iCloud, which produce "conflicted copy" files that the user resolves by hand. The local search and backlink index is a rebuildable cache, not the source of truth.

Where this breaks is exactly where a file is shared and mutated frequently: `.obsidian/workspace.json` (UI layout, written constantly) and plugin settings are a well-documented source of endless conflict copies. It is common advice to exclude `.obsidian/` from sync entirely.

Notably, Obsidian's official documentation recommends *against* using Dropbox, Google Drive, or OneDrive for an actively used vault, and steers users to paid Obsidian Sync, which relays through their server with per-file version history and merges settings JSON key-by-key rather than whole-file. In other words: even the poster child for "just put a folder in Dropbox" tells you not to put the folder in Dropbox.

### 4.2 KeePass / KDBX: one file, but the application owns the merge

A `.kdbx` database is the opposite design — a single self-contained encrypted file, which is precisely the shape this document warned against in section 3. It works anyway, for two specific reasons.

First, KDBX is a *document*, not a live database. It is read fully into memory and written back whole, via write-temp-then-rename. There are no `-wal` or `-shm` sidecar files for a sync daemon to tear apart, and there is never a partially-written state on disk. This is the single biggest technical difference from SQLite, and the reason "kdbx in Drive" works while "sqlite in Drive" corrupts.

Second, and more importantly, the format was designed for merging and the app refuses to trust the sync layer. Every entry and group carries an immutable UUID and a last-modification timestamp, and deletions are recorded as tombstones in a `DeletedObjects` list with a deletion time. KeePass's "Synchronize" re-reads the remote file and folds it into the in-memory database: entries are matched by UUID, the later modification time wins, and a tombstone beats an entry only if the deletion is newer than that entry's last modification — which is what stops a stale device from resurrecting something you deleted. Clients like KeePassXC and Strongbox do the same thing, detecting that the remote file changed since load and merging rather than overwriting.

The caveat is that this safety is opt-in at the application level. If two devices both save a `.kdbx` without a merge step, the sync service resolves it as whole-file last-writer-wins and one device's new entries are simply gone. Users do hit this. The merge feature exists precisely because folder sync alone is not sufficient. KeePass also merges at *entry* granularity rather than per field, so two edits to different fields of the same entry still resolve as one entry winning wholesale.

### 4.3 Why Koku can't just copy either one

The Obsidian model is tempting — one Markdown file per card, decks as folders, SRS state in YAML frontmatter — and it would give human-readable, greppable, git-friendly data for free. It fails on write frequency. Obsidian notes are edited occasionally and typically by one device at a time; Koku *rewrites a card on every single review*. A study session mutates dozens of cards in minutes, and reviewing the same deck on a phone and a laptop is the normal case, not the edge case. That turns Koku's primary data into the `workspace.json` problem rather than the note problem: constant churn and frequent conflicted copies, with silently lost reviews.

The KeePass model transfers much better, and section 5 is essentially KeePass's discipline with one change. Koku adopts the parts that make KDBX merges safe — stable UUIDs, per-record modification times, and deletion tombstones — but replaces "rewrite the whole document on every save, and hope the app remembered to merge first" with append-only per-device logs. That buys three things KDBX cannot offer: a study session appends a few hundred bytes instead of re-uploading the entire database, two devices can never write the same file so the sync layer has no conflict to resolve or get wrong, and merges are field-level rather than entry-level, so editing a card's content on a laptop and suspending it on a phone both survive.

The honest summary is that Obsidian works because its data shards naturally, KeePass works because its app merges defensively, and Koku needs the second property while having neither the first nor the luxury of a single infrequent save.

## 5. Proposed architecture

Three layers: a repository interface the UI talks to, a local SQLite cache that answers queries fast, and a synced vault directory that is the durable source of truth.

```mermaid
graph TD
  UI["Client pages & components<br/>(unchanged React)"] --> Repo["lib/db — repository interface"]
  Repo --> Local["Local adapter → /api/local/*"]
  Repo -.optional.-> Supa["Supabase adapter (hosted koku.cards)"]
  Local --> Cache[("SQLite cache<br/>~/.koku/cache/&lt;vault&gt;.sqlite<br/>NOT synced")]
  Local --> Vault["Vault writer/reader"]
  Vault --> Dir[/"Vault directory<br/>~/Google Drive/Koku/<br/>append-only files only"/]
  Dir -.->|"Drive / Dropbox / Syncthing"| Dir2[/"Same vault on another device"/]
  Dir2 --> Cache2[("That device's own cache")]
```

### 5.1 Vault layout

```
Koku/
  vault.json                       # { formatVersion, vaultId, createdAt }
  ops/
    dev_7f3a91/000001.jsonl        # append-only segments; ONLY this device writes here
    dev_7f3a91/000002.jsonl
    dev_c40b12/000001.jsonl        # another device's segments; read-only to us
  blobs/
    a3/f9c1e0....png               # content-addressed by sha256, immutable
  snapshots/
    000000000420.sqlite            # optional compaction checkpoint (phase 3)
```

*As built:* everything above except `snapshots/`, which is phase 3 and does not exist yet. `vault.json` is `{ formatVersion: 1, vaultId, createdAt }`; the vault id names the cache file at `~/.koku/cache/<vaultId>.sqlite`. A vault whose `formatVersion` is newer than the running code is refused rather than half-read. Segments rotate at 1 MiB.

Each device generates a device id on first run and stores it *outside* the vault (in `~/.koku/config.json`), so a copied vault directory never produces two devices claiming the same id. Because a device only ever appends to files under its own `ops/<device-id>/` prefix, two devices can never write the same file, and the sync service has no conflict to resolve. Segments rotate at a size threshold so individual file writes stay small and sync quickly.

### 5.2 Operation log

Every mutation appends one JSON line:

```json
{"id":"01JBQ...","device":"dev_7f3a91","ts":"2026-08-29T22:10:03.412Z","lamport":1043,"entity":"card","op":"update","key":"9f2c...","fields":{"state":2,"due":"2026-09-03T18:00:00.000Z","stability":12.4}}
```

Entities map to today's tables: `deck`, `card`, `review_log`, `card_template`, `settings`. Ops are `create`, `update` (sparse — only changed fields), and `delete` (a tombstone, so a stale `update` arriving from another device cannot resurrect a deleted card).

Reads never touch the log. On startup, and whenever the vault changes on disk, the local adapter ingests any op segments it has not yet applied and folds them into the SQLite cache. The cache stores a per-device watermark (last applied segment and offset), so ingestion is incremental rather than a full replay.

Writes are: append to the current segment (atomically — write to a temp file and `rename`, or `O_APPEND` a length-prefixed line with a trailing checksum), then apply to the cache. If the process dies between the two, the next startup re-ingests from the watermark and self-heals. The log is authoritative; the cache is rebuildable from scratch at any time by deleting it.

*As built:*

- A batch of ops is one `O_APPEND` write of whole lines, so a reader sees all of the batch or none of it. There is no length prefix or checksum: a partially copied tail is detected by scanning back to the last newline and simply left for the next pass.
- A local write does not apply itself directly. It appends to the log and then runs the ordinary ingest pass, so its own ops reach the cache through exactly the same fold as a remote device's. That is what makes "delete the cache and replay" produce identical state rather than merely similar state, and it means the crash-recovery path is the only write path.
- The watermark is a byte offset per *file* rather than per device, which falls out of having to glob loosely: `000002 (1).jsonl` is a different file from `000002.jsonl` and needs its own offset. A file that has shrunk since it was last read is replayed from zero, which is safe because the fold is idempotent.
- Because column defaults would otherwise be a hidden second source of truth, the cache schema has no `now()` defaults. Every value a device can observe comes from an op, or two devices replaying the same log would disagree on `created_at`.
- Ingestion is hostile-input tolerant all the way down. Unknown entities and unknown fields are ignored, values that SQLite cannot bind are dropped field by field, and an op that throws anyway is logged and skipped. The failure mode being designed out is a single bad line making every future ingest — including a cold rebuild — throw, which would leave the app unable to start at all.

### 5.3 Conflict resolution

Ops are totally ordered by `(lamport, ts, device)`. Merge is a deterministic fold in that order, so every device converges on the same state regardless of the order files arrive.

- **Review logs** are append-only and keyed by op id, so the merge is a set union. Two devices studying offline both keep their full history — nothing is lost.
- **Card scheduling state** is last-writer-wins per field. Because each review op carries the complete FSRS result, the winning op leaves the card in a coherent, self-consistent state. The loser's review still survives in the review log.
- **Card and deck content edits** are last-writer-wins per field, which is why `update` ops are sparse: editing a card's content on a laptop and suspending it on a phone both survive, because they touch different fields.
- **Settings** are last-writer-wins per field, for the same reason.
- **Blobs** are content-addressed and immutable, so they can never conflict.

*As built:* the fold is order-independent rather than replay-ordered. Each column carries the `(lamport, ts, device)` stamp of the op that last wrote it, and a write lands only if its own stamp is strictly newer. Sorting a batch is therefore an optimisation, not a correctness requirement: a device's ops arriving days after a peer's later edits change nothing, and re-ingesting a segment is a no-op. Three details are worth recording:

- **Tombstones are absolute**, not KeePass's "newest write wins". Once a key is deleted, no op can recreate it. Ids are UUIDs, so a legitimate later create can never reuse a tombstoned key, and this removes a whole class of resurrection bugs at no real cost. Deleting a deck also emits an explicit tombstone per card in it, rather than relying on the cache's `ON DELETE CASCADE`, so a concurrent edit to one of those cards on another device cannot leave an orphan behind.
- **A card's deck is merged, not enforced.** `cards.deck_id` is deliberately not a foreign key in the cache, and deck deletion does not cascade to cards. A cascade would be an order-dependent side effect sitting outside the fold: whether it caught a given card would depend on whether the delete was folded in before or after that card was moved elsewhere, so a device syncing incrementally and the same device rebuilding its cache from the same log could disagree. Instead a card whose deck does not exist — deleted, or simply not synced yet — is kept intact and filtered out of every read, and it reappears with its content the moment a deck it names exists. Review logs keep their foreign key and cascade, because a log's card never changes and so the cascade cannot depend on order.
- **An op whose parent row has not arrived is buffered, not dropped.** Sync services deliver files out of order, so a card can arrive before its deck. Those ops go to a `pending_ops` table and are retried after every later ingest.
- **Skeleton rows are unstamped.** When an update genuinely does arrive before its create, the row is materialised from schema defaults and only the fields the update touched are stamped, so the create still wins for everything else when it turns up.

Because FSRS state is replayable in principle (`rating` + `reviewed_at` + the settings in effect), a "recompute scheduling from review history" repair command is a plausible later addition for pathological divergence. It is deliberately not part of the normal path.

Defensive detail worth building in from the start: sync services do sometimes produce artifacts like `000002 (1).jsonl` or `000002.conflict.jsonl`. The ingester should glob loosely, ingest anything that parses, and dedupe by op id — which is free, since the fold is already idempotent.

### 5.4 Images

Today images go to the `card-images` bucket at `userId/cardId/uuid.png`, and markdown stores that path, with `resolveImageUrl()` expanding it against `NEXT_PUBLIC_SUPABASE_URL`.

Locally, images become content-addressed blobs: hash the bytes with sha256, store at `blobs/<first2>/<rest>.<ext>`, and reference them in markdown as `blob:<sha256>.png`. `resolveImageUrl()` maps that to `/api/local/blob/<sha256>`, served by a route handler. HEIC conversion stays exactly as it is, client-side, before hashing.

This is strictly better than the current model in two ways. Duplicate images across cards store once. And `duplicateCardImages()` in `src/lib/duplicate-utils.ts` — which currently issues a storage `copy()` per image — becomes a no-op, because the duplicated card just references the same hashes.

### 5.5 Runtime and file access

The app runs as a normal Next.js server on `localhost`, with route handlers under `/api/local/*` doing `node:fs` and SQLite work. The user runs `npm run build && npm start` (or a wrapper script that opens the browser). The vault directory comes from `KOKU_VAULT_DIR`, or from a first-run setup screen that writes `~/.koku/config.json`.

Use `node:sqlite` (built in, Node 22+) or `better-sqlite3`. Note `package.json` currently declares `engines.node >= 20.19.0`; targeting `node:sqlite` would mean raising that to 22.

Browser File System Access API (`showDirectoryPicker`) was considered as a way to avoid a local server entirely, but Firefox and Safari support rules it out. A Tauri or Electron shell is the natural later step for a real double-clickable app, and this architecture is compatible with it — only the transport under the repository interface changes.

### 5.6 The repository interface

The one new abstraction. Derived from actual call-site usage, not speculation:

- `decks`: `listWithCounts()`, `get(id)`, `create()`, `update(id, fields)`, `remove(id)`, `setPinned(id, pinned)`
- `cards`: `listByDeck(deckId)`, `listDue({ deckId?, limit })`, `get(id)`, `create()`, `createMany()`, `update(id, fields)`, `updateMany(ids, fields)`, `remove(id)`, `removeMany(ids)`, `countByDeck(deckId)`
- `reviewLogs`: `create(row)`, `latestForCard(cardId)`, `remove(id)`
- `settings`: `get()` (returning defaults on first read), `update(fields)`
- `templates`: `list()`, `create()`, `update()`, `remove()`
- `blobs`: `put(file) -> hash`, `url(hash)`
- `maintenance`: `endVacationMode()`, `exportVault()`, `importVault()`, `deleteAllData()`

`endVacationMode()` is the local replacement for the `end_vacation_mode()` Postgres RPC — the same logic (shift every non-suspended card's due date by the vacation duration, clear the flags) as a single local transaction emitting one op batch.

### 5.7 What gets deleted

A pleasant amount of the codebase simply goes away.

- `src/lib/supabase/{client,server,middleware}.ts`, `src/app/auth/**`, `src/app/login/**`, and `src/app/api/account/delete/route.ts` are removed. `src/proxy.ts` exists only to gate routes behind auth, so it goes too.
- All 19 `auth.getUser()` calls and every `.eq("user_id", ...)` filter disappear. `user_id` is dropped from the schema and from the `Deck`, `Card`, `ReviewLog`, `UserSettings`, and `CardTemplate` types in `src/lib/types.ts`.
- `src/lib/offline-queue.ts`, `src/hooks/use-offline-sync.ts`, and `src/components/offline-indicator.tsx` lose their reason to exist: local writes cannot fail due to network. The `exec({ type: "update-card", ... })` calls in `study-session.tsx` become direct repository calls. The offline indicator could be repurposed into a "vault sync status" widget, which is a nicer thing to own.
- `src/app/page.tsx` becomes a redirect to `/decks`. `privacy/`, `terms/`, `robots.ts`, `sitemap.ts`, and `@vercel/analytics` are all hosted-deployment concerns to strip or gate.

### 5.8 Schema translation

The Postgres migrations port nearly one-to-one into a single local `schema.sql`, with these adjustments:

- Drop all RLS policies, all `auth.users` foreign keys, and every `user_id` column. `cards.deck_id` also loses its foreign key, for the merge reason given in 5.3.
- `TIMESTAMPTZ` becomes `TEXT` holding ISO-8601 UTC, which is what the app already passes around as strings.
- `gen_random_uuid()` becomes `crypto.randomUUID()` at the call site.
- SQLite has no real boolean. `suspended`, `pinned`, and `vacation_mode` become `INTEGER` 0/1 and need explicit coercion back to `boolean` on read, or the UI's truthiness checks will misbehave. This is the single most likely source of subtle bugs in the port.
- The `update_updated_at()` trigger has no equivalent, and must not have one: `updated_at` is carried in the op that changed the row, so a trigger firing at replay time would make the cache disagree with the log.
- Keep the existing indexes; drop `user_id` from their key lists.
- No column may default to `now()`. A default is a value the log did not supply, so two devices replaying the same log would disagree on it.

## 6. Migration

Two paths, because the users who need this most may not be comfortable with a CLI.

**In-app export (primary).** Add a full-fidelity `koku-backup.zip` export to the hosted app: all five tables as JSON plus every referenced image file. Today's JSON export is lossy — it omits templates, settings, review logs, and images entirely — so this is a genuinely new artifact and worth having regardless of this project. The local app's first-run screen accepts that zip and builds a vault from it.

**CLI import (secondary).** `npm run migrate:supabase` reads existing Supabase credentials from the environment, pulls the five tables, downloads the storage bucket, and writes a fresh vault.

Both paths do the same three things: preserve the original UUIDs so nothing is renumbered; hash each downloaded image and rewrite its markdown reference from the old `userId/cardId/uuid.png` storage path to `blob:<sha256>`; and emit the result as one initial op segment (or a snapshot plus an empty log) so the vault starts in a consistent state.

Round-tripping is worth building too: vault export produces the same zip format, which makes backups, device seeding, and moving *back* to hosted Koku all the same operation.

## 7. Phasing

- **Phase 0 — Repository interface.** Introduce `src/lib/db` and port all ~38 call sites to it, with the Supabase adapter still behind it. Zero behavior change, fully testable against the existing app. This is the bulk of the mechanical work and it de-risks everything after it.
- **Phase 1 — Local single device.** SQLite cache, route handlers, blob storage, schema translation, auth removal. At the end of this phase the app fully works locally with no sync.
- **Phase 2 — The vault.** Op log, ingestion, merge, watermarks, and `fs.watch` for picking up remote changes. This is where Drive sync starts working. Done, including conflict-artifact handling, which moved forward from phase 3 because it is cheap once the fold is idempotent. `fs.watch` is backed up by a throttled rescan on read, since watch events are unreliable on synced and network filesystems.
- **Phase 3 — Durability and polish.** Segment compaction and snapshots, sync-status UI, and optionally a Tauri shell.

Phase 0 is the honest prerequisite: it touches the most files but carries the least risk, and skipping it means every later phase is a rewrite instead of an adapter swap.

## 8. Risks and open questions

- **Google Drive streaming mode is the biggest practical risk.** If the vault folder is a cloud placeholder rather than real local files, reads will stall or fail. The app should detect this at setup and require the folder be marked "Available offline", with a clear error otherwise. iCloud Drive's `.icloud` placeholder stubs are the same problem in a different costume.
- **Clock skew** between devices affects last-writer-wins ordering. The Lamport counter handles causally related edits; genuinely concurrent edits made within a skew window may resolve in a surprising order. Acceptable for a single user's own devices, but worth documenting.
- **Sync latency is not sync safety.** Two devices studying the same deck within the same sync window will both keep their reviews (the log unions), but the card's scheduling state will reflect only the later op. That is the correct trade-off here, and it should be stated in user-facing docs rather than hidden.
- **Log growth.** Measured on the built implementation: a review is two ops (the log entry and the card's new FSRS state) totalling about 780 bytes. Two hundred reviews a day — heavier than a real user — comes to roughly 55 MB a year, and a normal fifty a day to under 15 MB. That is small enough that compaction stays deferred to phase 3 rather than being rushed into phase 2.
- **Unresolvable pending ops accumulate.** An op whose parent never arrives — because the segment holding it was lost — sits in `pending_ops` forever. It is a few hundred bytes and it self-heals if the missing file ever turns up, so it is untended for now, but it deserves a sync-status surface in phase 3.
- **Do we keep the Supabase adapter at all?** Keeping it means `koku.cards` stays alive and the interface stays honest, at the cost of maintaining two adapters and their tests forever. Dropping it makes the codebase substantially smaller. This is a product decision, not a technical one, and it should be made before phase 1 rather than discovered during it.
- **Anki `.apkg` import/export is unaffected** — it already runs entirely client-side through `sql.js` and `jszip`, and only needs its final write redirected through the repository interface.
