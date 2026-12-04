// BTC Ledger trend bot.
//
// Strategy: slow EMA trend following on BTC-quoted 15-minute candles, one
// asset at a time (ETH, SOL, RAY). A candle is a line of JSON on stdin and
// the bot answers each line with one decision line on stdout: hold, or a
// buy/sell of a whole percent of total holdings. Buys fill at the next
// candle's open with a 0.3% fee, so the bot mirrors its own ledger (BTC
// balance, positions, pending fills) from the lines it has seen, and sizes
// every order off that mirror. No network, no randomness, no clock: the same
// candles always give the same decisions.
//
// Entry: only after 96 closes, when the fast EMA (24 candles) sits more
// than 0.3% above the slow EMA (96 candles) on log closes. Each asset gets
// a fixed slice of total holdings (ETH 34%, SOL 33%, RAY 33%), capped down
// to what the BTC balance covers, since the harness sizes a buy off total
// holdings and rejects one whose spend tops the cash on hand.
//
// Exit: when the fast/slow gap turns below -1.2%, or the close falls 5%
// under the peak since entry (trailing stop), or the whole book drops 2%
// under its peak (portfolio brake). A sell always closes the whole
// position. No new buys in the last 12 steps: an order decided on the last
// step never fills, and the book is liquidated at the end anyway.
//
// The score is final BTC times (1 - worst drawdown), so the brake and the
// trailing stop exist to keep drawdowns shallow while the trend filter
// keeps the bot in cash through flat or falling stretches.

import readline from "node:readline";

const FAST_SPAN = 24;
const SLOW_SPAN = 96;
const WARMUP = 96;
const TOTAL_STEPS = 288;
const NO_BUY_LAST = 12;
const ENTRY_TREND = 0.003;
const EXIT_TREND = -0.012;
const TRAIL_STOP = 0.05;
const BRAKE_DROP_NUM = 98n;
const BRAKE_DROP_DEN = 100n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const SCALE = 1000000000000n;

const ALLOC: Record<string, number> = { ETH: 34, SOL: 33, RAY: 33 };

type Pending =
  | { kind: "buy"; spend: bigint; step: number }
  | { kind: "sell"; qty: bigint; step: number };

type AssetState = {
  count: number;
  emaFast: number;
  emaSlow: number;
  position: bigint;
  latestClose: bigint;
  inPosition: boolean;
  peakClose: number;
  pending: Pending | null;
};

const states = new Map<string, AssetState>();
let btcBalance = 1000000000000n;
let peakE = 1000000000000n;
let stepIndex = -1;
let lastT = -1;

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = {
      count: 0,
      emaFast: 0,
      emaSlow: 0,
      position: 0n,
      latestClose: 0n,
      inPosition: false,
      peakClose: 0,
      pending: null,
    };
    states.set(asset, s);
  }
  return s;
}

function totalHoldings(): bigint {
  let e = btcBalance;
  for (const s of states.values()) {
    if (s.position > 0n && s.latestClose > 0n) {
      e += (s.position * s.latestClose) / SCALE;
    }
  }
  return e;
}

function pendingBuySpend(): bigint {
  let spend = 0n;
  for (const s of states.values()) {
    if (s.pending !== null && s.pending.kind === "buy") {
      spend += s.pending.spend;
    }
  }
  return spend;
}

