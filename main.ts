import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);
const FEE_RATE = 0.013;

type Tick = { slot: number; buy: boolean; sol: number; user: string; price: number };
type Tape = { createdSlot: number | null; trades: Tick[]; entries: number; lastExitSlot: number; touched: boolean };
type Held = { openedSlot: number; costSol: number; peakValueSol: number; exitSent: boolean; kind: 'q' | 's' };

const CFG = {
  window: 12,
  // quality: selective but not impossible
  qMinAge: 150,
  qMinNetSol: 4.0,
  qMinBuys: 10,
  qMinBuyers: 8,
  qMinPriceUp: 0.05,
  qMaxPriceUp: 0.20,
  qNearHigh: 0.995,
  qMaxTopBuyerShare: 0.28,
  qMinRqSol: 8,
  qMaxRqSol: 70,
  qEntrySol: 5.0,
  qTakeProfit: 0.18,
  qStopLoss: 0.04,
  qTrailArm: 0.10,
  qTrail: 0.10,
  qMaxHold: 120,
  // scouts
  sEntrySol: 0.011,
  sMaxHold: 5,
  minBuySol: 0.011,
  buySlipBps: 600,
  qBuySlipBps: 500,
  sellSlipBps: 5000,
  cooldownSlots: 40,
  maxEntriesPerCoin: 1,
  maxOpen: 1,
  targetMints: 30, // minimum required; we'll do a bit more
  targetFills: 100,
  paceSeconds: 21_600,
} as const;

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const myMints = new Set<Pubkey>();
let t0: number | null = null;
let t1: number | null = null;
let totalFills = 0;
let qEntries = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) { t = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e9, touched: false }; tapes.set(mint, t); }
  return t;
}
function lamportsSol(x: bigint | string | number): number { return Number(BigInt(x)) / LAMPORTS; }
function solLamports(x: number): bigint { return BigInt(Math.floor(x * LAMPORTS)); }
function mark(state: BotState, mint: Pubkey) {
  const c = state.curves.get(mint);
  if (!c) return null;
  const vq = Number(c.virtual_quote_reserves); const vt = Number(c.virtual_token_reserves);
  if (vt <= 0) return null;
  return { rqSol: Number(c.real_quote_reserves) / LAMPORTS, vq, vt, complete: c.complete };
}
function estSell(tokens: bigint, vq: number, vt: number, txFeeSol: number): number {
  const t = Number(tokens); if (t <= 0 || vt <= 0) return 0;
  const q = (t * vq) / (vt + t);
  return (q / LAMPORTS) * (1 - FEE_RATE) - txFeeSol;
}
function pendingByMint(state: BotState) {
  const m = new Map<Pubkey, { b: number; s: number }>();
  for (const po of state.pending.values()) {
    const e = m.get(po.order.mint) ?? { b: 0, s: 0 };
    if (po.order.side === 'buy') e.b++; else e.s++; m.set(po.order.mint, e);
  }
  return m;
}
function prune(t: Tape, now: number) {
  const keepFrom = now - CFG.window - 10;
  let cut = 0; while (cut < t.trades.length && t.trades[cut]!.slot <= keepFrom) cut++;
  if (cut > 0) t.trades.splice(0, cut);
}
function stats(t: Tape, now: number) {
  const from = now - CFG.window;
  let buySol = 0, sellSol = 0, buys = 0, start = -1, last = 0, high = 0;
  const buyers = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) { start = tr.price; continue; }
    if (start < 0) start = tr.price;
    if (tr.buy) { buySol += tr.sol; buys++; buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol); }
    else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  let top = 0; for (const v of buyers.values()) if (v > top) top = v;
  const up = start > 0 ? last / start - 1 : -1;
  return { net: buySol - sellSol, buySol, sellSol, buys, buyers: buyers.size, up, near: high > 0 ? last / high : 0, topShare: buySol > 0 ? top / buySol : 1 };
}
function qOk(t: Tape, now: number, rqSol: number) {
  if (t.createdSlot === null) return false;
  if (now - t.createdSlot < CFG.qMinAge) return false;
  if (rqSol < CFG.qMinRqSol || rqSol > CFG.qMaxRqSol) return false;
  const s = stats(t, now);
  if (s.buys < CFG.qMinBuys || s.buyers < CFG.qMinBuyers) return false;
  if (s.net < CFG.qMinNetSol) return false;
  if (s.up < CFG.qMinPriceUp || s.up > CFG.qMaxPriceUp) return false;
  if (s.near < CFG.qNearHigh) return false;
  if (s.topShare > CFG.qMaxTopBuyerShare) return false;
  if (s.buySol > 0 && s.sellSol > s.buySol * 0.20) return false;
  return true;
}
function paceRatio() { if (t0 === null || t1 === null) return 0; return Math.min(1, Math.max(0, t1 - t0) / CFG.paceSeconds); }
function record(state: BotState, batch: Batch) {
  for (const f of batch.fills) { if (f.status === 'filled' && !f.client_id.startsWith('_')) { myMints.add(f.mint); totalFills++; } }
  for (const e of batch.events) {
    if (e.block_time !== null) { if (t0 === null) t0 = e.block_time; if (t1 === null || e.block_time > t1) t1 = e.block_time; }
    if (e.event === 'CreateEvent') tapeOf(e.mint).createdSlot = e.slot;
    else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint); t.touched = true;
      t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
    }
  }
  for (const [mint, t] of tapes) {
    if (t.touched) { prune(t, batch.slot); t.touched = false; }
    const c = state.curves.get(mint);
    if (c?.complete && !state.positions.has(mint) && !held.has(mint) && t.trades.length === 0) tapes.delete(mint);
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    record(state, batch);
    const now = batch.slot;
    const tx = lamportsSol(state.txFeeLamports());
    const pending = pendingByMint(state);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      const pend = pending.get(mint);
      if (!pos) { if (!pend) { tapeOf(mint).lastExitSlot = now; held.delete(mint); } continue; }
      if (!curve || curve.complete) { held.delete(mint); continue; }
      const mp = mark(state, mint); if (!mp) continue;
      const value = estSell(pos.token_amount, mp.vq, mp.vt, tx);
      const cost = lamportsSol(pos.cost_lamports);
      h.costSol = cost;
      if (value > h.peakValueSol) h.peakValueSol = value;
      const draw = h.peakValueSol > 0 ? 1 - value / h.peakValueSol : 0;
      let exit = h.exitSent;
      if (h.kind === 's') {
        if (!exit && now - h.openedSlot >= CFG.sMaxHold) exit = true;
      } else {
        if (!exit && cost > 0 && value >= cost * (1 + CFG.qTakeProfit)) exit = true;
        if (!exit && cost > 0 && value <= cost * (1 - CFG.qStopLoss)) exit = true;
        if (!exit && h.peakValueSol >= cost * (1 + CFG.qTrailArm) && draw >= CFG.qTrail) exit = true;
        if (!exit && now - h.openedSlot >= CFG.qMaxHold) exit = true;
        if (!exit) {
          const s = stats(tapeOf(mint), now);
          if (now - h.openedSlot > 8 && s.net < -0.8 && value < cost * 1.01) exit = true;
          if (now - h.openedSlot > 6 && s.up < -0.05 && s.near < 0.96) exit = true;
        }
      }
      if (!exit) continue;
      h.exitSent = true;
      if (pend?.s) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: CFG.sellSlipBps });
    }

    let free = lamportsSol(state.freeCashLamports());
    const traded: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) { if (seen.has(e.mint)) continue; seen.add(e.mint); traded.push(e.mint); }
    const pace = paceRatio();
    const needMints = Math.ceil(CFG.targetMints * Math.min(1, pace + 0.08));
    const needFills = Math.ceil(CFG.targetFills * Math.min(1, pace + 0.05));
    const quotasDone = myMints.size >= CFG.targetMints && totalFills >= CFG.targetFills;

    // Scouts for quotas (cheap, 0.011 SOL)
    if (held.size < CFG.maxOpen && orders.length < cap && !quotasDone && (myMints.size < needMints || totalFills < needFills) && pace > 0.02) {
      let bestS: { mint: Pubkey; score: number; amt: number } | null = null;
      for (const mint of traded) {
        const curve = state.curves.get(mint); if (!curve || curve.complete) continue;
        const pend = pending.get(mint); if (pend && (pend.b > 0 || pend.s > 0)) continue;
        if (held.has(mint)) continue;
        const mp = mark(state, mint); if (!mp || mp.rqSol < 1) continue;
        const t = tapeOf(mint);
        const isNew = !myMints.has(mint);
        if (isNew) { if (t.entries >= 1) continue; }
        else {
          if (myMints.size < needMints) continue;
          if (t.entries >= 3 || now - t.lastExitSlot < CFG.cooldownSlots) continue;
        }
        const s = stats(t, now);
        if (t.trades.length < 2) continue;
        const score = (isNew ? 1000 : 0) + s.net + s.near * 2 + s.buyers * 0.1;
        const capBuy = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amt = Math.min(CFG.sEntrySol, capBuy);
        if (amt > free - tx) amt = free - tx;
        if (amt < CFG.minBuySol) continue;
        if (!bestS || score > bestS.score) bestS = { mint, score, amt };
      }
      if (bestS) {
        orders.push({ side: 'buy', mint: bestS.mint, quote_lamports: solLamports(bestS.amt), max_slippage_bps: 1500 });
        const t = tapeOf(bestS.mint);
        held.set(bestS.mint, { openedSlot: now, costSol: bestS.amt + tx, peakValueSol: 0, exitSent: false, kind: 's' });
        t.entries++;
        free -= bestS.amt + tx;
      }
    }

    // Quality entries - opportunistic, but only when quotas are on track
    const canQuality = quotasDone || (myMints.size >= needMints && totalFills >= needFills - 10);
    if (held.size < CFG.maxOpen && orders.length < cap && canQuality && qEntries < 2) {
      const reserve = quotasDone ? 0 : Math.max(0, (CFG.targetMints - myMints.size)) * 0.015;
      let best: { mint: Pubkey; score: number; amt: number } | null = null;
      for (const mint of traded) {
        const curve = state.curves.get(mint); if (!curve || curve.complete) continue;
        const pend = pending.get(mint); if (pend && (pend.b > 0 || pend.s > 0)) continue;
        if (held.has(mint) || myMints.has(mint)) continue;
        const mp = mark(state, mint); if (!mp) continue;
        const t = tapeOf(mint);
        if (t.entries >= 1) continue;
        if (!qOk(t, now, mp.rqSol)) continue;
        const s = stats(t, now);
        const score = s.net * 4 + s.buyers * 1.5 + s.buySol * 0.1 + s.near * 20 - s.up * 10 - s.topShare * 6;
        const capBuy = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amt = Math.min(CFG.qEntrySol, capBuy);
        if (amt > free - tx - reserve) amt = free - tx - reserve;
        if (amt < 0.1) continue;
        if (!best || score > best.score) best = { mint, score, amt };
      }
      if (best) {
        orders.push({ side: 'buy', mint: best.mint, quote_lamports: solLamports(best.amt), max_slippage_bps: CFG.qBuySlipBps });
        const t = tapeOf(best.mint);
        held.set(best.mint, { openedSlot: now, costSol: best.amt + tx, peakValueSol: 0, exitSent: false, kind: 'q' });
        t.entries++;
        qEntries++;
      }
    }

    return orders;
  },
});
