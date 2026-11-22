import Link from "next/link";
import { Card, Empty, Help, PageHeader, Stat, chip } from "@/components/ui";
import { createClient } from "@/lib/supabase/server";
import { requireManager } from "@/lib/session";
import { eur } from "@/lib/advisor";
import { enrich } from "@/lib/kpi/compute";
import { loadKpi } from "@/lib/kpi/load";
import {
  FAIR_EVENTS, GOOD_EVENTS, RISK_DAYS, RISK_P, calibrate, curves, fitOdds, isCold, liveOdds, oddsRows, paceFactor, stockForecast, type Confidence, type Odds,
} from "@/lib/kpi/sell-odds";

export const metadata = { title: "Prévisions de vente" };

const pct = (p: number) => `${Math.round(p * 100)} %`;
const TONE: Record<Confidence, string> = {
  bonne: "bg-accent/15 text-accent ring-accent/30",
  moyenne: "bg-amber-400/10 text-amber-300 ring-amber-400/25",
  faible: "bg-fg/5 text-muted ring-line",
};
function P({ o }: { o: Odds }) {
  return (
    <span className={o.confidence === "faible" ? "text-muted" : ""} title={`Fiabilité ${o.confidence}${o.extrapolated ? ", au-delà du recul : prolongé" : ""}`}>
      {o.extrapolated || o.confidence === "faible" ? "≈ " : ""}{pct(o.p)}
    </span>
  );
}

