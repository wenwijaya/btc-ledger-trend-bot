# Strategy

## Idea

Trade ETH, SOL and RAY against BTC on 15-minute candles with a slow
trend filter, and otherwise sit in BTC. The score is final BTC times
(1 − worst drawdown), so the bot is built to catch sustained moves while
giving back as little as possible: it enters only on a confirmed trend,
exits on a trailing stop or a trend reversal, and cuts everything when
the whole book sags.

## Signals

Each asset keeps two exponential moving averages of the log close: fast
(24 candles, 6 hours) and slow (96 candles, 24 hours). The trend is
`exp(emaFast − emaSlow) − 1`.

- **Buy** after 96 closes, when the trend is above +0.3%. One buy per
  asset, sized as a fixed slice of total holdings: ETH 34%, SOL 33%,
  RAY 33%. A buy fills at the next candle's open with the 0.3% fee.
- **Sell** the whole position when the trend falls below −0.6%, or the
  close drops 5% under the peak since entry (trailing stop).
- **Brake:** when total holdings fall 2% under their peak, every open
  position is sold at once. This caps the worst drawdown directly,
  which is half the score.
- **End of window:** no new buys in the last 12 steps (an order decided
  on the last step never fills); positions still held are liquidated by
  the ledger at the end.

## Bookkeeping

The harness sends no balance, so the bot mirrors its own ledger from the
lines it has seen: BTC balance, positions in 10^-12 units, and pending
fills. A pending buy or sell fills at the next step's open for that
asset; if the asset has no candle at the next step the order is dropped.
All sizing uses exact integer (BigInt) math in pBTC; the EMAs use
floating-point log prices only.

## Behaviour on the practice window

On the dev window (2026-12-01 to 2026-12-04) the bot buys each asset
once as the day-3 rally confirms and holds it to the end: 3 filled
trades, final BTC ≈ 1.066, worst drawdown ≈ 2.0%, score ≈ 1.045 BTC.
On a time-reversed copy of the same window it never trades and keeps
exactly 1.000 BTC, so a falling market costs it nothing.
