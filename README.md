# Young-Coin Broad-Flow Scalper

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/pumagin/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/pumagin/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A self-contained paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`): NDJSON batches in on stdin, one reply of orders per
batch on stdout. No dependencies and no vendor SDK — `main.ts` is the whole bot.

## Strategy

- Only scalp coins whose creation was seen in the window and that are still
  young (roughly 12–600 seconds old, stricter early in the window).
- Require broad demand before entering: many distinct buyers, low lifetime
  and recent sell pressure, no single wallet dominating the bid, the creator
  has not sold, and the bonding curve has moved up without already being
  extended or having pumped too far in the last seconds.
- One attempt per mint, at most five open positions, buy size capped at 0.8%
  of the coin's real SOL reserve.
- Exit on a net take-profit (with a trailing exit for runners), a hard stop,
  a time stop, creator selling, a clear sell-flow reversal, curve completion,
  or the coin going stale.
- If a quiet window has produced too few round trips for the distinct-mint
  guardrail, entry thresholds relax gradually rather than sitting in cash.

Run it with Node 22.18 or later: `node main.ts` (it speaks the replay
protocol on stdin/stdout).

---
Built for [make.fun](https://make.fun/?ref=z9221bm1)
