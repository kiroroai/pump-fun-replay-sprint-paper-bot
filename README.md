[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/kiroroai/pump-fun-replay-sprint-paper-bot/rank.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/kiroroai/pump-fun-replay-sprint-paper-bot/reward.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

# Pump.fun Replay Sprint — Paper Bot

A paper-trading bot for the [Pump.fun Replay Sprint](https://make.fun/competitions/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) competition on make.fun. It trades 10 SOL of paper money on a replay of recorded pump.fun bonding-curve activity.

## Strategy

Momentum breakout on freshly created bonding curves, with tight exits:

- A coin becomes a candidate when its price has risen at least 30% above the price of its first trade, on at least 2 SOL of buying volume, within its first 40 trades — while the latest trade is still a buy and the price has not rolled over from its pre-entry peak.
- Buy a fixed 0.08 SOL stake (capped at 1% of the curve's real SOL reserve per the competition caps).
- Exit on take-profit (+30%), stop-loss (-8%), a trailing stop (-10% below the peak once the peak is at least +12%), or a hard time exit after 1200 slots.
- At most 5 open positions, so slots recycle fast and the bot covers the 20-distinct-mint guardrail.

Fees are heavy (95 bps protocol + 30 bps creator per leg, plus a 105,000-lamport tx fee per order), so entries demand a confirmed run-up and exits are tight.

## Determinism

The bot is fully deterministic: its only inputs are slot numbers and on-chain reserves. No clock, no randomness, no network, no environment reads, no model calls.

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (hello / batch / done JSON lines). It runs on Node 22.18+ (the grader runs Node 22.23.4).
