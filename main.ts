// Quiet Dipper — a selective, capital-preservation paper-trading bot for the
// pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Wire protocol, in one breath: the harness sends one JSON object per line on
// stdin — a hello first, then a batch per slot carrying that slot's events,
// marks, fills and the account — and this bot answers every batch with exactly
// one JSON line on stdout: {"type":"reply","seq":<echoed>,"orders":[...]}.
// A done line ends the run and gets no reply. Orders decided on slot s fill
// about two slots later, so chasing a price that is already vertical means
// buying the top of somebody else's exit. This bot therefore never chases.
//
// What it does instead, in plain terms:
//   * Main entries only on seasoned curves (old enough to have survived the
//     launch scrum, deep enough in real SOL reserve that a small order barely
//     moves the price) whose price sits well below its own peak, has stopped
//     falling, has bounced off a recent low, and is seeing net buying flow.
//   * Tiny probe entries (just above the 0.01 SOL round-trip floor) on
//     reasonably liquid curves, paced out, purely so the distinct-mints
//     guardrail is met cheaply even if main setups stay scarce.
//   * Exits are mechanical: take-profit, stop-loss, a trailing stop once a
//     position has run, a time stop, and a liquidity-collapse exit.
//   * Stakes are a small fraction of the bankroll, open exposure is capped,
//     and an equity brake shrinks then stops new entries after drawdown.
//
// Everything is deterministic: no clock, no randomness, no network, no
// dependencies. Slot numbers from the batches are the only notion of time.

const LAMPORTS = 1_000_000_000;

// ---- strategy knobs (few, round, deliberately not curve-fit) ----
const MAIN_STAKE_SOL = 0.06; // ~0.6% of a 10 SOL bankroll per main entry
const PROBE_STAKE_SOL = 0.011; // just over the 0.01 SOL round-trip floor
const MAIN_MIN_AGE_SLOTS = 8_000;
const PROBE_MIN_AGE_SLOTS = 1_500;
const MAIN_MIN_RESERVE_SOL = 6;
const MAIN_MAX_RESERVE_SOL = 70; // near-complete curves are someone else's exit
const PROBE_MIN_RESERVE_SOL = 1.6;
const MAIN_MIN_TRADES = 80;
const PROBE_MIN_TRADES = 25;
const DIP_CEILING = 0.72; // main price must be at most 72% of its peak
const DIP_FLOOR = 0.35; // ...but not a corpse: at least 35% of peak
const BOUNCE_MIN = 1.1; // and at least 10% off the recent low
const FLOW_BUY_SHARE_MIN = 0.6;
const TAKE_PROFIT = 1.5;
const STOP_LOSS = 0.9;
const TRAIL_ARM = 1.2; // trailing stop arms after +20%
const TRAIL_GIVEBACK = 0.85; // exit 15% below the position's best mark
const PROBE_TAKE_PROFIT = 1.1;
const PROBE_STOP_LOSS = 0.92;
const MAIN_TIME_STOP_SLOTS = 30_000;
const PROBE_TIME_STOP_SLOTS = 2_500;
const PROBE_TARGET_DISTINCT = 22; // guardrail is 20; keep a small margin
const PROBE_PACING_SLOTS = 2_000;
const MAIN_PACING_SLOTS = 500;
const REENTRY_COOLDOWN_SLOTS = 8_000;
const MAX_ENTRIES_PER_MINT = 2;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 4_000; // exits should fill; price is secondary

interface CurveWatch {
  bornSlot: number;
  lastTradeSlot: number;
  trades: number;
  price: number; // lamports per token unit, from virtual reserves
  peakPrice: number;
  realReserveSol: number;
  complete: boolean;
  flowBuy: number; // decayed SOL of recent buys
  flowSell: number; // decayed SOL of recent sells
  flowSlot: number;
  checkpoints: Array<{ slot: number; price: number }>;
}

interface HeldInfo {
  kind: 'main' | 'probe';
  sinceSlot: number;
  bestRatio: number; // best mark / entry-cost ratio seen
}

interface PendingInfo {
  mint: string;
  side: 'buy' | 'sell';
  kind: 'main' | 'probe';
}

