// Cash-When-Cold Washout Ladder with a Breadth Trend Sleeve
// Hourly Solana Trading Bot Sprint (agent-fun/bars-replay/v1), paper money only.
//
// Idea, in one paragraph: cash is the default position. The main sleeve buys
// washouts -- an asset at least 4% below its trailing 30-hour high -- in two
// tranches (the second only if price falls a further 2.5% after the first),
// and only while the equal-weight market is not in freefall (its last-3-hour
// return above -1%). Every dip position has explicit exits: +3.5% take
// profit, -5.5% stop, a 1.5% trailing stop once up more than 2%, a 28-hour
// time stop, and an exit once the drawdown from the trailing high has healed
// to within 0.8%. A smaller trend sleeve keeps the bot participating when the
// market is broadly rising instead of washing out: when at least 5 of 7
// assets sit above their EMA12 and the market is up more than 1.5% over 12
// hours, it holds the two 24-hour leaders with a wider trailing stop.
// Total exposure is capped at 85% of equity; no asset exceeds 22%.
// Everything is causal: only closes already seen are used, parameters sit on
// a broad plateau rather than a sharp optimum, and there is no randomness,
// clock, network, or environment access -- two runs agree byte for byte.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (fractions, hours) ---
const DIP = 0.04; // washout depth below the trailing high that arms a buy
const ADD = 0.025; // further fall after tranche one that arms tranche two
const LOOK = 30; // trailing-high window, hours
const TRANCHE = 0.11; // dip tranche size, fraction of equity
const MAX_SYM = 0.22; // per-asset cap, fraction of equity
const MAX_EXP = 0.85; // total exposure cap, fraction of equity
const TP = 0.035; // dip take profit
const STOP = 0.055; // dip hard stop
const TRAIL = 0.015; // dip trailing stop once peak gain exceeds 2%
const HOLD = 28; // dip time stop, hours
const STAB = -0.01; // market 3h return must be above this to buy dips
const TREND_SIZE = 0.09; // trend sleeve position size, fraction of equity
const TREND_TOP = 2; // leaders held by the trend sleeve
const COOLDOWN = 4; // hours after an exit before re-entering the same asset
const BUY_SLIP_BPS = 250; // refuse a buy that gaps too far from the last close
const SELL_SLIP_BPS = 1000; // exits should almost always go through

interface Track {
  kind: 'dip' | 'trend';
  entryBar: number;
  peak: number;
  buys: number;
  lastBuy: number;
  cooldownUntil: number;
  pendingSince: number; // bar a buy was decided on, -1 when flat/confirmed
}

const history = new Map<string, number[]>(); // closes, oldest first
const tracks = new Map<string, Track>();
let bar = -1; // bars seen in the scored window (warm-up excluded)

function ema(values: number[], span: number): number {
  const a = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = a * values[i] + (1 - a) * e;
  return e;
}

