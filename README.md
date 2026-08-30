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
- **Local-first** — your decks live in a folder you control, with no account required

## Tech Stack

- [Next.js](https://nextjs.org) (App Router)
- [SQLite](https://sqlite.org) via `node:sqlite` (local vault, no external database)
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
  koku.sqlite    # decks, cards, review history, settings
  blobs/         # card images, stored by content hash
```

Set `KOKU_VAULT_DIR` to keep it somewhere else:

```bash
KOKU_VAULT_DIR="$HOME/Documents/Koku" npm run dev
```

## Syncing between devices

Point `KOKU_VAULT_DIR` at a folder managed by Google Drive, Dropbox, iCloud Drive, or Syncthing and your collection follows you between machines.

Two caveats worth knowing before you do:

- **Make the folder available offline.** Google Drive and iCloud Drive default to keeping files in the cloud as placeholders. SQLite cannot read a placeholder, so mark the vault folder "Available offline" (Drive) or keep it downloaded (iCloud).
- **Don't study on two machines at once.** Today the vault is a single SQLite file, so two devices writing at the same time can conflict, and a file-sync service resolves that by picking one copy and discarding the other. Let one device finish syncing before you open Koku on another. Conflict-free multi-device sync is the next milestone — see [docs/local-first-design.md](docs/local-first-design.md).

Backing up is just copying the vault folder.

## Using hosted Supabase instead

Koku can still run against a [Supabase](https://supabase.com) project if you want a hosted, multi-device setup today:

```
NEXT_PUBLIC_KOKU_BACKEND=supabase
NEXT_PUBLIC_SUPABASE_URL=your-supabase-url
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
```

Apply the migrations in `supabase/` to your project first.
