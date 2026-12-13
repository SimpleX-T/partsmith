"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { formatMoney } from "@/core";

export const API_BASE = (process.env.NEXT_PUBLIC_API_BASE ?? "http://localhost:8787").replace(/\/$/, "");

interface CurrencyState {
  currency: string;
  rate: number;
  country: string | null;
  updated: string | null;
  /** Format a USD amount in the visitor's currency. */
  money: (usd: number) => string;
  setCurrency: (code: string) => void;
}

const Ctx = createContext<CurrencyState>({ currency: "USD", rate: 1, country: null, updated: null, money: (n) => formatMoney(n, "USD", 1), setCurrency: () => {} });
export const useCurrency = () => useContext(Ctx);

const KEY = "partsmith.currency";

/** Asks the Worker for the visitor's currency (from their country) unless they picked one. */
export function CurrencyProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState({ currency: "USD", rate: 1, country: null as string | null, updated: null as string | null });

  const load = useCallback(async (override?: string) => {
    const q = override ? `?currency=${override}` : "";
    try {
      const r = await fetch(`${API_BASE}/fx${q}`);
      if (!r.ok) return;
      const j = await r.json();
      setState({ currency: j.currency, rate: j.rate, country: j.country, updated: j.updated });
    } catch {
      /* stay in USD if the API is unreachable */
    }
  }, []);

  useEffect(() => { load(localStorage.getItem(KEY) ?? undefined); }, [load]);

  const value = useMemo<CurrencyState>(() => ({
    ...state,
    money: (usd: number) => formatMoney(usd, state.currency, state.rate),
    setCurrency: (code: string) => { localStorage.setItem(KEY, code); load(code); },
  }), [state, load]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
