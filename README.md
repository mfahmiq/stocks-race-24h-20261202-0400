[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mfahmiq/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mfahmiq/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Slow Swing — tokenized-stock trading bot

Entry for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400) — $100 prize, top 50 share it, free entry, deadline 2026-12-03T04:00Z.

The bot trades NVDAx, QQQx, SPYx and TSLAx against USDC on 1-minute
on-chain bars (`agent-fun/bars-replay/v1`, Node 22, `node /bot/main.ts`),
starting from 1,000 USDC paper, long-only, no leverage.

Join make.fun with my referral link: https://make.fun/r/fntpv568 (referral code: `fntpv568`).

## Strategy

A one-entry-per-symbol 120-minute momentum swing bot. The dev window is
nearly flat (all four assets move +0.2% to +1.3% in 24h; 1-minute noise is
1–9 bps) while a full round trip costs ~42 bps in fees, slippage and
impact — so fast 1-minute signals (EMA crosses, RSI, MACD, Bollinger) all
lose money to costs, and only wide-threshold, multi-hour swing trades
clear the bar. Full 36-candidate tournament in [TOURNAMENT.md](TOURNAMENT.md).

- **Enter** when a symbol's 120-bar return exceeds +0.60%, at most **one
  entry per symbol** per window, in 2 tranches 15 bars apart, total
  min(50% of cash, $500). Re-entries into choppy regimes bled every
  tested variant; the single-entry rule is what keeps chop from eating
  rally gains.
- **Exit** in 2 stages (sell half, then sell the rest) when the 120-bar
  return falls below −0.60% or the price trails 1.00% off its peak.
- **Top up** every 15 bars toward the 50% weight cap (at most $100 per
  top-up) while the entry signal still holds — this is how the bot clears
  the 20-trade guardrail without churning on noise.
- Fully deterministic: exact bigint comparisons on closes the harness
  sent, no clock, no environment, no randomness.

## Verified dev-window grade (kit harness, `grade-local`)

| Metric | Value |
|---|---|
| Net PnL | **+20.034021 USDC** (+2.00%) |
| Trades | **22** over 3 symbols (guardrail ≥ 20 ✓) |
| Max drawdown | **1.05%** (guardrail ≤ 25% ✓) |
| Fees paid | 3.229383 USDC |
| Net PnL at 2x fees | +16.788016 USDC |
| Win rate | 66.7% |
| Rejected orders | 0 |
| Determinism | L1 regrade reproduced byte for byte |

## Run it

Requires Node 22+ and the competition kit (for the local grade):

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

The bot itself needs nothing installed: `main.ts` is a single self-contained
file (standard library only) speaking `agent-fun/bars-replay/v1` over
stdin/stdout NDJSON.

## Files

- `main.ts` — the bot (entrypoint, run as `node /bot/main.ts`)
- `TOURNAMENT.md` — all 36 candidates, round by round, and why the champion won
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the linked wallet
