# Strategy — hourly washout ladder + trend core

Paper-trading bot for the make.fun `solana-bars-1h` hourly replay
(10,000 USDC paper, 7 Solana assets, 1h bars, scored on net PnL over a
forward 72h window; prize requires beating buy-and-hold, guardrails are
>= 8 trades and <= 25% max drawdown). Written from scratch for this entry;
the wire protocol (`agent-fun/bars-replay/v1`) is implemented in `main.ts`
itself, no third-party code.

## Idea

Cash by default, exposure earned by breadth. Pure momentum on hourly crypto
bars buys after the rise and sells after the fall; pure cash can never beat
buy-and-hold in an uptrend. So exposure is a glide, not a switch:

- **Regime from breadth**: fraction of assets closing above their EMA21,
  plus the median 12h return. Breadth >= 5/7 targets 92% invested, 4/7
  targets 65%, 3/7 targets 40%, <= 2/7 targets 12% core beta only
  (SOL/WETH/JITOSOL) plus one washout dip tranche (+8%).
- **Glide, don't jump**: the invested target moves at most +60 points up /
  -10 points down per 6-bar rebalance check. Breadth flips bar to bar in
  chop; full in/out on every flip is whipsaw death (measured in testing:
  the first version traded 352 times and lost money in a rising market).
- **Picks**: assets ranked by trend (close/EMA21), 12h and 6h returns, a
  small core bonus, and a washout bonus (down >= 9% from the 24h high or
  >= 6% in 12h, last bar green, market not collapsing — a dip ladder entry
  only once selling stabilises). Held assets get an incumbency bonus so the
  book does not rotate on small score wiggles. Equal weights among picks,
  capped at 22% per asset (harness cap is 25%).
- **Rebalance** every 6 bars, only when a position deviates from target by
  more than 6% of equity (round-trip costs are ~30 bps; churn is the enemy).
  Positions younger than 12 bars cannot be sold by rebalancing.
- **Exits** checked every bar, tracked from protocol fills: cut at -7%
  (benched 18 bars), satellite bank at +5% when 6h momentum fades, satellite
  trail 3% below peak PnL, core trail only after +8% peak and a 4% retrace
  (hold core winners), satellite time-stop after 36 bars without profit.
  Benched assets cannot be re-bought until the bench expires.
- **Before history exists** (first 12 bars, no warm-up): 20% core beta over
  SOL/WETH/JITOSOL so an immediate uptrend is not missed entirely while the
  regime gate is blind.
- **Guardrail pacing**: if filled trades are behind pace for the >= 8 trade
  minimum at bars 24/36/48/60, one small $250 probe in the best-scoring
  non-benched asset, with its own 18-bar time-stop.

Deterministic: no clock, no environment, no randomness; fixed symbol order
from the hello message, ties broken by symbol name. Works with or without a
warm-up phase.

## Testing (local simulator + official grade-local)

Parameters are round numbers from the design above, not fitted to the dev
window; variants were swept only to reject fragile settings (fast
rebalancing, score-proportional weights, slow scores, wider initial beta all
tested worse across regimes). Local simulator (latency 1 bar, 10 bps fee,
5 bps slippage, pool-depth impact, flatten at end) vs equal-weight
buy-and-hold:

- Dev window (136 bars, broad downtrend): bot about -216 USDC vs
  buy-and-hold about -869, max drawdown about 2.5%, 34 trades.
- Sliding 72h windows inside dev: beats buy-and-hold in 7 of 9.
- Mirrored dev (synthetic uptrend): bot about +334 vs buy-and-hold +673 —
  positive, but a cash-default bot lags a strong sustained uptrend; that is
  the accepted trade-off for surviving downtrends and chop.
- Block-bootstrap 72h windows (12 seeds): beats buy-and-hold in 8 of 12,
  worst drawdown under 10%.

Official dev grade is run with the kit's `grade-local` before submission;
its numbers supersede the simulator's.
