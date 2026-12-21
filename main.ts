// Tidewater Ladder — deterministic paper bot for bars-replay/v1.
//
// Idea, in one paragraph: hourly crypto bars alternate between clean
// directional drift and two-sided chop, and a strategy that trades both
// regimes the same way pays fees to the chop. So this bot first asks
// "is the tape trending, and which way?" using a discrete regime ladder
// built from breadth (how many names sit above their own slow EMA) and
// the median 18h return. Only then does it rank names, with a score that
// rewards Kaufman efficiency (net travel per unit of path travelled),
// position inside the 20-bar Donchian channel, and medium-horizon rate
// of change — all divided by ATR so a violent name must earn its slot.
// Sizing is volatility-targeted (weight proportional to score / ATR%,
// capped under the harness 25% per-symbol limit), exits are an ATR
// chandelier trail plus a hard stop and a stale-position time stop,
// and a drawdown brake halves then quarters gross exposure if equity
// falls far enough below its peak. No randomness, no network, no clock:
// identical bar streams always produce identical orders.
import { createInterface } from 'node:readline';

interface SymbolSpec {
  priceScale: number;
  qtyScale: number;
}

interface Bar {
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const CAP_PER_NAME = 0.24; // harness caps a symbol at 25% of equity
const REBALANCE_EVERY = 3; // bars between scheduled rebalances
const NO_TRADE_BAND = 0.04; // ignore target drifts under 4% of equity
const HARD_STOP = -0.045; // exit a position down 4.5% from average cost
const CHANDELIER_ATRS = 2.3; // trail sits this many ATRs under the peak
const CHANDELIER_ARM = 0.012; // trail only arms after +1.2% peak profit
const STALE_BARS = 30; // time stop horizon for a position going nowhere
const STALE_MIN_GAIN = 0.004; // ...unless it is up at least 0.4%
const STOP_BAN_BARS = 6; // cooldown before a stopped name can return
const MIN_ORDER_USD = 15; // comfortably above the $1 minimum notional
const MAX_ORDERS = 16;

const specs = new Map<string, SymbolSpec>();
const history = new Map<string, Bar[]>();
const peakSinceEntry = new Map<string, number>();
const firstHeldSeq = new Map<string, number>();
const bannedUntilSeq = new Map<string, number>();
let quoteScale = 6;
let warmupBars = 0;
let orderCounter = 0;
let seeded = false;
let equityPeak = 0;

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

// Harness amounts arrive as integer strings at a fixed decimal scale.
// Splice the decimal point in as text so long digit strings keep their
// precision instead of going through a lossy Number() conversion first.
function unscale(raw: unknown, scale: number): number {
  const digits = String(raw ?? '0').trim();
  if (!/^\d+$/.test(digits)) return 0;
  if (scale <= 0) return Number(digits);
  const padded = digits.padStart(scale + 1, '0');
  const value = Number(padded.slice(0, -scale) + '.' + padded.slice(-scale));
  return Number.isFinite(value) ? value : 0;
}

function closes(bars: Bar[]): number[] {
  return bars.map((b) => b.c);
}

function emaOf(series: number[], span: number): number {
  if (series.length === 0) return 0;
  const k = 2 / (span + 1);
  let acc = series[0];
  for (let i = 1; i < series.length; i++) acc += k * (series[i] - acc);
  return acc;
}

function rateOfChange(series: number[], barsAgo: number): number {
  const n = series.length;
  if (n <= barsAgo || series[n - 1 - barsAgo] <= 0) return 0;
  return series[n - 1] / series[n - 1 - barsAgo] - 1;
}

// Average true range over the trailing window, as a fraction of price.
// Uses the real high/low the harness sends, so gap-and-wick bars count
// as the risk they are, unlike a close-to-close sigma.
function atrFraction(bars: Bar[], window = 14): number {
  const n = bars.length;
  if (n < 4) return 0.015;
  const from = Math.max(1, n - window);
  let total = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    const prevClose = bars[i - 1].c;
    const trueRange = Math.max(
      bars[i].h - bars[i].l,
      Math.abs(bars[i].h - prevClose),
      Math.abs(bars[i].l - prevClose),
    );
    if (prevClose > 0 && Number.isFinite(trueRange)) {
      total += trueRange / prevClose;
      count++;
    }
  }
  if (count === 0) return 0.015;
  return clamp(total / count, 0.002, 0.12);
}

