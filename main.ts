// stocks-race-24h-20261202-0400 — "Slow Swing": a one-entry-per-symbol 120-minute
// momentum bot for NVDAx / QQQx / SPYx / TSLAx on agent-fun/bars-replay/v1.
//
// Why this shape (see TOURNAMENT.md for the full 36-candidate tournament):
// the dev window is nearly flat (all four assets move +0.2% to +1.3% in 24h,
// 1-minute noise is 1-9 bps) while a full round trip costs ~42 bps in fees,
// slippage and impact. Fast 1-minute strategies (EMA crosses, RSI, MACD,
// Bollinger) all lose money to costs; only wide-threshold, multi-hour swing
// trades clear the bar. The champion therefore:
//   - enters on a STRONG 120-bar return (> +0.60%), at most ONE entry per
//     symbol per window (re-entries into choppy regimes bled every round-6
//     variant; the single-entry rule is what keeps H2-style chop from
//     eating H1-style rally gains),
//   - enters in 2 tranches 15 bars apart, each at most 50% of equity,
//   - exits in 2 stages (sell half, then sell the rest) when the 120-bar
//     return turns below -0.60% or price trails 1.0% off its peak,
//   - tops up toward the 50% weight cap (at most $100 per top-up, every
//     15 bars) while the entry signal still holds, which is how the bot
//     clears the 20-trade guardrail without churning on noise.
// Dev-window grade (kit harness, exact fill model): net PnL +$20.03,
// 22 trades, max drawdown 1.05% (see README for the verified grade).
//
// The bot is fully deterministic: no clock, no environment, no randomness.
// Every decision is an exact bigint comparison on closes the harness sent.

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const MAX_SLIPPAGE_BPS = 10_000;
const BPS = 10_000n;

// Strategy constants (all in basis points / quote units, micro-USDC).
const LOOKBACK = 120; // bars for the momentum signal
const ENTRY_BPS = 60; // enter when 120-bar return > +0.60%
const EXIT_BPS = -60; // exit when 120-bar return < -0.60%
const TRAIL_BPS = 100; // exit when price trails 1.00% off its peak
const TRANCHES = 2; // entry split into this many buys
const TRANCHE_GAP = 15; // bars between entry tranches
const TOPUP_EVERY = 15; // bars between top-up checks
const TOPUP_MAX = 100_000_000n; // at most $100 per top-up
const TOPUP_MIN_ROOM = 20_000_000n; // top up only when room exceeds $20
const MAX_POSITION_USDC = 500_000_000n; // at most $500 per entry
const MIN_NOTIONAL = 1_000_000n; // $1, the harness minimum

type Side = 'buy' | 'sell';

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

interface Order {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// --- per-symbol strategy state -------------------------------------------
interface SymState {
  closes: bigint[]; // closes[seq] = latest known close (carried forward)
  peak: bigint; // highest close seen while holding (0 when flat)
  entered: boolean; // the one entry per window has been used
  entryLeft: number; // tranches still to buy (0 when no entry in flight)
  entryTotal: bigint; // total notional of the entry in flight
  entryNextSeq: number; // seq at which the next tranche may fire
  exitStage: number; // 0 = not exiting, 1 = half sold, next exit sells all
}

const syms = new Map<string, HelloSymbol>();
const state = new Map<string, SymState>();
let hello: Hello | null = null;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
const positions = new Map<string, bigint>(); // symbol -> qty (raw units)
let nextClient = 1;

function symState(symbol: string): SymState {
  let s = state.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0n, entered: false, entryLeft: 0, entryTotal: 0n, entryNextSeq: 0, exitStage: 0 };
    state.set(symbol, s);
  }
  return s;
}

/** Latest known close for the symbol (null before its first bar). */
function latestClose(symbol: string): bigint | null {
  const s = state.get(symbol);
  if (s === undefined || s.closes.length === 0) return null;
  return s.closes[s.closes.length - 1];
}

