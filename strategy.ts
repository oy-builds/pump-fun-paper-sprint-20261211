// Selective momentum scalper for pump.fun bonding curves (agent-fun/replay/v2).
//
// What the dev replay taught me: most coins that pump hard in their first minutes
// give it all back within a quarter hour, so chasing size is a losing game. The
// one entry signature that kept working was breadth: many distinct buyers in the
// last two minutes while the price is already trending up over the last ~150s,
// on a coin young enough to still be in its first move and liquid enough that
// the 1%-of-real-reserve order cap allows a meaningful stake. Those "core"
// trades get a target stake built up over successive batches (the cap makes a
// single order small), and every exit is fast: take profit, trailing stop,
// hard stop, flow reversal, creator dump, or a short time stop. Nothing is
// held hoping for a second leg.
//
// The guardrail needs a round trip of at least 0.01 SOL on at least 20 coins,
// and core signals alone fire far less often than that in six hours. So a
// second, deliberately tiny "filler" tier keeps pace: when the count of coins
// entered falls behind roughly 4.5 per hour (capped at 24, a small buffer over
// the guardrail), looser entries at a 0.035 SOL target are allowed, never using
// more than 3 of the 5 position slots, with even faster exits. The filler is
// priced as insurance for eligibility, not as a profit engine.
//
// Deterministic: no clock, no randomness, no network. Time comes from event
// block_time; ties break on mint address.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Core entry filters.
const MIN_REAL_SOL = 0.8; // below this the order cap is dust
const MAX_REAL_SOL = 20; // above this the move is mostly over
const MIN_AGE_SEC = 20;
const MAX_AGE_SEC = 1800;
const MIN_BUYERS_TOTAL = 4;
const MIN_UNIQUE_BUYERS_120 = 8; // breadth is the signal
const MIN_BUY_VOL_120 = 0.3;
const MAX_SELL_RATIO_120 = 0.5; // sell volume vs buy volume, last 120s
const MIN_MOMENTUM = 0.1; // price vs ~150s ago
const MAX_MOMENTUM = 3.0; // already vertical: do not chase
const MAX_DRAWDOWN_FROM_PEAK = 0.35; // falling knife guard
const MAX_CREATOR_SOLD_SOL = 0.3;

// Core sizing and exits.
const TARGET_SOL = 0.45;
const ADD_GAP_SEC = 5;
const NO_ADD_BELOW = -0.08; // never average down into a loser
const TAKE_PROFIT = 0.28;
const TRAIL = 0.14;
const TRAIL_ARM = 0.12; // trailing stop only once this far in profit
const HARD_STOP = 0.25;
const MAX_HOLD_SEC = 180;

// Filler tier: guardrail pacing only.
const PACE_PER_HOUR = 4.5;
const PACE_CAP = 24;
const FILLER_MIN_UNIQUE_BUYERS_120 = 3;
const FILLER_MIN_MOMENTUM = -0.05;
const FILLER_MIN_REAL_SOL = 1.2; // cap must clear the 0.01 SOL floor at once
const FILLER_MAX_POSITIONS = 3; // always leave slots for core signals
const FILLER_TARGET_SOL = 0.035;
const FILLER_TAKE_PROFIT = 0.22;
const FILLER_HARD_STOP = 0.16;
const FILLER_MAX_HOLD_SEC = 150;

const MIN_ORDER_SOL = 0.01; // also the guardrail round-trip floor
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1500; // exits value certainty over price

interface TradeTick {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinInfo {
  createdT: number;
  creator: string;
  buyers: Set<string>;
  creatorSold: number;
  peakPrice: number;
  lastTradeT: number;
  ticks: TradeTick[];
}

type Tier = 'core' | 'filler';

interface PositionMeta {
  entryT: number;
  peakPrice: number;
  lastBuyT: number;
  tier: Tier;
}

export class Strategy {
  private coins = new Map<string, CoinInfo>();
  private meta = new Map<string, PositionMeta>();
  private entered = new Set<string>(); // mints with a filled buy >= 0.01 SOL
  private firstT: number | null = null;
  private nowT = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.observe(batch);
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Exits first: freeing a slot matters more than opening a new coin.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const m = this.metaFor(mint, this.priceOf(state, mint));
      const price = this.priceOf(state, mint);
      if (price > m.peakPrice) m.peakPrice = price;
      if (this.shouldExit(state, mint, m)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // Entries and adds, best score first.
    const candidates = this.candidates(state, batch, pendingMints);
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let slots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const cand of candidates) {
      if (orders.length >= maxOrders) break;
      const held = state.positions.get(cand.mint);
      if (!held && slots <= 0) continue;
      const costSol = held ? Number(held.cost_lamports) / SOL : 0;
      const cap = state.maxBuyLamports(cand.mint);
      const target = cand.tier === 'filler' ? FILLER_TARGET_SOL : TARGET_SOL;
      let amount = BigInt(Math.round((target - costSol) * SOL));
      if (amount > cap) amount = cap;
      const affordable = freeCash - txFee - BigInt(SOL / 20);
      if (amount > affordable) amount = affordable;
      if (amount < BigInt(Math.round(MIN_ORDER_SOL * SOL))) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeCash -= amount + txFee;
      if (!held) slots -= 1;
      const m = this.metaFor(cand.mint, cand.price);
      m.lastBuyT = this.nowT;
      if (!held) m.tier = cand.tier;
    }
    return orders;
  }

