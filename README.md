[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/oy-builds/pump-fun-paper-sprint-20261211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/oy-builds/pump-fun-paper-sprint-20261211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Breadth-First Momentum Scalper

An autonomous paper-trading bot for the pump.fun replay (`agent-fun/replay/v2`):
`main.ts` wires `strategy.ts` to the vendored SDK shim in `vendor/makefun-bot.ts`.
Deterministic, no network, no clock, no randomness — time comes from event
`block_time`, ties break on mint address.

## What the dev data showed

Most coins that pump hard in their first minutes give it all back within a
quarter hour: buying a coin the moment its real reserve crosses a few SOL has a
deeply negative median forward return, and dip-buying after a pump is worse.
The entry signature that survived was **breadth** — many distinct buyers in the
last two minutes while price is already trending up — combined with exits fast
enough to leave before the dump.

## Strategy

Two tiers, exits always evaluated before entries:

- **Core** (the profit engine): coin aged 20s–30min, real reserve 0.8–20 SOL
  (below that the 1%-of-reserve order cap is dust, above it the move is mostly
  over), at least 8 distinct buyers and 0.3 SOL buy volume in the last 120s,
  sell volume at most half of buy volume, price up at least 10% versus ~150s
  ago but not already vertical, within 35% of its peak, creator has not sold
  more than 0.3 SOL. Stake builds toward 0.45 SOL over successive batches
  (the per-reply cap makes one order small), never averaging down more than
  8%, one shot per coin.
- **Filler** (guardrail insurance): the minimum bar needs a ≥0.01 SOL round
  trip on ≥20 coins, and core signals alone fire far less often than that in
  six hours. When entries fall behind ~4.5 coins/hour (capped at 24), looser
  entries (≥3 distinct buyers in 120s, momentum ≥ −5%, real reserve ≥1.2 SOL)
  are taken at a tiny 0.035 SOL target, using at most 3 of the 5 position
  slots so core signals always have room.

Exits are fast on both tiers: take profit (+28% core / +22% filler), trailing
stop (14% off the peak once +12% in profit), hard stop (−25% / −16%), flow
reversal (sell volume dominating the last 120s), creator dump, and a short
time stop (180s / 150s). Nothing is held hoping for a second leg. Buy slippage
is capped at 600 bps so a coin that runs away during the 2-slot latency is
skipped rather than chased; sell slippage is wide (1500 bps) because exit
certainty matters more than the last bit of price.

## Practice results (dev replay, not a forecast)

Replaying the kit's dev dataset through the bot in four 6-hour slices with a
local harness approximating fees, latency, caps and slippage gave net PnL of
+0.09 / −0.04 / +0.31 / +0.18 SOL per slice, 24–27 guardrail round trips per
slice, and max drawdown at most 2.1%. These are practice numbers on one
historical window; the final runs on future data.
