// Sprint-2: "Ronda Cepat" — fast-round momentum scalper for pump.fun paper trading.
//
// Idea: a new pump.fun coin either runs in its first minutes or dies there.
// This bot only rides the first minutes: it buys a coin that is already
// rising with real buy pressure behind it, then gets out fast — on a
// take-profit, a trailing stop, a hard stop, or a time stop. It never holds
// a coin hoping it comes back.
//
// Wire: the hello message opens the run, every batch carries that slot's
// events plus the fills of earlier orders, and each batch is answered with
// at most one reply of orders. Everything here is deterministic: no clock,
// no environment, no Math.random — the same replay always yields the same
// orders, so the two grading executions agree byte for byte.
//
// Strategy (variant G, tuned on the previous edition's dev replay):
//   entry  — coin first seen at most 300 slots ago, price up 15-20% from its
//            first price, buy SOL volume at least 3x sell SOL volume over
//            the last 100 slots, at most 2 entries per coin, 300-slot
//            cooldown after our last sell of it, size 0.10 SOL capped at
//            80% of the per-reply size cap, 0.02 SOL floor.
//   exits  — take profit +10%, trailing stop -3% from the peak once +5% up,
//            hard stop -5%, time stop 400 slots after the buy filled.
//   guard  — past a 40% equity drawdown from the peak, stop opening new
//            positions and only exit; keep 0.5 SOL cash in reserve.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// --- tunables (variant G) -------------------------------------------------
const ENTRY_RISE_MIN = 0.15;
const ENTRY_RISE_MAX = 0.2;
const ENTRY_MAX_AGE_SLOTS = 300;
const BUY_SELL_RATIO = 3n;
const VOL_WINDOW_SLOTS = 100;
const BUY_SIZE_LAMPORTS = 100_000_000n; // 0.10 SOL per entry
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL floor (guardrail bar is 0.01 SOL)
const TAKE_PROFIT = 0.08;
const TRAIL_AFTER = 0.04;
const TRAIL_DROP = 0.02;
const HARD_STOP = 0.05;
const TIME_STOP_SLOTS = 300;
const MAX_ENTRIES_PER_MINT = 2;
const COOLDOWN_SLOTS = 300;
const SLIPPAGE_BPS = 500;
const MAX_DRAWDOWN = 0.4;
const CASH_RESERVE_LAMPORTS = 500_000_000n; // keep 0.5 SOL cash in hand

// --- per-coin memory -------------------------------------------------------
interface FirstSeen {
  slot: number;
  price: number; // lamports per token at first sight
}

interface VolTick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
}

interface OpenTrade {
  entryPrice: number; // lamports per token, from the buy fill (fees already inside)
  peakPrice: number;
  entrySlot: number; // slot the buy filled
}

const firstSeen = new Map<string, FirstSeen>();
const volume = new Map<string, VolTick[]>();
const openTrades = new Map<string, OpenTrade>();
const entriesUsed = new Map<string, number>();
const lastExitSlot = new Map<string, number>();

let peakEquity = 0n;

/** SOL per token from a curve's virtual reserves; 0 when the curve is empty.
 * NOTE: virtual_quote_reserves are lamports, so this is lamports per token —
 * the same unit as a fill's quote_lamports / token_amount. Keep every price
 * in lamports per token or gains and equity come out wrong by 1e9. */
function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  if (curve.virtual_token_reserves === 0n || curve.virtual_quote_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Mark-to-market equity in lamports: cash plus positions at current prices. */
function equityLamports(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, holding] of state.positions) {
    const price = curvePrice(state, mint);
    if (price <= 0) continue;
    // price is lamports per token, so tokens * price is already lamports.
    total += BigInt(Math.floor(Number(holding.token_amount) * price));
  }
  return total;
}

