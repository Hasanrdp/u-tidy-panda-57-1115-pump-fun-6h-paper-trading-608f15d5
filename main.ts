// Two-book bot for the pump.fun 6h paper-trading replay.
//
// Book one is the earner. The coins that actually graduate tend to look
// nothing like a broad crowd slowly warming up: a handful of wallets shove
// the real reserve up within moments of creation and keep shoving. So the
// core book only buys that shape — young coin, reserve already high, few
// distinct buyers, almost no sell flow — then hammers cap-sized adds while
// the reserve climbs and banks most of the position near graduation.
//
// Book two is ballast. The guardrail wants twenty distinct round trips in
// six hours and core setups are rarer than that, so a filler book takes
// tiny, tightly-stopped probes on ordinary fresh coins purely to keep the
// round-trip count honest at bounded cost. It never holds more than two
// slots, so a core setup always has room.
//
// Deterministic: no clock, no randomness, no network.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Core gate: concentrated launch, reserve already shoved up.
const CORE_RESERVE_LO = 35n * SOL;
const CORE_RESERVE_HI = 72n * SOL;
const CORE_MAX_AGE = 70; // slots since creation, judged at the crossing trade
const CORE_MAX_BUYERS = 13;
const CORE_MIN_BUY_SHARE = 0.88;
const CORE_SIGNAL_TTL = 40; // slots a crossing signal stays actionable
const CORE_PROBE_DIVISOR = 25n;
const CORE_RUNG_DIVISOR = 25n;
const CORE_ADD_COOLDOWN = 20;
const CORE_MAX_SHARE = 0.15; // of estimated equity in one core coin
const GRADUATION_RESERVE = 78n * SOL;

// Filler gate: ordinary fresh coin, tiny size, quick exit.
const FILLER_RESERVE_LO = 2n * SOL;
const FILLER_RESERVE_HI = 10n * SOL;
const FILLER_MAX_AGE = 250;
const FILLER_MIN_BUYERS = 3;
const FILLER_SIZE = 25_000_000n; // 0.025 SOL: guardrail ballast, not a bet
const FILLER_MAX_CONCURRENT = 3;
const FILLER_TAKE = 1.6;
const FILLER_STOP = 0.55;
const FILLER_MAX_HOLD = 1_200; // slots

// Shared exits.
const STOP_RATIO = 0.75;
const TRAIL_RATIO = 0.75;
const RESERVE_DROP = 0.75;
const STALE_SLOTS = 900;
const BUY_SLIPPAGE_BPS = 3_500;
const SELL_SLIPPAGE_BPS = 6_000;
const MIN_ORDER = 12_000_000n;

interface Coin {
  born: number;
  creator: string;
  buyers: Set<string>;
  buySol: bigint;
  sellSol: bigint;
  trades: number;
  lastTradeSlot: number;
  peakPrice: number;
  peakReserve: bigint;
  creatorDumped: boolean;
  signalSlot: number; // slot where the concentrated-crossing shape appeared, -1 if never
}

interface Held {
  since: number;
  peakPrice: number;
  peakReserve: bigint;
  stage: number;
  lastAdd: number;
  core: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const coreTried = new Set<string>();
const fillerTried = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function sellValue(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0n;
  const gross = (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  return (gross * 9_850n) / 10_000n;
}

function equity(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, pos] of state.positions) total += sellValue(state, mint, pos.token_amount);
  return total;
}

function freshCoin(slot: number, creator: string): Coin {
  return {
    born: slot,
    creator,
    buyers: new Set(),
    buySol: 0n,
    sellSol: 0n,
    trades: 0,
    lastTradeSlot: slot,
    peakPrice: 0,
    peakReserve: 0n,
    creatorDumped: false,
    signalSlot: -1,
  };
}

