// hourly-washout-ladder — deterministic hourly paper-trading bot.
// Protocol: agent-fun/bars-replay/v1 (JSON lines on stdin/stdout), implemented
// here from the kit's protocol description; no third-party code.
// Strategy (see STRATEGY.md): cash by default, breadth-gated regime exposure,
// washout dip ladder + trend core, bank/trail/cut exits, bench after exit.
// Deterministic: no clock, no environment, no randomness. Fixed symbol order
// from the hello message, ties broken by symbol name.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- wire types
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; reason: string | null; decided_bar: number; fill_bar: number; price: string; qty: string; notional_quote_units: string; fee_quote_units: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Hello { type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[]; capital: { quote: string; quote_scale: number; quote_units: string }; bar_interval: string; first_close_ms: number; caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean }; fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string }; latency_bars: number; warmup_bars?: number }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
interface Done { type: 'done'; seq: number; reason: string; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------- parameters
// Round numbers from the research note, not fitted to the dev window.
const CORE = new Set(['SOL', 'WETH', 'JITOSOL']);
const CAP_WEIGHT = 0.22;          // per-asset target cap (harness cap: 0.25)
const TARGET_RISK_ON = 0.92;      // invested fraction, breadth >= 5/7
const TARGET_BREADTH4 = 0.65;     // breadth 4/7
const TARGET_BREADTH3 = 0.40;     // breadth 3/7
const TARGET_RISK_OFF = 0.12;     // breadth <= 2/7: small core beta only
const WASHOUT_TRANCHE = 0.08;     // extra dip-ladder tranche in risk-off
const INITIAL_CORE = 0.20;        // core beta before history exists
const REBALANCE_EVERY = 6;        // bars between target-weight checks
const REBALANCE_BAND = 0.06;      // min deviation (fraction of equity) to trade
const MIN_TRADE_USDC = 250;
const BANK_PNL = 0.05;            // satellite: bank profit at +5% if momentum fades
const TRAIL_RETRACE = 0.03;       // satellite trail 3% below peak PnL
const CORE_TRAIL_PEAK = 0.08;     // core: only trail after a big run...
const CORE_TRAIL_RETRACE = 0.04;  // ...and only on a 4% retrace (hold winners)
const CUT_PNL = -0.07;            // cut at -7%
const BENCH_CUT = 18;             // bars benched after a cut
const BENCH_EXIT = 4;             // bars benched after bank/trail/time exit
const TIME_STOP_BARS = 36;        // satellite held this long without profit
const PROBE_USDC = 250;           // guardrail probe size (min 8 trades)
const GLIDE_UP = 0.60;            // max exposure increase per rebalance check
const GLIDE_DOWN = 0.10;          // max exposure decrease per check (slower)
const MIN_HOLD_BARS = 12;
const INCUMBENCY = 0.03;          // score bonus for assets already held         // rebalance cannot sell younger positions
const BUY_SLIP_BPS = 200;
const SELL_SLIP_BPS = 300;

// ---------------------------------------------------------------- state
let hello: Hello | null = null;
let warmupBars = 0;
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>();       // close prices, USDC
const benchUntil = new Map<string, number>();     // symbol -> seq
const entrySeq = new Map<string, number>();       // symbol -> seq first filled buy
const peakPnl = new Map<string, number>();        // symbol -> best pnl since entry
const sellReason = new Map<string, string>();     // client_id -> reason
const probeSeq = new Map<string, number>();       // symbol -> probe decision seq
let trades = 0;                                   // filled orders seen
let rejected = 0;                                 // rejected orders seen
let ordersSent = 0;
let lastRegime = '';
let investedGlide = INITIAL_CORE; // exposure target, moved gradually (anti-whipsaw)

const price = (sym: string, raw: string): number =>
  Number(BigInt(raw)) / 10 ** (scales.get(sym)?.price_scale ?? 0);

function ret(sym: string, n: number): number {
  const h = closes.get(sym) ?? [];
  if (h.length < 2) return 0;
  const back = h[Math.max(0, h.length - 1 - n)];
  return back > 0 ? h[h.length - 1] / back - 1 : 0;
}

function ema(sym: string, span: number): number {
  const h = closes.get(sym) ?? [];
  if (h.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = h[0];
  for (let i = 1; i < h.length; i++) e += k * (h[i] - e);
  return e;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface Features {
  sym: string; close: number; ret6: number; ret12: number; trend: number;
  ddHigh24: number; lastUp: boolean; washout: boolean; score: number;
}

function features(symbols: string[]): Features[] {
  const medRet6 = median(symbols.map((s) => ret(s, 6)));
  return symbols.map((sym) => {
    const h = closes.get(sym) ?? [];
    const close = h.length ? h[h.length - 1] : 0;
    const e21 = ema(sym, 21);
    const trend = e21 > 0 ? close / e21 - 1 : 0;
    const r6 = ret(sym, 6);
    const r12 = ret(sym, 12);
    const high24 = h.length ? Math.max(...h.slice(-24)) : close;
    const ddHigh24 = high24 > 0 ? close / high24 - 1 : 0;
    const lastUp = h.length >= 2 && h[h.length - 1] > h[h.length - 2];
    // Washout: deep fall that has started to stabilise, market not collapsing.
    const washout = (ddHigh24 <= -0.09 || r12 <= -0.06) && lastUp && medRet6 > -0.02 && h.length >= 13;
    let score = 2 * trend + r12 + 0.5 * r6 + (CORE.has(sym) ? 0.01 : 0);
    if (washout) score += 0.06 + Math.min(0.04, Math.max(0, -ddHigh24 - 0.09) * 0.5);
    return { sym, close, ret6: r6, ret12: r12, trend, ddHigh24, lastUp, washout, score };
  });
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const seq = batch.seq;
  const tradedBars = seq - warmupBars;
  const symbols = hello.symbols.map((s) => s.symbol);
  const quoteScale = 10 ** hello.capital.quote_scale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / quoteScale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / quoteScale;
  const held = new Map<string, Position>();
  for (const p of batch.account.positions) held.set(p.symbol, p);

  const valueOf = (sym: string): number => {
    const p = held.get(sym);
    const h = closes.get(sym) ?? [];
    if (!p || h.length === 0) return 0;
    const qty = Number(BigInt(p.qty)) / 10 ** (scales.get(sym)?.qty_scale ?? 0);
    return qty * h[h.length - 1];
  };
  const pnlOf = (sym: string): number | null => {
    const p = held.get(sym);
    if (!p) return null;
    const cost = Number(BigInt(p.cost_quote_units)) / quoteScale;
    return cost > 0 ? valueOf(sym) / cost - 1 : null;
  };

  const orders: Order[] = [];
  const exiting = new Set<string>();
  let cid = 0;
  const nextId = (sym: string, side: string) => `w${seq}-${sym}-${side}-${cid++}`;

  // ---- exits first, every bar -------------------------------------------
  for (const sym of symbols) {
    const p = held.get(sym);
    const pnl = pnlOf(sym);
    if (!p || pnl === null || valueOf(sym) < 25) continue; // ignore dust
    const peak = Math.max(peakPnl.get(sym) ?? pnl, pnl);
    peakPnl.set(sym, peak);
    const heldBars = seq - (entrySeq.get(sym) ?? seq);
    const f6 = ret(sym, 6);
    let reason: string | null = null;
    if (pnl <= CUT_PNL) reason = 'cut';
    else if (CORE.has(sym) && peak >= CORE_TRAIL_PEAK && pnl <= peak - CORE_TRAIL_RETRACE) reason = 'trail';
    else if (!CORE.has(sym) && peak >= BANK_PNL && pnl <= peak - TRAIL_RETRACE) reason = 'trail';
    else if (!CORE.has(sym) && pnl >= BANK_PNL && f6 <= 0) reason = 'bank';
    else if (!CORE.has(sym) && heldBars >= TIME_STOP_BARS && pnl < 0.01) reason = 'time';
    else if (probeSeq.has(sym) && seq - (probeSeq.get(sym) ?? seq) >= 18 && pnl < 0.005 && pnl > CUT_PNL) reason = 'probe-time';
    if (reason) {
      const id = nextId(sym, 'sell');
      sellReason.set(id, reason);
      orders.push({ side: 'sell', client_id: id, symbol: sym, qty: p.qty, max_slippage_bps: SELL_SLIP_BPS });
      exiting.add(sym);
    }
  }

  const histLen = Math.min(...symbols.map((s) => (closes.get(s) ?? []).length));
  const feats = features(symbols);
  const bySym = new Map(feats.map((f) => [f.sym, f]));

  // ---- target weights -----------------------------------------------------
  let regime = 'warmup-history';
  let target = new Map<string, number>();
  if (histLen < 13) {
    // No usable history yet: small core beta over the liquid majors, so an
    // immediate uptrend is not missed entirely while the regime gate is blind.
    regime = 'initial-core';
    const coreSyms = symbols.filter((s) => CORE.has(s));
    for (const s of coreSyms) target.set(s, INITIAL_CORE / coreSyms.length);
  } else {
    const breadth = feats.filter((f) => f.trend > 0).length;
    const medRet12 = median(feats.map((f) => f.ret12));
    // Incumbency bonus: an asset already held keeps its seat unless clearly
    // beaten, so the book does not churn on small score wiggles.
    const adj = (f: Features) => f.score + (held.has(f.sym) ? INCUMBENCY : 0);
    const ranked = [...feats].sort((a, b) => adj(b) - adj(a) || (a.sym < b.sym ? -1 : 1));
    let invested: number;
    let picks: Features[];
    if (breadth >= 5 && medRet12 > 0) {
      regime = 'risk-on'; invested = TARGET_RISK_ON;
      picks = ranked.filter((f) => f.score > -0.02).slice(0, 5);
    } else if (breadth === 4 && medRet12 > -0.01) {
      regime = 'breadth4'; invested = TARGET_BREADTH4;
      picks = ranked.filter((f) => f.score > -0.01).slice(0, 5);
    } else if (breadth === 3) {
      regime = 'breadth3'; invested = TARGET_BREADTH3;
      picks = ranked.filter((f) => f.score > 0).slice(0, 4);
      if (picks.length === 0) picks = ranked.filter((f) => CORE.has(f.sym)).slice(0, 2);
    } else {
      regime = 'risk-off'; invested = TARGET_RISK_OFF;
      picks = ranked.filter((f) => CORE.has(f.sym)).slice(0, 3);
      const dip = ranked.find((f) => f.washout && !CORE.has(f.sym));
      if (dip) { picks = [...picks, dip]; invested += WASHOUT_TRANCHE; }
    }
    // Glide exposure toward the regime target instead of jumping: breadth
    // flips bar to bar in chop, and full in/out every check is whipsaw death
    // (buy after the rise, sell after the fall). Risk up faster than down.
    if (tradedBars % REBALANCE_EVERY === 0) {
      const delta = invested - investedGlide;
      investedGlide += Math.max(-GLIDE_DOWN, Math.min(GLIDE_UP, delta));
    }
    invested = investedGlide;
    // Benched symbols get no new target (held ones are handled by exits /
    // rebalance-down below).
    picks = picks.filter((f) => (benchUntil.get(f.sym) ?? -1) <= seq || held.has(f.sym));
    if (picks.length > 0) {
      // Equal weights: stable targets, no churn from score-proportional drift.
      const w = Math.min(CAP_WEIGHT, invested / picks.length);
      for (const f of picks) target.set(f.sym, w);
    }
  }

  // ---- rebalance toward target (periodic only; regime flips alone do not
  // trigger trades, the wide band does the filtering) ----------------------
  lastRegime = regime;
  const due = tradedBars % REBALANCE_EVERY === 0;
  let buyBudget = Math.max(0, cash - 50); // sells this reply do not fund buys
  if (due && equity > 0) {
    // Sells (overweight / no longer targeted) first.
    for (const sym of symbols) {
      if (exiting.has(sym)) continue;
      const p = held.get(sym);
      if (!p) continue;
      if (seq - (entrySeq.get(sym) ?? seq) < MIN_HOLD_BARS) continue; // min-hold vs rebalance
      const cur = valueOf(sym);
      const want = (target.get(sym) ?? 0) * equity;
      const diff = cur - want;
      if (diff > Math.max(REBALANCE_BAND * equity, MIN_TRADE_USDC) && cur > 0) {
        const frac = Math.min(1, diff / cur);
        const qty = (BigInt(p.qty) * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
        if (qty > 0n) {
          const id = nextId(sym, 'sell');
          sellReason.set(id, 'rebalance');
          orders.push({ side: 'sell', client_id: id, symbol: sym, qty: qty.toString(), max_slippage_bps: SELL_SLIP_BPS });
          if (frac >= 0.999) exiting.add(sym);
        }
      }
    }
    // Buys (underweight vs target), best score first.
    const buyList = [...target.entries()]
      .filter(([sym]) => !exiting.has(sym) && (benchUntil.get(sym) ?? -1) <= seq)
      .sort((a, b) => (bySym.get(b[0])?.score ?? 0) - (bySym.get(a[0])?.score ?? 0) || (a[0] < b[0] ? -1 : 1));
    for (const [sym, w] of buyList) {
      const cur = valueOf(sym);
      const want = w * equity;
      const diff = want - cur;
      if (diff <= Math.max(REBALANCE_BAND * equity, MIN_TRADE_USDC)) continue;
      // Respect the harness weight cap with headroom.
      const capRoom = (CAP_WEIGHT + 0.02) * equity - cur;
      const spend = Math.min(diff, buyBudget, Math.max(0, capRoom));
      if (spend < MIN_TRADE_USDC) continue;
      const units = BigInt(Math.floor(spend * quoteScale));
      orders.push({ side: 'buy', client_id: nextId(sym, 'buy'), symbol: sym, notional_quote_units: units.toString(), max_slippage_bps: BUY_SLIP_BPS });
      buyBudget -= spend;
    }
  }

  // ---- guardrail probe: pace toward >= 8 filled trades --------------------
  // Final window is 72 bars; if by bar 24/36/48/60 the fill count is behind
  // pace, take one small probe in the best-scoring non-benched asset we do
  // not already hold (or a core asset), sized to matter little if wrong.
  const pending = ordersSent - trades - rejected;
  if ([24, 36, 48, 60].includes(tradedBars) && trades + pending + orders.length < 8 && buyBudget >= PROBE_USDC) {
    const ranked = [...feats].sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
    const cand = ranked.find((f) => !held.has(f.sym) && !exiting.has(f.sym) && (benchUntil.get(f.sym) ?? -1) <= seq && f.close > 0)
      ?? ranked.find((f) => CORE.has(f.sym) && !exiting.has(f.sym) && f.close > 0);
    if (cand) {
      orders.push({ side: 'buy', client_id: nextId(cand.sym, 'buy'), symbol: cand.sym, notional_quote_units: BigInt(PROBE_USDC * quoteScale).toString(), max_slippage_bps: BUY_SLIP_BPS });
      probeSeq.set(cand.sym, seq);
    }
  }

  ordersSent += orders.length;
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

// ---------------------------------------------------------------- main loop
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const text = line.trim();
  if (!text) continue;
  const msg = JSON.parse(text) as Hello | Batch | Done;
  if (msg.type === 'hello') {
    hello = msg;
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of msg.symbols) { scales.set(s.symbol, s); closes.set(s.symbol, []); }
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars) {
      const h = closes.get(bar.symbol);
      if (h) h.push(price(bar.symbol, bar.c));
    }
    for (const fill of msg.fills) {
      if (fill.status !== 'filled') { rejected++; continue; }
      trades++;
      if (fill.side === 'buy') {
        if (!entrySeq.has(fill.symbol)) entrySeq.set(fill.symbol, msg.seq);
        if (!peakPnl.has(fill.symbol)) peakPnl.set(fill.symbol, 0);
      } else {
        const reason = sellReason.get(fill.client_id) ?? 'rebalance';
        if (reason === 'cut') benchUntil.set(fill.symbol, msg.seq + BENCH_CUT);
        else if (reason !== 'rebalance') benchUntil.set(fill.symbol, msg.seq + BENCH_EXIT);
        const stillHeld = msg.account.positions.some((p) => p.symbol === fill.symbol);
        if (!stillHeld) { entrySeq.delete(fill.symbol); peakPnl.delete(fill.symbol); probeSeq.delete(fill.symbol); }
      }
    }
    const orders = msg.seq < warmupBars ? [] : decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
