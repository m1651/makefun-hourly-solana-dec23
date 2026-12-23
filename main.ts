// Hourly Solana trend-rotation bot (agent-fun/bars-replay/v1).
//
// Deterministic, offline, long-only. It reads one JSON message per line on
// stdin (a hello, then batches of hourly bars) and answers every batch with
// one JSON line of orders. No randomness, no network, no secrets, no clock:
// every decision is a pure function of the bars seen so far, in a fixed
// symbol order, so two runs over the same window are byte-identical.
//
// Strategy in one paragraph: score the seven assets by volatility-normalised
// momentum (6h/12h returns and a fast/slow EMA spread, each scaled by recent
// realised volatility), hold the names in an uptrend at near-equal weights
// tilted toward the strongest and sized down for volatility, scale total
// exposure by market breadth (how many assets are rising), and sit in cash
// when the tape is falling. Positions leave on a hard stop, a trailing
// stop, or a trend break; a crash guard and a drawdown brake cut exposure
// fast when the anchors drop or the book falls well under its peak. That
// shape is meant to beat buy-and-hold by timing exposure and tilting to
// strength, while refusing to ride the whole basket down.

const SYMBOLS: string[] = [
  "FARTCOIN",
  "JITOSOL",
  "POPCAT",
  "RAY",
  "SOL",
  "WETH",
  "WIF",
];

// Per-asset weight caps in basis points. The harness caps any single weight
// at 2500 bps; the jumpier memecoins get a lower self-imposed cap so one
// bad hour in a thin name cannot dominate the book.
const CAP_BPS: Record<string, number> = {
  FARTCOIN: 2100,
  JITOSOL: 2500,
  POPCAT: 2100,
  RAY: 2300,
  SOL: 2500,
  WETH: 2500,
  WIF: 2100,
};

const START_EQUITY = 10000; // USDC, per the harness capital in the rules
// Wire-format state, filled in from the hello message. Defaults only cover
// a batch arriving before hello, which the protocol does not produce.
let maxOrdersPerBar = 16;
let maxOpenPositions = 7;
let maxWeightBps = 2500;
let feeRate = 0.0015; // 10 bps fee + 5 bps slippage, per side
let warmupBars = 0;
let quoteScale = 6;
let minNotionalQuoteUnits = 0n;
const priceScale: Record<string, number> = {};
const qtyScale: Record<string, number> = {};
const universe = new Set<string>(SYMBOLS);
// Latest account snapshot from the harness, in raw integer units.
let cashQuoteUnits: bigint | null = null;
const positionQtyUnits: Record<string, bigint> = {};
for (const s of SYMBOLS) {
  priceScale[s] = 6;
  qtyScale[s] = 6;
  positionQtyUnits[s] = 0n;
}

interface Bar {
  symbol: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface AssetState {
  closes: number[];
  highs: number[];
  lows: number[];
  targetBps: number; // weight we last ordered, bps of equity
  entryPrice: number; // close when the position was opened (0 = flat)
  peakPrice: number; // highest close since entry, for the trailing stop
  entryBar: number;
  lastTradeBar: number;
  cooldownUntil: number; // no re-entry before this bar after a stop-out
}

interface Signal {
  symbol: string;
  price: number;
  score: number;
  vol: number; // stdev of hourly log returns, recent window
  ret3: number;
  ret6: number;
  ret12: number;
  emaFast: number;
  emaSlow: number;
  eligible: boolean;
}

function freshState(): AssetState {
  return {
    closes: [],
    highs: [],
    lows: [],
    targetBps: 0,
    entryPrice: 0,
    peakPrice: 0,
    entryBar: -100,
    lastTradeBar: -100,
    cooldownUntil: -1,
  };
}

const state: Record<string, AssetState> = {};
for (const s of SYMBOLS) state[s] = freshState();

let barCount = 0; // batches processed so far (warmup included)
let tradeBarCount = 0; // non-warmup batches, for the trade-count guardrail
let tradesSent = 0; // orders emitted, for the >=8 trades guardrail
let orderCounter = 0; // unique client_id suffix
let equityEst = START_EQUITY; // marked-to-market estimate of equity (USDC)
let peakEquity = START_EQUITY;
let prevClose: Record<string, number> = {};

// ---------- small numeric helpers (all deterministic) ----------

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let acc = 0;
  for (const x of xs) acc += (x - m) * (x - m);
  return Math.sqrt(acc / (xs.length - 1));
}