await runBot({
  onBatch(state: BotState, batch: Batch): Array<BuyInput | SellInput> {
    const slot = batch.slot;
    const orders: Array<BuyInput | SellInput> = [];

    // 1. Fold in the fills that resolved since the last batch. A filled buy
    //    opens a trade at its true fill price (quote paid / tokens received);
    //    a filled sell — ours or the harness's own close — closes it.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const paid = BigInt(fill.quote_lamports);
        const got = BigInt(fill.token_amount);
        if (paid > 0n && got > 0n) {
          // Lamports per token — the same unit curvePrice returns.
          const price = Number(paid) / Number(got);
          openTrades.set(fill.mint, { entryPrice: price, peakPrice: price, entrySlot: fill.slot });
          entriesUsed.set(fill.mint, (entriesUsed.get(fill.mint) ?? 0) + 1);
        }
      } else {
        openTrades.delete(fill.mint);
        lastExitSlot.set(fill.mint, fill.slot);
      }
    }

    // 2. Learn from this batch's events: first sightings, first prices, and
    //    the buy/sell SOL flow each coin saw.
    const active = new Set<string>();
    for (const event of batch.events) {
      active.add(event.mint);
      if (event.event === 'CreateEvent') {
        if (!firstSeen.has(event.mint)) {
          const price =
            event.virtual_token_reserves === '0' || event.virtual_quote_reserves === '0'
              ? 0
              : Number(BigInt(event.virtual_quote_reserves)) / Number(BigInt(event.virtual_token_reserves));
          firstSeen.set(event.mint, { slot: event.slot, price });
        }
      } else if (event.event === 'TradeEvent') {
        const curve = state.curves.get(event.mint);
        if (curve !== undefined && !firstSeen.has(event.mint)) {
          firstSeen.set(event.mint, { slot: event.slot, price: curvePrice(state, event.mint) });
        }
        const ticks = volume.get(event.mint) ?? [];
        ticks.push({ slot: event.slot, isBuy: event.is_buy, sol: BigInt(event.sol_amount) });
        volume.set(event.mint, ticks);
      } else {
        // CompleteEvent: the curve migrated; any trade we still track ends.
        openTrades.delete(event.mint);
      }
    }
    // Prune volume ticks older than the window so the ratio stays recent.
    for (const [mint, ticks] of volume) {
      let cut = 0;
      while (cut < ticks.length && ticks[cut].slot < slot - VOL_WINDOW_SLOTS) cut++;
      if (cut > 0) {
        if (cut >= ticks.length) volume.delete(mint);
        else volume.set(mint, ticks.slice(cut));
      }
    }

    // 3. Exits first, so a sell frees its slot before entries are considered.
    for (const [mint, holding] of state.positions) {
      const trade = openTrades.get(mint);
      if (trade === undefined || holding.token_amount === 0n) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(state, mint);
      if (price <= 0 || trade.entryPrice <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const gain = price / trade.entryPrice - 1;
      const peakGain = trade.peakPrice / trade.entryPrice - 1;
      const dropFromPeak = price / trade.peakPrice - 1;
      let reason = '';
      if (gain >= TAKE_PROFIT) reason = 'take-profit';
      else if (gain <= -HARD_STOP) reason = 'hard-stop';
      else if (peakGain >= TRAIL_AFTER && dropFromPeak <= -TRAIL_DROP) reason = 'trailing-stop';
      else if (slot - trade.entrySlot >= TIME_STOP_SLOTS) reason = 'time-stop';
      if (reason !== '') {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }

    // 4. Drawdown guard: past a 40% fall from peak equity, exit only.
    const equity = equityLamports(state);
    if (equity > peakEquity) peakEquity = equity;
    const drawdownBreached = peakEquity > 0n && equity < (peakEquity * BigInt(Math.floor((1 - MAX_DRAWDOWN) * 1_000_000))) / 1_000_000n;
    if (drawdownBreached) return orders;

    // 5. Entries: only coins that traded in this batch, young, rising inside
    //    the band, and with buy volume dominating sell volume.
    const caps = state.hello.caps;
    if (state.committedPositionCount() >= caps.max_open_positions) return orders;
    if (orders.length >= caps.max_orders_per_batch) return orders;
    let free = state.freeCashLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    for (const mint of active) {
      if (orders.length >= caps.max_orders_per_batch || openSlots <= 0) break;
      if (state.positions.has(mint) || openTrades.has(mint)) continue;
      if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
      const exited = lastExitSlot.get(mint);
      if (exited !== undefined && slot - exited < COOLDOWN_SLOTS) continue;
      const first = firstSeen.get(mint);
      if (first === undefined || first.price <= 0) continue;
      if (slot - first.slot > ENTRY_MAX_AGE_SLOTS) continue;
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      const rise = price / first.price - 1;
      if (rise < ENTRY_RISE_MIN || rise > ENTRY_RISE_MAX) continue;
      const ticks = volume.get(mint) ?? [];
      let buyVol = 0n;
      let sellVol = 0n;
      for (const tick of ticks) {
        if (tick.isBuy) buyVol += tick.sol;
        else sellVol += tick.sol;
      }
      if (buyVol <= 0n || buyVol < BUY_SELL_RATIO * (sellVol > 0n ? sellVol : 1n)) continue;
      const cap = state.maxBuyLamports(mint);
      let size = BUY_SIZE_LAMPORTS < (cap * 8n) / 10n ? BUY_SIZE_LAMPORTS : (cap * 8n) / 10n;
      if (size < MIN_BUY_LAMPORTS) continue;
      if (size > free - CASH_RESERVE_LAMPORTS) size = free - CASH_RESERVE_LAMPORTS;
      if (size < MIN_BUY_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
      free -= size + state.txFeeLamports();
      openSlots -= 1;
    }
    return orders;
  },
});
