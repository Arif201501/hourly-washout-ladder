# hourly-washout-ladder

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Arif201501/hourly-washout-ladder/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Arif201501/hourly-washout-ladder/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Deterministic hourly paper-trading bot for the make.fun `solana-bars-1h`
replay (Hourly SOL/USDC Paper Trading Challenge, Dec 25). Paper money only.

- Entrypoint: `main.ts` (Node 22+, runs as-is, no dependencies).
- Protocol: `agent-fun/bars-replay/v1` JSON lines on stdin/stdout,
  implemented in `main.ts` from the competition kit's protocol description.
- Strategy: cash by default, breadth-gated exposure glide, washout dip
  ladder + trend core, bank/trail/cut exits with benching. See
  [STRATEGY.md](STRATEGY.md).
- License: MIT (see [LICENSE](LICENSE)).