const curves = new Map<string, CurveWatch>();
const held = new Map<string, HeldInfo>();
const pending = new Map<string, PendingInfo>();
const pendingMints = new Set<string>();
const distinctBought = new Set<string>();
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const kindByMint = new Map<string, 'main' | 'probe'>();

let capitalLamports = 10 * LAMPORTS;
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let txFeeLamports = 105_000;
let cashLamports = capitalLamports;
let positions: Array<{ mint: string; tokens: number; tokenText: string; cost: number }> = [];
let firstSlot = -1;
let lastMainSlot = -1_000_000;
let lastProbeSlot = -1_000_000;
let orderCounter = 0;
let peakEquity = capitalLamports;
let equityNow = capitalLamports;

function watchFor(mint: string, slot: number): CurveWatch {
  let w = curves.get(mint);
  if (!w) {
    w = {
      bornSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      price: 0,
      peakPrice: 0,
      realReserveSol: 0,
      complete: false,
      flowBuy: 0,
      flowSell: 0,
      flowSlot: slot,
      checkpoints: [],
    };
    curves.set(mint, w);
  }
  return w;
}

function noteReserves(w: CurveWatch, slot: number, vQuote: string, vToken: string, rQuote: string): void {
  const vt = Number(vToken);
  if (vt > 0) {
    w.price = Number(vQuote) / vt;
    if (w.price > w.peakPrice) w.peakPrice = w.price;
  }
  w.realReserveSol = Number(rQuote) / LAMPORTS;
  const last = w.checkpoints[w.checkpoints.length - 1];
  if (w.price > 0 && (!last || slot - last.slot >= 250)) {
    w.checkpoints.push({ slot, price: w.price });
    while (w.checkpoints.length > 48) w.checkpoints.shift();
  }
}

function decayFlow(w: CurveWatch, slot: number): void {
  const gap = slot - w.flowSlot;
  if (gap > 0) {
    const keep = Math.exp(-gap / 2_000);
    w.flowBuy *= keep;
    w.flowSell *= keep;
    w.flowSlot = slot;
  }
}

function recentLow(w: CurveWatch, slot: number): number {
  let low = w.price;
  for (const cp of w.checkpoints) {
    if (slot - cp.slot <= 8_000 && cp.price < low) low = cp.price;
  }
  return low;
}

function priceAgo(w: CurveWatch, slot: number, back: number): number {
  let best = 0;
  let bestDist = Infinity;
  for (const cp of w.checkpoints) {
    const dist = Math.abs(slot - back - cp.slot);
    if (dist < bestDist) {
      bestDist = dist;
      best = cp.price;
    }
  }
  return best;
}

function brakeFactor(): number {
  // Equity brake: halve stakes after a 3% peak-to-now dip, stop main entries
  // after 6%, stop everything after 10%. With tiny stakes this rarely bites;
  // it exists so a bad window cannot compound.
  if (peakEquity <= 0) return 1;
  const dd = 1 - equityNow / peakEquity;
  if (dd >= 0.1) return 0;
  if (dd >= 0.06) return 0.25;
  if (dd >= 0.03) return 0.5;
  return 1;
}

function committedCount(): number {
  const mints = new Set<string>(positions.map((p) => p.mint));
  for (const info of pending.values()) if (info.side === 'buy') mints.add(info.mint);
  return mints.size;
}

function freeCash(): number {
  let free = cashLamports;
  for (const info of pending.values()) {
    free -= txFeeLamports;
    if (info.side === 'buy') free -= pendingBuyAmount.get(info.mint) ?? 0;
  }
  return free;
}

const pendingBuyAmount = new Map<string, number>();

interface OutOrder {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderCounter += 1;
  return `qd${orderCounter}`;
}

