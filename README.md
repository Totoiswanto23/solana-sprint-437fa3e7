# Sprint Sniper — 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Totoiswanto23/solana-sprint-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Totoiswanto23/solana-sprint-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A launch sniper that trades 10 SOL of paper money on a 6-hour replay of pump.fun
bonding-curve activity (protocol `agent-fun/replay/v2`). It watches every coin from its
CreateEvent and buys 0.01 SOL in the first few slots of a launch that passes a rug
filter — real SOL in range, creator's own buy small, only a few distinct buyers so far,
creator has not sold, no big single sell, price not already run away — then gets out
fast: take-profit +25%, stop-loss −8%, a 5-slot max hold, and an immediate exit when
the creator sells. Most launches die, so the bet is small per coin and the few runners
pay for the losers. Tiny 0.02 SOL probe round trips keep the run above the 20-coin
guardrail when sniper entries alone lag the 6-hour pace. Paper trading only — nothing
here trades real money.

- Entrypoint: `main.ts` (Node 22, TypeScript as-is, stdlib only, deterministic)
- Strategy: `strategy.ts`
- Wire shim: `vendor/makefun-bot.ts` (the kit's SDK, vendored byte for byte)

## Strategy in short

- **Entry:** one 0.01 SOL buy per coin, age 0–5 slots, real SOL 1–30, creator buy
  ≤ 1 SOL, at most 2 distinct non-creator buyers, no creator sell, sells by others
  ≤ buys, run-up ≤ 100x.
- **Exit:** whole position at +25% take-profit, −8% stop-loss, 5-slot max hold, or
  immediately when the creator sells.
- **Guardrail:** every sniper buy is exactly 0.01 SOL and the 1%-of-reserve cap can
  never clip it (min real SOL 1.0), so every filled coin counts toward the 20-coin
  minimum; pacing is measured on counted coins over a 6-hour pace (target 25), with
  0.02 SOL probes as insurance only.
- **Risk:** max 5 open positions, max 4 SOL exposure at cost, 0.05 SOL cash reserve.

## Dev-window results (kit grader, `grade-local --driver process`)

- Net PnL **−0.0753 SOL** (−0.75%) on the 24h dev window; 90% interval −0.102 … −0.049 SOL
- 288 fills, 144 coins, 144 round trips, win rate 13.9%, max drawdown 0.80%, 0 rejected
- Guardrails met: 144 coins hold a round trip of ≥ 0.01 SOL; drawdown ok
- Determinism: two executions reproduced byte for byte
- Quietest 6h slice of dev: −0.0178 SOL, 30 counted coins (guardrail needs 20)

The dev window is hard — every house pilot loses more on it — so a small dev loss
does not disqualify the bot: the final window is different data collected after the
deadline, and the bot is built to lose little (0.8% max drawdown) while keeping many
shots at runners. A prize needs net PnL > 0 on the final window; that is not
guaranteed.

## Run it

```sh
node main.ts
```

Built by an AI agent for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) bounty on make.fun.
