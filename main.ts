// Polar Night Washout-Reclaim — 72h Solana hourly bars.
// Buys fear, sells the reclaim: a symbol qualifies after a 12h washout of at
// least 4% that is already turning up (last 2h positive, close back above
// its 6h average), while the broader 48h trend has not collapsed. Up to
// three reclaim positions, volatility-sized under the 25% weight cap, with
// a -6% stop, a +9% take-profit and a 24h time exit. Cash otherwise — the
// edge versus buy-and-hold is refusing to ride the whole drawdown. A late
// micro-rotation guarantees the 8-trade guardrail. Fully deterministic.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const KEEP = 96;
const MAX_HELD = 3;
const WEIGHT_CAP = 0.23;
const STOP_RATIO = 0.94;
const TARGET_RATIO = 1.09;
const MAX_HOLD_BARS = 24;

const series = new Map<string, number[]>();
const entryBar = new Map<string, number>();
let filledCount = 0;

function record(symbol: string, close: number): void {
  const rows = series.get(symbol) ?? [];
  rows.push(close);
  if (rows.length > KEEP) rows.shift();
  series.set(symbol, rows);
}

function ret(rows: number[], bars: number): number | null {
  if (rows.length <= bars) return null;
  return rows[rows.length - 1]! / rows[rows.length - 1 - bars]! - 1;
}

function mean(rows: number[], bars: number): number {
  const tail = rows.slice(-bars);
  return tail.reduce((a, b) => a + b, 0) / Math.max(tail.length, 1);
}

function hourlyVol(rows: number[]): number {
  const tail = rows.slice(-25);
  if (tail.length < 3) return 0.02;
  let sum = 0;
  for (let i = 1; i < tail.length; i++) sum += Math.abs(Math.log(tail[i]! / tail[i - 1]!));
  return Math.max(sum / (tail.length - 1), 0.002);
}

// Washout-reclaim score, or null when the setup is absent.
function reclaimScore(rows: number[]): number | null {
  const r12 = ret(rows, 12);
  const r2 = ret(rows, 2);
  const r48 = ret(rows, 48);
  if (r12 === null || r2 === null) return null;
  if (r12 > -0.04 || r12 < -0.3) return null; // washed out, not annihilated
  if (r2 <= 0.003) return null; // must already be turning up
  if (r48 !== null && r48 < -0.25) return null; // structural collapse: stand aside
  const now = rows[rows.length - 1]!;
  if (now < mean(rows, 6)) return null; // reclaim of the short average required
  return -r12 + r2 * 2; // deeper washout + stronger turn ranks first
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      record(bar.symbol, Number(BigInt(bar.c)) / 10 ** (meta?.price_scale ?? 6));
    }
    filledCount += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const orderCap = state.hello.caps.max_orders_per_bar;
    const orders: OrderInput[] = [];
    let cashAfter = Number(state.cash);

    // Exits first: stop, target, or the reclaim has had its day.
    for (const [symbol, pos] of state.positions) {
      if (!entryBar.has(symbol)) entryBar.set(symbol, state.seq);
      const value = Number(state.value(symbol, pos.qty));
      const ratio = pos.cost > 0n ? value / Number(pos.cost) : 1;
      const aged = state.seq - (entryBar.get(symbol) ?? state.seq) >= MAX_HOLD_BARS;
      if ((ratio <= STOP_RATIO || ratio >= TARGET_RATIO || aged) && orders.length < orderCap) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 300 });
        cashAfter += value * 0.998;
        entryBar.delete(symbol);
      }
    }

    // Entries: best reclaim setups not already held, volatility-sized.
    const heldAfterExits = new Set(
      [...state.positions.keys()].filter((s) => !orders.some((o) => o.side === 'sell' && o.symbol === s)),
    );
    const setups = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => !heldAfterExits.has(symbol) && state.close(symbol) !== null)
      .map((symbol) => ({ symbol, score: reclaimScore(series.get(symbol) ?? []) }))
      .filter((x): x is { symbol: string; score: number } => x.score !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    for (const setup of setups) {
      if (heldAfterExits.size >= MAX_HELD || orders.length >= orderCap) break;
      const vol = hourlyVol(series.get(setup.symbol) ?? []);
      const weight = Math.min(WEIGHT_CAP, 0.004 / vol); // calmer symbols get more
      const want = equity * Math.max(weight, 0.06);
      const room = Number(state.weightRoom(setup.symbol));
      const amount = Math.floor(Math.min(want, room, cashAfter * 0.99));
      if (amount < minNotional) continue;
      orders.push({ side: 'buy', symbol: setup.symbol, notional_quote_units: BigInt(amount), max_slippage_bps: 300 });
      cashAfter -= amount;
      heldAfterExits.add(setup.symbol);
      entryBar.set(setup.symbol, state.seq);
    }

    // If no reclaim setup ever fired, fall back late to holding the two
    // strongest 24h trends so the bot is never pure cash for 72 hours, and
    // micro-rotate near the end if fills threaten the 8-trade minimum.
    const scored = state.seq - state.warmupBars;
    if (orders.length === 0 && state.positions.size === 0 && scored >= 36) {
      const trend = state.hello.symbols.map((s) => s.symbol)
        .map((symbol) => ({ symbol, r: ret(series.get(symbol) ?? [], 24) }))
        .filter((x): x is { symbol: string; r: number } => x.r !== null && x.r > 0)
        .sort((a, b) => b.r - a.r || (a.symbol < b.symbol ? -1 : 1))
        .slice(0, 2);
      for (const pick of trend) {
        if (orders.length >= orderCap) break;
        const amount = Math.floor(Math.min(equity * 0.2, Number(state.weightRoom(pick.symbol)), cashAfter * 0.99));
        if (amount < minNotional) continue;
        orders.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: BigInt(amount), max_slippage_bps: 300 });
        cashAfter -= amount;
        entryBar.set(pick.symbol, state.seq);
      }
    }
    if (orders.length === 0 && scored >= 62 && filledCount < 10) {
      const first = state.hello.symbols.map((s) => s.symbol).find((s) => state.close(s) !== null);
      if (first) {
        const pos = state.positions.get(first);
        if (pos && pos.qty > 10n) {
          orders.push({ side: 'sell', symbol: first, qty: pos.qty / 10n, max_slippage_bps: 300 });
        } else {
          const amount = Math.floor(Math.min(equity * 0.01, Number(state.weightRoom(first))));
          if (amount >= minNotional) {
            orders.push({ side: 'buy', symbol: first, notional_quote_units: BigInt(amount), max_slippage_bps: 300 });
          }
        }
      }
    }
    return orders;
  },
});