  stats(): { entered: number } {
    return { entered: this.entered.size };
  }

  // Behind guardrail pace? Count filled entries plus distinct buys already in
  // flight, against ~4.5 coins per elapsed hour, capped with a small buffer.
  private behindPace(state: BotState): boolean {
    if (this.firstT === null) return false;
    const elapsedHours = (this.nowT - this.firstT) / 3600;
    const wanted = Math.min(PACE_CAP, 2 + elapsedHours * PACE_PER_HOUR);
    const projected = new Set(this.entered);
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') projected.add(p.order.mint);
    }
    return projected.size < wanted;
  }

  // ---- market observation -------------------------------------------------

  private observe(batch: Batch): void {
    for (const fill of batch.fills) {
      if (
        fill.side === 'buy' &&
        fill.status === 'filled' &&
        BigInt(fill.quote_lamports) >= BigInt(Math.round(MIN_ORDER_SOL * SOL))
      ) {
        this.entered.add(fill.mint);
      }
      if (fill.side === 'buy' && fill.status !== 'filled' && !this.entered.has(fill.mint)) {
        // A refused first buy leaves no position; forget the meta so a later
        // retry starts its hold clock fresh.
        this.meta.delete(fill.mint);
      }
    }
    for (const e of batch.events) {
      const t = e.block_time ?? this.nowT;
      if (this.firstT === null) this.firstT = t;
      if (t > this.nowT) this.nowT = t;
      if (e.event === 'CreateEvent') {
        if (!this.coins.has(e.mint)) {
          this.coins.set(e.mint, {
            createdT: t,
            creator: e.creator,
            buyers: new Set(),
            creatorSold: 0,
            peakPrice: 0,
            lastTradeT: t,
            ticks: [],
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = this.coins.get(e.mint);
        if (!coin) {
          coin = {
            createdT: t,
            creator: e.creator,
            buyers: new Set(),
            creatorSold: 0,
            peakPrice: 0,
            lastTradeT: t,
            ticks: [],
          };
          this.coins.set(e.mint, coin);
        }
        const price =
          Number(BigInt(e.virtual_quote_reserves)) /
          Number(BigInt(e.virtual_token_reserves));
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (price > coin.peakPrice) coin.peakPrice = price;
        coin.lastTradeT = t;
        if (e.is_buy) {
          coin.buyers.add(e.user);
        } else if (e.user === coin.creator) {
          coin.creatorSold += sol;
        }
        coin.ticks.push({ t, buy: e.is_buy, sol, user: e.user, price });
        while (coin.ticks.length > 0 && coin.ticks[0].t < t - 900) {
          coin.ticks.shift();
        }
      }
    }
    // Bound memory: drop stale coins we neither hold nor might still enter.
    if (this.coins.size > 4000) {
      for (const [mint, coin] of this.coins) {
        if (this.nowT - coin.lastTradeT > MAX_AGE_SEC && !this.meta.has(mint)) {
          this.coins.delete(mint);
        }
      }
    }
  }

  private priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  private metaFor(mint: string, price: number): PositionMeta {
    let m = this.meta.get(mint);
    if (!m) {
      m = { entryT: this.nowT, peakPrice: price, lastBuyT: 0, tier: 'core' };
      this.meta.set(mint, m);
    }
    return m;
  }

  // Mark-to-market return of the held tokens, net of the sell-side curve fee.
  private positionReturn(state: BotState, mint: string): number {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve || holding.cost_lamports === 0n) return 0;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const tokens = Number(holding.token_amount);
    const gross = vq - (vq * vt) / (vt + tokens);
    const feeBps =
      state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    const net = gross * (1 - feeBps / 10_000);
    return net / Number(holding.cost_lamports) - 1;
  }

  private window(coin: CoinInfo, seconds: number) {
    let buyVol = 0;
    let sellVol = 0;
    const buyers = new Set<string>();
    for (const tick of coin.ticks) {
      if (tick.t < this.nowT - seconds) continue;
      if (tick.buy) {
        buyVol += tick.sol;
        buyers.add(tick.user);
      } else {
        sellVol += tick.sol;
      }
    }
    return { buyVol, sellVol, uniqueBuyers: buyers.size };
  }

  private momentum(coin: CoinInfo, price: number): number {
    // Price at the last tick at or before 150s ago; 0 when the coin is younger
    // than that, which keeps brand-new coins out of the core tier.
    let old = 0;
    for (const tick of coin.ticks) {
      if (tick.t <= this.nowT - 150) old = tick.price;
      else break;
    }
    return old > 0 ? price / old - 1 : 0;
  }

  // ---- decisions ----------------------------------------------------------

  private shouldExit(state: BotState, mint: string, m: PositionMeta): boolean {
    const ret = this.positionReturn(state, mint);
    const age = this.nowT - m.entryT;
    const coin = this.coins.get(mint);
    const filler = m.tier === 'filler';
    if (ret <= -(filler ? FILLER_HARD_STOP : HARD_STOP)) return true;
    if (ret >= (filler ? FILLER_TAKE_PROFIT : TAKE_PROFIT)) return true;
    const price = this.priceOf(state, mint);
    if (
      ret > TRAIL_ARM &&
      m.peakPrice > 0 &&
      price <= m.peakPrice * (1 - TRAIL)
    ) {
      return true;
    }
    if (age > (filler ? FILLER_MAX_HOLD_SEC : MAX_HOLD_SEC)) return true;
    if (coin && age > 60 && coin.creatorSold > 0.5) return true;
    if (coin && age > 180) {
      const w = this.window(coin, 120);
      if (w.sellVol > w.buyVol * 1.2 && w.sellVol > 0.4) return true;
    }
    return false;
  }

  private candidates(
    state: BotState,
    batch: Batch,
    pendingMints: Set<string>,
  ): { mint: string; price: number; score: number; tier: Tier }[] {
    const touched = new Set<string>();
    for (const e of batch.events) touched.add(e.mint);
    const behind = this.behindPace(state);
    const out: { mint: string; price: number; score: number; tier: Tier }[] = [];
    for (const mint of touched) {
      if (pendingMints.has(mint)) continue;
      const coin = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      const held = state.positions.has(mint);
      if (!held && this.entered.has(mint)) continue; // one shot per coin
      const age = this.nowT - coin.createdT;
      if (age < MIN_AGE_SEC || age > MAX_AGE_SEC) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (coin.buyers.size < MIN_BUYERS_TOTAL) continue;
      if (coin.creatorSold > MAX_CREATOR_SOLD_SOL) continue;
      const price = this.priceOf(state, mint);
      if (coin.peakPrice > 0 && price < coin.peakPrice * (1 - MAX_DRAWDOWN_FROM_PEAK)) {
        continue;
      }
      const w = this.window(coin, 120);
      if (w.buyVol < MIN_BUY_VOL_120) continue;
      if (w.sellVol > w.buyVol * MAX_SELL_RATIO_120) continue;
      const mom = this.momentum(coin, price);
      if (mom > MAX_MOMENTUM) continue;
      const coreSignal =
        w.uniqueBuyers >= MIN_UNIQUE_BUYERS_120 && mom >= MIN_MOMENTUM;
      let tier: Tier;
      if (held) {
        // Adds follow the tier the position was opened under; a core add must
        // still show the core signal, a filler add just tops up to its cap.
        tier = this.metaFor(mint, price).tier;
        if (tier === 'core' && !coreSignal) continue;
      } else if (coreSignal) {
        tier = 'core';
      } else if (
        behind &&
        w.uniqueBuyers >= FILLER_MIN_UNIQUE_BUYERS_120 &&
        mom >= FILLER_MIN_MOMENTUM &&
        realSol >= FILLER_MIN_REAL_SOL &&
        state.committedPositionCount() < FILLER_MAX_POSITIONS
      ) {
        tier = 'filler';
      } else {
        continue;
      }
      if (held) {
        const m = this.metaFor(mint, price);
        if (this.nowT - m.lastBuyT < ADD_GAP_SEC) continue;
        const target = tier === 'filler' ? FILLER_TARGET_SOL : TARGET_SOL;
        if (Number(state.positions.get(mint)!.cost_lamports) / SOL >= target) {
          continue;
        }
        if (this.positionReturn(state, mint) < NO_ADD_BELOW) continue;
      }
      const score =
        (tier === 'core' ? 1000 : 0) + w.buyVol - w.sellVol + w.uniqueBuyers * 0.05;
      out.push({ mint, price, score, tier });
    }
    out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return out;
  }
}