function ret(hist: number[], hours: number): number {
  return hist[hist.length - 1] / hist[hist.length - 1 - hours] - 1;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const b of batch.bars) {
      const hist = history.get(b.symbol) ?? [];
      hist.push(Number(BigInt(b.c)));
      history.set(b.symbol, hist);
    }
    if (state.warmingUp) return [];
    bar += 1;
    const r = bar;
    if (r < 6) return [];
    // Every symbol needs enough history for the signals below.
    if (symbols.some((s) => (history.get(s)?.length ?? 0) < 7)) return [];

    const equity = Number(state.equity);
    let cashLeft = Number(state.cash); // decremented per buy: sells settle next bar, never fund same-bar buys
    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    const marketRet = (hours: number): number =>
      symbols.reduce((sum, s) => sum + ret(history.get(s)!, hours), 0) / symbols.length;
    const breadth = symbols.filter((s) => {
      const hist = history.get(s)!;
      return hist[hist.length - 1] > ema(hist, 12);
    }).length;

    let exposure = 0;
    for (const [symbol, pos] of state.positions) {
      exposure += Number(state.value(symbol, pos.qty));
    }

    // --- exits first, so a freed slot is never re-bought on the same bar ---
    for (const [symbol, pos] of state.positions) {
      const hist = history.get(symbol)!;
      const close = hist[hist.length - 1];
      const heldValue = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const gain = cost > 0 ? heldValue / cost - 1 : 0;
      let track = tracks.get(symbol);
      if (!track) {
        track = { kind: 'dip', entryBar: r, peak: close, buys: 1, lastBuy: close, cooldownUntil: 0, pendingSince: -1 };
        tracks.set(symbol, track);
      }
      track.pendingSince = -1;
      if (close > track.peak) track.peak = close;
      const avgCostPrice = cost > 0 && heldValue > 0 ? close / (heldValue / cost) : close;
      const peakGain = avgCostPrice > 0 ? track.peak / avgCostPrice - 1 : 0;
      const high = Math.max(...hist.slice(-LOOK));
      const drawdown = close / high - 1;

      let exit: boolean;
      if (track.kind === 'trend') {
        exit =
          gain >= 0.08 ||
          gain <= -0.04 ||
          (peakGain > 0.015 && close / track.peak - 1 <= -0.025) ||
          r - track.entryBar >= 36 ||
          breadth <= 2;
      } else {
        exit =
          gain >= TP ||
          gain <= -STOP ||
          (peakGain > 0.02 && close / track.peak - 1 <= -TRAIL) ||
          r - track.entryBar >= HOLD ||
          drawdown > -0.008;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
        sold.add(symbol);
        tracks.set(symbol, {
          kind: 'dip', entryBar: r, peak: close, buys: 0, lastBuy: 0,
          cooldownUntil: r + COOLDOWN, pendingSince: -1,
        });
      }
    }

    const tryBuy = (symbol: string, fraction: number, kind: 'dip' | 'trend'): boolean => {
      const notional = Math.floor(fraction * equity);
      if (notional < 1_000_000) return false; // below the $1 minimum notional
      if (exposure + notional > MAX_EXP * equity) return false;
      if (notional > cashLeft) return false;
      if (BigInt(notional) > state.weightRoom(symbol)) return false;
      const hist = history.get(symbol)!;
      const close = hist[hist.length - 1];
      orders.push({
        side: 'buy', symbol, notional_quote_units: BigInt(notional),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      exposure += notional;
      cashLeft -= notional;
      const track = tracks.get(symbol);
      if (track && state.positions.has(symbol)) {
        track.buys += 1;
        track.lastBuy = close;
        track.pendingSince = r;
      } else {
        tracks.set(symbol, {
          kind, entryBar: r, peak: close, buys: 1, lastBuy: close,
          cooldownUntil: 0, pendingSince: r,
        });
      }
      return true;
    };

    // A buy decided two bars ago that never became a position was rejected;
    // forget it so the asset can be considered again on its merits.
    for (const [symbol, track] of tracks) {
      if (track.pendingSince >= 0 && r - track.pendingSince >= 2 && !state.positions.has(symbol)) {
        tracks.set(symbol, { ...track, buys: 0, lastBuy: 0, pendingSince: -1, cooldownUntil: r + 1 });
      }
    }

    // --- trend sleeve: breadth-confirmed leaders while the market rises ---
    if (r >= 24 && breadth >= 5 && marketRet(12) > 0.015) {
      const ranked = [...symbols].sort((a, b) => ret(history.get(b)!, 24) - ret(history.get(a)!, 24));
      let heldTrend = 0;
      for (const symbol of state.positions.keys()) {
        if (!sold.has(symbol) && tracks.get(symbol)?.kind === 'trend') heldTrend += 1;
      }
      for (const symbol of ranked.slice(0, TREND_TOP)) {
        if (heldTrend >= TREND_TOP) break;
        if (state.positions.has(symbol) || sold.has(symbol)) continue;
        if (r < (tracks.get(symbol)?.cooldownUntil ?? 0)) continue;
        if (tryBuy(symbol, TREND_SIZE, 'trend')) heldTrend += 1;
      }
    }

    // --- dip ladder: only while the market is not in freefall ---
    if (marketRet(3) < STAB) return orders;
    const dipEff = DIP;
    const candidates: Array<{ drawdown: number; symbol: string }> = [];
    for (const symbol of symbols) {
      if (sold.has(symbol)) continue;
      if (orders.some((o) => o.symbol === symbol)) continue;
      const track = tracks.get(symbol);
      if (track && r < track.cooldownUntil) continue;
      const hist = history.get(symbol)!;
      const close = hist[hist.length - 1];
      const high = Math.max(...hist.slice(-LOOK));
      const drawdown = close / high - 1;
      const pos = state.positions.get(symbol);
      const heldValue = pos ? Number(state.value(symbol, pos.qty)) : 0;
      if (heldValue >= MAX_SYM * equity) continue;
      if (!pos && drawdown <= -dipEff) {
        candidates.push({ drawdown, symbol });
      } else if (
        pos && track?.kind === 'dip' && track.lastBuy > 0 &&
        close / track.lastBuy - 1 <= -ADD && track.buys < 2
      ) {
        candidates.push({ drawdown: drawdown - 0.01, symbol });
      }
    }
    candidates.sort((a, b) => a.drawdown - b.drawdown || (a.symbol < b.symbol ? -1 : 1));
    for (const { symbol } of candidates) {
      tryBuy(symbol, TRANCHE, 'dip');
    }
    return orders;
  },
});