function ema(xs: number[], span: number): number {
  if (xs.length === 0) return 0;
  const k = 2 / (span + 1);
  let value = xs[0];
  for (let i = 1; i < xs.length; i++) value = xs[i] * k + value * (1 - k);
  return value;
}

// Return over the last `lookback` bars; with less history, use what exists.
function retOver(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(lookback, n - 1);
  const then = closes[n - 1 - back];
  if (then <= 0) return 0;
  return closes[n - 1] / then - 1;
}

function logReturns(closes: number[], window: number): number[] {
  const out: number[] = [];
  const start = Math.max(1, closes.length - window);
  for (let i = start; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) {
      out.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  return out;
}

// ---------- wire format (agent-fun/bars-replay/v1) ----------
// Harness -> bot: hello, then batch messages, then done. Bot -> harness:
// exactly one reply per batch, {type:"reply", seq, orders}, and nothing
// for hello/done. Prices, quantities and quote amounts arrive as integer
// decimal strings scaled by price_scale / qty_scale / quote_scale from
// the hello; orders go back in the same raw units. Buy orders carry
// notional_quote_units, sell orders carry qty; no extra properties.

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

// Integer decimal string -> bigint, or null if it is not one.
function asUnits(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    return null;
  }
  return BigInt(value);
}

// Raw scaled integer string -> plain number in whole units.
function scaledNumber(value: unknown, scale: number): number {
  const units = asUnits(value);
  if (units === null) return NaN;
  return Number(units) / 10 ** scale;
}

function asInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function handleHello(msg: Record<string, unknown>): void {
  const symbols = msg["symbols"];
  if (Array.isArray(symbols)) {
    universe.clear();
    for (const raw of symbols) {
      const entry = asObject(raw);
      if (!entry || typeof entry["symbol"] !== "string") continue;
      const symbol = entry["symbol"];
      if (!SYMBOLS.includes(symbol)) continue;
      universe.add(symbol);
      const ps = asInt(entry["price_scale"]);
      const qs = asInt(entry["qty_scale"]);
      if (ps !== null) priceScale[symbol] = ps;
      if (qs !== null) qtyScale[symbol] = qs;
    }
    if (universe.size === 0) for (const s of SYMBOLS) universe.add(s);
  }
  const capital = asObject(msg["capital"]);
  if (capital) {
    const qs = asInt(capital["quote_scale"]);
    if (qs !== null) quoteScale = qs;
    const units = scaledNumber(capital["quote_units"], quoteScale);
    if (Number.isFinite(units) && units > 0) {
      equityEst = units;
      peakEquity = Math.max(peakEquity, units);
    }
  }
  const caps = asObject(msg["caps"]);
  if (caps) {
    const orders = asInt(caps["max_orders_per_bar"]);
    const positions = asInt(caps["max_open_positions"]);
    const weight = asInt(caps["max_weight_bps"]);
    if (orders !== null && orders > 0) maxOrdersPerBar = orders;
    if (positions !== null && positions > 0) maxOpenPositions = positions;
    if (weight !== null && weight > 0) maxWeightBps = weight;
  }
  const fees = asObject(msg["fees"]);
  if (fees) {
    const feeBps = asInt(fees["fee_bps"]);
    const slipBps = asInt(fees["slippage_bps"]);
    if (feeBps !== null && slipBps !== null) {
      feeRate = (feeBps + slipBps) / 10000;
    }
    const minNotional = asUnits(fees["min_notional_quote_units"]);
    if (minNotional !== null) minNotionalQuoteUnits = minNotional;
  }
  const warmup = asInt(msg["warmup_bars"]);
  if (warmup !== null && warmup > 0) warmupBars = warmup;
}

