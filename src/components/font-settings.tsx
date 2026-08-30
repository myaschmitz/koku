"use client";

import { useEffect, useState } from "react";
import { getDb } from "@/lib/db";

const FONT_FAMILIES: Record<string, string> = {
  sans: "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif",
  serif: "Georgia, Cambria, 'Times New Roman', Times, serif",
  mono: "var(--font-geist-mono), ui-monospace, SFMono-Regular, monospace",
};

export function FontSettings() {
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {

    const apply = (fontSize: number, fontFamily: string) => {
      const root = document.documentElement;
      root.style.setProperty("--card-font-size", `${fontSize}px`);
      root.style.setProperty(
        "--card-font-family",
        FONT_FAMILIES[fontFamily] ?? FONT_FAMILIES.sans,
      );
    };

    const load = async () => {
      const settings = await getDb().settings.get();
      apply(settings.font_size, settings.font_family);
      setLoaded(true);
    };

    load();
  }, []);

  // Apply defaults before user settings load
  useEffect(() => {
    if (!loaded) {
      const root = document.documentElement;
      if (!root.style.getPropertyValue("--card-font-size")) {
        root.style.setProperty("--card-font-size", "16px");
        root.style.setProperty(
          "--card-font-family",
          FONT_FAMILIES.sans,
        );
      }
    }
  }, [loaded]);

  return null;
}
