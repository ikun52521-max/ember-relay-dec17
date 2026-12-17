// Ember Relay II: a deterministic momentum bot for the pump.fun 6-hour paper sprint.
//
// Idea: most new bonding curves die immediately, and chasing early momentum
// mostly buys other people's exits. The coins that keep working are the ones
// that have already pulled in serious real SOL -- tens of SOL of reserves,
// price several times the creation price, buys dominating sells by count and
// volume from many distinct buyers. Those are within sight of completing the
// curve, and their flow tends to persist a while longer. So this bot only
// buys that late, proven strength, in a modest slice of the 10 SOL bankroll,
// at most five positions at once (the harness cap).
// Exits are mechanical and tight, because a bonding-curve position's spot
// value overstates what a sell actually returns after curve impact and fees:
// take profit on a solid gain, cut a small loss early, trail a winner, and
// time-stop anything that stalls. The guardrail needs 20 round trips of at
// least 0.01 SOL, so late in the window, if trips are still short, the entry
// bar drops and stakes shrink to keep turnover going.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

interface Coin {
  createdSlot: number;
  firstPrice: number; // virtual quote / virtual token at creation
  buyCount: number;
  sellCount: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  decided: boolean; // already bought or permanently skipped
}

interface Held {
  entrySlot: number;
  costSol: number;
  peakValueSol: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let roundTrips = 0;
let startSlot = -1;

// Entry thresholds (normal regime).
const MIN_RESERVE_SOL = 35.0; // real SOL in the curve before we consider it
const MIN_PRICE_RATIO = 2.5; // price vs creation price
const MAX_PRICE_RATIO = 12.0; // too late: most of the move is gone
const MIN_BUYERS = 20;
const MIN_BUY_SHARE = 0.85; // buys / (buys + sells) by count
const MAX_AGE_SLOTS = 9000; // ~24 minutes at 400ms slots
const BASE_STAKE_SOL = 0.5;
const MAX_STAKE_SOL = 0.8;

// Exit thresholds.
const TAKE_PROFIT = 1.3; // value / cost
const STOP_LOSS = 0.85;
const TRAIL_ARM = 1.2; // start trailing once up 45%
const TRAIL_DROP = 0.85; // sell if value falls to 72% of peak
const TIME_STOP_SLOTS = 1800; // ~16 minutes
const TIME_STOP_MIN_GAIN = 1.12;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = state.slot;
    const elapsed = state.slot - startSlot;
    // 6h window is ~54000 slots; the last quarter is "late".
    const late = elapsed > 40000;
    const needTrips = roundTrips < 24;

    // --- ingest events -------------------------------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            createdSlot: state.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            buyCount: 0,
            sellCount: 0,
            buySol: 0,
            sellSol: 0,
            buyers: new Set(),
            lastTradeSlot: state.slot,
            decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = {
            createdSlot: state.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            buyCount: 0,
            sellCount: 0,
            buySol: 0,
            sellSol: 0,
            buyers: new Set(),
            lastTradeSlot: state.slot,
            decided: false,
          };
          coins.set(e.mint, c);
        }
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) {
          c.buyCount += 1;
          c.buySol += sol;
          if (c.buyers.size < 64) c.buyers.add(e.user);
        } else {
          c.sellCount += 1;
          c.sellSol += sol;
        }
        c.lastTradeSlot = state.slot;
      }
    }

    // --- reconcile holdings -------------------------------------------
    for (const [mint, h] of held) {
      if (!state.positions.has(mint) && h.selling) {
        held.delete(mint);
        roundTrips += 1;
      }
    }
    for (const [mint, pos] of state.positions) {
      if (!held.has(mint)) {
        held.set(mint, {
          entrySlot: state.slot,
          costSol: Number(pos.cost_lamports) / SOL,
          peakValueSol: Number(pos.cost_lamports) / SOL,
          selling: false,
        });
      }
    }

    const orders: OrderInput[] = [];
    const caps = state.hello.caps;

    // --- exits first ----------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!h || h.selling || !curve || curve.complete) continue;
      const spot = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const valueSol = (Number(pos.token_amount) * spot) / SOL;
      if (valueSol > h.peakValueSol) h.peakValueSol = valueSol;
      const gain = h.costSol > 0 ? valueSol / h.costSol : 1;
      const age = state.slot - h.entrySlot;
      const peakGain = h.costSol > 0 ? h.peakValueSol / h.costSol : 1;
      let exit = false;
      if (gain >= TAKE_PROFIT) exit = true;
      else if (gain <= STOP_LOSS) exit = true;
      else if (peakGain >= TRAIL_ARM && valueSol <= h.peakValueSol * TRAIL_DROP) exit = true;
      else if (age >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) exit = true;
      else if (age >= TIME_STOP_SLOTS * 3) exit = true; // hard time stop, free the slot
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
        h.selling = true;
      }
    }

    // --- entries ---------------------------------------------------------
    let slots = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    // Rank candidates by buy volume so the strongest flow wins a scarce slot.
    const candidates: Array<{ mint: string; c: Coin; ratio: number; reserveSol: number }> = [];
    for (const [mint, c] of coins) {
      if (c.decided || held.has(mint) || state.positions.has(mint)) continue;
      const age = state.slot - c.createdSlot;
      if (age > MAX_AGE_SLOTS) {
        c.decided = true;
        continue;
      }
      const curve = state.curves.get(mint);
      if (!curve) continue; // curve not in this snapshot yet; retry next batch
      if (curve.complete) {
        c.decided = true;
        continue;
      }
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const spot = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = c.firstPrice > 0 ? spot / c.firstPrice : 0;
      const minReserve = late && needTrips ? 8.0 : MIN_RESERVE_SOL;
      const minRatio = late && needTrips ? 1.3 : MIN_PRICE_RATIO;
      const minBuyers = late && needTrips ? 3 : MIN_BUYERS;
      if (reserveSol < minReserve) continue;
      if (ratio < minRatio || ratio > MAX_PRICE_RATIO) continue;
      if (c.buyers.size < minBuyers) continue;
      const total = c.buyCount + c.sellCount;
      if (total === 0 || c.buyCount / total < MIN_BUY_SHARE) continue;
      if (c.buySol < c.sellSol * 2.5) continue;
      if (state.slot - c.lastTradeSlot > 300) continue; // flow has gone quiet
      candidates.push({ mint, c, ratio, reserveSol });
    }
    candidates.sort((a, b) => b.c.buySol - a.c.buySol);

    for (const { mint, c, ratio } of candidates) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      // Conviction: stronger momentum and broader buyer base -> larger stake.
      let stakeSol = BASE_STAKE_SOL;
      if (ratio >= 2.0 && c.buyers.size >= 12) stakeSol = MAX_STAKE_SOL;
      else if (ratio >= 1.6 || c.buyers.size >= 10) stakeSol = 0.65;
      if (late && needTrips) stakeSol = Math.min(stakeSol, 0.15);
      let amount = BigInt(Math.round(stakeSol * SOL));
      const cap = state.maxBuyLamports(mint);
      if (amount > cap) amount = cap;
      if (amount < LAMPORTS_PER_SOL / 50n) continue; // below 0.02 SOL: not worth fees
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 2500 });
      c.decided = true;
      free -= amount + tx;
      slots -= 1;
    }

    // Prune stale coin records to bound memory on a long window.
    if (coins.size > 4000) {
      for (const [mint, c] of coins) {
        if (c.decided && !held.has(mint)) coins.delete(mint);
        if (coins.size <= 3000) break;
      }
    }

    return orders;
  },
});
