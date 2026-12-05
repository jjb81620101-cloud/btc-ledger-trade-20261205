// BTC Ledger entry: conservative trend following with strict drawdown control.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in on stdin, exactly one JSON decision
// line out on stdout, in lockstep. Prices are integer strings in pBTC per whole unit.
//
// Strategy, in one paragraph: score = final BTC x (1 - worst drawdown), so a deep equity dip is
// taxed twice (it lowers final BTC and multiplies what is left). This bot therefore trades small
// and rarely: minimum 20% sizing, at most one position per asset, entries only on a confirmed
// uptrend (fast EMA above slow EMA, positive 16-bar momentum that is strong relative to recent
// volatility, and an up candle), and fast exits (1.5% stop, 2% trailing stop from the position's
// peak, or a trend break). A global brake liquidates everything and pauses entries if the
// estimated equity drawdown exceeds 2.5%. If no trade has filled by step 100, one small forced
// entry on the first asset with positive 8-bar momentum guarantees the required filled trade.
//
// Determinism: pure arithmetic on the input lines, no clock, no randomness, no iteration-order
// dependence. Two runs over the same lines produce byte-identical answers.

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;
const SELL_PCT = 100;
const HOLD = { action: 'hold' } as const;

const EMA_FAST = 8;
const EMA_SLOW = 32;
const MOM_BARS = 16;
const WARMUP_BARS = 40;
const STOP_LOSS = 0.015;
const TRAIL_STOP = 0.02;
const COOLDOWN_BARS = 12;
const GLOBAL_DD_BRAKE = 0.025;
const HALT_STEPS = 96;
const FORCE_STEP = 100;
const FORCE_EXIT_BARS = 8;

interface AssetState {
  bars: number;
  closes: number[];
  emaFast: number;
  emaSlow: number;
  held: boolean;
  entryPrice: number;
  peakPrice: number;
  barsHeld: number;
  forced: boolean;
  weight: number;
  cooldownUntil: number;
  pending: { side: 'buy' | 'sell'; t: number; forced: boolean } | null;
}

const assets = new Map<string, AssetState>();
let lastStepT = -1;
let stepIndex = -1;
let filledTrades = 0;
let equityEst = 1;
let peakEquityEst = 1;
let haltUntilStep = -1;

function newAsset(): AssetState {
  return {
    bars: 0,
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    held: false,
    entryPrice: 0,
    peakPrice: 0,
    barsHeld: 0,
    forced: false,
    weight: 0,
    cooldownUntil: 0,
    pending: null,
  };
}

/** Per-bar log-return volatility over the last MOM_BARS closes (population stdev). */
function volatility(closes: number[]): number {
  const n = closes.length;
  if (n < MOM_BARS + 1) return 0;
  const rets: number[] = [];
  for (let i = n - MOM_BARS; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;

  const tt = t as number;
  if (tt !== lastStepT) {
    lastStepT = tt;
    stepIndex++;
  }

  let s = assets.get(asset);
  if (s === undefined) assets.set(asset, (s = newAsset()));

  const o = Number(BigInt(open)) / 1e12;
  const k = Number(BigInt(close)) / 1e12;
  if (!(o > 0) || !(k > 0)) return HOLD;

  // Settle the order decided on this asset's previous line: it filled at this candle's open only
  // when this is the very next step; a later line means the order was rejected and nothing changed.
  let justFilled = false;
  if (s.pending !== null && tt === s.pending.t + STEP_MS) {
    if (s.pending.side === 'buy') {
      s.held = true;
      s.entryPrice = o;
      s.peakPrice = k;
      s.barsHeld = 0;
      s.forced = s.pending.forced;
      s.weight = BUY_PCT / 100;
      justFilled = true;
    } else {
      s.held = false;
      s.weight = 0;
      s.forced = false;
    }
    filledTrades++;
  }
  s.pending = null;

  // Estimated equity tracking for the global drawdown brake (approximation: fees ignored,
  // each asset's weight updated on its own line in input order).
  if (s.held) {
    const prevClose = s.closes.length > 0 ? s.closes[s.closes.length - 1] : o;
    const base = justFilled ? o : prevClose;
    if (base > 0) {
      const r = k / base - 1;
      equityEst *= 1 + s.weight * r;
      s.weight = (s.weight * (1 + r)) / (1 + s.weight * r);
    }
    if (equityEst > peakEquityEst) peakEquityEst = equityEst;
    s.barsHeld++;
    if (k > s.peakPrice) s.peakPrice = k;
  }

  // Indicators.
  s.bars++;
  s.closes.push(k);
  if (s.closes.length > 64) s.closes.shift();
  const kf = 2 / (EMA_FAST + 1);
  const ks = 2 / (EMA_SLOW + 1);
  s.emaFast = s.bars === 1 ? k : s.emaFast + kf * (k - s.emaFast);
  s.emaSlow = s.bars === 1 ? k : s.emaSlow + ks * (k - s.emaSlow);

  const n = s.closes.length;
  const ret16 = n > MOM_BARS ? k / s.closes[n - 1 - MOM_BARS] - 1 : 0;
  const ret8 = n > 8 ? k / s.closes[n - 1 - 8] - 1 : 0;
  const vol = volatility(s.closes);

  // Global brake: estimated equity drawdown too deep -> liquidate this position and pause entries.
  const dd = peakEquityEst > 0 ? (peakEquityEst - equityEst) / peakEquityEst : 0;
  if (dd > GLOBAL_DD_BRAKE && stepIndex > haltUntilStep) haltUntilStep = stepIndex + HALT_STEPS;

  if (s.held) {
    const stopHit = k < s.entryPrice * (1 - STOP_LOSS);
    const trailHit = k < s.peakPrice * (1 - TRAIL_STOP);
    const trendBreak = s.emaFast < s.emaSlow;
    const brakeHit = stepIndex <= haltUntilStep;
    const forcedDone = s.forced && s.barsHeld >= FORCE_EXIT_BARS;
    if (stopHit || trailHit || trendBreak || brakeHit || forcedDone) {
      s.pending = { side: 'sell', t: tt, forced: false };
      s.cooldownUntil = s.bars + COOLDOWN_BARS;
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  if (stepIndex <= haltUntilStep) return HOLD;
  if (s.bars < s.cooldownUntil) return HOLD;

  // Guaranteed filled trade: if nothing has filled by FORCE_STEP, take one small entry on the
  // first asset showing positive short momentum.
  if (filledTrades === 0 && stepIndex >= FORCE_STEP && s.bars >= 20 && ret8 > 0) {
    s.pending = { side: 'buy', t: tt, forced: true };
    return { action: 'buy', pct: BUY_PCT };
  }

  // Normal entry: confirmed uptrend only.
  if (s.bars < WARMUP_BARS) return HOLD;
  const trendUp = s.emaFast > s.emaSlow * 1.001;
  const momentumStrong = ret16 > Math.max(0.003, 2 * vol);
  const upCandle = k > o;
  if (trendUp && momentumStrong && upCandle) {
    s.pending = { side: 'buy', t: tt, forced: false };
    return { action: 'buy', pct: BUY_PCT };
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
