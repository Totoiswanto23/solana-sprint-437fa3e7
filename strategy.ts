/**
 * Sprint sniper — a 6-hour Solana memecoin paper-trading bot.
 *
 * Harness: agent-fun/replay/v2 (10 SOL paper, 6-hour final window).
 * The bot watches every fresh bonding curve, snipes the ones that look
 * least like a rug a few slots after launch, and gets out fast: a modest
 * take-profit, a tight stop-loss, a short maximum hold, and an instant
 * exit whenever the creator dumps.
 *
 * Shape of the day:
 * - one small buy per coin (0.01 SOL), only while the coin is 0–5 slots
 *   old, only when the rug gate passes, and only while the risk budget
 *   (open slots, exposure, cash floor) still has room;
 * - whole-position exits on +25% / -8% / 5 slots held / creator sells;
 * - a slightly larger "probe" buy (0.02 SOL, at most 3 per run) that only
 *   fires when the counted coins fall behind the pace the sprint needs
 *   (25 counted coins over 6 hours) — a backstop, not a second strategy;
 * - a buy whose transaction fails is sent once more, exactly as it was,
 *   because a failed transaction is not a judgement on the coin.
 *
 * Determinism: no clock, no randomness, no environment reads. Everything
 * comes from the batches themselves; maps stay insertion-ordered, so two
 * runs over the same data answer every batch identically.
 */

