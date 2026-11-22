"use server";

import { createClient } from "@/lib/supabase/server";
import { getContext } from "@/lib/session";
import { enrich } from "@/lib/kpi/compute";
import { loadKpi } from "@/lib/kpi/load";
import { calibrate, fitOdds, isCold, oddsOf, oddsRows, paceFactor, priceFor, type Confidence } from "@/lib/kpi/sell-odds";

export interface ItemOdds {
  online: boolean; dateUnknown: boolean; age: number; at: { days: number; p: number; approx: boolean }[];
  confidence: Confidence; basis: string;
  cheaper: { price: number; p: number }[];
  priceFor50: number | null;
}

const DAY = 86_400_000;

/** « Chances de vente » of one article: within 7, 14, 30 and 60 days from today, and what a lower price would change */
export async function sellOddsFor(itemId: string): Promise<ItemOdds | { none: string }> {
  const ctx = await getContext();
  if (!ctx.isManager) return { none: "Réservé aux responsables." };
  const supabase = await createClient();
  try {
    const data = await loadKpi(supabase);
    const items = enrich(data.items);
    const it = items.find((i) => i.id === itemId);
    if (!it) return { none: "Article introuvable." };
    const now = Date.now();
    const rows = oddsRows(items);
    const m = fitOdds(rows, items, now);
    if (!m) return { none: "Pas encore assez de ventes avec une date de mise en ligne pour estimer les chances (il en faut 5)." };
    m.pace = paceFactor(calibrate(rows, items, now, 14));
    const online = it.status === "listed" || it.status === "reserved";
    const dateUnknown = online && !it.listedAt;
    const age = online && it.listedAt ? Math.max(0, (now - Date.parse(it.listedAt)) / DAY) : 0;
    const x = { family: it.family, size: it.size, condition: it.condition ?? null, price: it.listPrice, cold: isCold(it.listedAt ?? new Date(now).toISOString()) };
    const at = [7, 14, 30, 60].map((d) => ({ d, o: oddsOf(m, x, age, d)! }));
    const ref = at[2].o;
    const cheaper = it.listPrice ? [0.9, 0.8].map((k) => {
      const price = Math.round((it.listPrice! * k) / 100) * 100;
      return { price, p: oddsOf(m, { ...x, price }, age, 30)!.p };
    }) : [];
    return {
      online, dateUnknown, age: Math.floor(age),
      at: at.map(({ d, o }) => ({ days: d, p: o.p, approx: o.extrapolated || o.confidence === "faible" })),
      confidence: ref.confidence,
      basis: `${ref.stratum} : ${ref.events} ventes datées${ref.extrapolated ? ", prolongé au-delà du recul" : ""}`,
      cheaper, priceFor50: at[3].o.p < 0.5 ? priceFor(m, x, age, 60, 0.5) : null,
    };
  } catch {
    return { none: "Chances de vente indisponibles pour l'instant." };
  }
}