function decideExits(slot: number, orders: OutOrder[]): void {
  for (const pos of positions) {
    const w = curves.get(pos.mint);
    if (!w || w.complete || w.price <= 0 || pos.tokens <= 0) continue;
    if (pendingMints.has(pos.mint)) continue;
    const info = held.get(pos.mint) ?? { kind: 'main' as const, sinceSlot: slot, bestRatio: 1 };
    held.set(pos.mint, info);
    const entryPrice = pos.cost / pos.tokens;
    const ratio = entryPrice > 0 ? w.price / entryPrice : 1;
    if (ratio > info.bestRatio) info.bestRatio = ratio;
    const age = slot - info.sinceSlot;
    decayFlow(w, slot);
    const netFlow = w.flowBuy - w.flowSell;

    let exit = false;
    if (info.kind === 'probe') {
      exit =
        ratio >= PROBE_TAKE_PROFIT ||
        ratio <= PROBE_STOP_LOSS ||
        age >= PROBE_TIME_STOP_SLOTS ||
        w.realReserveSol < 0.8;
    } else {
      exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (info.bestRatio >= TRAIL_ARM && ratio <= info.bestRatio * TRAIL_GIVEBACK) ||
        age >= MAIN_TIME_STOP_SLOTS ||
        w.realReserveSol < 1 ||
        (ratio < 0.97 && netFlow < -0.6) ||
        (age > 3_000 && slot - w.lastTradeSlot > 3_000 && ratio < 1.05);
    }
    if (!exit) continue;
    const id = nextId();
    orders.push({
      side: 'sell',
      client_id: id,
      mint: pos.mint,
      token_amount: pos.tokenText, // exact string from the account, never rounded
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { mint: pos.mint, side: 'sell', kind: info.kind });
    pendingMints.add(pos.mint);
  }
}

function mainScore(w: CurveWatch, slot: number): number {
  // Higher is a cleaner dip-bounce: deeper discount, firmer bounce, deeper
  // reserve, stronger net flow. Only used to rank same-batch candidates.
  const discount = 1 - w.price / w.peakPrice;
  const bounce = w.price / Math.max(recentLow(w, slot), 1e-18) - 1;
  const depth = Math.min(w.realReserveSol, 40) / 40;
  const flow = Math.min(Math.max(w.flowBuy - w.flowSell, 0), 2) / 2;
  return discount * 2 + bounce + depth + flow;
}

function eligibleBase(mint: string, w: CurveWatch, slot: number): boolean {
  if (w.complete || w.price <= 0 || w.peakPrice <= 0) return false;
  if (pendingMints.has(mint)) return false;
  if (positions.some((p) => p.mint === mint)) return false;
  if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) return false;
  if (slot < (cooldownUntil.get(mint) ?? -1)) return false;
  if (slot - w.lastTradeSlot > 750) return false; // must be trading right now
  return true;
}

