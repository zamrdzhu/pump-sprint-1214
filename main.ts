// Pump.fun 6H paper sprint bot (agent-fun/replay/v2). Paper money only.
//
// Protocol: stdin is one JSON object per line -- a hello (capital, caps,
// fees), then one batch per slot with that slot's Create/Trade/Complete
// events, marks for held coins, fills for earlier orders and the account
// after those fills, then done.  Each batch is answered with exactly one
// stdout line echoing its seq and carrying the orders decided on it.
// Orders fill a few slots after they are decided, so a move contained in
// a single slot is gone before an order can land; this bot only trades
// buying pressure that persists over hundreds of slots.
//
// Strategy (deterministic, no clock / randomness / environment):
//   * Track every coin's bonding-curve reserves and a trailing tape of
//     its trades.  Price is proportional to virtual SOL reserve squared,
//     so reserve ratios read directly as price moves.
//   * Tier A (main stake): a coin 250-7000 slots old with 10-42 SOL of
//     real reserve (liquid, but well short of the ~85 SOL graduation
//     zone where buyers get dumped on), price within 6% of its peak, and
//     trailing-300-slot flow that is broadly based: buy volume at least
//     3.5x sell volume and at least 2.5 SOL, from 10+ distinct buyers,
//     no single buyer over 60% of buy volume (one wallet painting flow
//     is a trap), and the last 60 slots not in heavy net outflow.
//     Stake scales a little with signal strength, capped by the
//     per-order reserve cap.
//   * Tier B (minimum stake, guardrail pace only): the same shape with
//     looser thresholds, enabled only while the count of distinct coins
//     round-tripped at >= 0.01 SOL lags the schedule needed to clear
//     the 20-coin guardrail inside six hours.
//   * Exits are mechanical: take-profit, stop-loss, trailing exit after
//     a run, time stop, stall exit (old and underwater), inactivity
//     exit, and a flow-reversal exit when recent selling overwhelms
//     buying while the position is not comfortably green.
//   * At most five positions, a per-coin cooldown after selling, and at
//     most two buys of the same coin all day.  Candidates are ranked by
//     flow strength (buy/sell ratio, distinct buyers, reserve depth) so
//     scarce position slots go to the broadest buying pressure first.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol + creator fee fallback
const MIN_STAKE = 0.012; // guardrail round trips need buys >= 0.01 SOL
const MAX_POSITIONS = 5;
const FLOW_WINDOW = 300;
const RECENT_WINDOW = 60;
const COOLDOWN_SLOTS = 3500;
const MAX_BUYS_PER_COIN = 2;
const PACE_TARGET_COINS = 24;
const PACE_SLOTS_PER_COIN = 3200; // ~54k slots in six hours

interface Tier {
  minAge: number; maxAge: number; minReal: number; maxReal: number;
  minRatio: number; minBuyVol: number; minBuyers: number;
  maxBuyerShare: number; nearPeak: number; stake: number;
  takeProfit: number; stopLoss: number; timeStop: number;
  stallAge: number; trailArm: number; trailDrop: number;
}
const TIER_A: Tier = {
  minAge: 250, maxAge: 7000, minReal: 10, maxReal: 42,
  minRatio: 3.5, minBuyVol: 2.5, minBuyers: 10,
  maxBuyerShare: 0.6, nearPeak: 0.94, stake: 0.15,
  takeProfit: 0.6, stopLoss: 0.11, timeStop: 900,
  stallAge: 350, trailArm: 0.2, trailDrop: 0.93,
};
const TIER_B: Tier = {
  minAge: 250, maxAge: 7000, minReal: 8, maxReal: 45,
  minRatio: 2, minBuyVol: 1.2, minBuyers: 8,
  maxBuyerShare: 0.6, nearPeak: 0.9, stake: MIN_STAKE,
  takeProfit: 0.14, stopLoss: 0.09, timeStop: 700,
  stallAge: 350, trailArm: 0.2, trailDrop: 0.93,
};

interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
}
interface Hello {
  type: 'hello';
  capital: { lamports: string };
  caps: Caps;
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}
interface ChainEvent {
  event: string; mint: string; slot: number;
  is_buy?: boolean; user?: string; quote_amount?: string;
  virtual_quote_reserves?: string; real_quote_reserves?: string;
  virtual_token_reserves?: string;
}
interface Mark {
  mint: string; slot: number;
  virtual_quote_reserves: string; real_quote_reserves: string;
  virtual_token_reserves: string;
}
interface Fill {
  client_id: string; mint: string; side: string; status: string;
  quote_lamports: string;
}
interface PositionMsg { mint: string; token_amount: string; cost_lamports: string }
interface Batch {
  type: 'batch'; seq: number; slot: number;
  events: ChainEvent[]; marks: Mark[]; fills: Fill[];
  account: { cash_lamports: string; positions: PositionMsg[] };
}
interface Order {
  side: string; client_id: string; mint: string;
  quote_lamports?: string; token_amount?: string; max_slippage_bps: number;
}

interface TapeRec { slot: number; buy: boolean; sol: number; user: string }
interface Coin {
  created: number; vs: number; vt: number; real: number;
  peakVs: number; complete: boolean; lastTradeSlot: number;
  tape: TapeRec[];
}
interface Entry { slot: number; tierA: boolean; entryVs: number; peakVs: number }
interface Flow {
  buyVol: number; sellVol: number; buys: number; buyers: number;
  largestShare: number; recentNet: number; recentSell: number;
}

let hello: Hello | null = null;
let firstSlot = -1;
let orderSeq = 0;
const coins = new Map<string, Coin>();
const entries = new Map<string, Entry>();
const pendingBuy = new Map<string, boolean>();
const pendingSell = new Set<string>();
const pendingClient = new Map<string, { mint: string; side: string }>();
const buysPerCoin = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const tradedCoins = new Set<string>();

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      created: slot, vs: 30, vt: 1.073e15, real: 0, peakVs: 30,
      complete: false, lastTradeSlot: slot, tape: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, e: ChainEvent | Mark): void {
  if (e.virtual_quote_reserves !== undefined) {
    c.vs = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
  }
  if (e.virtual_token_reserves !== undefined) {
    c.vt = Number(BigInt(e.virtual_token_reserves));
  }
  if (e.real_quote_reserves !== undefined) {
    c.real = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
  }
  if (c.vs > c.peakVs) c.peakVs = c.vs;
}

function readFlow(c: Coin, slot: number): Flow {
  let buyVol = 0, sellVol = 0, buys = 0, recentNet = 0, recentSell = 0;
  const byBuyer = new Map<string, number>();
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const t = c.tape[i];
    if (t.slot < slot - FLOW_WINDOW) break;
    if (t.buy) {
      buyVol += t.sol;
      buys++;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
    }
    if (t.slot >= slot - RECENT_WINDOW) {
      recentNet += t.buy ? t.sol : -t.sol;
      if (!t.buy) recentSell += t.sol;
    }
  }
  let largest = 0;
  for (const v of byBuyer.values()) if (v > largest) largest = v;
  return {
    buyVol, sellVol, buys, buyers: byBuyer.size,
    largestShare: buyVol > 0 ? largest / buyVol : 1,
    recentNet, recentSell,
  };
}

// SOL from selling the whole position at current reserves, net of the
// curve fee (before the transaction fee).
function sellValue(c: Coin, tokens: number): number {
  if (c.vs <= 0 || c.vt <= 0 || tokens <= 0) return 0;
  const gross = c.vs - (c.vs * c.vt) / (c.vt + tokens);
  return gross * (1 - CURVE_FEE);
}