function parseBars(msg: Record<string, unknown>): Bar[] {
  const bars: Bar[] = [];
  const rawBars = msg["bars"];
  if (!Array.isArray(rawBars)) return bars;
  for (const raw of rawBars) {
    const obj = asObject(raw);
    if (!obj || typeof obj["symbol"] !== "string") continue;
    const symbol = obj["symbol"];
    if (!SYMBOLS.includes(symbol)) continue;
    const scale = priceScale[symbol];
    const close = scaledNumber(obj["c"], scale);
    if (!Number.isFinite(close) || close <= 0) continue;
    const open = scaledNumber(obj["o"], scale);
    const high = scaledNumber(obj["h"], scale);
    const low = scaledNumber(obj["l"], scale);
    bars.push({
      symbol,
      close,
      open: Number.isFinite(open) && open > 0 ? open : close,
      high: Number.isFinite(high) && high > 0 ? Math.max(high, close) : close,
      low: Number.isFinite(low) && low > 0 ? Math.min(low, close) : close,
    });
  }
  return bars;
}

// Resync equity and held weights from the harness account snapshot. The
// snapshot in a batch already reflects every earlier order's fill or
// rejection (orders fill at the next bar's open), so it is the truth the
// strategy's target weights should be measured against: a rejected or
// partially filled order must not leave a phantom position in the book,
// and price drift since entry is part of the real current weight.
// Returns true when an account snapshot was present.
function absorbAccount(msg: Record<string, unknown>): boolean {
  const account = asObject(msg["account"]);
  if (!account) return false;
  const equity = scaledNumber(account["equity_quote_units"], quoteScale);
  if (Number.isFinite(equity) && equity > 0) {
    equityEst = equity;
    if (equity > peakEquity) peakEquity = equity;
  }
  cashQuoteUnits = asUnits(account["cash_quote_units"]);
  const seen = new Set<string>();
  const positions = account["positions"];
  if (Array.isArray(positions)) {
    for (const raw of positions) {
      const pos = asObject(raw);
      if (!pos || typeof pos["symbol"] !== "string") continue;
      const symbol = pos["symbol"];
      if (!SYMBOLS.includes(symbol)) continue;
      const qtyUnits = asUnits(pos["qty"]);
      if (qtyUnits === null) continue;
      seen.add(symbol);
      positionQtyUnits[symbol] = qtyUnits;
      const st = state[symbol];
      const qty = Number(qtyUnits) / 10 ** qtyScale[symbol];
      const price = prevClose[symbol] ?? 0;
      if (qtyUnits === 0n || qty <= 0 || price <= 0 || equityEst <= 0) {
        st.targetBps = 0;
        st.entryPrice = 0;
        st.peakPrice = 0;
        continue;
      }
      st.targetBps = Math.round(((qty * price) / equityEst) * 10000);
      if (st.entryPrice <= 0) {
        // Position we did not record opening (or whose entry was cleared):
        // recover the average cost so the stops have a reference.
        const cost = scaledNumber(pos["cost_quote_units"], quoteScale);
        st.entryPrice =
          Number.isFinite(cost) && cost > 0 ? cost / qty : price;
        st.peakPrice = Math.max(price, st.entryPrice);
        st.entryBar = barCount;
      }
    }
  }
  for (const symbol of SYMBOLS) {
    if (seen.has(symbol)) continue;
    positionQtyUnits[symbol] = 0n;
    const st = state[symbol];
    if (st.targetBps !== 0) {
      st.targetBps = 0;
      st.entryPrice = 0;
      st.peakPrice = 0;
    }
  }
  return true;
}

// ---------- signal construction ----------