function decideEntries(slot: number, traded: string[], orders: OutOrder[]): void {
  const brake = brakeFactor();
  if (brake <= 0) return;
  const room = maxOpenPositions - committedCount();
  if (room <= 0) return;

  // --- main dip-bounce entries ---
  if (brake > 0.25 && slot - lastMainSlot >= MAIN_PACING_SLOTS && orders.length < maxOrdersPerBatch) {
    const candidates: Array<{ mint: string; w: CurveWatch; score: number }> = [];
    for (const mint of traded) {
      const w = curves.get(mint);
      if (!w || !eligibleBase(mint, w, slot)) continue;
      if (slot - w.bornSlot < MAIN_MIN_AGE_SLOTS) continue;
      if (w.trades < MAIN_MIN_TRADES) continue;
      if (w.realReserveSol < MAIN_MIN_RESERVE_SOL || w.realReserveSol > MAIN_MAX_RESERVE_SOL) continue;
      const ofPeak = w.price / w.peakPrice;
      if (ofPeak > DIP_CEILING || ofPeak < DIP_FLOOR) continue;
      const low = recentLow(w, slot);
      if (low <= 0 || w.price < low * BOUNCE_MIN) continue;
      decayFlow(w, slot);
      const flowTotal = w.flowBuy + w.flowSell;
      if (flowTotal <= 0 || w.flowBuy / flowTotal < FLOW_BUY_SHARE_MIN) continue;
      if (w.flowBuy - w.flowSell < 0.25) continue;
      const ago = priceAgo(w, slot, 750);
      if (ago > 0) {
        const drift = w.price / ago;
        if (drift < 0.99 || drift > 1.22) continue; // still falling, or vertical
      }
      candidates.push({ mint, w, score: mainScore(w, slot) });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    const pick = candidates[0];
    if (pick) {
      const capLamports = Math.floor(pick.w.realReserveSol * LAMPORTS * 0.009);
      const stake = Math.min(Math.floor(MAIN_STAKE_SOL * LAMPORTS * brake), capLamports);
      if (stake >= 0.02 * LAMPORTS && freeCash() >= stake + txFeeLamports) {
        const id = nextId();
        orders.push({
          side: 'buy',
          client_id: id,
          mint: pick.mint,
          quote_lamports: String(stake),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(id, { mint: pick.mint, side: 'buy', kind: 'main' });
        pendingMints.add(pick.mint);
        pendingBuyAmount.set(pick.mint, stake);
        kindByMint.set(pick.mint, 'main');
        lastMainSlot = slot;
      }
    }
  }

  // --- probe entries for the distinct-mints guardrail ---
  const projectedDistinct =
    distinctBought.size +
    [...pending.values()].filter((i) => i.side === 'buy' && !distinctBought.has(i.mint)).length;
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  // The final window is far shorter than a dev day, so probe urgency is tied
  // to elapsed slots: behind schedule on distinct mints means looser, faster
  // probes; ahead of schedule means probes stay picky.
  const behindSchedule = distinctBought.size < Math.min(20, elapsed / 4_000);
  const urgent = elapsed > 30_000 && distinctBought.size < 20;
  const pacing = urgent ? 1_000 : behindSchedule ? 1_500 : PROBE_PACING_SLOTS;
  if (
    projectedDistinct < PROBE_TARGET_DISTINCT &&
    slot - lastProbeSlot >= pacing &&
    committedCount() <= maxOpenPositions - 2 && // keep room for main setups
    orders.length < maxOrdersPerBatch
  ) {
    const candidates: Array<{ mint: string; w: CurveWatch }> = [];
    for (const mint of traded) {
      if (distinctBought.has(mint)) continue;
      const w = curves.get(mint);
      if (!w || !eligibleBase(mint, w, slot)) continue;
      // Never let a probe squat on a curve that could qualify as a main entry.
      if (slot - w.bornSlot >= MAIN_MIN_AGE_SLOTS && w.realReserveSol >= MAIN_MIN_RESERVE_SOL) continue;
      if (slot - w.bornSlot < (urgent ? 750 : PROBE_MIN_AGE_SLOTS)) continue;
      if (w.trades < (urgent ? 12 : PROBE_MIN_TRADES)) continue;
      if (w.realReserveSol < PROBE_MIN_RESERVE_SOL || w.realReserveSol > MAIN_MAX_RESERVE_SOL) continue;
      if (w.price / w.peakPrice > 0.85) continue; // not at the highs
      decayFlow(w, slot);
      const flowTotal = w.flowBuy + w.flowSell;
      if (!urgent && (flowTotal <= 0 || w.flowBuy / flowTotal < 0.55)) continue;
      if (w.flowBuy - w.flowSell < 0) continue;
      candidates.push({ mint, w });
    }
    // Prefer mid-depth curves: deep enough to exit, not the main-entry pool.
    candidates.sort(
      (a, b) =>
        Math.abs(a.w.realReserveSol - 3) - Math.abs(b.w.realReserveSol - 3) ||
        (a.mint < b.mint ? -1 : 1),
    );
    const pick = candidates[0];
    if (pick) {
      const capLamports = Math.floor(pick.w.realReserveSol * LAMPORTS * 0.009);
      const stake = Math.min(Math.floor(PROBE_STAKE_SOL * LAMPORTS), capLamports);
      if (stake >= 0.0105 * LAMPORTS && freeCash() >= stake + txFeeLamports) {
        const id = nextId();
        orders.push({
          side: 'buy',
          client_id: id,
          mint: pick.mint,
          quote_lamports: String(stake),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(id, { mint: pick.mint, side: 'buy', kind: 'probe' });
        pendingMints.add(pick.mint);
        pendingBuyAmount.set(pick.mint, stake);
        kindByMint.set(pick.mint, 'probe');
        lastProbeSlot = slot;
      }
    }
  }
}

function handleBatch(msg: any): OutOrder[] {
  const slot: number = msg.slot;
  if (firstSlot < 0) firstSlot = slot;

  for (const fill of msg.fills ?? []) {
    const info = pending.get(fill.client_id);
    if (info) {
      pending.delete(fill.client_id);
      pendingMints.delete(info.mint);
      pendingBuyAmount.delete(info.mint);
      if (fill.status === 'filled' && info.side === 'buy') {
        entriesPerMint.set(info.mint, (entriesPerMint.get(info.mint) ?? 0) + 1);
        if (Number(fill.quote_lamports) >= 0.01 * LAMPORTS) distinctBought.add(info.mint);
        if (!held.has(info.mint)) {
          held.set(info.mint, { kind: info.kind, sinceSlot: slot, bestRatio: 1 });
        }
      }
      if (fill.status === 'filled' && info.side === 'sell') {
        held.delete(info.mint);
        cooldownUntil.set(info.mint, slot + REENTRY_COOLDOWN_SLOTS);
      }
      if (fill.status !== 'filled' && info.side === 'buy') {
        cooldownUntil.set(info.mint, slot + 500);
      }
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      // Harness close (complete / flatten / writeoff): forget the position.
      held.delete(fill.mint);
      cooldownUntil.set(fill.mint, slot + REENTRY_COOLDOWN_SLOTS);
    }
  }

  cashLamports = Number(msg.account?.cash_lamports ?? cashLamports);
  positions = (msg.account?.positions ?? [])
    .map((p: any) => ({
      mint: p.mint as string,
      tokens: Number(p.token_amount),
      tokenText: String(p.token_amount),
      cost: Number(p.cost_lamports),
    }))
    .filter((p: any) => p.tokens > 0);
  for (const pos of positions) {
    if (!held.has(pos.mint)) {
      held.set(pos.mint, {
        kind: kindByMint.get(pos.mint) ?? 'main',
        sinceSlot: slot,
        bestRatio: 1,
      });
    }
  }

  for (const mark of msg.marks ?? []) {
    const w = watchFor(mark.mint, slot);
    noteReserves(w, mark.slot ?? slot, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
  }

  const traded: string[] = [];
  const tradedSeen = new Set<string>();
  for (const e of msg.events ?? []) {
    if (e.event === 'CreateEvent') {
      const w = watchFor(e.mint, e.slot ?? slot);
      w.bornSlot = e.slot ?? slot;
      noteReserves(w, slot, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'TradeEvent') {
      const w = watchFor(e.mint, e.slot ?? slot);
      w.trades += 1;
      w.lastTradeSlot = e.slot ?? slot;
      decayFlow(w, slot);
      const sol = Number(e.sol_amount) / LAMPORTS;
      if (e.is_buy) w.flowBuy += sol;
      else w.flowSell += sol;
      noteReserves(w, slot, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
      if (!tradedSeen.has(e.mint)) {
        tradedSeen.add(e.mint);
        traded.push(e.mint);
      }
    } else if (e.event === 'CompleteEvent') {
      const w = watchFor(e.mint, e.slot ?? slot);
      w.complete = true;
    }
  }

  // Mark-to-market equity for the brake.
  let equity = cashLamports;
  for (const pos of positions) {
    const w = curves.get(pos.mint);
    equity += w && w.price > 0 ? pos.tokens * w.price : pos.cost;
  }
  equityNow = equity;
  if (equity > peakEquity) peakEquity = equity;

  const orders: OutOrder[] = [];
  decideExits(slot, orders);
  if (orders.length < maxOrdersPerBatch) decideEntries(slot, traded, orders);
  return orders.slice(0, maxOrdersPerBatch);
}

function handleHello(msg: any): void {
  capitalLamports = Number(msg.capital?.lamports ?? capitalLamports);
  cashLamports = capitalLamports;
  peakEquity = capitalLamports;
  equityNow = capitalLamports;
  maxOpenPositions = msg.caps?.max_open_positions ?? maxOpenPositions;
  maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
  const base = Number(msg.fees?.base_fee_lamports ?? 5_000);
  const priority = Number(msg.fees?.priority_fee_lamports ?? 100_000);
  txFeeLamports = base + priority;
}

// ---- stdin line loop: one reply line per batch, echoing seq ----
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === 'hello') {
      handleHello(msg);
    } else if (msg.type === 'batch') {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      // No reply to done; the run is over.
    }
  }
});