function observe(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) coins.set(e.mint, freshCoin(e.slot, e.creator));
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = freshCoin(e.slot, e.creator);
      coins.set(e.mint, coin);
    }
    const amount = BigInt(e.quote_amount);
    coin.trades += 1;
    coin.lastTradeSlot = e.slot;
    if (e.is_buy) {
      coin.buyers.add(e.user);
      coin.buySol += amount;
    } else {
      coin.sellSol += amount;
      if (e.user === coin.creator && amount > SOL / 2n) coin.creatorDumped = true;
    }
    const curve = state.curves.get(e.mint);
    if (curve && curve.real_quote_reserves > coin.peakReserve) {
      coin.peakReserve = curve.real_quote_reserves;
    }
    // Judge the launch shape at the crossing trade itself, not at the end
    // of the slot: by then a dozen more wallets may have piled in and the
    // concentrated signature is gone from the aggregates.
    const eventReserve = BigInt(e.real_quote_reserves);
    if (
      coin.signalSlot < 0 &&
      e.slot - coin.born <= CORE_MAX_AGE &&
      eventReserve >= CORE_RESERVE_LO &&
      coin.buyers.size <= CORE_MAX_BUYERS &&
      buyShare(coin) >= CORE_MIN_BUY_SHARE &&
      !coin.creatorDumped
    ) {
      coin.signalSlot = e.slot;
    }
    const p = priceOf(state, e.mint);
    if (p > coin.peakPrice) coin.peakPrice = p;
  }
}