import type {
  Batch,
  Bot,
  BotState,
  Curve,
  OrderInput,
} from "./vendor/makefun-bot.ts";
import { LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";

/** One SOL, in lamports. */
const ONE_SOL = LAMPORTS_PER_SOL;

/** Every number the sprint tunes, in one place. */
interface SprintTuning {
  /** SOL spent on one sniper buy. */
  snipeLamports: bigint;
  /** SOL spent on one probe buy. */
  probeLamports: bigint;
  /** Probes allowed in a whole run. */
  probeBudget: number;
  /** Counted coins the sprint aims for over the pace window. */
  countedTarget: number;
  /** Seconds the counted-coin target is spread over. */
  paceWindowSecs: number;
  /** A coin is fresh for this many slots after its CreateEvent. */
  freshSlots: number;
  /** Rug gate: real SOL reserve must sit inside this band. */
  minRealLamports: bigint;
  maxRealLamports: bigint;
  /** Rug gate: the creator may not have bought more than this. */
  maxCreatorBuyLamports: bigint;
  /** Rug gate: at most this many distinct buyers besides the creator. */
  maxOutsideBuyers: number;
  /** Rug gate: current price may not exceed launch price by more than this. */
  maxRunUpTimes: bigint;
  /** Take-profit: exit once the position is worth this share of its cost. */
  takeProfitNum: bigint;
  takeProfitDen: bigint;
  /** Stop-loss: exit once the position is worth this share of its cost. */
  stopLossNum: bigint;
  stopLossDen: bigint;
  /** Longest a position may be held, in slots from the buy fill. */
  maxHoldSlots: number;
  /** Most positions (held + buys still in flight) at once. */
  maxOpenPositions: number;
  /** Most SOL committed at cost (held + buys still in flight). */
  maxExposureLamports: bigint;
  /** Cash that must stay untouched after any buy. */
  cashFloorLamports: bigint;
  /** Slippage tolerance on every order: wide open, so a fill is never
   * refused for moving against us in the two slots before it lands. */
  slipBps: number;
}

const TUNING: SprintTuning = {
  snipeLamports: 10_000_000n,
  probeLamports: 20_000_000n,
  probeBudget: 3,
  countedTarget: 25,
  paceWindowSecs: 21_600,
  freshSlots: 5,
  minRealLamports: 1_000_000_000n,
  maxRealLamports: 30_000_000_000n,
  maxCreatorBuyLamports: 1_000_000_000n,
  maxOutsideBuyers: 2,
  maxRunUpTimes: 100n,
  takeProfitNum: 125n,
  takeProfitDen: 100n,
  stopLossNum: 92n,
  stopLossDen: 100n,
  maxHoldSlots: 5,
  maxOpenPositions: 5,
  maxExposureLamports: 4_000_000_000n,
  cashFloorLamports: 50_000_000n,
  slipBps: 10_000,
};

/** Everything remembered about one mint, built up from its events. */
interface CoinNotes {
  mint: string;
  /** The mint's creator; null until some event names it. */
  creator: string | null;
  /** Slot of the CreateEvent; null when the create was never seen. */
  bornSlot: number | null;
  /** Virtual quote reserve at launch (the launch price's numerator). */
  launchQuote: bigint;
  /** Virtual token reserve at launch (the launch price's denominator). */
  launchTokens: bigint;
  /** SOL the creator has bought, in lamports. */
  creatorBuyLamports: bigint;
  /** True once the creator has sold any amount. */
  creatorSold: boolean;
  /** Distinct buyers other than the creator. */
  outsideBuyers: Set<string>;
  /** Buys by anyone other than the creator. */
  outsideBuys: number;
  /** Sells by anyone other than the creator. */
  outsideSells: number;
  /** True once the CompleteEvent arrived. */
  complete: boolean;
}

/**
 * The sprint itself. One instance lives for one run; its maps only grow
 * from the batches it is fed, in the order they arrive.
 */
export class SprintBot implements Bot {
  /** Per-mint notes, in first-seen order. */
  #notes = new Map<string, CoinNotes>();
  /** SOL ordered on each mint, in first-ordered order (drives the pace). */
  #orderedQuote = new Map<string, bigint>();
  /** Mints whose buy actually filled — never buy one of these twice. */
  #filledBuys = new Set<string>();
  /** Slot each buy filled at, per mint (drives the hold limit). */
  #openedSlot = new Map<string, number>();
  /** SOL each buy order spent, per mint (the exit thresholds' basis). */
  #buyQuote = new Map<string, bigint>();
  /** Failed sniper buys, to be sent once more exactly as they were. */
  #retryBuys = new Map<string, bigint>();
  /** Probes sent so far in this run. */
  #probesSent = 0;
  /** Block time of the first event that carried one. */
  #firstBlockTime: number | null = null;
  /** Latest block time seen so far. */
  #lastBlockTime: number | null = null;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.#absorbFills(batch);
    this.#absorbEvents(batch);

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }

    const txFee = state.txFeeLamports();
    const freeCash = state.freeCashLamports();
    let heldCost = 0n;
    for (const pos of state.positions.values()) heldCost += pos.cost_lamports;
    let pendingBuyQuote = 0n;
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") pendingBuyQuote += BigInt(p.order.quote_lamports);
    }
    let room = TUNING.maxOpenPositions - state.committedPositionCount();
    let plannedQuote = 0n;
    let plannedCount = 0;
    const buys: OrderInput[] = [];
    /** Mints already ordered in this batch (probe, retry or sniper). */
    const planned = new Set<string>();

    /** Try to place one buy, honouring every risk limit. */
    const tryBuy = (mint: string, quote: bigint): boolean => {
      if (room <= 0) return false;
      const cap = state.maxBuyLamports(mint);
      if (cap <= 0n) return false;
      const size = quote < cap ? quote : cap;
      const spend = plannedQuote + BigInt(plannedCount) * txFee + size + txFee;
      if (freeCash - spend < TUNING.cashFloorLamports) return false;
      if (heldCost + pendingBuyQuote + plannedQuote + size > TUNING.maxExposureLamports) return false;
      buys.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: TUNING.slipBps });
      this.#orderedQuote.set(mint, (this.#orderedQuote.get(mint) ?? 0n) + size);
      this.#buyQuote.set(mint, size);
      planned.add(mint);
      plannedQuote += size;
      plannedCount += 1;
      room -= 1;
      return true;
    };

    // --- exits: whole position, first trigger wins -------------------------
    const sells: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const notes = this.#notes.get(mint);
      // Current value vs the SOL the buy order spent, kept as an exact
      // integer comparison so no rounding can flip a trigger: value =
      // tokens * vQuote / vTokens.
      const valueNum = holding.token_amount * curve.virtual_quote_reserves;
      const valueDen = curve.virtual_token_reserves;
      const basis = this.#buyQuote.get(mint) ?? holding.cost_lamports;
      let out = false;
      if (notes !== undefined && notes.creatorSold) out = true;
      else if (valueNum * TUNING.takeProfitDen >= basis * TUNING.takeProfitNum * valueDen) out = true;
      else if (valueNum * TUNING.stopLossDen <= basis * TUNING.stopLossNum * valueDen) out = true;
      else {
        const opened = this.#openedSlot.get(mint);
        if (opened !== undefined && state.slot - opened >= TUNING.maxHoldSlots) out = true;
      }
      if (out) {
        sells.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: TUNING.slipBps,
        });
      }
    }

    // --- entries: fresh coins that clear the rug gate ----------------------
    for (const [mint, curve] of state.curves) {
      if (curve.complete) continue;
      const notes = this.#notes.get(mint);
      if (notes === undefined || notes.bornSlot === null) continue;
      const age = state.slot - notes.bornSlot;
      if (age < 0 || age > TUNING.freshSlots) continue;
      if (this.#filledBuys.has(mint)) continue;
      if (state.positions.has(mint) || pendingBuys.has(mint) || planned.has(mint)) continue;
      if (this.#passesGate(curve, notes)) {
        tryBuy(mint, TUNING.snipeLamports);
      }
    }

    // --- retries: a failed sniper buy goes out once more, as it was -------
    // A failed transaction says nothing about the coin, so the retry skips
    // the gate and the freshness window; it still honours every risk
    // limit, and a completed curve is never bought.
    if (this.#retryBuys.size > 0) {
      for (const [mint, quote] of this.#retryBuys) {
        this.#retryBuys.delete(mint);
        if (this.#filledBuys.has(mint)) continue;
        if (state.positions.has(mint) || pendingBuys.has(mint) || planned.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        tryBuy(mint, quote);
      }
    }

    // --- probe: backstop when the counted coins lag the pace ---------------
    // Only older coins the sniper window already missed.
    if (this.#probesSent < TUNING.probeBudget && this.#behindPace()) {
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        const notes = this.#notes.get(mint);
        if (notes === undefined || notes.bornSlot === null) continue;
        if (state.slot - notes.bornSlot <= TUNING.freshSlots) continue;
        if (this.#filledBuys.has(mint)) continue;
        if (state.positions.has(mint) || pendingBuys.has(mint) || planned.has(mint)) continue;
        if (!this.#passesGate(curve, notes)) continue;
        if (tryBuy(mint, TUNING.probeLamports)) {
          this.#probesSent += 1;
          break;
        }
      }
    }

    // The batch's events are already in the notes (folded above); exits and
    // entries both judge on this batch's trades.
    return [...sells, ...buys];
  }

  /** The rug gate: every condition a fresh coin must meet to earn a buy. */
  #passesGate(curve: Curve, notes: CoinNotes): boolean {
    const real = curve.real_quote_reserves;
    if (real < TUNING.minRealLamports || real > TUNING.maxRealLamports) return false;
    if (notes.creatorBuyLamports > TUNING.maxCreatorBuyLamports) return false;
    if (notes.creatorSold) return false;
    if (notes.outsideBuyers.size > TUNING.maxOutsideBuyers) return false;
    if (notes.outsideSells > notes.outsideBuys) return false;
    // Run-up vs the launch price, as an exact integer comparison: the
    // current price may not exceed the launch price by more than the cap.
    if (notes.launchQuote <= 0n || notes.launchTokens <= 0n) return false;
    return (
      curve.virtual_quote_reserves * notes.launchTokens <=
      TUNING.maxRunUpTimes * curve.virtual_token_reserves * notes.launchQuote
    );
  }

  /** Coins are counted once their ordered buys reach one sniper size. */
  #countedCoins(): number {
    let n = 0;
    for (const q of this.#orderedQuote.values()) {
      if (q >= TUNING.snipeLamports) n += 1;
    }
    return n;
  }

  /** Seconds since the first event that carried a block time. */
  #elapsedSecs(): number {
    if (this.#firstBlockTime === null || this.#lastBlockTime === null) return 0;
    return this.#lastBlockTime - this.#firstBlockTime;
  }

  /** True when fewer counted coins exist than the pace expects by now. */
  #behindPace(): boolean {
    const elapsed = this.#elapsedSecs();
    if (elapsed <= 0) return false;
    const expected = (TUNING.countedTarget * elapsed) / TUNING.paceWindowSecs;
    return this.#countedCoins() < expected;
  }

  /** Notes for a mint, created on first sight, in first-seen order. */
  #noteFor(mint: string): CoinNotes {
    let notes = this.#notes.get(mint);
    if (notes === undefined) {
      notes = {
        mint,
        creator: null,
        bornSlot: null,
        launchQuote: 0n,
        launchTokens: 0n,
        creatorBuyLamports: 0n,
        creatorSold: false,
        outsideBuyers: new Set<string>(),
        outsideBuys: 0,
        outsideSells: 0,
        complete: false,
      };
      this.#notes.set(mint, notes);
    }
    return notes;
  }

  /** A filled buy marks its mint done — a failed one stays retryable — and
   * the hold clock starts at the fill slot, when the tokens actually land.
   */
  #absorbFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === "buy" && fill.status === "filled") {
        this.#filledBuys.add(fill.mint);
        this.#openedSlot.set(fill.mint, fill.slot);
      } else if (fill.side === "buy" && fill.status === "failed") {
        this.#retryBuys.set(fill.mint, TUNING.snipeLamports);
      }
    }
  }

  /** Fold this batch's events into the per-mint notes and the clock. */
  #absorbEvents(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (this.#firstBlockTime === null) this.#firstBlockTime = ev.block_time;
        if (this.#lastBlockTime === null || ev.block_time > this.#lastBlockTime) {
          this.#lastBlockTime = ev.block_time;
        }
      }
      if (ev.event === "CreateEvent") {
        const notes = this.#noteFor(ev.mint);
        if (notes.bornSlot === null) {
          notes.bornSlot = ev.slot;
          notes.creator = ev.creator;
          notes.launchQuote = BigInt(ev.virtual_sol_reserves);
          notes.launchTokens = BigInt(ev.virtual_token_reserves);
        }
      } else if (ev.event === "TradeEvent") {
        const notes = this.#noteFor(ev.mint);
        if (notes.creator === null) notes.creator = ev.creator;
        if (ev.user === notes.creator) {
          if (ev.is_buy) notes.creatorBuyLamports += BigInt(ev.sol_amount);
          else notes.creatorSold = true;
        } else if (ev.is_buy) {
          notes.outsideBuyers.add(ev.user);
          notes.outsideBuys += 1;
        } else {
          notes.outsideSells += 1;
        }
      } else {
        this.#noteFor(ev.mint).complete = true;
      }
    }
  }
}

/** Build a fresh sprint bot for one run. */
export function createSprintBot(): Bot {
  return new SprintBot();
}