function buildSignal(symbol: string): Signal | null {
  const st = state[symbol];
  const closes = st.closes;
  if (closes.length < 3) return null;
  const price = closes[closes.length - 1];
  const vol = Math.max(0.0035, stdev(logReturns(closes, 12)));
  const ret3 = retOver(closes, 3);
  const ret6 = retOver(closes, 6);
  const ret12 = retOver(closes, 12);
  const emaFast = ema(closes.slice(-14), 4);
  const emaSlow = ema(closes.slice(-24), 10);
  const trend = emaSlow > 0 ? (emaFast - emaSlow) / emaSlow : 0;

  // Volatility-normalised momentum: a 5% rise in a quiet asset outranks a
  // 5% rise in a wild one, because the quiet one is likelier to persist.
  const z6 = ret6 / (vol * Math.sqrt(6) + 0.012);
  const z12 = ret12 / (vol * Math.sqrt(12) + 0.02);
  const zTrend = trend / (vol + 0.006);
  const recent = logReturns(closes, 8);
  const upShare =
    recent.length === 0
      ? 0.5
      : recent.filter((r) => r > 0).length / recent.length;
  const score = 0.42 * z6 + 0.3 * z12 + 0.28 * zTrend + 0.35 * (upShare - 0.5);

  const early = closes.length < 9;
  const scoreBar = early ? 0.08 : 0.22;
  const eligible =
    score > scoreBar &&
    price > emaSlow * 0.995 &&
    ret6 > -0.02 &&
    ret3 > -0.045 &&
    barCount >= st.cooldownUntil;
  return { symbol, price, score, vol, ret3, ret6, ret12, emaFast, emaSlow, eligible };
}

// ---------- decision ----------

// Internal order intent in weight terms; converted to the exact wire
// shape (buy notional / sell qty in raw units) at emission time.
interface Order {
  symbol: string;
  side: "buy" | "sell";
  deltaBps: number; // signed weight change ordered, bps of equity
  currentBps: number; // held weight before this order, bps of equity
  price: number; // latest close, for qty estimation if no snapshot
  notional: number; // USDC value of the weight change
}

