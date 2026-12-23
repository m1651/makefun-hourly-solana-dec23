# Hourly Solana Trading Bot (Dec 23)

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/m1651/makefun-hourly-solana-dec23/rank.svg)](https://make.fun/leaderboard)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/m1651/makefun-hourly-solana-dec23/reward.svg)](https://make.fun/leaderboard)

A make.fun entry for the hourly Solana trading bot bounty. `main.ts` is a
self-contained deterministic TypeScript bot speaking the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout: volatility-
normalised momentum across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, breadth-scaled exposure, stops, a crash guard and drawdown brakes.
No randomness, no network, no secrets.

Run it with Node 22 or later:

```bash
node main.ts
```
