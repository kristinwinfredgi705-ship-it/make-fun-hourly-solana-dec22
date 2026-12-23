// Hourly Solana rotation bot for the make.fun solana-bars-1h replay template.
//
// Idea, in one paragraph: the scored window is only three days of hourly
// bars with no warm-up, so the bot starts mostly invested like the
// buy-and-hold baseline (11% per name, 77% gross, keeping some dry powder
// until it has a signal of its own) and then, once it has half a day of
// its own bars, rotates every twelve hours toward the strongest names.
// Strength is a volatility-discounted blend of 6h, 12h and 24h log
// returns; only names with a positive blend are held, at most six at a
// time, sized by rank (20/18/16/14/11/10%) so the clearest momentum
// carries the most weight instead of being diluted to an equal slice.
// The whole ladder is scaled by breadth: when six or more names are
// positive the tape is broad and gross rises toward 95%; when three or
// fewer are positive the move is narrow and gross is cut to 80% of the
// ladder; when nothing is positive the bot sits in cash rather than
// riding the whole tape down. A four-point hysteresis band keeps
// turnover (and the 15 bps round-trip cost) down.
//
// Deterministic: no clock, no environment, no randomness. Paper trading
// only; orders fill at the next bar's open under the harness market model.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 250;
const START_WEIGHT = 0.11; // per symbol on bar 0: 77% invested across 7
// Rank ladder after rotation: strongest name gets the largest slot.
const RANK_WEIGHTS = [0.2, 0.18, 0.16, 0.14, 0.11, 0.1];
const MAX_HELD = 6;
const FIRST_ROTATION = 12; // bars of history before the first rotation
const ROTATE_EVERY = 12;
const HYSTERESIS = 0.04; // ignore weight gaps smaller than 4% of equity
const MIN_ORDER_FRAC = 0.008; // skip dust orders under 0.8% of equity

const closes = new Map<string, number[]>();
let pendingTargets: Map<string, number> | null = null;
let ordersSent = 0;

function logReturn(series: number[], bars: number): number | null {
  if (series.length <= bars) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - bars]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(series: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - bars); i < series.length; i++) {
    const a = series[i - 1]!;
    const b = series[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

/** Volatility-discounted momentum blend; null until 12 bars of history. */
function strength(symbol: string): number | null {
  const series = closes.get(symbol);
  if (!series || series.length < 13) return null;
  const r6 = logReturn(series, 6) ?? 0;
  const r12 = logReturn(series, 12) ?? 0;
  const r24 = logReturn(series, 24) ?? r12;
  const blend = 0.1 * r6 + 0.35 * r12 + 0.55 * r24;
  const vol = hourlyVol(series, 24);
  // Discount jumpy names: a move earned with twice the hourly noise is
  // worth less than the same move earned smoothly.
  return blend / (1 + 18 * vol);
}

function currentWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

function planTargets(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number }[] = [];
  for (const symbol of state.symbols.keys()) {
    const score = strength(symbol);
    if (score !== null && score > 0) scored.push({ symbol, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const targets = new Map<string, number>();
  for (const symbol of state.symbols.keys()) targets.set(symbol, 0);
  // Breadth scaling: a broad advance (6+ positive names) earns full
  // gross; a narrow one (3 or fewer) is treated as fragile and trimmed.
  const tide = scored.length >= 6 ? 1.07 : scored.length >= 4 ? 1.0 : 0.8;
  scored.slice(0, MAX_HELD).forEach((pick, rank) => {
    const base = RANK_WEIGHTS[rank] ?? RANK_WEIGHTS[RANK_WEIGHTS.length - 1]!;
    targets.set(pick.symbol, Math.min(0.22, base * tide));
  });
  return targets;
}

/** Sell every position that sits above its target weight by the band. */
function sellExcess(state: BarsState, targets: Map<string, number>, band: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  for (const [symbol, target] of targets) {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) continue;
    const value = Number(state.value(symbol, pos.qty));
    const excess = value - target * equity;
    if (excess < band * equity || excess < MIN_ORDER_FRAC * equity) continue;
    const frac = Math.min(1, excess / value);
    const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy positions that sit below target, limited by cash and the weight cap. */
function buyDeficits(state: BarsState, targets: Map<string, number>, band: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  let cashLeft = Number(state.cash) * 0.995;
  // Strongest deficit first so a cash-short bar still funds the best names.
  const deficits = [...targets.entries()]
    .map(([symbol, target]) => ({ symbol, gap: target * equity - currentWeight(state, symbol) * equity }))
    .filter((d) => d.gap > band * equity && d.gap > MIN_ORDER_FRAC * equity)
    .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol, gap } of deficits) {
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(gap, cashLeft, room);
    if (spend < MIN_ORDER_FRAC * equity) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    for (const symbol of state.symbols.keys()) {
      const close = state.close(symbol);
      if (close === null) continue;
      const series = closes.get(symbol) ?? [];
      series.push(Number(close));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];

    let orders: OrderInput[] = [];
    if (state.seq === state.warmupBars) {
      // Bar 0: no history yet, so mirror the baseline's shape instead of
      // sitting in cash while it compounds.
      const equity = Number(state.equity);
      for (const symbol of state.symbols.keys()) {
        const spend = Math.min(START_WEIGHT * equity, Number(state.weightRoom(symbol)));
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    } else if (pendingTargets !== null) {
      // Second leg of a rotation: yesterday's sells have settled into cash.
      orders = buyDeficits(state, pendingTargets, HYSTERESIS / 2);
      pendingTargets = null;
    } else if (
      state.seq >= FIRST_ROTATION &&
      (state.seq - FIRST_ROTATION) % ROTATE_EVERY === 0
    ) {
      const targets = planTargets(state);
      // Late in the window, tighten the band if the trade count is still
      // short of the eight-trade guardrail.
      const band = state.seq >= 54 && ordersSent < 10 ? 0.01 : HYSTERESIS;
      orders = sellExcess(state, targets, band);
      const buys = buyDeficits(state, targets, band);
      if (orders.length > 0) {
        // Sells do not fund same-bar buys; finish the rotation next bar.
        pendingTargets = targets;
      } else {
        orders = buys;
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
