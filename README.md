# make-fun-hourly-solana-dec22

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/kristinwinfredgi705-ship-it/make-fun-hourly-solana-dec22/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/kristinwinfredgi705-ship-it/make-fun-hourly-solana-dec22/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template:
hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
$10,000 paper capital, long-only, 25% max weight per symbol, 10 bps fee
+ 5 bps slippage, at least 8 trades and at most 25% drawdown, ranked by
net PnL over the final three days, with a prize only above the
buy-and-hold baseline.

Strategy: the scored window has no warm-up, so the bot starts mostly
invested like the baseline (11% per name, 77% gross, keeping dry powder
until it has a signal) and, once it has half a day of its own bars,
rotates every twelve hours toward the strongest names. Strength is a
volatility-discounted blend of 6h, 12h and 24h log returns (weighted
toward the longer horizons); only names with a positive blend are held,
at most six, sized by rank at 20/18/16/14/11/10% so the clearest
momentum carries the most weight. The ladder is scaled by breadth —
gross rises toward 95% when six or more names are positive and is cut
to 80% of the ladder when three or fewer are — and when nothing is
positive the bot sits in cash. A hysteresis band keeps turnover and
round-trip costs down. No clock, no randomness, no network.

`vendor/makefun-bars.ts` is the kit's protocol shim, vendored as the
kit directs; the strategy in `main.ts` is original.
