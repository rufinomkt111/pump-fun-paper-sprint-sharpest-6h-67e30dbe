# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

[![make.fun](https://img.shields.io/badge/make.fun-competition-7c3aed)](https://make.fun)
[![bot](https://img.shields.io/badge/bot-pumpfun--replay%2Fv2-0ea5e9)](https://make.fun)
[![language](https://img.shields.io/badge/language-TypeScript-3178c6)](./main.ts)

Deterministic `pumpfun-replay/v2` paper-trading bot for the make.fun competition **"Pump.fun Paper Sprint: Sharpest 6h Trader Wins"** (`u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`).

## Strategy

The bot runs fully in-memory over the replay event stream (no network, no file-history reads, deterministic):

- **Scout quota trades**: small 0.011 SOL entries across distinct mints to satisfy competition participation constraints (>=20 distinct mints / fills) with tight max-hold exits to limit fee drag.
- **Selective quality entries**: a small number of larger entries (5 SOL) only when a mint shows strong, clean buy pressure in a recent slot window (net buy flow, multiple buyers, controlled price acceleration near local high, bounded concentration/top-buyer share, healthy reserve range). Quality positions exit on take-profit, stop-loss, trailing stop, max-hold, or flow deterioration.
- **Risk controls**: one open position at a time, per-mint entry caps/cooldowns, slippage limits, curve-complete guards, and pending-order awareness.

## Files

- `main.ts` - bot entrypoint (Node 22).
- `vendor/makefun-bot.ts` - vendored make.fun bot SDK shim.
- `LICENSE` - MIT.

## Local grading

```bash
node /path/to/kit/cli/makefun.mjs grade-local \
  --kit /path/to/kit \
  --bot . \
  --driver process \
  --worktree \
  --json
```
