"use client";

import { Suspense } from "react";
import { getDb } from "@/lib/db";
import { useRouter, useSearchParams } from "next/navigation";
import { CardForm } from "@/components/card-form";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";

export default function NewCardPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center py-20">
          <p className="text-slate-500 dark:text-slate-400">Loading...</p>
        </div>
      }
    >
      <NewCardContent />
    </Suspense>
  );
}

function NewCardContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const deckId = searchParams.get("deck");

  const checkDuplicate = async (title: string) => {
    if (!deckId) return null;
    return getDb().cards.findDuplicate(deckId, title);
  };

  const handleSubmit = async (data: { content: string }) => {
    if (!deckId) return;
    try {
      await getDb().cards.create({ deck_id: deckId, content: data.content });
      router.push(`/decks/${deckId}`);
    } catch {
      // Stay on the form so the user can retry.
    }
  };

  if (!deckId) {
    return (
      <div className="text-center py-20">
        <p className="text-slate-500 dark:text-slate-400">
          No deck specified.
        </p>
        <Link
          href="/decks"
          className="text-accent-500 hover:text-accent-600 text-sm mt-2 inline-block"
        >
          Go to decks
        </Link>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div>
        <Link
          href={`/decks/${deckId}`}
          className="text-sm text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
        >
          <ArrowLeft className="inline h-4 w-4" /> Back to deck
        </Link>
        <h1 className="text-2xl font-bold mt-1">New Card</h1>
      </div>
      <CardForm onSubmit={handleSubmit} submitLabel="Create Card" checkDuplicate={checkDuplicate} />
    </div>
  );
}
