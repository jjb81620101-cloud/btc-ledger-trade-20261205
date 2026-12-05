# Strategy

Score = final BTC × (1 − worst drawdown). A deep equity dip is taxed twice: it lowers the
final BTC and then multiplies what is left. This entry is built around that fact: preserve
capital first, capture trend second.

## Rules

- **Sizing:** minimum 20% of total holdings per buy; at most one position per asset
  (ETH, SOL, RAY), so gross exposure stays near 60% of equity at most.
- **Entry (all must hold):** at least 40 bars seen; fast EMA (8) above slow EMA (32) by
  0.1%; 16-bar momentum above max(0.3%, 2× recent per-bar volatility); the candle itself
  closed up. No entry during a 12-bar cooldown after an exit, or while the global brake is on.
- **Exit (any):** price 1.5% below entry (stop), 2% below the position's peak (trailing
  stop), fast EMA below slow EMA (trend break), or the global brake.
- **Global brake:** an estimated equity curve is tracked from position weights; if its
  drawdown exceeds 2.5%, all positions are sold and entries pause for 96 steps (one day).
- **Guaranteed trade:** an entry with no filled trade ranks below every trader, so if
  nothing has filled by step 100 the bot takes one 20% entry on the first asset with
  positive 8-bar momentum and exits it within 8 bars.

## Determinism

Pure arithmetic on the input lines: no clock, no randomness, no dependence on map
iteration order. Two runs over the same candles produce byte-identical action logs
(verified by the kit's local grader, L1 regrade).

## Practice window (2026-12-01..04, 288 steps)

Local grade: score 0.9862 BTC, final BTC 1.0115, worst drawdown 2.50%, 26 filled trades.
Doing nothing scores 1.0000 arithmetically but ranks below every entry that traded and
takes no prize; the kit's momentum baseline scores 0.6209 (final 0.7880, drawdown 21.2%,
440 trades). This entry keeps capital intact while still trading.