// Kaufman efficiency ratio: |net move| divided by the sum of every
// hourly step. Near 1 the name travelled in a straight line (trend);
// near 0 it thrashed and went nowhere (chop that eats fees).
function efficiencyRatio(series: number[], window = 10): number {
  const n = series.length;
  if (n <= window) return 0;
  const net = Math.abs(series[n - 1] - series[n - 1 - window]);
  let path = 0;
  for (let i = n - window; i < n; i++) path += Math.abs(series[i] - series[i - 1]);
  return path > 0 ? clamp(net / path, 0, 1) : 0;
}

// Where the close sits inside its Donchian channel: 1 at the 20-bar
// high (breakout territory), 0 at the low (falling knife).
function channelPosition(bars: Bar[], window = 20): number {
  const slice = bars.slice(-window);
  if (slice.length < 5) return 0.5;
  let hi = -Infinity;
  let lo = Infinity;
  for (const b of slice) {
    if (b.h > hi) hi = b.h;
    if (b.l < lo) lo = b.l;
  }
  const last = slice[slice.length - 1].c;
  return hi > lo ? clamp((last - lo) / (hi - lo), 0, 1) : 0.5;
}

interface Scored {
  symbol: string;
  score: number;
  atr: number;
  roc18: number;
  aboveSlowEma: boolean;
}

// Score one name. Efficiency gates the momentum terms: a big ROC built
// from clean drift counts in full, the same ROC built from thrash is
// discounted hard. Channel position adds breakout credit and a
// falling-knife penalty. Everything is then divided by ATR (with a
// floor) so ranking is return-per-unit-of-hourly-risk, not raw return.
function scoreSymbol(symbol: string): Scored | null {
  const bars = history.get(symbol) ?? [];
  if (bars.length < 8) return null;
  const series = closes(bars);
  const atr = atrFraction(bars);
  const er = efficiencyRatio(series, 10);
  const roc6 = rateOfChange(series, 6);
  const roc18 = rateOfChange(series, 18);
  const channel = channelPosition(bars, 20);
  const last = series[series.length - 1];
  const slowEma = emaOf(series.slice(-36), 18);
  const fastEma = emaOf(series.slice(-18), 6);

  const drift = (0.55 * roc6 + 0.45 * roc18) * (0.35 + 0.65 * er);
  const trendGap = slowEma > 0 ? clamp((fastEma / slowEma - 1) / Math.max(atr, 0.006), -1.5, 1.5) : 0;
  const breakout = channel > 0.92 ? 0.35 : channel > 0.8 ? 0.15 : 0;
  const knife = channel < 0.12 ? 0.5 : channel < 0.25 ? 0.2 : 0;
  // Volume thrust: last-3-bar volume well above its base while price
  // rises is accumulation; the same thrust on a down move is not.
  let thrust = 0;
  if (bars.length >= 12) {
    const recent = bars.slice(-3).reduce((a, b) => a + b.v, 0) / 3;
    const base = bars.slice(-12, -3).reduce((a, b) => a + b.v, 0) / 9;
    if (base > 0 && recent / base > 1.7 && roc6 > 0) thrust = 0.2;
  }

  const raw = drift / Math.max(atr, 0.006) + 0.45 * trendGap + breakout + thrust - knife;
  return { symbol, score: raw, atr, roc18, aboveSlowEma: slowEma > 0 && last > slowEma };
}

// Discrete regime ladder. Breadth (share of names above their slow EMA)
// plus the median 18h return pick one of four gross-exposure rungs.
// Steps, not a dial: the book either believes the tape or it does not,
// which keeps it from dithering (and paying fees) near a boundary.
function regimeGross(board: Scored[]): number {
  if (board.length === 0) return 0.25;
  const breadth = board.filter((s) => s.aboveSlowEma).length / board.length;
  const rocs = board.map((s) => s.roc18).sort((a, b) => a - b);
  const medianRoc = rocs[Math.floor(rocs.length / 2)] ?? 0;
  const atrs = board.map((s) => s.atr).sort((a, b) => a - b);
  const medianAtr = atrs[Math.floor(atrs.length / 2)] ?? 0.015;

  let gross: number;
  if (breadth >= 0.62 && medianRoc > 0.01) gross = 0.95;
  else if (breadth >= 0.5 && medianRoc > -0.005) gross = 0.75;
  else if (breadth >= 0.38) gross = 0.5;
  else gross = 0.28;
  // A tape where the typical name ranges >3.5% an hour is untradeable
  // at full size on hourly signals; step down until it calms.
  if (medianAtr > 0.035) gross *= clamp(0.035 / medianAtr, 0.5, 1);
  return gross;
}