/** « Prévisions » : the chances of each piece online to sell, what the stock will need, the pieces that risk sleeping */
export default async function Previsions() {
  await requireManager();
  const supabase = await createClient();
  let data;
  try { data = await loadKpi(supabase); }
  catch (e) { return <div><PageHeader title="Prévisions de vente" /><Card>Données indisponibles : {(e as Error).message}</Card></div>; }
  const now = Date.now();
  const items = enrich(data.items);
  const rows = oddsRows(items);
  const m = fitOdds(rows, items, now);

  if (!m) {
    return (
      <div className="space-y-5">
        <PageHeader title="Prévisions de vente" />
        <Empty action={{ href: "/stock", label: "Voir le stock" }}>
          Pas encore assez de ventes avec une date de mise en ligne : il en faut au moins 5. La date est enregistrée à chaque mise en ligne :
          les prévisions apparaîtront d&apos;elles-mêmes.
        </Empty>
      </div>
    );
  }

  const cal = calibrate(rows, items, now, 14);
  m.pace = paceFactor(cal);
  const live = liveOdds(m, items, now);
  const risky = live.filter((x) => x.p60.p < RISK_P).sort((a, b) => a.p60.p - b.p60.p);
  const expected30 = live.reduce((s, x) => s + x.p30.p, 0);
  const lines = stockForecast(live, items, now);
  const curveRows = curves(m, isCold(new Date(now).toISOString()));
  const withSize = rows.filter((r) => r.size).length, withCond = rows.filter((r) => r.condition).length;
  const effects = m.effects.filter((e) => Math.abs(Math.log(e.factor)) > 0.05);

  return (
    <div className="space-y-5">
      <PageHeader title="Prévisions de vente"
        subtitle="Les chances de chaque pièce en ligne de se vendre, calculées sur le temps qu'ont vraiment mis vos pièces à partir, celles encore en ligne comprises." />

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4" data-testid="odds-stats">
        <Stat label="Ventes attendues sur 30 jours" value={Math.round(expected30)} hint={`parmi les ${live.length} pièces en ligne`}
          help="La somme des chances de vente à 30 jours de chaque pièce en ligne. Les pièces pas encore en ligne ne sont pas comptées." />
        <Stat label="Pièces à risque" value={risky.length} hint={`moins de ${pct(RISK_P)} de chances en ${RISK_DAYS} jours`} />
        <Stat label="Annonces étudiées" value={m.rows} hint={`${m.events} vendues, ${m.rows - m.events} encore en ligne`}
          help="Les pièces avec une date de mise en ligne : celles vendues, et celles encore en ligne (elles montrent combien de temps une pièce peut rester sans se vendre)." />
        <Stat label="Recul" value={`${Math.round(m.followUp)} j`} hint="la plus longue durée observée"
          help="Au-delà, les chances sont prolongées au rythme des dernières semaines, et affichées avec « ≈ »." />
      </div>

      <Card title="Fiabilité">
        <div className="space-y-2 text-sm" data-testid="odds-reliability">
          {cal ? (
            <>
              <p>
                Contrôle sur les {cal.horizon} derniers jours : en calculant avec ce qu&apos;on savait il y a {cal.horizon} jours,
                Lefort OS prévoyait <strong>{Math.round(cal.predicted)} ventes</strong> parmi {cal.n} pièces en ligne ;
                il y en a eu <strong>{Math.round(cal.observed)}</strong>.
              </p>
              <div className="-mx-4 overflow-x-auto sm:-mx-5">
                <table className="data">
                  <thead><tr><th>Chances annoncées</th><th className="num">Pièces</th><th className="num">Annoncé</th><th className="num">Vendues en vrai</th></tr></thead>
                  <tbody>
                    {cal.bins.map((b) => (
                      <tr key={b.from}><td>{pct(b.from)} à {pct(b.to)}</td><td className="num">{b.n}</td><td className="num">{pct(b.predicted)}</td><td className="num">{pct(b.observed)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {Math.abs(m.pace - 1) >= 0.05 && (
                <p data-testid="odds-pace">
                  Les ventes vont {m.pace < 1 ? "moins vite" : "plus vite"} que prévu ces dernières semaines : toutes les chances ci-dessous sont
                  corrigées pour suivre ce rythme (vitesse ×{m.pace.toLocaleString("fr-FR", { maximumFractionDigits: 2 })}).
                </p>
              )}
            </>
          ) : (
            <p className="text-muted">Pas encore assez de recul pour vérifier les prévisions sur des ventes réelles : il faut {FAIR_EVENTS} ventes datées avant les 14 derniers jours et 30 pièces en ligne à ce moment-là. Ce contrôle apparaîtra de lui-même.</p>
          )}
          <p className="text-muted">
            Plus les fiches sont complètes, plus les prévisions sont fines : taille connue sur {pct(withSize / Math.max(1, rows.length))} des annonces étudiées,
            état sur {pct(withCond / Math.max(1, rows.length))}. Un type a sa propre courbe à partir de 10 ventes ; la fiabilité est « bonne » à partir de {GOOD_EVENTS}.
          </p>
        </div>
      </Card>

      <Card title="Stock à prévoir, par type et par taille">
        {lines.length === 0 ? <p className="text-sm text-muted">Rien à prévoir pour l&apos;instant.</p> : (
          <div className="-mx-4 -mb-4 overflow-x-auto sm:-mx-5 sm:-mb-5">
            <table className="data min-w-[720px]" data-testid="odds-stock">
              <thead>
                <tr>
                  <th>Type</th><th>Taille</th><th className="num">En ligne</th><th className="num">À mettre en ligne</th>
                  <th className="num"><span className="inline-flex items-center gap-1">Ventes attendues 30 j<Help text="Somme des chances de vente à 30 jours des pièces déjà en ligne de ce type et de cette taille. Les pièces mises en ligne dans le mois font souvent l'essentiel des ventes : comparez avec le rythme à côté." /></span></th>
                  <th className="num"><span className="inline-flex items-center gap-1">Vendues / 30 j<Help text="Rythme des 90 derniers jours, ramené à 30 jours." /></span></th>
                  <th className="num">Stock pour</th>
                  <th className="num"><span className="inline-flex items-center gap-1">À racheter<Help text="Pièces à acheter pour avoir 60 jours de ventes d'avance au rythme récent, en comptant ce qui est en ligne et à mettre en ligne." /></span></th>
                </tr>
              </thead>
              <tbody>
                {lines.slice(0, 25).map((l) => (
                  <tr key={l.key} data-line={l.key}>
                    <td className="font-medium">{l.label}</td><td>{l.size ?? <span className="text-muted">?</span>}</td>
                    <td className="num">{l.online || "—"}</td><td className="num">{l.waiting || "—"}</td>
                    <td className="num">{l.online ? `${l.lowConfidence ? "≈ " : ""}${l.expected30.toLocaleString("fr-FR")}` : "—"}</td>
                    <td className="num">{l.pace30 ? l.pace30.toLocaleString("fr-FR") : "—"}</td>
                    <td className={`num ${l.coverDays != null && l.coverDays < 30 ? "text-amber-300" : ""}`}>{l.coverDays == null ? "—" : `${Math.round(l.coverDays)} j`}</td>
                    <td className={`num font-semibold ${l.toBuy ? "text-accent" : "text-muted"}`}>{l.toBuy || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Chances de vente d'une pièce au prix habituel, dès sa mise en ligne">
        <div className="-mx-4 -mb-4 overflow-x-auto sm:-mx-5 sm:-mb-5">
          <table className="data" data-testid="odds-curves">
            <thead><tr><th>Type</th><th className="num">Annonces</th><th className="num">En 7 j</th><th className="num">En 14 j</th><th className="num">En 30 j</th><th className="num">En 60 j</th><th>Fiabilité</th></tr></thead>
            <tbody>
              {curveRows.map((c) => (
                <tr key={c.stratum}>
                  <td className="font-medium">{c.stratum}</td>
                  <td className="num">{c.rows}<span className="block text-xs text-muted">{c.events} vendues</span></td>
                  {[7, 14, 30, 60].map((h) => <td key={h} className="num"><P o={c.at[h]} /></td>)}
                  <td><span className={`${chip} ${TONE[c.at[14].confidence]}`}>{c.at[14].confidence}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {effects.length > 0 && (
        <Card title="Ce qui fait vendre plus vite ou moins vite">
          <ul className="space-y-1.5 text-sm" data-testid="odds-effects">
            {effects.map((e) => (
              <li key={e.key} className="flex flex-wrap justify-between gap-x-3">
                <span>{e.key === "price" ? "10 % moins cher que le prix habituel du type" : e.label}</span>
                <span className="tabular-nums">
                  <strong className={e.factor > 1 ? "text-accent" : "text-red-300"}>{e.factor > 1 ? "×" : "÷"}{(e.factor > 1 ? e.factor : 1 / e.factor).toLocaleString("fr-FR", { maximumFractionDigits: 1 })}</strong>
                  <span className="text-muted"> la vitesse de vente · {e.events} ventes</span>
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted">Une taille ou un état n&apos;apparaît ici qu&apos;à partir de 8 ventes. Avec peu de ventes, les effets restent volontairement prudents.</p>
        </Card>
      )}

      <Card title={`Pièces à risque (${risky.length})`}>
        {risky.length === 0 ? <p className="text-sm text-muted">Aucune pièce en ligne n&apos;a moins de {pct(RISK_P)} de chances de se vendre en {RISK_DAYS} jours.</p> : (
          <>
            <p className="mb-2 text-sm text-muted">Moins de {pct(RISK_P)} de chances de partir dans les {RISK_DAYS} prochains jours. Baissez le prix, groupez-les en lot ou vendez-les en gros.</p>
            <ul className="divide-y divide-line text-sm" data-testid="odds-risky">
              {risky.slice(0, 40).map((x) => (
                <li key={x.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-2">
                  <Link prefetch={false} href={`/stock/${encodeURIComponent(x.sku)}`} className="-my-2 inline-block py-2 font-mono font-semibold hover:text-accent">{x.sku}</Link>
                  <span className="min-w-0 flex-1 truncate text-muted">{x.title}</span>
                  <span className="tabular-nums text-muted">{x.age} j en ligne</span>
                  <span className="w-16 text-right tabular-nums">{x.price != null ? eur(x.price) : "—"}</span>
                  <span className="w-14 text-right font-semibold tabular-nums"><P o={x.p60} /></span>
                  {x.priceFor50 != null && <span className="w-full text-xs text-amber-300 sm:w-auto">à {eur(x.priceFor50)} : 1 chance sur 2</span>}
                </li>
              ))}
            </ul>
            {risky.length > 40 && <p className="mt-2 text-xs text-muted">Et {risky.length - 40} autres.</p>}
            <div className="mt-3 flex flex-wrap gap-3 text-sm">
              <Link prefetch={false} href="/prix" className="text-accent hover:underline">Prix à baisser</Link>
              <Link prefetch={false} href="/lots-groupes" className="text-accent hover:underline">Lots groupés</Link>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
