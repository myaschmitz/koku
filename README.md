# Koku

A spaced repetition flashcard app built for developers. Create decks, write cards with Markdown and syntax-highlighted code blocks, and study using the FSRS algorithm to optimize your learning schedule.

**Try it at [koku.cards](https://koku.cards)**

## Features

- **Spaced repetition** powered by [FSRS](https://github.com/open-spaced-repetition/ts-fsrs) for intelligent review scheduling
- **Markdown support** with syntax-highlighted code blocks
- **Deck organization** for grouping related cards
- **Image support** including HEIC conversion
- **Vacation mode** to pause reviews when you're away
- **Dark mode** support
- **Keyboard shortcuts** for faster workflows
- **Local-first** — your decks live in a folder you control, with no account required, and sync between devices through any file-sync service without losing reviews

## Tech Stack

- [Next.js](https://nextjs.org) (App Router)
- [SQLite](https://sqlite.org) via `node:sqlite` (a local cache over an append-only vault, no external database)
- [Tailwind CSS](https://tailwindcss.com)
- [ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs) (spaced repetition algorithm)
- [react-markdown](https://github.com/remarkjs/react-markdown) + [Shiki](https://shiki.matsu.io) (syntax highlighting)

## Getting Started - Running Locally

Koku stores everything on your own machine. There is no account, no sign-in, and no server to configure.

### Prerequisites

- Node.js 22 or newer (Koku uses the built-in `node:sqlite` module)

### Setup

1. Clone the repository
2. Install dependencies:

   ```bash
   npm install
   ```

3. Run it:

   ```bash
   npm run dev
   ```

4. Open [http://localhost:3000](http://localhost:3000)

## Where your data lives

By default Koku creates a vault at `~/.koku/vault`:

```
vault/
  vault.json                   # format version and vault id
  ops/
    dev_7f3a91/000001.jsonl    # this device's operation log, append-only
    dev_c40b12/000001.jsonl    # another device's log, read-only to this one
  blobs/                       # card images, stored by content hash
```

Every change you make is one line appended to your own device's log. Nothing in the vault is ever rewritten in place, and no two devices ever write the same file.

The SQLite database is deliberately *not* in the vault. It lives at `~/.koku/cache/<vault-id>.sqlite` and is a disposable cache built by replaying the log — delete it and Koku rebuilds it on the next start. Your device's id lives outside the vault too, in `~/.koku/config.json`, so copying a vault folder to another machine never produces two devices claiming the same id.

Set `KOKU_VAULT_DIR` to keep the vault somewhere else:

```bash
KOKU_VAULT_DIR="$HOME/Documents/Koku" npm run dev
```

## Syncing between devices

Point `KOKU_VAULT_DIR` at a folder managed by Google Drive, Dropbox, iCloud Drive, or Syncthing and your collection follows you between machines. You can study on two machines at the same time, offline, and nothing is lost.

That works because the sync service only ever moves append-only files that a single device owns, so it has no conflict to resolve. Koku does the merging itself when it reads another device's log:

- **Review history is a union.** If you study the same deck on a laptop and a phone while both are offline, every review from both devices is kept.
- **Card scheduling resolves to the later review.** Each review carries its complete FSRS result, so the winning one leaves the card in a coherent state. The other review still survives in your history.
- **Card, deck, and settings edits merge field by field.** Rewriting a card on your laptop while suspending it on your phone keeps both changes.
- **Deletions stick.** A deleted card is tombstoned, so an edit still in flight from another device cannot bring it back.
- **Images can never conflict.** They are stored under their own content hash.

Two caveats worth knowing:

- **Make the folder available offline.** Google Drive and iCloud Drive default to keeping files in the cloud as placeholders that are not really on disk. Mark the vault folder "Available offline" (Drive) or keep it downloaded (iCloud).
- **Sync latency is not sync safety.** Both devices keep all of their reviews, but a card's scheduling reflects only the later of two concurrent reviews. Reviewing the same card twice before the devices see each other means one of those answers does not affect the schedule.

Backing up is just copying the vault folder. The design is written up in [docs/local-first-design.md](docs/local-first-design.md).

## Using hosted Supabase instead

Koku can still run against a [Supabase](https://supabase.com) project if you want a hosted, multi-device setup today:

```
NEXT_PUBLIC_KOKU_BACKEND=supabase
NEXT_PUBLIC_SUPABASE_URL=your-supabase-url
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
```

Apply the migrations in `supabase/` to your project first.