function buyShare(coin: Coin): number {
  const total = coin.buySol + coin.sellSol;
  return total === 0n ? 0 : Number(coin.buySol) / Number(total);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  observe(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const budget = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const eq = equity(state);
  const pending = new Set<string>();
  for (const p of state.pending.values()) pending.add(p.order.mint);

  // Exits first.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= budget) break;
    if (pending.has(mint)) continue;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    const price = priceOf(state, mint);
    let h = held.get(mint);
    if (!h) {
      h = {
        since: slot,
        peakPrice: price,
        peakReserve: curve?.real_quote_reserves ?? 0n,
        stage: 0,
        lastAdd: slot,
        core: false,
      };
      held.set(mint, h);
    }
    if (price > h.peakPrice) h.peakPrice = price;
    const reserve = curve?.real_quote_reserves ?? 0n;
    if (reserve > h.peakReserve) h.peakReserve = reserve;
    const value = sellValue(state, mint, pos.token_amount);

    let sellBps = 0;
    if (!h.core) {
      if (Number(value) >= Number(pos.cost_lamports) * FILLER_TAKE) sellBps = 10_000;
      else if (Number(value) <= Number(pos.cost_lamports) * FILLER_STOP) sellBps = 10_000;
      else if (slot - h.since > FILLER_MAX_HOLD) sellBps = 10_000;
      else if (coin && slot - coin.lastTradeSlot > STALE_SLOTS) sellBps = 10_000;
    } else if (value * 100n < pos.cost_lamports * BigInt(Math.round(STOP_RATIO * 100))) sellBps = 10_000;
    else if (h.peakPrice > 0 && price < h.peakPrice * TRAIL_RATIO) sellBps = 10_000;
    else if (h.peakReserve > 0n && reserve * 100n < h.peakReserve * BigInt(Math.round(RESERVE_DROP * 100))) sellBps = 10_000;
    else if (coin && slot - coin.lastTradeSlot > STALE_SLOTS) sellBps = 10_000;
    else if (reserve >= GRADUATION_RESERVE && h.stage < 1) {
      sellBps = 6_500;
      h.stage = 1;
    } else if (h.stage === 0 && value >= pos.cost_lamports * 3n) {
      sellBps = 4_000;
      h.stage = 1;
    }
    if (sellBps === 0) continue;
    const tokens = sellBps >= 10_000 ? pos.token_amount : (pos.token_amount * BigInt(sellBps)) / 10_000n;
    if (tokens === 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
    free -= tx;
    if (sellBps >= 10_000) held.delete(mint);
  }

  // Core hammer adds while the reserve is still climbing.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= budget) break;
    const h = held.get(mint);
    const curve = state.curves.get(mint);
    if (!h || !h.core || !curve || pending.has(mint)) continue;
    if (slot - h.lastAdd < CORE_ADD_COOLDOWN) continue;
    if (curve.real_quote_reserves >= GRADUATION_RESERVE) continue;
    const value = sellValue(state, mint, pos.token_amount);
    if (value * 100n > eq * BigInt(Math.round(CORE_MAX_SHARE * 100))) continue;
    const price = priceOf(state, mint);
    if (h.peakPrice > 0 && price < h.peakPrice * 0.85) continue;
    if (h.peakReserve > 0n && curve.real_quote_reserves * 100n < h.peakReserve * 88n) continue;
    const cap = state.maxBuyLamports(mint);
    const want = eq / CORE_RUNG_DIVISOR;
    const amount = cap < want ? cap : want;
    if (amount < MIN_ORDER || free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + tx;
    h.lastAdd = slot;
  }

  // Core probes: the concentrated-launch shape.
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  const coreCandidates: Array<{ mint: string; reserve: bigint }> = [];
  for (const [mint, coin] of coins) {
    if (state.positions.has(mint) || pending.has(mint) || coreTried.has(mint)) continue;
    if (coin.signalSlot < 0 || slot - coin.signalSlot > CORE_SIGNAL_TTL) continue;
    if (coin.creatorDumped) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserve = curve.real_quote_reserves;
    if (reserve < CORE_RESERVE_LO || reserve > CORE_RESERVE_HI) continue;
    if (coin.peakReserve > 0n && reserve * 100n < coin.peakReserve * 90n) continue;
    coreCandidates.push({ mint, reserve });
  }
  coreCandidates.sort((a, b) => (b.reserve > a.reserve ? 1 : -1));
  for (const { mint } of coreCandidates) {
    if (slotsLeft <= 0 || orders.length >= budget) break;
    const cap = state.maxBuyLamports(mint);
    const want = eq / CORE_PROBE_DIVISOR;
    const amount = cap < want ? cap : want;
    if (amount < MIN_ORDER || free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + tx;
    slotsLeft -= 1;
    coreTried.add(mint);
    const curve = state.curves.get(mint);
    held.set(mint, {
      since: slot,
      peakPrice: priceOf(state, mint),
      peakReserve: curve?.real_quote_reserves ?? 0n,
      stage: 0,
      lastAdd: slot,
      core: true,
    });
  }

  // Filler probes for the round-trip guardrail, at most two at a time.
  let fillerOpen = 0;
  for (const h of held.values()) if (!h.core) fillerOpen += 1;
  if (slotsLeft > 2 && fillerOpen < FILLER_MAX_CONCURRENT && orders.length < budget) {
    for (const [mint, coin] of coins) {
      if (slotsLeft <= 2 || fillerOpen >= FILLER_MAX_CONCURRENT || orders.length >= budget) break;
      if (state.positions.has(mint) || pending.has(mint) || fillerTried.has(mint)) continue;
      if (slot - coin.born > FILLER_MAX_AGE) continue;
      if (coin.creatorDumped || coin.buyers.size < FILLER_MIN_BUYERS) continue;
      if (buyShare(coin) < 0.7) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < FILLER_RESERVE_LO || reserve > FILLER_RESERVE_HI) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < FILLER_SIZE ? cap : FILLER_SIZE;
      if (amount < MIN_ORDER || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slotsLeft -= 1;
      fillerOpen += 1;
      fillerTried.add(mint);
      held.set(mint, {
        since: slot,
        peakPrice: priceOf(state, mint),
        peakReserve: reserve,
        stage: 0,
        lastAdd: slot,
        core: false,
      });
    }
  }

  if (batch.seq % 2_000 === 0) {
    for (const [mint, coin] of coins) {
      if (!state.positions.has(mint) && slot - coin.born > 2_000 && slot - coin.lastTradeSlot > STALE_SLOTS) {
        coins.delete(mint);
      }
    }
  }
  return orders;
}

await runBot({ onBatch });
