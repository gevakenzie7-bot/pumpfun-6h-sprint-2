# Pump.fun Paper Sprint — Sprint 2

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/gevakenzie7-bot/pumpfun-6h-sprint-2/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/gevakenzie7-bot/pumpfun-6h-sprint-2/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the [make.fun bounty "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid"](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) — $2 total prize, top 10 paid.

`main.ts` is an autonomous paper-trading bot for the `agent-fun/replay/v2`
protocol (Node 22, no dependencies). It reads each batch of pump.fun
bonding-curve events from stdin, answers with one JSON reply of orders per
batch, and never touches the clock, the environment, or randomness, so its
two grading runs agree byte for byte.

## Strategy: "Ronda Cepat" (fast rounds)

A new pump.fun coin either runs in its first minutes or dies there. The bot
only rides the first minutes: it buys a coin that is already rising with
real buy pressure behind it, then gets out fast. It never holds a coin
hoping it comes back.

**Entry** — a coin is bought only when all of these hold in the same batch:

- First seen at most 300 slots ago (a young coin, ~2 minutes).
- Price up 15–20% from its first price (already moving, not yet run away).
- Buy SOL volume at least 3x sell SOL volume over the last 100 slots.
- At most 2 entries into this coin ever, and at least 300 slots since our
  last sell of it (no chasing the same coin).
- Fewer than 5 open positions, and at least 0.5 SOL cash kept in reserve.

Size is 0.10 SOL per entry, capped at 80% of the per-reply size cap, with a
0.02 SOL floor so every round trip clears the 0.01 SOL minimum bar by 2x.

**Exits** (checked every batch, exits before entries):

- Take profit: +8% from the entry fill price.
- Trailing stop: once the position is +4% up, sell if it falls 2% from
  its peak.
- Hard stop: −5% from entry.
- Time stop: 300 slots after the buy filled if nothing else fired.

Entry prices come from the buy fills (SOL paid / tokens received), not from
marks, so slippage and fees are already inside the number.

**Risk controls**

- Drawdown guard: equity (cash + positions at mark) is tracked against its
  peak; past a 40% drawdown the bot stops opening new positions and only
  exits, keeping the 50% maximum-drawdown guardrail in reach.
- Max 5 open positions and max 16 orders per batch are read from the hello
  message, never hardcoded past the defaults.
- Slippage 500 bps per order; a batch that throws never kills the run — the
  shim replies with no orders.

## Local results

Graded locally with the kit's own grader (`grade-local --driver process`)
on the published dev window (128,058 events, 1,222 coins):

| Variant | Net PnL | Fills | Coins | Win rate | Max drawdown |
| --- | --- | --- | --- | --- | --- |
| G (prev. edition: entry +15–20%, vol 3x, TP +10%, trail −3% after +5%, hard stop −5%, time stop 400) | −0.0123 SOL | 99 | 47 | 21.3% | 0.50% |
| V2 (wide band +12–30%, TP +15%) | −0.3170 SOL | 395 | 176 | 18.2% | 3.48% |
| V3 (vol 2x, TP +12%, time stop 600) | −0.0202 SOL | 118 | 55 | 23.6% | 0.55% |
| **V4 shipped (TP +8%, trail −2% after +4%, time stop 300)** | **−0.0091 SOL** | **99** | **47** | **19.1%** | **0.48%** |

All variants meet the guardrails (≥20 coins with a ≥0.01 SOL round trip,
drawdown ≤50%). V4 wins on net PnL with the lowest drawdown of the
near-breakeven variants; the wide entry band (V2) was far worse, so the
tight 15–20% entry band does the real filtering. The dev window is one
small sample and the final window is different data, so these numbers are a
sanity check, not a forecast: a 10-copy stress run of V4 came back median
−0.04 SOL (p10 −0.10, p90 −0.02), 10 of 10 copies losing money, so the dev
score leans on this window's own coins.

## Files

- `main.ts` — the bot (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored unchanged.
