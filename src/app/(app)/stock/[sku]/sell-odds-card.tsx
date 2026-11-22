"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { sellOddsFor, type ItemOdds } from "./sell-odds";

const pct = (p: number) => `${Math.round(p * 100)} %`;
const money = (c: number) => `${Math.round(c / 100).toLocaleString("fr-FR")} €`;

/** « Chances de vente » on the article page, computed when the page opens */
export function SellOddsCard({ itemId }: { itemId: string }) {
  const [r, setR] = useState<ItemOdds | { none: string } | null>(null);
  useEffect(() => { let live = true; sellOddsFor(itemId).then((x) => live && setR(x)); return () => { live = false; }; }, [itemId]);

  if (!r) return <p className="text-sm text-muted" aria-live="polite">Calcul des chances de vente…</p>;
  if ("none" in r) return <p className="text-sm text-muted">{r.none}</p>;
  return (
    <div className="space-y-3 text-sm" data-testid="sell-odds">
      <p className="text-muted">{r.dateUnknown ? "En ligne, date de mise en ligne inconnue : comptée comme une nouvelle annonce. Chances de se vendre d'ici :"
        : r.online ? `En ligne depuis ${r.age} jour${r.age > 1 ? "s" : ""}. Chances de se vendre d'ici :` : "Une fois en ligne, chances de se vendre en :"}</p>
      <dl className="grid grid-cols-4 gap-2">
        {r.at.map((a) => (
          <div key={a.days} className="rounded-xl bg-[var(--fill)] px-2 py-2 text-center">
            <dt className="text-xs text-muted">{a.days} j</dt>
            <dd className={`figure text-lg font-semibold tabular-nums ${a.approx ? "text-muted" : ""}`}>{a.approx ? "≈" : ""}{pct(a.p)}</dd>
          </div>
        ))}
      </dl>
      {r.cheaper.length > 0 && (
        <p className="text-muted">
          Sur 30 jours : {r.cheaper.map((c, i) => <span key={c.price}>{i ? " · " : ""}à {money(c.price)}, <strong className="text-fg">{pct(c.p)}</strong></span>)}
          {r.priceFor50 != null && <> · 1 chance sur 2 en 60 jours à <strong className="text-fg">{money(r.priceFor50)}</strong></>}
        </p>
      )}
      <p className="text-xs text-muted">Fiabilité {r.confidence} · {r.basis}. « ≈ » : peu de données. <Link prefetch={false} href="/previsions" className="underline hover:text-fg">Toutes les prévisions</Link></p>
    </div>
  );
}
