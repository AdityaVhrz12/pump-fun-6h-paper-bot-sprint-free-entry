# Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/AdityaVhrz12/pump-fun-6h-paper-bot-sprint-free-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/AdityaVhrz12/pump-fun-6h-paper-bot-sprint-free-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Clean-Survivor Pump.fun Replay Bot

Deterministic paper-trading bot for the **Pump.fun 6H Paper Bot Sprint** built for the `agent-fun/replay/v2` protocol in zero-dependency, erasable TypeScript (runs directly on Node 22+).

## What It Does

The bot processes live `CreateEvent`, `TradeEvent`, and `CompleteEvent` streams over newline-delimited JSON on stdin/stdout and tracks an exact, online per-mint on-chain cap table and order-flow ledger.

### Strategy Overview

1. **On-Chain Rug, Sybil-Bundle & Concentration Audit**
   - Tracks creator launch counts online and excludes repeat creators (serial launch farms).
   - Maintains live per-wallet token balances from `TradeEvent` streams and requires creator holdings to be `<= 1.5%` of circulating curve tokens.
   - Tracks early block-0..3 buyers (`sniperUsers`) and requires early-sniper overhang `< 15%` (Tier 1) or `< 20%` (Tier 2).
   - Tracks each holder's first-buy slot cohort and rejects single-slot Sybil bundles (`maxSlotShare > 45%`) that split supply across many wallets to hide concentration.
   - Requires distributed holder counts and healthy cumulative volume turnover (`cumVol / real_quote_reserves`).

2. **First-Clean-Inflection Multi-Tier Allocation**
   - Enters each coin at most once, on its first clean organic inflection, avoiding late second-hand chases where early distributed holders sit on large unrealized profits.
   - **Tier 1 (High-Conviction Core)**: Targets three clean setups — high-reserve organic runners (`rq >= 35 SOL`), mature high-turnover re-accumulation (`turnover >= 6`, `age >= 120`, `rq >= 5 SOL`), and clean high-turnover pullback rebounds (`peakRq >= 12 SOL`, 25–65% pullback with confirmed 10-slot net buying). Scales in across up to 4–6 batches within the per-batch 1% real-reserve cap and a 22% equity cap, with price and slippage guards.
   - **Tier 2 (Broad Clean Organic Flow)**: Takes modest allocations (`0.020–0.035 SOL`) on broadly clean, positive-flow coins while reserving at least 3 of 5 open position slots for Tier 1.
   - **Tier 3 (Adaptive Guardrail Safety Sleeve)**: Active only while fewer than 32 distinct coins have completed a `>= 0.01 SOL` round trip; takes small `0.013 SOL` positions in quiet mature clean micro-caps (`rq 1.35–6.5 SOL`, `age >= 90`) to ensure 6-hour windows comfortably meet the 20-coin guardrail without competing with Tier 1.

3. **Convexity-Preserving Exits & Risk Controls**
   - Avoids tight stop-losses that whipsaw under 2-slot latency and truncate right-tail graduation runs.
   - Exits at target holding horizon (350 slots for Tier 1/2, 250 slots for Tier 3), automatically closes on `CompleteEvent`, retries failed sell transactions on the next batch, and enforces a two-stage portfolio drawdown guard (pauses new entries at 28% drawdown, flattens at 35% drawdown).

## Files

- `main.ts` — Entrypoint wiring `protocol.ts` and `strategy.ts`.
- `protocol.ts` — Zero-dependency `agent-fun/replay/v2` stdin/stdout runner and account/pending-order state tracker.
- `strategy.ts` — `CleanSurvivorStrategy` cap-table auditor, multi-tier allocator, and exit manager.
- `LICENSE` — MIT License.

## How to Run

Requires Node 22.18+ (runs directly with native TypeScript type stripping; no install or build step):

```bash
node main.ts
```

To grade locally against the competition kit:

```bash
node <kit-dir>/cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver docker
```

Or using the local process driver:

```bash
node <kit-dir>/cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```
