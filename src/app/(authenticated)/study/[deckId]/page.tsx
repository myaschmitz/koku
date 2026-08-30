"use client";

import { getDb } from "@/lib/db";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Palmtree } from "lucide-react";
import { StudySession } from "@/components/study-session";
import type { Card, UserSettings } from "@/lib/types";

export default function StudyDeckPage() {
  const params = useParams();
  const deckId = params.deckId as string;
  const [cards, setCards] = useState<Card[]>([]);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetch = async () => {
      const db = getDb();
      const [cardsData, settingsData] = await Promise.all([
        db.cards.listDue(deckId),
        db.settings.get(),
      ]);

      setCards(cardsData);
      setSettings(settingsData);
      setLoading(false);
    };
    fetch();
     
  }, [deckId]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20" role="status" aria-live="polite">
        <p className="text-slate-500 dark:text-slate-400">Loading...</p>
      </div>
    );
  }

  if (settings?.vacation_mode) {
    return (
      <div className="text-center py-20">
        <Palmtree className="h-10 w-10 text-emerald-500 mx-auto mb-3" aria-hidden="true" />
        <h1 className="text-xl font-semibold mb-2">Vacation Mode Active</h1>
        <p className="text-slate-500 dark:text-slate-400 mb-4">
          Reviews are paused. Turn off vacation mode in{" "}
          <Link href="/settings" className="text-accent-500 hover:text-accent-600">
            settings
          </Link>{" "}
          to resume studying.
        </p>
        <Link
          href={`/decks/${deckId}`}
          className="text-accent-500 hover:text-accent-600 text-sm"
        >
          <ArrowLeft className="inline h-4 w-4" aria-hidden="true" /> Back to deck
        </Link>
      </div>
    );
  }

  if (cards.length === 0) {
    return (
      <div className="text-center py-20">
        <h1 className="text-xl font-semibold mb-2">No cards due!</h1>
        <p className="text-slate-500 dark:text-slate-400 mb-4">
          All caught up for this deck. Check back later.
        </p>
        <Link
          href={`/decks/${deckId}`}
          className="text-accent-500 hover:text-accent-600 text-sm"
        >
          <ArrowLeft className="inline h-4 w-4" aria-hidden="true" /> Back to deck
        </Link>
      </div>
    );
  }

  return <StudySession cards={cards} settings={settings!} />;
}