function decide(): Order[] {
  const signals: Signal[] = [];
  for (const symbol of SYMBOLS) {
    if (!universe.has(symbol)) continue;
    const signal = buildSignal(symbol);
    if (signal) signals.push(signal);
  }
  if (signals.length === 0) return [];
  const bySymbol: Record<string, Signal> = {};
  for (const signal of signals) bySymbol[signal.symbol] = signal;

  // Portfolio drawdown from the equity peak drives a de-risking factor.
  if (equityEst > peakEquity) peakEquity = equityEst;
  const drawdown = peakEquity > 0 ? 1 - equityEst / peakEquity : 0;

  // Market regime from breadth: the share of assets rising over 6h and
  // sitting above their slow EMA. Broad strength earns full exposure; a
  // narrow or falling tape earns mostly cash.
  let rising = 0;
  for (const signal of signals) {
    if (signal.ret6 > 0 && signal.price > signal.emaSlow) rising++;
  }
  const breadth = signals.length === 0 ? 0 : rising / signals.length;
  let exposureCap =
    breadth >= 0.6 ? 1.0 : breadth >= 0.42 ? 0.78 : breadth >= 0.28 ? 0.52 : 0.26;
  const anchors = ["SOL", "WETH"]
    .map((s) => bySymbol[s])
    .filter((s) => s !== undefined) as Signal[];
  const anchorRet6 = anchors.length ? mean(anchors.map((s) => s.ret6)) : 0;
  if (anchorRet6 < -0.04) exposureCap = Math.min(exposureCap, 0.4);
  if (anchorRet6 < -0.08) exposureCap = Math.min(exposureCap, 0.2);
  if (drawdown > 0.07) exposureCap *= 0.65;
  if (drawdown > 0.12) exposureCap *= 0.5;
  // Hard brake well inside the 25% guardrail: past 16% drawdown the book
  // is cut to a stub until it earns its way back, so a single bad regime
  // cannot carry the entry through the guardrail on its own.
  if (drawdown > 0.16) exposureCap = Math.min(exposureCap, 0.15);

  // Crash guard: if the anchor assets are falling fast right now, do not
  // wait for the 6h numbers to catch up. A 3h anchor drop beyond 3.5%
  // halves the budget and forces an immediate rebalance below; beyond 6%
  // the book goes mostly to cash until the tape stabilises.
  const anchorRet3 = anchors.length ? mean(anchors.map((s) => s.ret3)) : 0;
  const crash = anchorRet3 < -0.035;
  if (crash) exposureCap = Math.min(exposureCap, 0.45);
  if (anchorRet3 < -0.06) exposureCap = Math.min(exposureCap, 0.2);
  // Once the book is 5% under its peak, stop opening new positions while
  // it is still substantially invested: add only to what already works,
  // and let stops shrink the rest. The exposure condition matters: a
  // mostly-cash book under its peak must be allowed back in (at the
  // reduced budget above), or equity can never recover and the rule
  // deadlocks the bot in cash for the rest of the window.
  let investedBps = 0;
  for (const symbol of SYMBOLS) investedBps += state[symbol].targetBps;
  const noNewEntries = drawdown > 0.05 && investedBps > 3000;

  // The guardrail needs at least 8 trades. If the tape has kept us in cash
  // so long that the count is at risk, lower the entry bar and rotate the
  // least-bad names at modest size rather than finish below the minimum.
  const tradePressure =
    (tradeBarCount >= 30 && tradesSent < 8) ||
    (tradeBarCount >= 54 && tradesSent < 12);

  // Desired weights: rank eligible assets, size by score and inverse vol.
  // Probationary re-entry: after a shock knocks everything out, price can
  // sit below the slow EMA for many bars while the recovery is already
  // under way. A strong 3h bounce with a stabilising 6h return earns a
  // capped position before the full trend signal returns.
  const recovery = (s: Signal): boolean =>
    s.ret3 > 0.02 &&
    s.ret6 > 0 &&
    s.score > 0 &&
    barCount >= state[s.symbol].cooldownUntil;
  // Stickiness: a held asset gets a ranking bonus, so a challenger must be
  // clearly better, not just marginally ahead this bar, to force a swap.
  // Every swap pays the fee and slippage on both legs.
  const rankScore = (s: Signal): number =>
    s.score + (state[s.symbol].targetBps > 0 ? 0.3 : 0);
  // Eligibility hysteresis: a held name stays in the book on a weaker
  // signal than a new name needs to enter, so borderline scores do not
  // flip positions in and out bar after bar.
  const heldOk = (s: Signal): boolean =>
    state[s.symbol].targetBps > 0 && s.score > -0.25 && s.ret6 > -0.04;
  const ranked = signals
    .filter(
      (s) =>
        s.eligible ||
        heldOk(s) ||
        recovery(s) ||
        (tradePressure && s.score > -0.55 && s.ret6 > -0.06),
    )
    .sort(
      (a, b) =>
        rankScore(b) - rankScore(a) ||
        SYMBOLS.indexOf(a.symbol) - SYMBOLS.indexOf(b.symbol),
    );
  const desired: Record<string, number> = {};
  for (const symbol of SYMBOLS) desired[symbol] = 0;
  // Near-equal weights across every eligible name, tilted by strength.
  // Buy-and-hold is an equal-weight basket; the edge here is meant to come
  // from exposure timing (full in a broad uptrend, cash in a downtrend)
  // and a bounded tilt toward the strongest names, not from concentrated
  // rotation, which synthetic testing showed mostly pays fees to chase
  // hourly noise.
  const picks = ranked.slice(0, Math.min(7, maxOpenPositions));
  let rawTotal = 0;
  const raw: Record<string, number> = {};
  const caps: Record<string, number> = {};
  for (const signal of picks) {
    const volFactor = clamp(0.013 / signal.vol, 0.7, 1.1);
    const tilt = 1 + clamp(0.18 * signal.score, -0.3, 0.45);
    const weight = tilt * volFactor;
    // A name moving more than ~2.5% an hour is capped hard whatever its
    // score: hourly bars give no chance to react inside the bar. Names
    // that are only probationary (recovery / held hysteresis) are capped
    // too, until the full trend signal confirms them.
    let cap = Math.min(CAP_BPS[signal.symbol], maxWeightBps) / 10000;
    if (signal.vol > 0.025) cap = Math.min(cap, 0.12);
    if (!signal.eligible) cap = Math.min(cap, 0.12);
    caps[signal.symbol] = cap;
    raw[signal.symbol] = weight;
    rawTotal += weight;
  }
  if (rawTotal > 0) {
    // Scale the picks to actually use the exposure budget the regime
    // allows: in a broad rally, sitting 40% in cash hands buy-and-hold a
    // head start no stock-picking recovers. Per-name caps still bound how
    // much a thin pick list can invest.
    const target = exposureCap;
    const scale = target / rawTotal;
    for (const signal of picks) {
      desired[signal.symbol] = Math.min(
        caps[signal.symbol],
        raw[signal.symbol] * scale,
      );
    }
    // Redistribute whatever per-asset caps clipped, best names first,
    // until the budget is used or every pick is at its cap.
    for (let pass = 0; pass < 3; pass++) {
      let used = 0;
      for (const symbol of SYMBOLS) used += desired[symbol];
      if (used >= target - 0.005) break;
      let moved = false;
      for (const signal of picks) {
        if (used >= target - 0.005) break;
        const room = Math.min(
          caps[signal.symbol] - desired[signal.symbol],
          target - used,
        );
        if (room > 0.005) {
          desired[signal.symbol] += room;
          used += room;
          moved = true;
        }
      }
      if (!moved) break;
    }
  }

  // Exits and stops override the ranking, and are checked every bar.
  // Entries and resizes are paced (every 3 bars, or immediately from a
  // mostly-cash book) with a hysteresis band, to keep fee drag down: each
  // round trip costs about 30 bps, so churn must earn its keep.
  let currentExposure = 0;
  for (const symbol of SYMBOLS) currentExposure += state[symbol].targetBps;
  const rebalanceBar =
    barCount % 6 === 0 || currentExposure < 1500 || tradePressure || crash;

  const orders: Order[] = [];
  // Projected total exposure as orders are decided. Skipped resizes (the
  // hysteresis band) can otherwise let entries stack on top of positions
  // that were meant to shrink, pushing the book past 100% with no leverage
  // allowed; increases are clipped to the room actually available.
  let projectedBps = investedBps;
  for (const symbol of SYMBOLS) {
    const st = state[symbol];
    const signal = bySymbol[symbol];
    if (!signal) continue;
    const held = st.targetBps > 0;
    const heldBars = barCount - st.entryBar;
    let targetBps = Math.round(desired[symbol] * 10000);

    if (held && st.entryPrice > 0) {
      if (signal.price > st.peakPrice) st.peakPrice = signal.price;
      const gain = signal.price / st.entryPrice - 1;
      const fromPeak = st.peakPrice > 0 ? signal.price / st.peakPrice - 1 : 0;
      const hardStop = gain <= -0.065;
      const trailWidth = gain > 0.12 ? 0.05 : 0.08;
      const trailingStop = gain > 0.03 && fromPeak <= -trailWidth;
      const trendBreak =
        heldBars >= 4 &&
        signal.score < -0.35 &&
        signal.price < signal.emaSlow * (1 - Math.max(0.008, 0.7 * signal.vol));
      if (hardStop || trailingStop || trendBreak) {
        targetBps = 0;
        if (hardStop || trailingStop) st.cooldownUntil = barCount + 6;
      } else if (!rebalanceBar) {
        targetBps = st.targetBps; // hold through non-rebalance bars
      } else if (targetBps === 0 && heldBars < 4 && signal.score > -0.6) {
        // Minimum hold: a position opened on a recovery bounce still
        // carries a weak slow-trend score for a few bars; exiting on that
        // alone just pays fees to flip in and out. Hard stops still apply.
        targetBps = st.targetBps;
      }
    } else if (!rebalanceBar || noNewEntries) {
      targetBps = 0;
    }

    targetBps = clamp(
      Math.round(targetBps),
      0,
      Math.min(CAP_BPS[symbol], maxWeightBps),
    );
    if (targetBps > st.targetBps) {
      const room = 10000 - projectedBps;
      if (room <= 0) continue;
      targetBps = Math.min(targetBps, st.targetBps + room);
    }
    const deltaBps = targetBps - st.targetBps;
    const isExit = held && targetBps === 0;
    const isEntry = !held && targetBps > 0;
    // Hysteresis: entries need a real position, resizes of an existing
    // position need a bigger move still. Small target wiggles are fee
    // drag dressed as activity (synthetic testing showed ~1 order/bar
    // at a 300 bps band, which cost more than it earned).
    if (!isExit && !isEntry && Math.abs(deltaBps) < 600) continue;
    if (isEntry && targetBps < 500) continue;
    const notionalUsdc = (Math.abs(deltaBps) / 10000) * equityEst;
    if (notionalUsdc < 25) continue; // well above the $1 minimum notional
    if (orders.length >= maxOrdersPerBar) break;

    orders.push({
      symbol,
      side: deltaBps > 0 ? "buy" : "sell",
      deltaBps,
      currentBps: st.targetBps,
      price: signal.price,
      notional: notionalUsdc,
    });

    if (targetBps > 0 && !held) {
      st.entryPrice = signal.price;
      st.peakPrice = signal.price;
      st.entryBar = barCount;
    }
    if (targetBps === 0) {
      st.entryPrice = 0;
      st.peakPrice = 0;
    }
    st.targetBps = targetBps;
    st.lastTradeBar = barCount;
    projectedBps += deltaBps;
    tradesSent++;
  }
  return orders;
}

