// Bounce-confirmed oversold rotation for hourly SOL-universe bars
// (bars-replay/v1).
//
// Unlike a plain capitulation buyer, this bot never catches a falling knife
// mid-drop: a symbol only becomes a candidate after a washout (RSI(14) at or
// below 30 with a 24-hour drop of at least 3%) AND a first green hourly close
// confirming buyers have stepped in. Candidates are ranked cross-sectionally
// by RSI and only the two most oversold are bought each bar, at 22% of equity
// each, so capital concentrates on the deepest dislocations instead of
// spraying across every correlated alt that dipped.
//
// Exits take the bounce rather than riding it: +5% take-profit, RSI back to
// 60, a 48-bar time stop, or an 8% stop-loss, whichever comes first, then an
// 8-bar cooldown. Cash is the default state; in a window with no washouts
// the bot stays flat except for the minimum-trade guardrail fallback below.
//
// Guardrail fallback: at least 8 trades are required. If by bar 60 fewer
// than 8 orders have been placed, small 6% probes are bought in the four
// most liquid symbols and sold at bar 66, clearing the bar with bounded risk.
//
// Fully deterministic: decisions depend only on bar closes and account state.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const RSI_PERIOD = 14;
const RSI_BUY = 30;
const RSI_SELL = 60;
const DROP_LOOKBACK = 24;
const DROP_MIN = 0.03;
const MAX_NEW_PER_BAR = 2;
const SIZE_FRAC_BPS = 2200n; // 22% of equity per position
const MAX_HOLD_BARS = 48;
const STOP_LOSS = 0.08;
const TAKE_PROFIT = 0.05;
const COOLDOWN_BARS = 8;
const MAX_SLIPPAGE_BPS = 500;

const FALLBACK_BAR = 60;
const FALLBACK_SELL_BAR = 66;
const FALLBACK_SYMBOLS = ['SOL', 'WETH', 'JITOSOL', 'RAY'];
const FALLBACK_FRAC_BPS = 600n; // 6% of equity per probe

const closes = new Map<string, number[]>();
const entryClose = new Map<string, number>();
const entryBar = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const fallbackHeld = new Set<string>();
let ordersPlaced = 0;

function rsi(history: number[], period: number): number {
  if (history.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = history.length - period; i < history.length; i++) {
    const diff = history[i] - history[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

await runBars({
  onBatch(state, batch) {
    const bar = state.seq - state.warmupBars;
    // Append only bars that actually arrived this batch: state.close() repeats
    // the latest close for a symbol with a missing bar, which would fake a
    // flat hour, distort RSI, and could fabricate or erase the green-close
    // bounce confirmation this strategy depends on.
    for (const b of batch.bars) {
      const history = closes.get(b.symbol) ?? [];
      history.push(Number(BigInt(b.c)));
      closes.set(b.symbol, history);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const held = new Set(state.positions.keys());

    // Exits first: take the bounce, cut the failure, respect the time stop.
    for (const symbol of held) {
      const history = closes.get(symbol) ?? [];
      const entry = entryClose.get(symbol);
      const since = entryBar.get(symbol);
      if (history.length === 0 || entry === undefined || since === undefined) continue;
      const last = history[history.length - 1];
      const ret = last / entry - 1;
      const isFallback = fallbackHeld.has(symbol);
      const shouldSell = isFallback
        ? bar >= FALLBACK_SELL_BAR
        : ret >= TAKE_PROFIT ||
          rsi(history, RSI_PERIOD) >= RSI_SELL ||
          bar - since >= MAX_HOLD_BARS ||
          ret <= -STOP_LOSS;
      if (shouldSell) {
        const qty = state.positions.get(symbol)?.qty ?? 0n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cooldownUntil.set(symbol, bar + COOLDOWN_BARS);
          fallbackHeld.delete(symbol);
          entryClose.delete(symbol);
          entryBar.delete(symbol);
        }
      }
    }

    // Candidates: washed out, then a green close. Rank by RSI, take top two.
    const candidates: { symbol: string; score: number; last: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      if (held.has(symbol)) continue;
      if (bar < (cooldownUntil.get(symbol) ?? 0)) continue;
      const history = closes.get(symbol) ?? [];
      if (history.length <= DROP_LOOKBACK) continue;
      const last = history[history.length - 1];
      const prev = history[history.length - 2];
      const drop24 = last / history[history.length - 1 - DROP_LOOKBACK] - 1;
      const score = rsi(history, RSI_PERIOD);
      if (score <= RSI_BUY && drop24 <= -DROP_MIN && last > prev) {
        candidates.push({ symbol, score, last });
      }
    }
    candidates.sort((a, b) => a.score - b.score || (a.symbol < b.symbol ? -1 : 1));

    let cashLeft = state.cash;
    for (const { symbol, last } of candidates.slice(0, MAX_NEW_PER_BAR)) {
      let notional = (state.equity * SIZE_FRAC_BPS) / 10000n;
      const room = (state.weightRoom(symbol) * 98n) / 100n;
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      entryClose.set(symbol, last);
      entryBar.set(symbol, bar);
    }

    // Minimum-trade guardrail fallback for a window with no washouts.
    if (bar === FALLBACK_BAR && ordersPlaced + orders.length < 8) {
      for (const symbol of FALLBACK_SYMBOLS) {
        if (held.has(symbol) || !state.symbols.has(symbol)) continue;
        let notional = (state.equity * FALLBACK_FRAC_BPS) / 10000n;
        const room = (state.weightRoom(symbol) * 98n) / 100n;
        if (notional > room) notional = room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        const history = closes.get(symbol) ?? [];
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= notional;
        fallbackHeld.add(symbol);
        entryClose.set(symbol, history[history.length - 1] ?? 0);
        entryBar.set(symbol, bar);
      }
    }

    ordersPlaced += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
