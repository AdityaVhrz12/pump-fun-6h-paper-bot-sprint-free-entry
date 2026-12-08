// Clean-Survivor Bonding-Curve Strategy (v4)
//
// Core thesis:
// 1. On-Chain Rug, Sybil-Bundle & Concentration Audit (live per-mint cap table):
//    - Exclude repeat creators (serial launch farms).
//    - Require creator holdings <= 1.5% of circulating curve supply (blocks active dev-dump
//      overhang while tolerating harmless dust).
//    - Require early block-0..3 sniper/bundler share < threshold.
//    - Require max single-slot cohort share <= 45% (blocks multi-wallet Sybil Jito bundles
//      that split supply across many addresses in one slot to bypass top-1 checks).
//    - Require distributed holder base (low top-1 share, healthy holder count & turnover).
// 2. First-Clean-Inflection Multi-Tier Allocation (at most one entry per coin):
//    - Evaluate each coin at its FIRST transition into clean organic distribution so we avoid
//      chasing tired late-stage pumps where early clean holders sit on large unrealized gains.
//    - Tier 1 (Core Conviction: High-RQ Organic Runner, Mature High-Turnover Re-Accumulation,
//      or Clean High-Turnover Pullback Rebound): conviction-weighted liquidity scaling across
//      up to 4-6 batches, capped at 22% of equity and 1% of real reserves per batch.
//    - Tier 2 (Broad Clean Organic Flow): modest allocation (0.020-0.035 SOL) on broadly clean,
//      positive-flow coins, reserving >= 3 position slots for Tier 1.
//    - Tier 3 (Adaptive Guardrail Safety Sleeve): active only while qualified distinct coins
//      < 32; takes tiny 0.014 SOL positions in quiet mature clean coins (rq 1.5-6.0 SOL,
//      age >= 120) so even slow 6-hour windows comfortably exceed the 20-coin guardrail
//      without interfering with Tier-1 opportunities.
// 3. Convexity-Preserving Exits & Risk Guardrails:
//    - Avoid tight stop-losses and premature trailing stops that whipsaw under 2-slot latency
//      and truncate right-tail graduation runners.
//    - Exit cleanly at target horizon (350 slots), on curve completion, or under the two-stage
//      portfolio drawdown guard (pause entries at 28% DD, flatten at 35% DD vs 50% limit).

import {
  BPS_DENOM,
  LAMPORTS_PER_SOL,
  type BatchMsg,
  type CreateEvent,
  type EngineContext,
  type HelloMsg,
  type OrderDraft,
  type TradeEvent,
} from './protocol.ts';

interface TradeSample {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintState {
  mint: string;
  creator: string;
  createSlot: number;
  repeatCreator: boolean;
  complete: boolean;

  // Latest bonding curve reserves
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  markRq: bigint | null;

  // Live cap table, first-buy slot cohort (Sybil bundle detector), and flow stats
  balances: Map<string, bigint>;
  firstBuySlot: Map<string, number>;
  sniperUsers: Set<string>;
  creatorBal: bigint;
  peakRqSol: number;
  cumVolSol: number;
  tradeCount: number;
  recent: TradeSample[];
  recentHead: number;

  // Single first-clean-inflection entry per coin
  entered: boolean;
}

interface ActivePositionMeta {
  tier: 1 | 2 | 3;
  entrySlot: number;
  targetExitSlot: number;
  targetBudgetLamports: bigint;
  spentLamports: bigint;
  scaleBatchesLeft: number;
  lastScaleSlot: number;
  entryPrice: number;
}

const GUARDRAIL_MIN_BUY_LAMPORTS = 10_000_000n;
const GUARDRAIL_TARGET_MINTS = 32;

export class CleanSurvivorStrategy {
  private maxOpenPositions = 5;
  private maxOrderBps = 100n;
  private initialCapital = 10n * LAMPORTS_PER_SOL;
  private peakEquity = 10n * LAMPORTS_PER_SOL;

  private readonly creatorLaunchCounts = new Map<string, number>();
  private readonly mints = new Map<string, MintState>();
  private readonly activeMeta = new Map<string, ActivePositionMeta>();
  private readonly boughtLamportsByMint = new Map<string, bigint>();
  private readonly qualifiedMints = new Set<string>();

  onHello(hello: HelloMsg): void {
    this.maxOpenPositions = hello.caps.max_open_positions;
    this.maxOrderBps = BigInt(hello.caps.max_order_bps_of_real_reserve);
    this.initialCapital = BigInt(hello.capital.lamports);
    this.peakEquity = this.initialCapital;
  }