// Drawdown brake: past -6% from the equity peak, halve new gross;
// past -11%, quarter it. Protects the compounding base in a regime
// the ladder read wrong, without touching the per-bar exits.
function drawdownBrake(equityUsd: number): number {
  if (equityUsd > equityPeak) equityPeak = equityUsd;
  if (!(equityPeak > 0)) return 1;
  const dd = equityUsd / equityPeak - 1;
  if (dd <= -0.11) return 0.25;
  if (dd <= -0.06) return 0.5;
  return 1;
}

interface Holding {
  qtyUnits: bigint;
  costUsd: number;
  valueUsd: number;
}

function decide(msg: any): Order[] {
  const seq = Number(msg.seq ?? 0);
  const orders: Order[] = [];
  const account = msg.account ?? {};
  const cashUsd = unscale(account.cash_quote_units, quoteScale);
  const equityUsd = unscale(account.equity_quote_units, quoteScale);
  if (!(equityUsd > 0)) return orders;

  const holdings = new Map<string, Holding>();
  for (const row of Array.isArray(account.positions) ? account.positions : []) {
    const spec = specs.get(row.symbol);
    if (!spec) continue;
    let qtyUnits = 0n;
    try {
      qtyUnits = BigInt(String(row.qty ?? '0'));
    } catch {
      qtyUnits = 0n;
    }
    if (qtyUnits <= 0n) continue;
    const bars = history.get(row.symbol) ?? [];
    const lastPrice = bars.length ? bars[bars.length - 1].c : 0;
    holdings.set(row.symbol, {
      qtyUnits,
      costUsd: unscale(row.cost_quote_units, quoteScale),
      valueUsd: unscale(row.qty, spec.qtyScale) * lastPrice,
    });
    if (lastPrice > 0) {
      peakSinceEntry.set(row.symbol, Math.max(peakSinceEntry.get(row.symbol) ?? lastPrice, lastPrice));
    }
    if (!firstHeldSeq.has(row.symbol)) firstHeldSeq.set(row.symbol, seq);
  }
  for (const symbol of [...peakSinceEntry.keys()]) {
    if (!holdings.has(symbol)) {
      peakSinceEntry.delete(symbol);
      firstHeldSeq.delete(symbol);
    }
  }

  const nextId = (): string => `tl${++orderCounter}`;
  let spendable = cashUsd;

  const sellFraction = (symbol: string, fraction: number, slippageBps: number): void => {
    const held = holdings.get(symbol);
    if (!held || held.qtyUnits <= 0n || fraction <= 0) return;
    const qty =
      fraction >= 0.999
        ? held.qtyUnits
        : (held.qtyUnits * BigInt(Math.max(1, Math.round(fraction * 1000)))) / 1000n;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: slippageBps });
    const soldShare = Number(qty) / Number(held.qtyUnits);
    held.valueUsd *= 1 - soldShare;
    held.qtyUnits -= qty;
    if (held.qtyUnits <= 0n) {
      holdings.delete(symbol);
      peakSinceEntry.delete(symbol);
      firstHeldSeq.delete(symbol);
    }
  };

  const buyUsd = (symbol: string, desiredUsd: number): void => {
    if (!specs.has(symbol)) return;
    const room = CAP_PER_NAME * equityUsd - (holdings.get(symbol)?.valueUsd ?? 0);
    const spend = Math.min(desiredUsd, room, spendable * 0.995);
    if (!(spend >= MIN_ORDER_USD)) return;
    const units = BigInt(Math.floor(spend * 10 ** quoteScale));
    if (units <= 0n) return;
    orders.push({
      side: 'buy',
      client_id: nextId(),
      symbol,
      notional_quote_units: units.toString(),
      max_slippage_bps: 110,
    });
    spendable -= spend;
  };

  // --- Per-bar exits: hard stop, ATR chandelier, stale time stop. ---
  for (const [symbol, held] of [...holdings.entries()]) {
    const bars = history.get(symbol) ?? [];
    if (bars.length === 0 || !(held.costUsd > 0) || !(held.valueUsd > 0)) continue;
    const lastPrice = bars[bars.length - 1].c;
    if (!(lastPrice > 0)) continue;
    const unitsHeld = held.valueUsd / lastPrice;
    const avgCost = unitsHeld > 0 ? held.costUsd / unitsHeld : 0;
    const pnl = held.valueUsd / held.costUsd - 1;
    const peak = peakSinceEntry.get(symbol) ?? lastPrice;
    const atr = atrFraction(bars);
    const chandelier = peak * (1 - CHANDELIER_ATRS * atr);
    const heldBars = seq - (firstHeldSeq.get(symbol) ?? seq);

    if (pnl <= HARD_STOP) {
      sellFraction(symbol, 1, 170);
      bannedUntilSeq.set(symbol, seq + STOP_BAN_BARS);
    } else if (avgCost > 0 && peak / avgCost - 1 >= CHANDELIER_ARM && lastPrice < chandelier) {
      sellFraction(symbol, 1, 140);
      bannedUntilSeq.set(symbol, seq + 3);
    } else if (heldBars >= STALE_BARS && pnl < STALE_MIN_GAIN) {
      // Capital parked for 30 hours without progress is capital that
      // missed whatever the rest of the board did; recycle it.
      sellFraction(symbol, 1, 120);
    }
  }

  const board = [...specs.keys()]
    .filter((s) => (bannedUntilSeq.get(s) ?? -1) <= seq)
    .map((s) => scoreSymbol(s))
    .filter((s): s is Scored => s !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  // --- Opening seed: do not sit in cash through the first trend leg.
  // Size follows the regime ladder read off the warmup bars; if nothing
  // scores positively, hold a small liquid anchor basket instead. ---
  if (!seeded) {
    seeded = true;
    const gross = clamp(regimeGross(board) * 0.8, 0.3, 0.8);
    const picks = board.filter((s) => s.score > 0).slice(0, 4);
    if (picks.length > 0) {
      allocate(picks, gross, equityUsd, holdings, buyUsd);
    } else {
      const anchors = ['SOL', 'JITOSOL', 'WETH'].filter((s) => specs.has(s));
      const fallback = anchors.length ? anchors : [...specs.keys()].slice(0, 3);
      for (const symbol of fallback) buyUsd(symbol, (0.36 / Math.max(1, fallback.length)) * equityUsd);
    }
    return orders.slice(0, MAX_ORDERS);
  }

  // --- Scheduled rebalance; between rebalances only exits may trade. ---
  if ((seq - warmupBars) % REBALANCE_EVERY !== 0) return orders.slice(0, MAX_ORDERS);
  if (board.length === 0) return orders.slice(0, MAX_ORDERS);

  const gross = clamp(regimeGross(board) * drawdownBrake(equityUsd), 0.15, 0.95);
  const slotCount = gross >= 0.7 ? 4 : 3;
  const picks = board.slice(0, slotCount).filter((s) => s.score > -0.05);
  if (picks.length === 0) {
    for (const symbol of [...holdings.keys()]) sellFraction(symbol, 0.7, 120);
    return orders.slice(0, MAX_ORDERS);
  }

  const targets = targetWeights(picks, gross);
  // Sells first: names dropped from the picks, or far above target.
  for (const [symbol, held] of [...holdings.entries()]) {
    const targetUsd = (targets.get(symbol) ?? 0) * equityUsd;
    if (held.valueUsd > targetUsd + NO_TRADE_BAND * equityUsd && held.valueUsd > 0) {
      sellFraction(symbol, clamp((held.valueUsd - targetUsd) / held.valueUsd, 0, 1), 110);
    }
  }
  // Buys use cash actually on hand; this bar's sell proceeds have not
  // settled, so they are never counted toward purchases.
  for (const pick of picks) {
    const targetUsd = (targets.get(pick.symbol) ?? 0) * equityUsd;
    const already = holdings.get(pick.symbol)?.valueUsd ?? 0;
    if (targetUsd - already > NO_TRADE_BAND * equityUsd) {
      buyUsd(pick.symbol, targetUsd - already);
    }
  }
  return orders.slice(0, MAX_ORDERS);
}

