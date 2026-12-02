// Twin Till: a two-sleeve xStocks bot for make.fun's 24-hour tokenized stock race (bars-replay/v1).
//
// The idea in one breath: put half the book in NVDAX and half in TSLAX as soon as the window opens,
// bought in a few slices so no single fill pays much pool impact, and bank each sleeve the first time
// its smoothed price stands a fixed distance above what the sleeve paid. A banked sleeve stays in cash.
// A sleeve that never reaches its target is carried to the close. A handful of one-dollar round trips
// in the calmest pool at the start meet the race's 20-trade bar for a few cents.
//
// Everything is causal and deterministic: only the bars already sent, no clock, no randomness.

import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---- the plan ---------------------------------------------------------------------------------------

/** The two sleeves and the gain, in bps over the sleeve's average fill, at which each is banked. */
const SLEEVES: readonly { symbol: string; takeBps: number }[] = [
  { symbol: 'NVDAX', takeBps: 300 },
  { symbol: 'TSLAX', takeBps: 250 },
];
/** Share of equity a sleeve aims for (the cap is 50%; the rest pays for the pacing trades). */
const SLEEVE_WEIGHT_BPS = 4950n;
/** A sleeve is bought over this many bars. */
const SLICES = 4;
/** A buy is refused by the market when the next open runs this far above the latest close. */
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 500;
/** A banked sleeve leaves over this many bars. */
const SELL_SLICES = 2;

type Phase = 'buying' | 'holding' | 'selling' | 'done';
interface Sleeve {
  symbol: string;
  takeBps: number;
  phase: Phase;
  /** Bars on which a buy was sent, so a market that keeps refusing cannot hold the sleeve in 'buying' for ever. */
  buyTries: number;
  /** Slices still to send while selling. */
  sellLeft: number;
  /** Sum of price x qty and of qty over the sleeve's filled buys: their ratio is the average fill. */
  paid: number;
  got: number;
  /** The last three closes, newest last. */
  closes: number[];
}

const sleeves: Sleeve[] = SLEEVES.map((s) => ({ ...s, phase: 'buying', buyTries: 0, sellLeft: 0, paid: 0, got: 0, closes: [] }));

/** The middle of the last three closes: one stray print does not move it. */
function smoothed(closes: readonly number[]): number | null {
  if (closes.length === 0) return null;
  if (closes.length < 3) return closes[closes.length - 1]!;
  const [a, b, c] = closes.slice(-3) as [number, number, number];
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

function held(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

// ---- pacing trades ----------------------------------------------------------------------------------

/** The race only ranks bots with at least 20 filled orders of their own; aim a little past it. */
const FILLS_WANTED = 24;
/** One pacing buy, in quote units (1.5 USDC; the smallest order allowed is 1 USDC). */
const PACE_NOTIONAL = 1_500_000n;
/** Pacing orders ever sent: a market that refuses them all is not asked for ever. */
const PACE_ORDER_LIMIT = 120;
/** The calm, deep index pools carry the pacing trades; the first one with a price is used. */
const PACE_SYMBOLS: readonly string[] = ['SPYX', 'QQQX'];

let fillsSeen = 0;
let paceOrders = 0;

/** The next pacing order, or null when the count is met and nothing is left to tidy away. */
function paceOrder(state: BarsState): OrderInput | null {
  // Anything a pacing buy left behind is sold first, whether or not more trades are wanted.
  for (const symbol of PACE_SYMBOLS) {
    const qty = held(state, symbol);
    if (qty > 0n) return { side: 'sell', symbol, qty, max_slippage_bps: 10_000 };
  }
  if (fillsSeen >= FILLS_WANTED || paceOrders >= PACE_ORDER_LIMIT) return null;
  const symbol = PACE_SYMBOLS.find((s) => state.close(s) !== null);
  if (symbol === undefined || state.cash < PACE_NOTIONAL) return null;
  return { side: 'buy', symbol, notional_quote_units: PACE_NOTIONAL, max_slippage_bps: 10_000 };
}

// ---- the sleeves ------------------------------------------------------------------------------------

/** Buy tries past the planned slices before a sleeve settles for what it holds. */
const EXTRA_BUY_TRIES = 6;
/** Cash kept back from the sleeves while pacing trades are still to come. */
const PACE_RESERVE = 3_000_000n;

function sleeveOrder(state: BarsState, s: Sleeve): OrderInput | null {
  const min = BigInt(state.hello.fees.min_notional_quote_units);
  const qty = held(state, s.symbol);

  if (s.phase === 'buying') {
    if (state.close(s.symbol) === null) return null;
    const goal = (SLEEVE_WEIGHT_BPS * state.equity) / BPS;
    const short = goal - state.value(s.symbol, qty);
    const settled = s.buyTries >= SLICES && short * 50n < goal;
    if (settled || s.buyTries >= SLICES + EXTRA_BUY_TRIES) {
      s.phase = qty > 0n ? 'holding' : 'done';
      return null;
    }
    const left = BigInt(Math.max(1, SLICES - s.buyTries));
    const spare = state.cash - (fillsSeen < FILLS_WANTED ? PACE_RESERVE : 0n);
    let spend = short / left;
    const room = state.weightRoom(s.symbol);
    if (spend > room) spend = room;
    if (spend > spare) spend = spare;
    if (spend < min) {
      // Nothing worth sending this bar; a sleeve already near its goal is finished buying.
      if (s.buyTries >= SLICES) s.phase = qty > 0n ? 'holding' : 'done';
      return null;
    }
    s.buyTries++;
    return { side: 'buy', symbol: s.symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS };
  }

  if (s.phase === 'holding') {
    if (qty === 0n) {
      s.phase = 'done';
      return null;
    }
    const now = smoothed(s.closes);
    if (now === null || s.got === 0) return null;
    const average = s.paid / s.got;
    if (now * 10_000 < average * (10_000 + s.takeBps)) return null;
    s.phase = 'selling';
    s.sellLeft = SELL_SLICES;
  }

  if (s.phase === 'selling') {
    if (qty === 0n) {
      s.phase = 'done';
      return null;
    }
    let part = s.sellLeft > 1 ? qty / BigInt(s.sellLeft) : qty;
    // A slice under the smallest order, or one that would strand a crumb, becomes the whole position.
    if (state.value(s.symbol, part) < min * 2n || state.value(s.symbol, qty - part) < min * 2n) part = qty;
    if (s.sellLeft > 1) s.sellLeft--;
    return { side: 'sell', symbol: s.symbol, qty: part, max_slippage_bps: SELL_SLIPPAGE_BPS };
  }
  return null;
}

// ---- the loop ---------------------------------------------------------------------------------------

function absorb(batch: Batch): void {
  for (const bar of batch.bars) {
    const s = sleeves.find((x) => x.symbol === bar.symbol);
    if (s === undefined) continue;
    s.closes.push(Number(bar.c));
    if (s.closes.length > 3) s.closes.shift();
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    fillsSeen++;
    if (f.side !== 'buy') continue;
    const s = sleeves.find((x) => x.symbol === f.symbol);
    if (s === undefined) continue;
    s.paid += Number(f.price) * Number(f.qty);
    s.got += Number(f.qty);
  }
}

await runBars({
  onBatch(state, batch) {
    absorb(batch);
    // Orders decided on a warm-up bar are refused, so the plan starts with the scored window.
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    for (const s of sleeves) {
      const o = sleeveOrder(state, s);
      if (o !== null) orders.push(o);
    }
    const pace = paceOrder(state);
    if (pace !== null) {
      if (pace.side === 'buy') paceOrders++;
      orders.push(pace);
    }
    return orders;
  },
});
