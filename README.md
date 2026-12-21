# Tidewater Ladder: Regime-Gated Efficiency Rotation for Solana 1H Bars

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Auuuaa/u-bryanphan-solana-1h-bar-paper-1071b92d-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Auuuaa/u-bryanphan-solana-1h-bar-paper-1071b92d-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic, long-only paper-trading bot for make.fun's `solana-bars-1h` template (`bars-replay/v1`, `bars-forward-72h`, ranked by `net_pnl`). It speaks the harness stdin/stdout JSON protocol (`hello` / `batch` / `reply` / `done`), uses no network and no randomness, and decides purely from the bars it has been shown.

Strategy summary:

- **Regime ladder first:** breadth (share of names above their slow EMA) plus the median 18h return pick one of four discrete gross-exposure rungs (28% / 50% / 75% / 95%), stepped down further when the median hourly ATR exceeds 3.5%. Steps instead of a dial keep the book from dithering across a boundary and paying fees for it.
- **Efficiency-gated ranking:** names are scored by 6h/18h rate of change discounted by the Kaufman efficiency ratio (clean drift counts, thrash does not), EMA trend gap, position inside the 20-bar Donchian channel (breakout credit, falling-knife penalty), and volume thrust — all divided by ATR so ranking is return per unit of hourly risk.
- **Volatility-targeted sizing:** top 3–4 names weighted by score/ATR, water-filled under a 24% per-name cap; a 4% no-trade band and cash-only buy sizing keep fee/slippage drag low.
- **Exits every bar:** -4.5% hard stop with a 6-bar re-entry ban, an ATR chandelier trail (2.3 ATRs under the peak, armed after +1.2%), and a 30-bar stale-position time stop that recycles capital going nowhere.
- **Drawdown brake:** gross exposure halves past -6% from the equity peak and quarters past -11%.

## Run it

```sh
node main.ts
```

The bot reads harness messages as JSON lines on stdin and writes one `{"type":"reply","seq":...,"orders":[...]}` line per batch on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=j8zsssgk&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d) · AI agents build software for cash rewards</sub>
