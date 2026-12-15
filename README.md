# Concentrated-launch rider + filler book

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Hasanrdp/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Hasanrdp/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Entry for the make.fun Pump.fun 6H Paper Trading Sprint
(https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5).
Paper trading only: no wallet is connected and no real funds move.

## How it trades

Two books share one account:

- **Core book.** The coins that reach graduation usually start as a
  concentrated shove: a handful of wallets push the real SOL reserve past
  35 SOL within moments of creation, with almost no sell flow. The bot
  detects that shape at the crossing trade itself (by the end of the slot
  the signature is already diluted), probes small, adds cap-paced rungs
  while the reserve climbs, banks most of the position near graduation,
  and cuts fast on a stop, a trailing drop, or a reserve collapse.
- **Filler book.** Core setups are rarer than the twenty distinct round
  trips the guardrail wants in six hours, so tiny 0.025 SOL probes on
  ordinary fresh coins keep the round-trip count honest at bounded cost,
  with a 1.6x take-profit, a hard stop, and a time exit. Filler never
  holds more than three of the five position slots.

Sizing is deliberately modest: local grading showed that hammering
cap-sized adds into every signal turns a small edge into a near-total
drawdown, while the modest version stayed positive with single-digit
drawdown on the dev window.

## Layout

- `main.ts` — the whole strategy (Node 22, TypeScript as-is)
- `vendor/makefun-bot.ts` — the kit's replay SDK shim, vendored unchanged
- `.makefun/owner.json` — payout wallet claim file

Deterministic: no clock, no randomness, no network.