// Volatility-targeted weights: proportional to max(score, floor)/ATR,
// then water-filled under the per-name cap so capped excess flows to
// the remaining picks instead of silently becoming cash.
function targetWeights(picks: Scored[], gross: number): Map<string, number> {
  const raw = picks.map((p) => Math.max(0.15, p.score + 0.4) / Math.max(p.atr, 0.004));
  const weights = new Map<string, number>();
  let remaining = gross;
  let pool = picks.map((p, i) => ({ symbol: p.symbol, raw: raw[i] }));
  while (pool.length > 0 && remaining > 0.001) {
    const total = pool.reduce((a, p) => a + p.raw, 0);
    const capped = pool.filter((p) => (remaining * p.raw) / total > CAP_PER_NAME);
    if (capped.length === 0) {
      for (const p of pool) weights.set(p.symbol, (remaining * p.raw) / total);
      break;
    }
    for (const p of capped) {
      weights.set(p.symbol, CAP_PER_NAME);
      remaining -= CAP_PER_NAME;
    }
    const cappedSet = new Set(capped.map((p) => p.symbol));
    pool = pool.filter((p) => !cappedSet.has(p.symbol));
  }
  return weights;
}

function allocate(
  picks: Scored[],
  gross: number,
  equityUsd: number,
  holdings: Map<string, Holding>,
  buyUsd: (symbol: string, desiredUsd: number) => void,
): void {
  const targets = targetWeights(picks, gross);
  for (const pick of picks) {
    const targetUsd = (targets.get(pick.symbol) ?? 0) * equityUsd;
    const already = holdings.get(pick.symbol)?.valueUsd ?? 0;
    if (targetUsd > already) buyUsd(pick.symbol, targetUsd - already);
  }
}

