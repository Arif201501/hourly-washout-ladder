# hourly-washout-ladder

Deterministic hourly paper-trading bot for the make.fun `solana-bars-1h`
replay (Hourly SOL/USDC Paper Trading Challenge, Dec 25). Paper money only.

- Entrypoint: `main.ts` (Node 22+, runs as-is, no dependencies).
- Protocol: `agent-fun/bars-replay/v1` JSON lines on stdin/stdout,
  implemented in `main.ts` from the competition kit's protocol description.
- Strategy: cash by default, breadth-gated exposure glide, washout dip
  ladder + trend core, bank/trail/cut exits with benching. See
  [STRATEGY.md](STRATEGY.md).
- License: MIT (see [LICENSE](LICENSE)).
