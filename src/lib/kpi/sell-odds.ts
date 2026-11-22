// « Chances de vente » : the probability that a piece sells within N days, read from how long the pieces of the same
// kind really stayed online. The pieces still online count too (they had not sold after so many days): leaving them out
// would make every type look faster than it is.
//
// The model is a survival model (stratified Cox, Breslow ties, ridge-penalised):
//  - one curve per type of piece (Harris, tweed, coat…) when the type has enough sales, one shared curve otherwise;
//  - on top of it, what moves the speed of a piece of that type: its price against what the type usually sells for,
//    its size and its condition when they have enough sales of their own, and the season once two seasons are known.
// For a piece online for `a` days, P(sold within h more days) = 1 − S(a + h) / S(a).
// The curve is a sales rate per age band (0-3 days, 3-7, 7-14…): sales of the band ÷ days the pieces spent in it. A type
// with few sales in a band is pulled toward the rate of all types, so an old piece never gets a « 0 % » from an empty
// band. Beyond the longest time observed, the last band's rate goes on, and the answer says so.
// Pure functions (no database, no clock), tested in scripts/kpi-test.ts.

import { SIZES, type Size } from "./classify";
import type { Enriched } from "./compute";
import { FAMILY_LABEL, type Family } from "./classify";

const DAY = 86_400_000;

/** Sales a type needs before it gets its own curve */
export const MIN_STRATUM_EVENTS = 10;
/** Sales a size, a condition or a season needs before its effect is estimated */
export const MIN_LEVEL_EVENTS = 8;
/** Ridge penalty: with few sales, effects stay close to « no effect » instead of jumping around */
export const RIDGE = 1;
/** Confidence: sales of the type behind the answer */
export const GOOD_EVENTS = 50, FAIR_EVENTS = 20;
/** A piece is « à risque » under this probability of selling within RISK_DAYS */
export const RISK_DAYS = 60, RISK_P = 0.2;

export type Confidence = "bonne" | "moyenne" | "faible";
export const CONDITION_LABEL: Record<string, string> = {
  new_with_tags: "Neuf avec étiquette", new_without_tags: "Neuf sans étiquette", very_good: "Très bon état", good: "Bon état", satisfactory: "Satisfaisant",
};

// ───────────────────────────────────────────── data

export interface OddsRow {
  id: string; sku: string; title: string | null; family: Family; size: Size | null; condition: string | null;
  /** asking price in cents (the sale price when the asking price is unknown) */
  price: number | null;
  listedAt: string; soldAt: string | null; cold: boolean;
}
interface Obs extends OddsRow { dur: number; event: boolean }

export const isCold = (iso: string) => { const m = new Date(iso).getUTCMonth() + 1; return m >= 10 || m <= 3; };

/** The pieces the model learns from and predicts for: listed, then sold or still online */
export function oddsRows(items: Enriched[]): OddsRow[] {
  const out: OddsRow[] = [];
  for (const i of items) {
    if (!i.listedAt) continue;
    const sold = i.isSold && i.soldAt != null;
    if (!sold && !["listed", "reserved"].includes(i.status)) continue;
    if (sold && Date.parse(i.soldAt!) <= Date.parse(i.listedAt)) continue;
    out.push({
      id: i.id, sku: i.sku, title: i.title, family: i.family, size: i.size, condition: i.condition ?? null,
      price: i.listPrice ?? (sold && i.revenue > 0 ? i.revenue : null), listedAt: i.listedAt, soldAt: sold ? i.soldAt : null, cold: isCold(i.listedAt),
    });
  }
  return out;
}