function tierMatches(c: Coin, slot: number, f: Flow, t: Tier): boolean {
  const age = slot - c.created;
  return age >= t.minAge && age <= t.maxAge &&
    c.real >= t.minReal && c.real <= t.maxReal &&
    c.vs >= c.peakVs * t.nearPeak &&
    f.buyVol > t.minRatio * f.sellVol && f.buyVol >= t.minBuyVol &&
    f.buyers >= t.minBuyers && f.largestShare <= t.maxBuyerShare &&
    f.recentNet > -0.5;
}

function onBatch(batch: Batch): Order[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const h = hello as Hello;
  const caps = h.caps;
  const txFee = (Number(BigInt(h.fees.base_fee_lamports)) +
    Number(BigInt(h.fees.priority_fee_lamports))) / LAMPORTS;

  for (const fill of batch.fills) {
    const pend = pendingClient.get(fill.client_id);
    if (pend !== undefined) {
      pendingClient.delete(fill.client_id);
      if (pend.side === 'buy') pendingBuy.delete(pend.mint);
      else pendingSell.delete(pend.mint);
    }
    if (fill.side === 'buy' && fill.status === 'filled' &&
        Number(BigInt(fill.quote_lamports)) / LAMPORTS >= 0.01) {
      tradedCoins.add(fill.mint);
    }
    if (fill.side === 'sell' && fill.status === 'filled') {
      entries.delete(fill.mint);
      cooldownUntil.set(fill.mint, slot + COOLDOWN_SLOTS);
    }
  }

  for (const mark of batch.marks) setReserves(coinFor(mark.mint, slot), mark);

  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events) {
    const c = coinFor(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      c.created = e.slot;
      setReserves(c, e);
      c.real = 0;
    } else if (e.event === 'TradeEvent') {
      setReserves(c, e);
      c.lastTradeSlot = e.slot;
      c.tape.push({
        slot: e.slot,
        buy: e.is_buy === true,
        sol: e.quote_amount !== undefined
          ? Number(BigInt(e.quote_amount)) / LAMPORTS : 0,
        user: e.user ?? '',
      });
      if (c.tape.length > 900) c.tape.splice(0, c.tape.length - 900);
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  const positions = new Map<string, PositionMsg>();
  for (const p of batch.account.positions) {
    if (BigInt(p.token_amount) > 0n) positions.set(p.mint, p);
  }
  for (const mint of positions.keys()) {
    if (!entries.has(mint)) {
      const c = coinFor(mint, slot);
      entries.set(mint, {
        slot, tierA: pendingBuy.get(mint) ?? false,
        entryVs: c.vs, peakVs: c.vs,
      });
    }
  }
  for (const mint of [...entries.keys()]) {
    if (!positions.has(mint) && !pendingBuy.has(mint)) entries.delete(mint);
  }

  const orders: Order[] = [];
  const send = (o: Order): void => {
    o.client_id = `o${++orderSeq}`;
    pendingClient.set(o.client_id, { mint: o.mint, side: o.side });
    orders.push(o);
  };

  // Exits first: free position slots and cash for new entries.
  for (const [mint, pos] of positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pendingSell.has(mint)) continue;
    const c = coinFor(mint, slot);
    if (c.complete) continue; // the harness closes completed curves itself
    const entry = entries.get(mint) ??
      { slot, tierA: false, entryVs: c.vs, peakVs: c.vs };
    if (c.vs > entry.peakVs) entry.peakVs = c.vs;
    const rule = entry.tierA ? TIER_A : TIER_B;
    const cost = Number(BigInt(pos.cost_lamports)) / LAMPORTS;
    const value = sellValue(c, Number(BigInt(pos.token_amount)));
    const ret = cost > 0 ? value / cost - 1 : 0;
    const age = slot - entry.slot;
    const peakRet = entry.entryVs > 0
      ? (entry.peakVs / entry.entryVs) ** 2 - 1 : 0;
    let sell = false;
    if (ret >= rule.takeProfit) sell = true;
    else if (ret <= -rule.stopLoss) sell = true;
    else if (age >= rule.timeStop) sell = true;
    else if (peakRet >= rule.trailArm && c.vs <= entry.peakVs * rule.trailDrop) {
      sell = true;
    } else if (age >= rule.stallAge && ret < 0) sell = true;
    else if (slot - c.lastTradeSlot > 500 && ret < 0.03) sell = true;
    else if (age >= 120 && ret < 0.05) {
      // Flow reversal: heavy recent selling against a position that is
      // not comfortably green means the crowd is leaving.
      const f = readFlow(c, slot);
      if (f.recentNet < -1.0 && f.recentSell > 1.5) sell = true;
    }
    if (sell) {
      console.error(
        `SELL ${entry.tierA ? 'A' : 'B'} ${mint} slot=${slot} ` +
        `age=${age} ret=${ret.toFixed(4)}`);
      pendingSell.add(mint);
      send({
        side: 'sell', client_id: '', mint,
        token_amount: pos.token_amount, max_slippage_bps: 2000,
      });
    }
  }

  // Entries.  Tier B runs only while distinct-coin pace lags the
  // guardrail schedule; tier A always runs.
  const elapsed = slot - firstSlot;
  const paceTarget = Math.min(
    PACE_TARGET_COINS, Math.floor(elapsed / PACE_SLOTS_PER_COIN));
  const tierBOn = tradedCoins.size + positions.size + pendingBuy.size < paceTarget;
  let freeCash = Number(BigInt(batch.account.cash_lamports)) / LAMPORTS;
  freeCash -= pendingBuy.size * 0.4; // pending buys are not yet deducted
  let committed = positions.size + pendingBuy.size;
  const positionCap = Math.min(MAX_POSITIONS, caps.max_open_positions);

  interface Cand { mint: string; tierA: boolean; score: number; strength: number }
  const candidates: Cand[] = [];
  for (const mint of touched) {
    if (positions.has(mint) || pendingBuy.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
    if ((buysPerCoin.get(mint) ?? 0) >= MAX_BUYS_PER_COIN) continue;
    const c = coinFor(mint, slot);
    if (c.complete) continue;
    const f = readFlow(c, slot);
    const ratio = f.buyVol / Math.max(f.sellVol, 0.05);
    const strength = Math.min(ratio, 12) + f.buyers * 0.25 + c.real * 0.05;
    if (tierMatches(c, slot, f, TIER_A)) {
      candidates.push({ mint, tierA: true, score: 2000 + strength, strength });
    } else if (tierBOn && f.buys >= 8 && tierMatches(c, slot, f, TIER_B)) {
      candidates.push({ mint, tierA: false, score: 1000 + strength, strength });
    }
  }
  candidates.sort((a, b) =>
    b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const cand of candidates) {
    if (committed >= positionCap) break;
    if (orders.length >= caps.max_orders_per_batch) break;
    const c = coinFor(cand.mint, slot);
    const cap = c.real * caps.max_order_bps_of_real_reserve / 10000;
    const base = cand.tierA
      ? TIER_A.stake * (cand.strength >= 14 ? 1.4 : cand.strength >= 10 ? 1.15 : 1)
      : TIER_B.stake;
    const stake = Math.min(cap, base);
    if (stake < MIN_STAKE) continue;
    if (freeCash < stake + txFee) continue;
    pendingBuy.set(cand.mint, cand.tierA);
    buysPerCoin.set(cand.mint, (buysPerCoin.get(cand.mint) ?? 0) + 1);
    entries.set(cand.mint, {
      slot, tierA: cand.tierA, entryVs: c.vs, peakVs: c.vs,
    });
    send({
      side: 'buy', client_id: '', mint: cand.mint,
      quote_lamports: BigInt(Math.floor(stake * LAMPORTS)).toString(),
      max_slippage_bps: 600,
    });
    console.error(
      `BUY ${cand.tierA ? 'A' : 'B'} ${cand.mint} slot=${slot} ` +
      `stake=${stake.toFixed(4)} real=${c.real.toFixed(2)}`);
    freeCash -= stake + txFee;
    committed++;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as Hello;
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    const orders = onBatch(batch);
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
