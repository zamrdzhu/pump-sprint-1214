# pump-sprint-1214

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/zamrdzhu/pump-sprint-1214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/zamrdzhu/pump-sprint-1214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for pump.fun bonding curves, built for
the make.fun `pumpfun-replay` competition above (`pumpfun-forward-6h`,
ranked by `net_pnl`). Paper money only: the harness replays recorded
Solana chain data, the bot answers each slot's batch with buy/sell
orders, and no real funds move.

## Strategy

Orders fill a few slots after they are decided, so a move inside one slot
is priced in before an order can land. The bot therefore trades only
buying pressure that persists over hundreds of slots:

- **Tier A (main stake, ~0.15 SOL scaled by signal strength):** coins
  250–7000 slots old with 10–42 SOL of real reserve — liquid, but well
  short of the ~85 SOL graduation zone — price within 6% of peak, and
  trailing-300-slot flow that is broadly based: buy volume at least 3.5x
  sell volume and at least 2.5 SOL, from 10+ distinct buyers, no buyer
  over 60% of buy volume, and no heavy net outflow in the last 60 slots.
- **Tier B (minimum 0.012 SOL stake):** the same shape with looser
  thresholds, switched on only while the distinct-coin round-trip count
  lags the pace needed for the 20-coin guardrail.
- **Exits are mechanical:** take-profit, stop-loss, trailing exit after a
  run, time stop, stall and inactivity exits, and a flow-reversal exit
  when recent selling overwhelms buying. At most five positions open, a
  per-coin cooldown after selling, at most two buys per coin.

Stakes respect the per-order cap (a share of the coin's real reserve).
No clock, randomness, or environment input: two runs on the same replay
produce byte-identical orders.

## Run / grade

The entrypoint is `main.ts` (Node 22+, TypeScript run as-is), speaking
the replay wire protocol on stdin/stdout. Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

Local dev-window grade and determinism check are recorded in the
submission notes; the dev window is one small sample, so the strategy
favours broad, persistent flow over fitting any single coin.