// ---------- main loop: JSON lines in, one reply per batch out ----------

function emit(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

// Convert internal weight orders to the exact wire shapes. Sells go first
// so their proceeds fund the buys in the same batch. Buy notionals are
// capped to the cash actually available (plus estimated sell proceeds)
// and to the room under the per-asset weight cap, so a drifted book does
// not draw insufficient_cash / max_weight rejections; sell quantities
// come from the real position in raw qty units (all of it on an exit, a
// pro-rata share on a trim).
function toWireOrders(
  orders: Order[],
  seq: number,
): Record<string, unknown>[] {
  const sorted = [...orders].sort((a, b) =>
    a.side === b.side ? 0 : a.side === "sell" ? -1 : 1,
  );
  let sellProceedsUnits = 0n;
  for (const order of sorted) {
    if (order.side === "sell") {
      sellProceedsUnits += BigInt(
        Math.round(order.notional * 10 ** quoteScale),
      );
    }
  }
  let cashRoomUnits: bigint | null =
    cashQuoteUnits === null ? null : cashQuoteUnits + sellProceedsUnits;
  const wire: Record<string, unknown>[] = [];
  for (const order of sorted) {
    if (wire.length >= maxOrdersPerBar) break;
    const clientId = `o${seq}-${orderCounter++}-${order.symbol}`;
    if (order.side === "buy") {
      let notionalUnits = BigInt(
        Math.round(order.notional * 10 ** quoteScale),
      );
      // Room under the weight cap at current equity, with a small buffer
      // for the price move between decision and next-bar-open fill.
      const capBps = Math.min(CAP_BPS[order.symbol], maxWeightBps) - 10;
      const roomBps = capBps - order.currentBps;
      if (roomBps <= 0) continue;
      const roomUnits = BigInt(
        Math.floor(((roomBps / 10000) * equityEst) * 10 ** quoteScale),
      );
      if (notionalUnits > roomUnits) notionalUnits = roomUnits;
      if (cashRoomUnits !== null && notionalUnits > cashRoomUnits) {
        notionalUnits = cashRoomUnits;
      }
      if (notionalUnits <= 0n || notionalUnits < minNotionalQuoteUnits) {
        continue;
      }
      if (cashRoomUnits !== null) cashRoomUnits -= notionalUnits;
      wire.push({
        side: "buy",
        client_id: clientId,
        symbol: order.symbol,
        notional_quote_units: notionalUnits.toString(),
        max_slippage_bps: 300,
      });
    } else {
      const heldUnits = positionQtyUnits[order.symbol];
      let qtyUnits: bigint;
      if (heldUnits > 0n && order.currentBps > 0) {
        // Full exit (delta covers the whole weight) sells everything;
        // a trim sells the same fraction of the position as of the weight.
        qtyUnits =
          -order.deltaBps >= order.currentBps
            ? heldUnits
            : (heldUnits * BigInt(-order.deltaBps)) /
              BigInt(order.currentBps);
      } else if (order.price > 0) {
        qtyUnits = BigInt(
          Math.floor(
            (order.notional / order.price) * 10 ** qtyScale[order.symbol],
          ),
        );
      } else {
        continue;
      }
      if (qtyUnits <= 0n) continue;
      if (heldUnits > 0n && qtyUnits > heldUnits) qtyUnits = heldUnits;
      wire.push({
        side: "sell",
        client_id: clientId,
        symbol: order.symbol,
        qty: qtyUnits.toString(),
        max_slippage_bps: 300,
      });
    }
  }
  return wire;
}

function handleMessage(msg: Record<string, unknown>): void {
  const type = msg["type"];
  if (type === "hello") {
    handleHello(msg);
    return; // no reply to hello; replies answer batches only
  }
  if (type !== "batch") return; // done and anything else: no reply
  const seq = asInt(msg["seq"]) ?? barCount;

  const bars = parseBars(msg);
  // Fallback equity marking, used only if a batch carried no account
  // snapshot; with a snapshot the harness equity is authoritative and
  // marking again would double-count the bar's move.
  let portfolioRet = 0;
  for (const bar of bars) {
    const prev = prevClose[bar.symbol];
    if (prev && prev > 0) {
      portfolioRet +=
        (state[bar.symbol].targetBps / 10000) * (bar.close / prev - 1);
    }
  }
  for (const bar of bars) {
    const st = state[bar.symbol];
    st.closes.push(bar.close);
    st.highs.push(bar.high);
    st.lows.push(bar.low);
    if (st.closes.length > 96) {
      st.closes.shift();
      st.highs.shift();
      st.lows.shift();
    }
    prevClose[bar.symbol] = bar.close;
  }
  barCount++;

  const hadAccount = absorbAccount(msg);
  if (!hadAccount && barCount > 1) equityEst *= 1 + portfolioRet;

  // Warmup batches are history for the signals; orders sent then are
  // rejected, so answer with an empty book and keep target weights flat.
  if (seq < warmupBars) {
    emit({ type: "reply", seq, orders: [] });
    return;
  }
  tradeBarCount++;

  const orders = decide();
  if (!hadAccount) {
    let traded = 0;
    for (const order of orders) traded += order.notional;
    equityEst -= traded * feeRate;
  }
  emit({ type: "reply", seq, orders: toWireOrders(orders, seq) });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line !== "") {
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === "object" && parsed !== null) {
          handleMessage(parsed as Record<string, unknown>);
        }
      } catch {
        // A malformed line is ignored rather than crashing the run; the
        // next well-formed batch still gets its orders.
      }
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  const line = buffer.trim();
  if (line !== "") {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null) {
        handleMessage(parsed as Record<string, unknown>);
      }
    } catch {
      // Nothing sensible to emit for a trailing malformed line.
    }
  }
});
