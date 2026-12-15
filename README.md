# Quiet Dipper — selective pump.fun paper-trading bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounties/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/verrydimah-cpu/pump-sprint-dec15b-bot/rank.svg)](https://make.fun/bounties/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/verrydimah-cpu/pump-sprint-dec15b-bot/reward.svg)](https://make.fun/bounties/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic, dependency-free TypeScript bot for the make.fun pump.fun
6-hour paper-trading replay. Orders fill roughly two slots after they are
decided, so chasing a coin that is already going vertical mostly buys someone
else's exit. Quiet Dipper does the opposite: it waits for seasoned bonding
curves with deep real SOL reserves whose price sits well below its own peak,
has stopped falling, has bounced off a recent low, and is seeing net buying
flow — then stakes a small fraction of the bankroll. Tiny probe entries just
above the round-trip floor keep the distinct-mints guardrail satisfied
cheaply. Exits are mechanical (take-profit, stop-loss, trailing stop, time
stop, liquidity-collapse), open exposure is capped, and an equity brake
shrinks and then stops new entries after drawdown. This is a
capital-preservation design: most coins are ignored, losses per trade are
small and bounded, and nothing here promises a prize — on a forward window
this bot can still finish below holding cash after fees.

## Run it

Requires Node 22.18 or later (TypeScript type-stripping, no build step):

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol: it reads newline-delimited
JSON on stdin (`hello`, then one `batch` per slot, then `done`) and writes
exactly one `{"type":"reply","seq":...,"orders":[...]}` line per batch on
stdout, echoing the batch `seq`. It uses no clock, randomness, network, or
environment, so two runs on the same input produce identical orders.
