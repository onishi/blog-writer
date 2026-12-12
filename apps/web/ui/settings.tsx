// The service's settings (GET/PUT /api/settings), read once and shared by every screen.

import { useEffect, useState } from "react";
import { api } from "./api.ts";

export type Format = "markdown" | "hatena";
export const FORMATS: Record<Format, string> = { markdown: "Markdown", hatena: "はてな記法" };

export interface Settings {
  format: Format;
  hatena: { heading_space: boolean; list_space: boolean };
}

let cache: Settings | null = null;
let loading: Promise<Settings> | null = null;
const listeners = new Set<(s: Settings) => void>();

function load(): Promise<Settings> {
  loading ??= api<Settings>("/settings").then((s) => (cache = s));
  return loading;
}

/** The settings (null until loaded), and a function to change some of them. */
export function useSettings(): [Settings | null, (change: Partial<Settings>) => Promise<void>] {
  const [s, setS] = useState<Settings | null>(cache);
  useEffect(() => {
    listeners.add(setS);
    if (!cache) load().then(setS, () => {});
    return () => {
      listeners.delete(setS);
    };
  }, []);
  const save = async (change: Partial<Settings>) => {
    const next = await api<Settings>("/settings", { method: "PUT", body: change });
    cache = next;
    for (const f of listeners) f(next);
  };
  return [s, save];
}