  onBatch(batch: BatchMsg, ctx: EngineContext): OrderDraft[] {
    const slot = batch.slot;
    const touchedMints = new Set<string>();

    // 1. Process fills to track spent budget and guardrail round-trip qualification
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy') {
        const q = BigInt(fill.quote_lamports);
        const prev = this.boughtLamportsByMint.get(fill.mint) ?? 0n;
        this.boughtLamportsByMint.set(fill.mint, prev + q);
        const meta = this.activeMeta.get(fill.mint);
        if (meta) {
          meta.spentLamports += q;
        }
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        const holding = ctx.positions.get(fill.mint);
        if (!holding || holding.tokens === 0n) {
          const bought = this.boughtLamportsByMint.get(fill.mint) ?? 0n;
          if (bought >= GUARDRAIL_MIN_BUY_LAMPORTS) {
            this.qualifiedMints.add(fill.mint);
          }
          this.activeMeta.delete(fill.mint);
        }
      }
    }

    // 2. Fold marks (offset-adjusted reserves for held/pending positions)
    for (const mk of batch.marks) {
      const ms = this.mints.get(mk.mint);
      if (ms) {
        ms.markRq = BigInt(mk.real_quote_reserves);
      }
    }

    // 3. Fold chain events
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        this.onCreate(ev);
      } else if (ev.event === 'TradeEvent') {
        this.onTrade(ev);
        touchedMints.add(ev.mint);
      } else if (ev.event === 'CompleteEvent') {
        const ms = this.mints.get(ev.mint);
        if (ms) {
          ms.complete = true;
          ms.balances.clear();
          ms.firstBuySlot.clear();
          ms.recent.length = 0;
        }
        this.activeMeta.delete(ev.mint);
      }
    }

    // Remove metadata for positions no longer held or pending
    for (const mint of [...this.activeMeta.keys()]) {
      if (!ctx.positions.has(mint) && !ctx.hasPendingBuy(mint)) {
        this.activeMeta.delete(mint);
      }
    }

    // 4. Portfolio equity & drawdown guard (50% hard guardrail -> pause at 28%, flatten at 35%)
    const equity = this.estimateEquity(ctx);
    if (equity > this.peakEquity) this.peakEquity = equity;
    const drawdown =
      this.peakEquity > 0n
        ? Number(((this.peakEquity - equity) * 10000n) / this.peakEquity) / 10000
        : 0;

    const orders: OrderDraft[] = [];
    const maxOrders = ctx.hello.caps.max_orders_per_batch;

    // 5. Manage exits FIRST (auto-retries any previously failed sell on the next batch)
    for (const [mint, holding] of ctx.positions) {
      if (orders.length >= maxOrders) break;
      if (ctx.hasPendingSell(mint)) continue;
      const ms = this.mints.get(mint);
      if (!ms || ms.complete) continue;
      const meta = this.activeMeta.get(mint);
      if (!meta || drawdown >= 0.35 || slot >= meta.targetExitSlot) {
        orders.push({ side: 'sell', mint, amount: holding.tokens, max_slippage_bps: 10_000 });
      }
    }

    if (drawdown >= 0.28) {
      return orders;
    }

    // 6. Scale into existing Tier-1 positions across consecutive active slots
    let freeCash = ctx.freeCashLamports();
    const minReserveCash = ctx.txFeeLamports * 20n;

    for (const [mint, meta] of this.activeMeta) {
      if (orders.length >= maxOrders) break;
      if (meta.tier !== 1 || meta.scaleBatchesLeft <= 0) continue;
      if (slot <= meta.lastScaleSlot) continue;
      if (ctx.hasPendingSell(mint) || ctx.hasPendingBuy(mint)) continue;
      const ms = this.mints.get(mint);
      if (!ms || ms.complete) {
        meta.scaleBatchesLeft = 0;
        continue;
      }
      if (slot - meta.entrySlot > 20) {
        meta.scaleBatchesLeft = 0;
        continue;
      }

      const curPrice = this.spotPrice(ms);
      if (curPrice > meta.entryPrice * 1.22 || curPrice < meta.entryPrice * 0.88) {
        meta.scaleBatchesLeft = 0;
        continue;
      }

      const remaining = meta.targetBudgetLamports - meta.spentLamports;
      if (remaining < GUARDRAIL_MIN_BUY_LAMPORTS) {
        meta.scaleBatchesLeft = 0;
        continue;
      }

      const maxBuy = this.safeMaxBuyLamports(ms);
      const buyAmt = this.minBig(remaining, maxBuy, freeCash - minReserveCash);
      if (buyAmt >= GUARDRAIL_MIN_BUY_LAMPORTS) {
        orders.push({ side: 'buy', mint, amount: buyAmt, max_slippage_bps: 1800 });
        freeCash -= buyAmt + ctx.txFeeLamports;
        meta.scaleBatchesLeft--;
        meta.lastScaleSlot = slot;
      }
    }

    // 7. Scan newly touched mints for fresh entries
    let committedCount = ctx.committedPositionCount();
    if (committedCount >= this.maxOpenPositions || orders.length >= maxOrders) {
      return orders;
    }

    let tier2OpenCount = 0;
    let tier3OpenCount = 0;
    for (const m of this.activeMeta.values()) {
      if (m.tier === 2) tier2OpenCount++;
      else if (m.tier === 3) tier3OpenCount++;
    }
    const needGuardrailCushion =
      this.qualifiedMints.size + committedCount < GUARDRAIL_TARGET_MINTS;

    interface Candidate {
      ms: MintState;
      tier: 1 | 2 | 3;
      conviction: number;
      rqSol: number;
    }

    const candidates: Candidate[] = [];
    for (const mint of touchedMints) {
      const ms = this.mints.get(mint);
      if (!ms || ms.complete || ms.entered || ms.repeatCreator) continue;
      if (ctx.positions.has(mint) || ctx.hasPendingBuy(mint)) continue;

      const rqSol = Number(ms.rq) / 1e9;
      if (rqSol < 1.35 || rqSol > 75) continue;

      const evalRes = this.evaluateEntry(ms, slot, rqSol, needGuardrailCushion);
      if (evalRes !== null) {
        candidates.push({ ms, tier: evalRes.tier, conviction: evalRes.conviction, rqSol });
      }
    }

    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (b.conviction !== a.conviction) return b.conviction - a.conviction;
      return a.ms.mint < b.ms.mint ? -1 : a.ms.mint > b.ms.mint ? 1 : 0;
    });

    for (const cand of candidates) {
      if (committedCount >= this.maxOpenPositions || orders.length >= maxOrders) break;
      if (cand.tier === 2) {
        if (tier2OpenCount >= 2 || committedCount >= this.maxOpenPositions - 2) continue;
      } else if (cand.tier === 3) {
        if (tier3OpenCount >= 1 || tier2OpenCount + tier3OpenCount >= 2) continue;
        if (committedCount >= this.maxOpenPositions - 2) continue;
      }

      const maxBuy = this.safeMaxBuyLamports(cand.ms);
      if (maxBuy < 11_000_000n) continue;

      let targetBudget: bigint;
      let scaleBatches: number;
      if (cand.tier === 1) {
        const eqFracBps = BigInt(Math.round(900 + Math.min(1000, cand.conviction * 300)));
        targetBudget = (equity * eqFracBps) / BPS_DENOM;
        const hardCap = (equity * 2200n) / BPS_DENOM;
        if (targetBudget > hardCap) targetBudget = hardCap;
        const scaleMult = cand.conviction >= 1.9 ? 6 : 4;
        const impactCap = maxBuy * BigInt(scaleMult);
        if (targetBudget > impactCap) targetBudget = impactCap;
        scaleBatches = scaleMult - 1;
      } else if (cand.tier === 2) {
        targetBudget = cand.rqSol >= 10 ? 35_000_000n : 20_000_000n;
        scaleBatches = 0;
      } else {
        targetBudget = 13_000_000n;
        scaleBatches = 0;
      }

      const firstBuy = this.minBig(targetBudget, maxBuy, freeCash - minReserveCash);
      if (firstBuy < 10_500_000n) continue;

      const price = this.spotPrice(cand.ms);

      orders.push({
        side: 'buy',
        mint: cand.ms.mint,
        amount: firstBuy,
        max_slippage_bps: cand.tier === 1 ? 1800 : 1200,
      });

      cand.ms.entered = true;
      freeCash -= firstBuy + ctx.txFeeLamports;
      committedCount++;
      if (cand.tier === 2) tier2OpenCount++;
      else if (cand.tier === 3) tier3OpenCount++;

      this.activeMeta.set(cand.ms.mint, {
        tier: cand.tier,
        entrySlot: slot,
        targetExitSlot: slot + (cand.tier === 3 ? 250 : 350),
        targetBudgetLamports: targetBudget,
        spentLamports: 0n,
        scaleBatchesLeft: scaleBatches,
        lastScaleSlot: slot,
        entryPrice: price,
      });
    }

    return orders;
  }

  private onCreate(ev: CreateEvent): void {
    const prevCount = this.creatorLaunchCounts.get(ev.creator) ?? 0;
    this.creatorLaunchCounts.set(ev.creator, prevCount + 1);

    this.mints.set(ev.mint, {
      mint: ev.mint,
      creator: ev.creator,
      createSlot: ev.slot,
      repeatCreator: prevCount > 0,
      complete: false,
      vq: BigInt(ev.virtual_quote_reserves),
      vt: BigInt(ev.virtual_token_reserves),
      rq: 0n,
      rt: BigInt(ev.real_token_reserves),
      markRq: null,
      balances: new Map(),
      firstBuySlot: new Map(),
      sniperUsers: new Set(),
      creatorBal: 0n,
      peakRqSol: 0,
      cumVolSol: 0,
      tradeCount: 0,
      recent: [],
      recentHead: 0,
      entered: false,
    });
  }

  private onTrade(ev: TradeEvent): void {
    let ms = this.mints.get(ev.mint);
    if (!ms) {
      ms = {
        mint: ev.mint,
        creator: ev.creator,
        createSlot: ev.slot,
        repeatCreator: false,
        complete: false,
        vq: BigInt(ev.virtual_quote_reserves),
        vt: BigInt(ev.virtual_token_reserves),
        rq: BigInt(ev.real_quote_reserves),
        rt: BigInt(ev.real_token_reserves),
        markRq: null,
        balances: new Map(),
        firstBuySlot: new Map(),
        sniperUsers: new Set(),
        creatorBal: 0n,
        peakRqSol: 0,
        cumVolSol: 0,
        tradeCount: 0,
        recent: [],
        recentHead: 0,
        entered: false,
      };
      this.mints.set(ev.mint, ms);
    }

    ms.vq = BigInt(ev.virtual_quote_reserves);
    ms.vt = BigInt(ev.virtual_token_reserves);
    ms.rq = BigInt(ev.real_quote_reserves);
    ms.rt = BigInt(ev.real_token_reserves);
    ms.tradeCount++;

    const sol = Number(ev.quote_amount) / 1e9;
    const rqSol = Number(ms.rq) / 1e9;
    ms.cumVolSol += sol;
    if (rqSol > ms.peakRqSol) ms.peakRqSol = rqSol;

    const tok = BigInt(ev.token_amount);
    const prev = ms.balances.get(ev.user) ?? 0n;
    const next = ev.is_buy ? prev + tok : prev > tok ? prev - tok : 0n;
    if (next > 0n) {
      ms.balances.set(ev.user, next);
    } else {
      ms.balances.delete(ev.user);
    }
    if (ev.is_buy && !ms.firstBuySlot.has(ev.user)) {
      ms.firstBuySlot.set(ev.user, ev.slot);
    }

    if (ev.user === ms.creator) {
      ms.creatorBal = next;
    }
    if (ev.slot <= ms.createSlot + 3 && ev.is_buy) {
      ms.sniperUsers.add(ev.user);
    }

    ms.recent.push({ slot: ev.slot, isBuy: ev.is_buy, sol, user: ev.user });
    const cutoff = ev.slot - 35;
    while (ms.recentHead < ms.recent.length && ms.recent[ms.recentHead].slot < cutoff) {
      ms.recentHead++;
    }
    if (ms.recentHead > 64 && ms.recentHead * 2 >= ms.recent.length) {
      ms.recent = ms.recent.slice(ms.recentHead);
      ms.recentHead = 0;
    }
  }

  private evaluateEntry(
    ms: MintState,
    slot: number,
    rqSol: number,
    needGuardrailCushion: boolean,
  ): { tier: 1 | 2 | 3; conviction: number } | null {
    const age = slot - ms.createSlot;
    if (age < 35) return null;

    let b10 = 0;
    let s10 = 0;
    let b30 = 0;
    let s30 = 0;
    const ub10 = new Set<string>();
    const ub30 = new Set<string>();

    for (let i = ms.recentHead; i < ms.recent.length; i++) {
      const r = ms.recent[i];
      if (r.slot >= slot - 30) {
        if (r.isBuy) {
          b30 += r.sol;
          ub30.add(r.user);
        } else {
          s30 += r.sol;
        }
      }
      if (r.slot >= slot - 10) {
        if (r.isBuy) {
          b10 += r.sol;
          ub10.add(r.user);
        } else {
          s10 += r.sol;
        }
      }
    }

    const net10 = b10 - s10;
    const net30 = b30 - s30;
    if (net10 <= 0 && net30 <= 0.1) return null;

    // Live on-chain cap table: creator share, top-1 share, early sniper share, Sybil cohort share
    let holders = 0;
    let sumBal = 0n;
    let maxBal = 0n;
    let sniperBal = 0n;
    const slotCohortBal = new Map<number, bigint>();

    for (const [user, bal] of ms.balances) {
      if (bal <= 0n) continue;
      holders++;
      sumBal += bal;
      if (bal > maxBal) maxBal = bal;
      if (ms.sniperUsers.has(user)) sniperBal += bal;
      const bs = ms.firstBuySlot.get(user) ?? 0;
      slotCohortBal.set(bs, (slotCohortBal.get(bs) ?? 0n) + bal);
    }
    if (sumBal === 0n || holders < 12) return null;

    const devShare = Number((ms.creatorBal * 10000n) / sumBal) / 10000;
    if (devShare > 0.015) return null;

    let maxSlotBal = 0n;
    for (const v of slotCohortBal.values()) {
      if (v > maxSlotBal) maxSlotBal = v;
    }

    const top1 = Number((maxBal * 10000n) / sumBal) / 10000;
    const sniperHold = Number((sniperBal * 10000n) / sumBal) / 10000;
    const maxSlotShare = Number((maxSlotBal * 10000n) / sumBal) / 10000;
    const turnover = ms.cumVolSol / Math.max(0.1, rqSol);
    const dd = ms.peakRqSol > 0 ? 1 - rqSol / ms.peakRqSol : 0;

    if (maxSlotShare > 0.45) return null;

    // --- Tier 1: High-Conviction First-Clean-Inflection Setups ---
    if (top1 < 0.15 && sniperHold < 0.15) {
      let conviction = 0;

      // Setup 1A: High-Reserve Clean Organic Runner
      if (rqSol >= 35 && holders >= 30 && turnover >= 3.0 && net10 > 0.5 && ub10.size >= 4) {
        conviction = Math.max(conviction, 2.2);
      }

      // Setup 1B: Mature High-Turnover Re-Accumulation
      if (
        turnover >= 6.0 &&
        age >= 120 &&
        rqSol >= 5 &&
        holders >= 25 &&
        net30 > 0.5 &&
        ub30.size >= 6
      ) {
        conviction = Math.max(conviction, 2.0);
      }

      // Setup 1C: Clean High-Turnover Pullback Rebound (avoid free-falls via net30 > -8)
      if (
        ms.peakRqSol >= 12 &&
        dd >= 0.25 &&
        dd <= 0.65 &&
        rqSol >= 3 &&
        age >= 40 &&
        turnover >= 6.0 &&
        net30 > -8.0 &&
        net10 > 0.3 &&
        ub10.size >= 3
      ) {
        conviction = Math.max(conviction, 1.4);
      }

      if (conviction > 0) {
        return { tier: 1, conviction };
      }
    }

    // --- Tier 2: Broad Clean Organic Flow ---
    if (
      top1 < 0.20 &&
      sniperHold < 0.20 &&
      turnover >= 3.0 &&
      age >= 40 &&
      rqSol >= 2.0 &&
      net30 > 0.2 &&
      ub30.size >= 3
    ) {
      return { tier: 2, conviction: 0.5 };
    }

    // --- Tier 3: Adaptive Guardrail Safety Sleeve (quiet mature clean micro-caps only) ---
    if (
      needGuardrailCushion &&
      top1 < 0.30 &&
      sniperHold < 0.30 &&
      turnover >= 1.8 &&
      age >= 90 &&
      rqSol >= 1.35 &&
      rqSol <= 6.5 &&
      net10 > 0 &&
      ub10.size >= 1
    ) {
      return { tier: 3, conviction: 0.2 };
    }

    return null;
  }

  private spotPrice(ms: MintState): number {
    if (ms.vt <= 0n) return 0;
    return Number(ms.vq) / Number(ms.vt);
  }

  private safeMaxBuyLamports(ms: MintState): bigint {
    const baseRq = ms.markRq !== null && ms.markRq < ms.rq ? ms.markRq : ms.rq;
    const raw = (baseRq * this.maxOrderBps) / BPS_DENOM;
    return (raw * 99n) / 100n;
  }

  private estimateEquity(ctx: EngineContext): bigint {
    let eq = ctx.cashLamports;
    for (const [mint, pos] of ctx.positions) {
      const ms = this.mints.get(mint);
      if (ms && ms.vt > 0n && pos.tokens > 0n) {
        const grossOut = (pos.tokens * ms.vq) / (ms.vt + pos.tokens);
        const netOut = (grossOut * 9875n) / 10000n;
        eq += netOut;
      }
    }
    return eq;
  }

  private minBig(...vals: bigint[]): bigint {
    let m = vals[0];
    for (let i = 1; i < vals.length; i++) {
      if (vals[i] < m) m = vals[i];
    }
    return m;
  }
}