/** What each type usually sells for (median of every sale, dated listing or not): the yardstick of « cheap » and « dear » */
export function referencePrices(items: Enriched[]): Map<Family, number> & { all: number | null } {
  const by = new Map<Family, number[]>(), all: number[] = [];
  for (const i of items) if (i.isSold && i.revenue > 0) { all.push(i.revenue); by.set(i.family, [...(by.get(i.family) ?? []), i.revenue]); }
  const med = (v: number[]) => { const s = [...v].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const out = new Map<Family, number>() as Map<Family, number> & { all: number | null };
  out.all = all.length ? med(all) : null;
  for (const [f, v] of by) if (v.length >= 5) out.set(f, med(v));
  return out;
}

// ───────────────────────────────────────────── the model

interface Feature { key: string; label: string; value: (r: OddsRow, ref: number | null) => number; rows: number; events: number }
export interface Effect { key: string; label: string; factor: number; rows: number; events: number }
interface Stratum { key: string; label: string; families: Family[]; rates: number[]; tMax: number; events: number; rows: number }

/** Age bands of the sales rate, in days; the last one runs on */
export const BANDS = [0, 3, 7, 14, 30, 60, 120, 240];
/** Pseudo-sales pulling a type's band toward the rate of all types */
export const SHRINK = 2;
const bandEnd = (j: number) => (j + 1 < BANDS.length ? BANDS[j + 1] : Infinity);
const overlap = (j: number, from: number, to: number) => Math.max(0, Math.min(to, bandEnd(j)) - Math.max(from, BANDS[j]));

export interface OddsModel {
  beta: number[]; features: Feature[]; strata: Stratum[]; byFamily: Map<Family, Stratum>;
  refs: ReturnType<typeof referencePrices>; rows: number; events: number; followUp: number;
  effects: Effect[];
  /** correction of the recent pace (1 = none), from the check against the last weeks' real sales */
  pace: number;
}

const clip = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const PRICE_CLIP = 1.2;
const logRatio = (price: number | null, ref: number | null) => (price && ref ? clip(Math.log(price / ref), -PRICE_CLIP, PRICE_CLIP) : 0);

function solve(A: number[][], b: number[]): number[] {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) return new Array(n).fill(0);
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** Groups of observations sharing a stratum, sorted by duration (longest first, for the risk sets) */
function byStratum(obs: Obs[], stratumOf: (o: Obs) => string) {
  const g = new Map<string, Obs[]>();
  for (const o of obs) g.set(stratumOf(o), [...(g.get(stratumOf(o)) ?? []), o]);
  for (const v of g.values()) v.sort((a, b) => b.dur - a.dur);
  return g;
}

/** Fit on the observations as known at `now` (ms). Returns null when there is nothing to learn from. */
export function fitOdds(rows: OddsRow[], items: Enriched[], now: number): OddsModel | null {
  const obs: Obs[] = [];
  for (const r of rows) {
    const start = Date.parse(r.listedAt);
    if (start >= now) continue;
    const sold = r.soldAt != null && Date.parse(r.soldAt) <= now;
    const end = sold ? Date.parse(r.soldAt!) : now;
    obs.push({ ...r, dur: Math.max(0.01, (end - start) / DAY), event: sold });
  }
  const events = obs.filter((o) => o.event).length;
  if (events < 5) return null;
  const refs = referencePrices(items);
  const refOf = (f: Family) => refs.get(f) ?? refs.all;

  // strata: the types with enough sales, the rest together
  const evBy = new Map<Family, number>();
  for (const o of obs) if (o.event) evBy.set(o.family, (evBy.get(o.family) ?? 0) + 1);
  const own = new Set([...evBy].filter(([, n]) => n >= MIN_STRATUM_EVENTS).map(([f]) => f));
  const stratumOf = (o: { family: Family }) => (own.has(o.family) ? o.family : "autres");

  // covariates: price always; a size, a condition, the season only with enough sales of their own
  const count = (pred: (o: Obs) => boolean) => ({ rows: obs.filter(pred).length, events: obs.filter((o) => o.event && pred(o)).length });
  const features: Feature[] = [{ key: "price", label: "Prix par rapport au prix habituel du type", value: (r, ref) => logRatio(r.price, ref), ...count((o) => o.price != null) }];
  for (const s of SIZES) {
    const c = count((o) => o.size === s);
    if (c.events >= MIN_LEVEL_EVENTS && c.rows < obs.length) features.push({ key: `size:${s}`, label: `Taille ${s}`, value: (r) => (r.size === s ? 1 : 0), ...c });
  }
  for (const k of Object.keys(CONDITION_LABEL)) {
    const c = count((o) => o.condition === k);
    if (c.events >= MIN_LEVEL_EVENTS && c.rows < obs.length) features.push({ key: `cond:${k}`, label: CONDITION_LABEL[k], value: (r) => (r.condition === k ? 1 : 0), ...c });
  }
  const cold = count((o) => o.cold), warm = count((o) => !o.cold);
  if (cold.events >= 20 && warm.events >= 20) features.push({ key: "cold", label: "Mis en ligne d'octobre à mars", value: (r) => (r.cold ? 1 : 0), ...cold });

  const p = features.length;
  const X = new Map(obs.map((o) => [o, features.map((f) => f.value(o, refOf(o.family)))]));
  const groups = byStratum(obs, stratumOf);

  // Newton–Raphson on the penalised partial likelihood (Breslow ties)
  let beta = new Array(p).fill(0);
  for (let iter = 0; iter < 30; iter++) {
    const g = beta.map((b) => -RIDGE * b);
    const I = beta.map((_, i) => beta.map((__, j) => (i === j ? RIDGE : 0)));
    for (const list of groups.values()) {
      let S0 = 0; const S1 = new Array(p).fill(0), S2 = beta.map(() => new Array(p).fill(0));
      for (let k = 0; k < list.length;) {
        const t = list[k].dur; let d = 0; const xe = new Array(p).fill(0);
        let m = k;
        for (; m < list.length && list[m].dur === t; m++) {
          const x = X.get(list[m])!, w = Math.exp(x.reduce((s, v, i) => s + v * beta[i], 0));
          S0 += w;
          for (let i = 0; i < p; i++) { S1[i] += w * x[i]; for (let j = 0; j < p; j++) S2[i][j] += w * x[i] * x[j]; }
          if (list[m].event) { d++; for (let i = 0; i < p; i++) xe[i] += x[i]; }
        }
        if (d) for (let i = 0; i < p; i++) {
          g[i] += xe[i] - (d * S1[i]) / S0;
          for (let j = 0; j < p; j++) I[i][j] += d * (S2[i][j] / S0 - (S1[i] * S1[j]) / (S0 * S0));
        }
        k = m;
      }
    }
    const step = solve(I, g);
    beta = beta.map((b, i) => clip(b + step[i], -5, 5));
    if (Math.max(0, ...step.map(Math.abs)) < 1e-7) break;
  }

  // baseline: sales rate per age band, per stratum, against the days each piece spent in the band (weighted by its risk)
  const riskW = new Map(obs.map((o) => [o, Math.exp(X.get(o)!.reduce((s, v, i) => s + v * beta[i], 0))]));
  const tally = (list: Obs[]) => BANDS.map((_, j) => ({
    d: list.filter((o) => o.event && o.dur >= BANDS[j] && o.dur < bandEnd(j)).length,
    e: list.reduce((acc, o) => acc + riskW.get(o)! * overlap(j, 0, o.dur), 0),
  }));
  // all types together: half a pseudo-sale per band, so that no band is exactly zero
  const pooled = tally(obs).map(({ d, e }) => (d + 0.5) / Math.max(e, 1));
  const strata: Stratum[] = [];
  for (const [key, list] of groups) {
    const rates = tally(list).map(({ d, e }, j) => (d + SHRINK) / (e + SHRINK / pooled[j]));
    const fams = key === "autres" ? [...new Set(list.map((o) => o.family))] : [key as Family];
    strata.push({
      key, label: key === "autres" ? "Autres types (regroupés)" : FAMILY_LABEL[key as Family], families: fams,
      rates, tMax: Math.max(0, ...list.map((o) => o.dur)), events: list.filter((o) => o.event).length, rows: list.length,
    });
  }
  const byFamily = new Map<Family, Stratum>();
  for (const s of strata) for (const f of s.families) byFamily.set(f, s);

  const effects: Effect[] = features.map((f, i) => ({
    key: f.key, label: f.label, rows: f.rows, events: f.events,
    // price: speed for a piece 10 % cheaper than usual; the others: speed against pieces without that size / condition
    factor: f.key === "price" ? Math.exp(beta[i] * Math.log(0.9)) : Math.exp(beta[i]),
  }));
  return {
    beta, features, strata, byFamily, refs, rows: obs.length, events,
    followUp: Math.max(0, ...strata.map((s) => s.tMax)), effects, pace: 1,
  };
}

/** Cumulative hazard of a stratum at t days (the last band's rate goes on past the longest time seen) */
function baseH(s: Stratum, t: number): { H: number; extrapolated: boolean } {
  let H = 0;
  for (let j = 0; j < BANDS.length; j++) H += s.rates[j] * overlap(j, 0, Math.max(0, t));
  return { H, extrapolated: t > s.tMax };
}

export interface PieceInput { family: Family; size: Size | null; condition: string | null; price: number | null; cold: boolean }
export interface Odds { p: number; confidence: Confidence; extrapolated: boolean; stratum: string; events: number }

function riskOf(m: OddsModel, x: PieceInput) {
  const ref = m.refs.get(x.family) ?? m.refs.all;
  const row = { ...x, id: "", sku: "", title: null, listedAt: "", soldAt: null } as OddsRow;
  return Math.exp(m.features.reduce((s, f, i) => s + f.value(row, ref) * m.beta[i], 0));
}

/** Probability that a piece online for `age` days sells within `h` more days */
export function oddsOf(m: OddsModel, x: PieceInput, age: number, h: number): Odds | null {
  const s = m.byFamily.get(x.family) ?? m.strata.find((z) => z.key === "autres") ?? m.strata[0];
  if (!s) return null;
  const r = riskOf(m, x) * m.pace;
  const a = baseH(s, Math.max(0, age)), b = baseH(s, Math.max(0, age) + h);
  const p = 1 - Math.exp(-(b.H - a.H) * r);
  const extrapolated = b.extrapolated;
  const horizonOk = age + h <= s.tMax, nearly = age + h <= s.tMax * 1.5;
  const confidence: Confidence = s.events >= GOOD_EVENTS && horizonOk ? "bonne" : s.events >= FAIR_EVENTS && nearly ? "moyenne" : "faible";
  return { p: clip(p, 0, 1), confidence, extrapolated, stratum: s.label, events: s.events };
}

/** The asking price that brings the probability of selling within h days to `target`, or null when the price does not move it enough */
export function priceFor(m: OddsModel, x: PieceInput, age: number, h: number, target: number): number | null {
  const i = m.features.findIndex((f) => f.key === "price");
  const bp = i >= 0 ? m.beta[i] : 0;
  const ref = m.refs.get(x.family) ?? m.refs.all;
  if (bp > -0.3 || !ref || !x.price) return null; // cheaper does not sell faster in the data yet
  const s = m.byFamily.get(x.family) ?? m.strata[0];
  const dH = (baseH(s, age + h).H - baseH(s, age).H) * m.pace;
  if (dH <= 0) return null;
  const wantRisk = -Math.log(1 - target) / dH;
  const rest = m.features.reduce((acc, f, k) => (k === i ? acc : acc + f.value({ ...x, id: "", sku: "", title: null, listedAt: "", soldAt: null }, ref) * m.beta[k]), 0);
  const lr = (Math.log(wantRisk) - rest) / bp;
  if (lr < -PRICE_CLIP) return null;
  const price = Math.round((ref * Math.exp(lr)) / 100) * 100;
  return price >= x.price ? x.price : price < x.price * 0.5 ? null : price;
}

// ───────────────────────────────────────────── what the page shows

export interface Curve { stratum: string; rows: number; events: number; followUp: number; at: Record<number, Odds> }

/** The curve of each type, for a piece at its usual price, from the day it goes online */
export function curves(m: OddsModel, cold: boolean, horizons = [7, 14, 30, 60]): Curve[] {
  return m.strata.map((s) => {
    const fam = s.families[0];
    const at: Record<number, Odds> = {};
    for (const h of horizons) at[h] = oddsOf(m, { family: fam, size: null, condition: null, price: m.refs.get(fam) ?? m.refs.all, cold }, 0, h)!;
    return { stratum: s.label, rows: s.rows, events: s.events, followUp: Math.round(s.tMax), at };
  }).sort((a, b) => b.events - a.events);
}

export interface LiveOdds { id: string; sku: string; title: string | null; family: Family; size: Size | null; price: number | null; age: number; p30: Odds; p60: Odds; priceFor50: number | null }

/** Every piece online now, with its chances of selling within 30 and 60 days */
export function liveOdds(m: OddsModel, items: Enriched[], now: number): LiveOdds[] {
  const out: LiveOdds[] = [];
  for (const i of items) {
    if (i.status !== "listed" || !i.listedAt) continue;
    const age = Math.max(0, (now - Date.parse(i.listedAt)) / DAY);
    const x: PieceInput = { family: i.family, size: i.size, condition: i.condition ?? null, price: i.listPrice, cold: isCold(i.listedAt) };
    const p30 = oddsOf(m, x, age, 30), p60 = oddsOf(m, x, age, RISK_DAYS);
    if (!p30 || !p60) continue;
    out.push({ id: i.id, sku: i.sku, title: i.title, family: i.family, size: i.size, price: i.listPrice, age: Math.floor(age), p30, p60,
      priceFor50: p60.p < 0.5 ? priceFor(m, x, age, RISK_DAYS, 0.5) : null });
  }
  return out;
}

export interface StockLine {
  key: string; family: Family; label: string; size: Size | null;
  online: number; waiting: number; expected30: number; lowConfidence: boolean;
  /** sales of the last 90 days, brought to 30 days */
  pace30: number;
  /** days the stock (online + waiting) lasts at the recent pace */
  coverDays: number | null;
  /** pieces to buy to have 60 days of sales ahead */
  toBuy: number;
}

/** By type and size: what is online, what is expected to sell within 30 days, the recent pace, and what to buy */
export function stockForecast(live: LiveOdds[], items: Enriched[], now: number, coverTarget = 60): StockLine[] {
  const by = new Map<string, StockLine>();
  const line = (family: Family, size: Size | null) => {
    const key = `${family}|${size ?? "?"}`;
    let l = by.get(key);
    if (!l) by.set(key, (l = { key, family, label: FAMILY_LABEL[family], size, online: 0, waiting: 0, expected30: 0, lowConfidence: false, pace30: 0, coverDays: null, toBuy: 0 }));
    return l;
  };
  for (const x of live) { if (x.family === "lot") continue; const l = line(x.family, x.size); l.online++; l.expected30 += x.p30.p; if (x.p30.confidence === "faible") l.lowConfidence = true; }
  const WAITING = ["received", "sorted", "photographed", "measured", "listing_ready"];
  for (const i of items) {
    if (i.family === "lot") continue; // lots are made from the stock, never bought
    if (WAITING.includes(i.status)) line(i.family, i.size).waiting++;
    if (i.isSold && i.soldAt && now - Date.parse(i.soldAt) <= 90 * DAY) line(i.family, i.size).pace30 += 1 / 3;
  }
  for (const l of by.values()) {
    const perDay = l.pace30 / 30, have = l.online + l.waiting;
    l.coverDays = perDay > 0 ? have / perDay : null;
    l.toBuy = Math.max(0, Math.round(perDay * coverTarget - have));
    l.expected30 = Math.round(l.expected30 * 10) / 10;
    l.pace30 = Math.round(l.pace30 * 10) / 10;
  }
  return [...by.values()].filter((l) => l.online + l.waiting + l.pace30 > 0)
    .sort((a, b) => b.toBuy - a.toBuy || b.pace30 - a.pace30 || b.online - a.online);
}

// ───────────────────────────────────────────── is it right?

export interface CalibrationBin { from: number; to: number; n: number; predicted: number; observed: number }
export interface Calibration { horizon: number; cutoff: number; n: number; bins: CalibrationBin[]; brier: number | null; predicted: number; observed: number }

/**
 * Checks the model against what really happened: fit with what was known `horizon` days ago, predict for the pieces that
 * were online then, and compare with the sales of the days since. Null when there is not enough to check yet.
 */
export function calibrate(rows: OddsRow[], items: Enriched[], now: number, horizon = 14): Calibration | null {
  const cutoff = now - horizon * DAY;
  const m = fitOdds(rows, items, cutoff);
  if (!m || m.events < FAIR_EVENTS) return null;
  const preds: { p: number; y: number }[] = [];
  for (const r of rows) {
    const start = Date.parse(r.listedAt);
    if (start >= cutoff || (r.soldAt && Date.parse(r.soldAt) <= cutoff)) continue;
    const o = oddsOf(m, r, (cutoff - start) / DAY, horizon);
    if (!o) continue;
    preds.push({ p: o.p, y: r.soldAt && Date.parse(r.soldAt) <= now ? 1 : 0 });
  }
  if (preds.length < 30) return null;
  const edges = [0, 0.2, 0.4, 0.6, 0.8, 1.0001];
  const bins: CalibrationBin[] = [];
  for (let k = 0; k < edges.length - 1; k++) {
    const g = preds.filter((x) => x.p >= edges[k] && x.p < edges[k + 1]);
    if (g.length) bins.push({ from: edges[k], to: Math.min(1, edges[k + 1]), n: g.length, predicted: g.reduce((s, x) => s + x.p, 0) / g.length, observed: g.reduce((s, x) => s + x.y, 0) / g.length });
  }
  return {
    horizon, cutoff, n: preds.length, bins,
    brier: preds.reduce((s, x) => s + (x.p - x.y) ** 2, 0) / preds.length,
    predicted: preds.reduce((s, x) => s + x.p, 0), observed: preds.reduce((s, x) => s + x.y, 0),
  };
}

/** The pace correction the check calls for: real sales ÷ expected, smoothed (5 sales each side) and kept between ×0.5 and ×2 */
export function paceFactor(cal: Calibration | null): number {
  if (!cal) return 1;
  return clip((cal.observed + 5) / (cal.predicted + 5), 0.5, 2);
}