function decide(line: string): string {
  let msg: {
    asset: string;
    t: number;
    open: string;
    close: string;
  };
  try {
    msg = JSON.parse(line) as {
      asset: string;
      t: number;
      open: string;
      close: string;
    };
  } catch {
    return '{"action":"hold"}';
  }
  if (typeof msg.asset !== "string" || typeof msg.t !== "number") {
    return '{"action":"hold"}';
  }
  let open: bigint;
  let close: bigint;
  try {
    open = BigInt(msg.open);
    close = BigInt(msg.close);
  } catch {
    return '{"action":"hold"}';
  }
  if (open <= 0n || close <= 0n) {
    return '{"action":"hold"}';
  }

  if (msg.t !== lastT) {
    stepIndex += 1;
    lastT = msg.t;
  }

  const s = stateFor(msg.asset);
  const closeNum = Number(close);

  // A pending order fills at this candle's open, but only when this is the
  // very next step after the decision; an asset with no candle at the next
  // step leaves its order unfilled, so a stale pending order is dropped.
  if (s.pending !== null) {
    const p = s.pending;
    s.pending = null;
    if (stepIndex === p.step + 1) {
      if (p.kind === "buy") {
        const qty = ((p.spend * FEE_NUM) / FEE_DEN) * SCALE / open;
        if (qty > 0n) {
          s.position += qty;
          btcBalance -= p.spend;
          s.inPosition = true;
          s.peakClose = closeNum;
        }
      } else {
        const qty = p.qty < s.position ? p.qty : s.position;
        if (qty > 0n) {
          const proceeds = (((qty * open) / SCALE) * FEE_NUM) / FEE_DEN;
          s.position -= qty;
          btcBalance += proceeds;
          s.inPosition = false;
        }
      }
    } else if (p.kind === "sell") {
      // Sell never filled; the position is still held.
      s.inPosition = s.position > 0n;
    }
  }

  s.latestClose = close;
  const logClose = Math.log(closeNum);
  if (s.count === 0) {
    s.emaFast = logClose;
    s.emaSlow = logClose;
  } else {
    const kf = 2 / (FAST_SPAN + 1);
    const ks = 2 / (SLOW_SPAN + 1);
    s.emaFast = logClose * kf + s.emaFast * (1 - kf);
    s.emaSlow = logClose * ks + s.emaSlow * (1 - ks);
  }
  s.count += 1;

  const e = totalHoldings();
  if (e > peakE) {
    peakE = e;
  }

  if (s.count < WARMUP || stepIndex >= TOTAL_STEPS - 1) {
    return '{"action":"hold"}';
  }

  const trend = Math.exp(s.emaFast - s.emaSlow) - 1;

  if (s.inPosition) {
    if (closeNum > s.peakClose) {
      s.peakClose = closeNum;
    }
    const braked = e * BRAKE_DROP_DEN < peakE * BRAKE_DROP_NUM;
    const stopped = closeNum < s.peakClose * (1 - TRAIL_STOP);
    if (braked || trend < EXIT_TREND || stopped) {
      let qty = (e * SCALE) / close;
      if (qty > s.position) {
        qty = s.position;
      }
      if (qty <= 0n) {
        return '{"action":"hold"}';
      }
      s.pending = { kind: "sell", qty, step: stepIndex };
      return '{"action":"sell","pct":100}';
    }
    return '{"action":"hold"}';
  }

  if (stepIndex >= TOTAL_STEPS - NO_BUY_LAST) {
    return '{"action":"hold"}';
  }
  if (trend > ENTRY_TREND) {
    const allocPct = ALLOC[msg.asset] ?? 33;
    // The harness sizes a buy off total holdings, not off the cash the
    // bot holds: spend = floor(E * pct / 100) is rejected when it tops
    // the BTC balance less pending buys. So the percent itself is capped
    // to what the cash covers, and a slice under the 20% minimum is
    // skipped instead of sent.
    const avail = btcBalance - pendingBuySpend();
    const maxPct = Number((avail * 100n) / e);
    const pct = Math.min(allocPct, maxPct);
    if (pct < 20) {
      return '{"action":"hold"}';
    }
    const spend = (e * BigInt(pct)) / 100n;
    if (spend <= 0n) {
      return '{"action":"hold"}';
    }
    s.pending = { kind: "buy", spend, step: stepIndex };
    return `{"action":"buy","pct":${pct}}`;
  }
  return '{"action":"hold"}';
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  process.stdout.write(decide(line) + "\n");
});
rl.on("close", () => {
  process.exit(0);
});
