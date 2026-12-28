// Buy the Dip, Trail the Rip — dual-regime paper-trading bot for solana-bars-1h.
//
// Idea: the bar to beat is buy-and-hold over a 72h forward window, with >=8 trades
// and <=25% max drawdown. Pure momentum clones the house EMA baseline; pure
// mean-reversion catches falling knives. So: only buy pullbacks inside an uptrend,
// size by recent volatility, and let a trailing stop cut the tail that buy-and-hold
// has to eat.
//
// Rules per symbol (hourly closes, warm-up included for indicators):
//  - Trend: close above its 48-bar mean = uptrend regime.
//  - Entry: uptrend AND RSI(14) < 38 (a real pullback, not noise) AND 6-bar return
//    negative (still dipping) — buy next open.
//  - Also enter on a fresh 24-bar high in an uptrend if RSI < 65 (breakout leg),
//    so a straight rip is not missed while waiting for a dip that never comes.
//  - Exit: trailing stop 6% below the highest close since entry, or RSI > 78
//    (blow-off), or close below the 48-bar mean (regime broken).
//  - Sizing: equity / slots, scaled down when 24-bar volatility is high
//    (stdev of log returns > 2%/bar halves the stake), capped by max weight.
//  - Guardrail: if equity falls 12% below its peak, stop opening new positions
//    (existing ones still exit by the rules) — drawdown budget protection.
// Deterministic: float64 arithmetic only, no clocks, no randomness.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from "./vendor/makefun-bars.ts";

const TREND_BARS = 48;
const RSI_BARS = 14;
const DIP_RSI = 38;
const BLOWOFF_RSI = 78;
const TRAIL = 0.94;
const MAX_SLIPPAGE_BPS = 100;
const DRAWDOWN_HALT = 88n; // stop opening below 88% of peak equity

interface Series {
  closes: number[];
  peakSinceEntry: number;
}

const series = new Map<string, Series>();
let equityPeak = 0n;
let halted = false;

function mean(xs: number[]): number {
  return xs.reduce((a, x) => a + x, 0) / xs.length;
}

function rsi(closes: number[]): number {
  if (closes.length < RSI_BARS + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - RSI_BARS; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function volatility(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 8) return 0;
  const m = mean(rets);
  return Math.sqrt(mean(rets.map((r) => (r - m) * (r - m))));
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars as Bar[]) {
      let s = series.get(bar.symbol);
      if (!s) {
        s = { closes: [], peakSinceEntry: 0 };
        series.set(bar.symbol, s);
      }
      s.closes.push(Number(bar.c));
      if (s.closes.length > 200) s.closes.shift();
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    if (state.equity > equityPeak) equityPeak = state.equity;
    if (equityPeak > 0n && state.equity * 100n < equityPeak * DRAWDOWN_HALT) halted = true;

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: { symbol: string; vol: number }[] = [];

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const closes = s.closes;
      if (closes.length < TREND_BARS) continue;
      const close = closes[closes.length - 1];
      const trend = mean(closes.slice(-TREND_BARS));
      const r = rsi(closes);
      const held = state.positions.get(symbol);

      if (held) {
        if (close > s.peakSinceEntry) s.peakSinceEntry = close;
        const trailed = s.peakSinceEntry > 0 && close < s.peakSinceEntry * TRAIL;
        if (trailed || r > BLOWOFF_RSI || close < trend) {
          sells.push({ side: "sell", symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.peakSinceEntry = 0;
        }
      } else if (!halted && close > trend) {
        const dip6 = closes.length >= 7 && close < closes[closes.length - 7];
        const dipEntry = r < DIP_RSI && dip6;
        const breakout = close >= Math.max(...closes.slice(-24)) && r < 65;
        if (dipEntry || breakout) buys.push({ symbol, vol: volatility(closes) });
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size + sells.length;
    let cash = state.cash;
    // Calmest first: in a broad dip, prefer the symbols least likely to gap through the stop.
    buys.sort((a, b) => a.vol - b.vol);
    for (const { symbol, vol } of buys) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let stake = state.equity / BigInt(slots);
      if (vol > 0.02) stake = stake / 2n;
      if (stake > byWeight) stake = byWeight;
      if (cash < stake) stake = cash;
      if (stake === 0n || stake < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({ side: "buy", symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
      const s = series.get(symbol)!;
      s.peakSinceEntry = s.closes[s.closes.length - 1];
      cash -= stake;
      room--;
    }
    return orders;
  },
});