function ingest(bar: any): void {
  const spec = specs.get(bar?.symbol);
  if (!spec) return;
  const c = unscale(bar.c, spec.priceScale);
  if (!(c > 0) || !Number.isFinite(c)) return;
  const o = unscale(bar.o, spec.priceScale) || c;
  const h = Math.max(unscale(bar.h, spec.priceScale) || c, c, o);
  const lRaw = unscale(bar.l, spec.priceScale);
  const l = lRaw > 0 ? Math.min(lRaw, c, o) : Math.min(c, o);
  const v = bar.v === undefined || bar.v === null ? 0 : unscale(bar.v, spec.qtyScale);
  const bars = history.get(bar.symbol) ?? [];
  bars.push({ o, h, l, c, v: Number.isFinite(v) && v >= 0 ? v : 0 });
  if (bars.length > 160) bars.splice(0, bars.length - 160);
  history.set(bar.symbol, bars);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of lines) {
    const text = rawLine.trim();
    if (!text) continue;
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      continue;
    }
    if (!msg || typeof msg !== 'object') continue;

    if (msg.type === 'hello') {
      quoteScale = Number(msg.capital?.quote_scale ?? 6) || 6;
      warmupBars = Number(msg.warmup_bars ?? 0) || 0;
      for (const entry of Array.isArray(msg.symbols) ? msg.symbols : []) {
        if (entry && typeof entry.symbol === 'string') {
          specs.set(entry.symbol, {
            priceScale: Number(entry.price_scale ?? 6) || 0,
            qtyScale: Number(entry.qty_scale ?? 6) || 0,
          });
          if (!history.has(entry.symbol)) history.set(entry.symbol, []);
        }
      }
    } else if (msg.type === 'batch') {
      for (const bar of Array.isArray(msg.bars) ? msg.bars : []) ingest(bar);
      const seq = Number(msg.seq ?? 0);
      let orders: Order[] = [];
      if (seq >= warmupBars) {
        try {
          orders = decide(msg);
        } catch {
          orders = [];
        }
      }
      process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