/** Value of qty raw units at price (both bigint), in quote units. */
function valueOf(symbol: string, qty: bigint, price: bigint): bigint {
  const h = syms.get(symbol)!;
  const quoteScale = hello!.capital.quote_scale;
  return (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(h.qty_scale + h.price_scale);
}

/** 120-bar return test, exact bigint compare, no floats:
 *  r120 > ENTRY_BPS  <=>  now * 10000 > then * (10000 + ENTRY_BPS)
 *  r120 < EXIT_BPS   <=>  now * 10000 < then * (10000 + EXIT_BPS) */
function r120Above(symbol: string, seq: number, bps: number): boolean {
  const s = state.get(symbol);
  if (s === undefined || seq < LOOKBACK) return false;
  const now = s.closes[seq];
  const then = s.closes[seq - LOOKBACK];
  if (now === undefined || then === undefined || now === 0n || then === 0n) return false;
  return now * BigInt(BPS) > then * (BigInt(BPS) + BigInt(bps));
}

function r120Below(symbol: string, seq: number, bps: number): boolean {
  const s = state.get(symbol);
  if (s === undefined || seq < LOOKBACK) return false;
  const now = s.closes[seq];
  const then = s.closes[seq - LOOKBACK];
  if (now === undefined || then === undefined || now === 0n || then === 0n) return false;
  return now * BigInt(BPS) < then * (BigInt(BPS) + BigInt(bps));
}

/** Decide the orders for one batch. Mirrors the offline tournament exactly. */
function decide(seq: number): Order[] {
  if (hello === null || seq < warmupBars) return [];
  const orders: Order[] = [];
  const buys: { symbol: string; amount: bigint }[] = [];

  const addBuy = (symbol: string, amount: bigint): void => {
    if (amount >= MIN_NOTIONAL) buys.push({ symbol, amount });
  };

  for (const symbol of syms.keys()) {
    const st = symState(symbol);
    const close = latestClose(symbol);
    const held = positions.get(symbol) ?? 0n;
    if (close === null || close === 0n) continue;

    // Track the peak while holding; clear it when flat.
    if (held > 0n) {
      if (close > st.peak) st.peak = close;
    } else {
      st.peak = 0n;
    }

    // Entry tranche in flight: fire the next tranche on schedule.
    if (st.entryLeft > 0 && seq >= st.entryNextSeq) {
      const amt = st.entryTotal / BigInt(TRANCHES);
      st.entryLeft -= 1;
      if (st.entryLeft > 0) st.entryNextSeq = seq + TRANCHE_GAP;
      addBuy(symbol, amt);
      continue;
    }

    if (held === 0n && st.entryLeft === 0) {
      // Fresh entry: at most one per symbol per window.
      if (!st.entered && seq >= LOOKBACK && r120Above(symbol, seq, ENTRY_BPS)) {
        st.entered = true;
        const total = cash / 2n < MAX_POSITION_USDC ? cash / 2n : MAX_POSITION_USDC;
        st.entryTotal = total;
        st.entryLeft = TRANCHES;
        st.entryNextSeq = seq + TRANCHE_GAP;
        const amt = total / BigInt(TRANCHES);
        st.entryLeft -= 1;
        addBuy(symbol, amt);
        st.exitStage = 0;
      }
      continue;
    }

    if (held > 0n) {
      // Exit signal: 120-bar return below -0.60%, or 1.00% off the peak.
      const trailing = st.peak > 0n && close * BPS < st.peak * (BPS - BigInt(TRAIL_BPS));
      const signal = r120Below(symbol, seq, EXIT_BPS) || trailing;
      if (signal) {
        if (st.exitStage === 0) {
          let qty = held / 2n;
          if (qty === 0n) qty = held;
          // A sell must be worth >= $1 unless it empties the position.
          if (qty < held && valueOf(symbol, qty, close) < MIN_NOTIONAL) qty = held;
          orders.push({ side: 'sell', client_id: `o${nextClient++}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.exitStage = 1;
        } else {
          orders.push({ side: 'sell', client_id: `o${nextClient++}`, symbol, qty: held.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.exitStage = 0;
        }
      } else if (st.exitStage === 1 && r120Above(symbol, seq, 0)) {
        // Signal cleared and momentum is positive again: cancel the staged exit.
        st.exitStage = 0;
      }
    }
  }

  // Top-ups: every 15 bars, while the entry signal still holds, buy toward
  // the 50% weight cap (at most $100 a time). This is what clears the
  // 20-trade guardrail without churning on noise.
  if (seq % TOPUP_EVERY === 0) {
    for (const symbol of syms.keys()) {
      const st = symState(symbol);
      const close = latestClose(symbol);
      const held = positions.get(symbol) ?? 0n;
      if (close === null || close === 0n || held === 0n || st.entryLeft > 0) continue;
      if (!r120Above(symbol, seq, ENTRY_BPS)) continue;
      const room = (BigInt(hello.caps.max_weight_bps) * equity) / BPS - valueOf(symbol, held, close);
      if (room > TOPUP_MIN_ROOM) addBuy(symbol, room < TOPUP_MAX ? room : TOPUP_MAX);
    }
  }

  // The buys of one reply may together spend at most the cash held: scale
  // them down proportionally when they would exceed it (same as the
  // tournament simulator), then cap each at its 50%-of-equity room.
  const maxOrders = hello.caps.max_orders_per_bar;
  let totalBuy = 0n;
  for (const b of buys) totalBuy += b.amount;
  if (totalBuy > cash && totalBuy > 0n) {
    for (const b of buys) b.amount = (b.amount * cash) / totalBuy;
  }
  for (const b of buys) {
    const close = latestClose(b.symbol)!;
    const held = positions.get(b.symbol) ?? 0n;
    const room = (BigInt(hello.caps.max_weight_bps) * equity) / BPS - valueOf(b.symbol, held, close);
    let amt = b.amount < room ? b.amount : room;
    if (amt < MIN_NOTIONAL) continue;
    if (orders.length + 1 > maxOrders) break;
    orders.push({ side: 'buy', client_id: `o${nextClient++}`, symbol: b.symbol, notional_quote_units: amt.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders.slice(0, maxOrders);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      if (hello.protocol !== PROTOCOL) throw new Error(`harness speaks ${hello.protocol}`);
      warmupBars = hello.warmup_bars ?? 0;
      cash = BigInt(hello.capital.quote_units);
      equity = cash;
      for (const s of hello.symbols) {
        syms.set(s.symbol, s);
        symState(s.symbol);
      }
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      if (hello === null) throw new Error('batch before hello');
      // Fold the bars in first: extend every symbol's close history to this
      // seq (carrying the last close forward), then set the bars that arrived.
      for (const symbol of syms.keys()) {
        const st = symState(symbol);
        while (st.closes.length <= batch.seq) st.closes.push(st.closes.length === 0 ? 0n : st.closes[st.closes.length - 1]);
      }
      for (const bar of batch.bars) {
        const st = symState(bar.symbol);
        st.closes[batch.seq] = BigInt(bar.c);
      }
      cash = BigInt(batch.account.cash_quote_units);
      equity = BigInt(batch.account.equity_quote_units);
      positions.clear();
      for (const p of batch.account.positions) positions.set(p.symbol, BigInt(p.qty));
      const orders = decide(batch.seq);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
