# Cash-When-Cold Washout Ladder

[![CI](https://github.com/aam110/makefun-solana-hourly-20261220/actions/workflows/ci.yml/badge.svg)](https://github.com/aam110/makefun-solana-hourly-20261220/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node 22](https://img.shields.io/badge/Node-22-green.svg)](https://nodejs.org/)

An hourly Solana trading bot for the make.fun **Hourly Solana Trading Bot
Sprint** (`agent-fun/bars-replay/v1`). It trades $10,000 of paper money
across seven Solana assets on hourly bars. Nothing is traded for real.

## Strategy

Cash is the default position. Two sleeves, both fully causal — only closes
already seen are ever used:

- **Washout ladder (main sleeve).** When an asset trades at least 4% below
  its trailing 30-hour high and the equal-weight market is not in freefall
  (last-3-hour return above −1%), buy an 11%-of-equity tranche. A second
  tranche is added only if price falls a further 2.5%. Exits are explicit:
  +3.5% take profit, −5.5% hard stop, a 1.5% trailing stop once the peak
  gain exceeds 2%, a 28-hour time stop, and an exit once the drawdown from
  the trailing high has healed to within 0.8%. A 4-hour cooldown follows
  every exit.
- **Breadth trend sleeve.** When at least 5 of 7 assets sit above their
  EMA12 and the market is up more than 1.5% over 12 hours, hold the two
  24-hour leaders at 9% of equity each, with a wider 2.5% trailing stop,
  +8% take profit, −4% stop, 36-hour time stop, and an exit if breadth
  collapses to 2 or fewer.

Total exposure is capped at 85% of equity and no single asset exceeds 22%.
Buys refuse to fill more than 250 bps from the last close; sells allow
1000 bps so exits almost always go through. Parameters were chosen on a
broad plateau: perturbing any one of them by roughly ±20% kept the
development-window result positive in every case tested.

## Layout

- `main.ts` — the strategy (Node 22, standard library only, no network,
  no clock, no randomness: two runs produce byte-identical action logs).
- `vendor/makefun-bars.ts` — the competition kit's bars-replay shim,
  vendored unchanged.
- `LICENSE` — MIT (SPDX).

## Development-window result

Graded locally with the competition kit (`grade-local`, process driver):
net PnL **+$351.19** on $10,000 (+3.51%), max drawdown 2.11%, 37 trades
across all 7 assets, +$303.98 at double fees, against a buy-and-hold
baseline of −$869.34 on the same window. The final window is future
on-chain prices, so these numbers describe the development window only.
