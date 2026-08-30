"use client";

import { getDb } from "@/lib/db";
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { CardForm } from "@/components/card-form";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { Card } from "@/lib/types";

export default function EditCardPage() {
  const params = useParams();
  const cardId = params.id as string;
  const router = useRouter();
  const [card, setCard] = useState<Card | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetch = async () => {
      setCard(await getDb().cards.get(cardId));
      setLoading(false);
    };
    fetch();
     
  }, [cardId]);

  const checkDuplicate = async (title: string) => {
    if (!card) return null;
    return getDb().cards.findDuplicate(card.deck_id, title, cardId);
  };

  const handleSubmit = async (data: {
    content: string;
  }) => {
    try {
      await getDb().cards.update(cardId, { content: data.content });
      router.push(`/cards/${cardId}`);
    } catch {
      // Stay on the form so the user can retry.
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <p className="text-slate-500 dark:text-slate-400">Loading...</p>
      </div>
    );
  }

  if (!card) {
    return (
      <div className="text-center py-20">
        <p className="text-slate-500 dark:text-slate-400">Card not found</p>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div>
        <Link
          href={`/cards/${cardId}`}
          className="text-sm text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
        >
          <ArrowLeft className="inline h-4 w-4" /> Back to card
        </Link>
        <h1 className="text-2xl font-bold mt-1">Edit Card</h1>
      </div>
      <CardForm
        initial={{
          content: card.content,
        }}
        onSubmit={handleSubmit}
        submitLabel="Save Changes"
        cardId={card.id}
        checkDuplicate={checkDuplicate}
      />
    </div>
  );
}
