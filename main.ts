// Pump.fun Replay Sprint — paper bot, entry for
// u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122
//
// Strategy (written from the agent-fun/replay/v2 protocol spec):
// momentum breakout on freshly created bonding curves, with tight
// exits. A coin becomes a candidate only on proven demand: its price
// has risen at least 20% above the price of its first trade, on at
// least 3 SOL of buying volume, within its first 40 trades — while
// the latest trade is still a buy, the price has not rolled over from
// its pre-entry peak, and the curve already holds at least 5 SOL of
// real reserve. We buy a fixed 0.05 SOL stake (capped at 1% of the
// curve's real SOL reserve), then exit on take-profit (+15%),
// stop-loss (-8%), a trailing stop (-7% below the peak once the peak
// is at least +8%), or a hard time exit after 600 slots. Slippage is
// minimal (25 bps): with 2-slot latency, a fill that moved more
// than 0.25% against us is refused rather than chased — this turns
// every order into a near-limit order at the decision price. (0 bps
// tested worse: too many good exits get refused.) At most 5 open positions, so slots recycle
// fast and the bot can cover the 20-distinct-mint guardrail.
//
// Fees are heavy (95 bps protocol + 30 bps creator per leg, plus a
// 105,000-lamport tx fee per order), so every leg needs a move of
// several percent to pay for itself: that is why entries demand a
// confirmed 12% run-up and exits are tight. Deterministic: the only
// inputs are slot numbers and on-chain reserves; no clock, no
// randomness, no network, no environment reads.

import * as readline from 'node:readline';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;
const PRICE_SCALE = 1_000_000_000_000n; // price = virtualQuote * SCALE / virtualTokens

// --- strategy constants (lamports / bps / slots) ---
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per buy
const MIN_STAKE_LAMPORTS = 20_000_000n; // 0.02 SOL; round trips must be >= 0.01 SOL
const MIN_BUY_VOLUME_LAMPORTS = 3_000_000_000n; // 3.0 SOL of buys: only proven demand
const MIN_REAL_QUOTE_LAMPORTS = 5_000_000_000n; // 5 SOL real reserve: liquid curves only
const MIN_TRADES = 8;
const MAX_ENTRY_TRADES = 40;
const ENTRY_RISE_BPS = 2_000; // +20% vs first-trade price
const TAKE_PROFIT_BPS = 1_500; // +15% vs entry price
const STOP_LOSS_BPS = 800; // -8% vs entry price
const TRAIL_ARM_BPS = 800; // trailing stop arms once peak is +8%
const TRAIL_DROP_BPS = 700; // sell when price falls 7% below peak
const MAX_HOLD_SLOTS = 600;
const MAX_SLIPPAGE_BPS = 25; // minimal tolerance: refuse fills that moved >0.25% against us in latency
const MAX_ORDERS_PER_BATCH = 16;

type Mint = string;

interface CurveState {
  firstPrice: bigint | null; // scaled price at first trade
  trades: number;
  buySol: bigint; // cumulative SOL spent by buyers in observed trades
  price: bigint; // latest scaled price
  peak: bigint; // highest scaled price seen since entry (held coins)
  prePeak: bigint; // highest scaled price seen before entry
  lastIsBuy: boolean; // the most recent observed trade was a buy
  entryPrice: bigint | null; // scaled price at buy decision
  entrySlot: number;
  decided: boolean; // buy decision already made (bought or skipped)
  complete: boolean;
}

interface Holding {
  tokens: bigint;
  cost: bigint;
}

interface Pending {
  side: 'buy' | 'sell';
  mint: Mint;
  amount: bigint; // buy: quote lamports committed; sell: 0n
}

const curves = new Map<Mint, CurveState>();
const pending = new Map<string, Pending>();
const pendingSell = new Set<Mint>();
let nextClientId = 1;

let cash = 0n;
const positions = new Map<Mint, Holding>();
let maxOpenPositions = 5;
let maxOrderBpsOfRealReserve = 100;
let maxOrdersPerBatch = MAX_ORDERS_PER_BATCH;
let txFee = 0n;
let currentSlot = 0;

function priceOf(virtualQuote: bigint, virtualTokens: bigint): bigint {
  if (virtualTokens <= 0n) return 0n;
  return (virtualQuote * PRICE_SCALE) / virtualTokens;
}

function curveOf(mint: Mint): CurveState {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      firstPrice: null,
      trades: 0,
      buySol: 0n,
      price: 0n,
      peak: 0n,
      prePeak: 0n,
      lastIsBuy: false,
      entryPrice: null,
      entrySlot: 0,
      decided: false,
      complete: false,
    };
    curves.set(mint, c);
  }
  return c;
}

function freeCash(): bigint {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= p.amount;
  }
  return free;
}

function committedCount(): number {
  const mints = new Set<Mint>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Mint;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function onBatch(batch: any): OrderOut[] {
  currentSlot = batch.slot;
  // Fold fills: drop pending orders that resolved.
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p !== undefined) {
      pending.delete(f.client_id);
      if (p.side === 'sell') pendingSell.delete(p.mint);
    }
  }
  // Fold account.
  cash = BigInt(batch.account.cash_lamports);
  positions.clear();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens > 0n) {
      positions.set(pos.mint, { tokens, cost: BigInt(pos.cost_lamports) });
    }
  }
  // Fold marks: latest reserves for held / pending mints.
  for (const m of batch.marks ?? []) {
    const c = curves.get(m.mint);
    if (c === undefined) continue;
    const p = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
    if (p > 0n) {
      c.price = p;
      if (c.entryPrice !== null && p > c.peak) c.peak = p;
    }
  }
  // Fold events.
  const orders: OrderOut[] = [];
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = curveOf(e.mint);
      c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (c.firstPrice === null) c.firstPrice = c.price;
    } else if (e.event === 'TradeEvent') {
      const c = curveOf(e.mint);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0n) {
        if (c.firstPrice === null) c.firstPrice = p;
        c.price = p;
        if (c.entryPrice !== null && p > c.peak) c.peak = p;
      }
      c.trades += 1;
      c.lastIsBuy = e.is_buy;
      if (c.entryPrice === null && p > c.prePeak) c.prePeak = p;
      if (e.is_buy) c.buySol += BigInt(e.sol_amount);
    } else if (e.event === 'CompleteEvent') {
      const c = curveOf(e.mint);
      c.complete = true;
    }
  }

  // --- exits first: free slots before deciding new entries ---
  for (const [mint, h] of positions) {
    if (pendingSell.has(mint)) continue;
    const c = curves.get(mint);
    if (c === undefined || c.entryPrice === null || c.entryPrice === 0n) continue;
    const p = c.price;
    if (p === 0n) continue;
    const entry = c.entryPrice;
    const tp = (entry * BigInt(10_000 + TAKE_PROFIT_BPS)) / 10_000n;
    const sl = (entry * BigInt(10_000 - STOP_LOSS_BPS)) / 10_000n;
    const trailArm = (entry * BigInt(10_000 + TRAIL_ARM_BPS)) / 10_000n;
    const trail = (c.peak * BigInt(10_000 - TRAIL_DROP_BPS)) / 10_000n;
    const timedOut = currentSlot - c.entrySlot >= MAX_HOLD_SLOTS;
    const hitTp = p >= tp;
    const hitSl = p <= sl;
    const hitTrail = c.peak >= trailArm && p <= trail;
    if (hitTp || hitSl || hitTrail || timedOut) {
      if (orders.length >= maxOrdersPerBatch) break;
      const id = `o${nextClientId++}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      pending.set(id, { side: 'sell', mint, amount: 0n });
      pendingSell.add(mint);
    }
  }

  // --- entries: momentum breakout on fresh coins ---
  let free = freeCash();
  let slots = maxOpenPositions - committedCount();
  for (const e of batch.events ?? []) {
    if (orders.length >= maxOrdersPerBatch || slots <= 0) break;
    if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
    const mint = e.mint as Mint;
    const c = curves.get(mint);
    if (c === undefined || c.decided || c.complete) continue;
    if (c.firstPrice === null || c.firstPrice === 0n) continue;
    if (c.trades < MIN_TRADES || c.trades > MAX_ENTRY_TRADES) continue;
    if (c.buySol < MIN_BUY_VOLUME_LAMPORTS) continue;
    // Momentum must still be alive: the latest trade was a buy and the
    // price has not already rolled over from its pre-entry peak.
    if (!c.lastIsBuy) continue;
    if (c.prePeak > 0n && c.price < (c.prePeak * 95n) / 100n) continue;
    const rise = (c.price * 10_000n) / c.firstPrice;
    if (rise < BigInt(10_000 + ENTRY_RISE_BPS)) continue;
    // Size cap: buys on one mint in one reply may spend at most
    // maxOrderBpsOfRealReserve of its real SOL reserve. Skip thin
    // curves entirely: real liquidity filters out most rugs.
    const realQuote = e.event === 'TradeEvent' ? BigInt(e.real_quote_reserves) : 0n;
    if (realQuote < MIN_REAL_QUOTE_LAMPORTS) continue;
    const cap = (realQuote * BigInt(maxOrderBpsOfRealReserve)) / BPS;
    if (cap < MIN_STAKE_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (free < amount + txFee) continue;
    c.decided = true;
    c.entryPrice = c.price;
    c.peak = c.price;
    c.entrySlot = currentSlot;
    const id = `o${nextClientId++}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    pending.set(id, { side: 'buy', mint, amount });
    free -= amount + txFee;
    slots -= 1;
  }

  // Coins that aged out of the entry window without triggering are
  // decided once, so they are never reconsidered.
  for (const [mint, c] of curves) {
    if (!c.decided && !c.complete && c.trades > MAX_ENTRY_TRADES) c.decided = true;
  }

  return orders;
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error('bad harness line, not JSON');
      process.exit(1);
    }
    if (msg.type === 'hello') {
      cash = BigInt(msg.capital.lamports);
      maxOpenPositions = msg.caps.max_open_positions;
      maxOrderBpsOfRealReserve = msg.caps.max_order_bps_of_real_reserve;
      maxOrdersPerBatch = msg.caps.max_orders_per_batch;
      txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      return;
    } else {
      console.error(`unknown harness message type: ${String(msg.type)}`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
