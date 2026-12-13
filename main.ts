// Pump.fun paper sprint bot (agent-fun/replay/v2), self-contained.
//
// Idea: scalp very young bonding-curve coins only after broad, distinct-wallet
// buy flow has shown up, the creator has not sold, and sell pressure is still
// small.  One attempt per mint, at most five open positions, small size capped
// well under the harness order cap, quick profit taking with a trailing exit
// for runners, a hard stop, a time stop, and immediate exits on creator
// selling or a clear flow reversal.  Thresholds relax only when the trade
// pace is behind what the distinct-mint guardrail needs.
//
// Protocol: NDJSON on stdin (hello, batch..., done); one reply line per batch
// on stdout echoing the batch seq, carrying that batch's orders.  Everything
// is deterministic: time comes from slots / block times in the batches.

type Json = Record<string, unknown>;

const LAMPORTS = 1e9;

// ---- strategy parameters -------------------------------------------------
const P = {
  maxPositions: 5,
  targetSol: 0.35, // desired buy size before the reserve cap
  reserveFrac: 0.008, // 0.8% of real SOL reserve (harness cap is 1%)
  minBuySol: 0.03,
  minAgeSec: 12,
  maxAgeSec: 600,
  minDistinctBuyers: 18,
  minBuys: 22,
  maxSellFrac: 0.2, // lifetime sell SOL / buy SOL
  maxSellerRatio: 0.4, // distinct sellers / distinct buyers
  minVirtualSol: 34, // curve has actually moved up from its ~30 SOL start
  maxVirtualSol: 130, // ...but is not already extended
  minRealSol: 3,
  maxRealSol: 90,
  recentSec: 25,
  minRecentBuySol: 2.0,
  minRecentBuyers: 9,
  maxRecentSellFrac: 0.3,
  maxTopBuyerFrac: 0.4, // one wallet must not be the whole bid
  maxRecentPump: 0.55, // price gain over the recent window; do not chase
  takeProfit: 0.09, // net of estimated exit fee/impact
  trailArm: 0.07,
  trailGiveback: 0.04,
  hardStop: -0.07,
  timeStopSec: 55,
  staleSec: 30,
  buySlippageBps: 2500,
  sellSlippageBps: 5000,
};

interface Trade {
  t: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  creator: string;
  bornAt: number; // seconds, -1 when creation was not seen
  trades: Trade[];
  buyers: Map<string, number>; // wallet -> buy SOL
  sellers: Set<string>;
  buySol: number;
  sellSol: number;
  buyCount: number;
  creatorSold: boolean;
  completed: boolean;
  virtualSol: number;
  virtualTok: number;
  realSol: number;
  lastTradeAt: number;
  lastWasBuy: boolean;
  priceHist: { t: number; price: number }[];
}

interface Position {
  mint: string;
  tokens: number;
  costSol: number;
  openedAt: number;
  peakNet: number;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuys = new Map<string, number>(); // client_id -> decided time
const tried = new Set<string>();
let orderSeq = 0;
let nowSec = 0;
let firstBatchAt = -1;
let buysPlaced = 0;
let cashSol = 10;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(n) ? n : 0;
}

function eventTime(e: Json, slot: number): number {
  const bt = e["block_time"];
  if (typeof bt === "number" && bt > 0) return bt;
  const ts = num(e["timestamp"]);
  if (ts > 0) return ts;
  return slot * 0.4;
}

function getCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: "",
      bornAt: -1,
      trades: [],
      buyers: new Map(),
      sellers: new Set(),
      buySol: 0,
      sellSol: 0,
      buyCount: 0,
      creatorSold: false,
      completed: false,
      virtualSol: 0,
      virtualTok: 0,
      realSol: 0,
      lastTradeAt: 0,
      lastWasBuy: false,
      priceHist: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function price(c: Coin): number {
  return c.virtualTok > 0 ? c.virtualSol / c.virtualTok : 0;
}

// Estimated net return if the whole position were sold right now: curve
// impact of our own tokens, ~1.25% protocol+creator fee, and the tx fee.
function netReturn(c: Coin, pos: Position): number {
  if (pos.costSol <= 0 || c.virtualTok <= 0) return 0;
  const gross = (c.virtualSol * pos.tokens) / (c.virtualTok + pos.tokens);
  const net = gross * 0.9875 - 0.00011;
  return net / pos.costSol - 1;
}

function recentFlow(c: Coin, secs: number): { buy: number; sell: number; buyers: Set<string>; sellers: Set<string> } {
  const out = { buy: 0, sell: 0, buyers: new Set<string>(), sellers: new Set<string>() };
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const tr = c.trades[i];
    if (tr.t < nowSec - secs) break;
    if (tr.buy) {
      out.buy += tr.sol;
      out.buyers.add(tr.user);
    } else {
      out.sell += tr.sol;
      out.sellers.add(tr.user);
    }
  }
  return out;
}

function priceAgo(c: Coin, secs: number): number {
  let p = 0;
  for (const h of c.priceHist) {
    if (h.t <= nowSec - secs) p = h.price;
    else break;
  }
  return p;
}

// Entry thresholds start strict and relax only when the trade pace is behind
// what the 20-distinct-mint guardrail needs in a 6h window: level 1 after
// 1.5h with under 9 buys, level 2 after 3.5h with under 18, level 3 after
// 4.5h with under 22.  Creator-not-sold and broad flow are never dropped.
function relaxLevel(): number {
  if (firstBatchAt < 0) return 0;
  const elapsedH = (nowSec - firstBatchAt) / 3600;
  if (elapsedH > 4.5 && buysPlaced < 22) return 3;
  if (elapsedH > 3.5 && buysPlaced < 18) return 2;
  if (elapsedH > 1.5 && buysPlaced < 9) return 1;
  return 0;
}

function entryScore(c: Coin): number {
  // Returns -1 for no entry, else a ranking score (higher first).
  if (c.bornAt < 0 || c.completed || c.creatorSold) return -1;
  if (tried.has(c.mint) || positions.has(c.mint)) return -1;
  const age = nowSec - c.bornAt;
  const relax = relaxLevel();
  const minAge = relax >= 2 ? 6 : P.minAgeSec;
  const maxAge = relax >= 2 ? 900 : relax === 1 ? 480 : P.maxAgeSec;
  if (age < minAge || age > maxAge) return -1;
  const minBuyers = relax >= 3 ? 5 : relax >= 2 ? 6 : relax === 1 ? 9 : P.minDistinctBuyers;
  const minBuys = relax >= 3 ? 7 : relax >= 2 ? 8 : relax === 1 ? 11 : P.minBuys;
  if (c.buyers.size < minBuyers || c.buyCount < minBuys) return -1;
  if (c.buySol <= 0 || c.sellSol / c.buySol > P.maxSellFrac + relax * 0.08) return -1;
  if (c.sellers.size > Math.max(2, c.buyers.size * (P.maxSellerRatio + relax * 0.1))) return -1;
  if (c.virtualSol < P.minVirtualSol - relax * 2 || c.virtualSol > P.maxVirtualSol) return -1;
  if (c.realSol < P.minRealSol || c.realSol > P.maxRealSol) return -1;
  if (!c.lastWasBuy) return -1;
  let top = 0;
  for (const v of c.buyers.values()) if (v > top) top = v;
  if (top / c.buySol > P.maxTopBuyerFrac) return -1;
  const flow = recentFlow(c, P.recentSec);
  if (flow.buy < P.minRecentBuySol / (relax + 1)) return -1;
  if (flow.buyers.size < Math.max(3, P.minRecentBuyers - relax * 2)) return -1;
  if (flow.buy > 0 && flow.sell / flow.buy > P.maxRecentSellFrac + relax * 0.1) return -1;
  const old = priceAgo(c, P.recentSec);
  const now = price(c);
  if (old > 0 && now > 0 && now / old - 1 > P.maxRecentPump) return -1;
  // Broad flow per unit of curve size is the quality signal.
  return (flow.buyers.size * 2 + flow.buy) / Math.max(10, c.virtualSol) + c.buyers.size / 100;
}

function exitReason(c: Coin, pos: Position): string {
  const held = nowSec - pos.openedAt;
  const ret = netReturn(c, pos);
  if (ret > pos.peakNet) pos.peakNet = ret;
  if (c.completed) return "complete";
  if (c.creatorSold) return "creator-sold";
  if (ret <= P.hardStop) return "hard-stop";
  if (pos.peakNet >= P.trailArm && ret <= pos.peakNet - P.trailGiveback) return "trail";
  if (ret >= P.takeProfit) return "take-profit";
  const flow = recentFlow(c, 15);
  if (held > 10 && flow.sell > 0.6 && flow.sell > flow.buy * 1.4 && flow.sellers.size >= 3) return "flow-reversal";
  if (held >= P.timeStopSec && ret < 0.05) return "time-stop";
  if (held >= 180) return "max-hold";
  if (held > 25 && nowSec - c.lastTradeAt > P.staleSec) return "stale";
  return "";
}

function handleBatch(msg: Json): Json[] {
  const slot = num(msg["slot"]);
  const events = Array.isArray(msg["events"]) ? (msg["events"] as Json[]) : [];
  const marks = Array.isArray(msg["marks"]) ? (msg["marks"] as Json[]) : [];
  const fills = Array.isArray(msg["fills"]) ? (msg["fills"] as Json[]) : [];
  const account = (msg["account"] ?? {}) as Json;
  cashSol = num(account["cash_lamports"]) / LAMPORTS;

  const touched = new Set<string>();
  for (const e of events) {
    const t = eventTime(e, slot);
    if (t > nowSec) nowSec = t;
    const mint = String(e["mint"] ?? "");
    if (!mint) continue;
    const c = getCoin(mint);
    touched.add(mint);
    const kind = String(e["event"] ?? "");
    if (kind === "CreateEvent") {
      c.creator = String(e["creator"] ?? e["user"] ?? "");
      c.bornAt = t;
      c.virtualSol = num(e["virtual_sol_reserves"]) / LAMPORTS;
      c.virtualTok = num(e["virtual_token_reserves"]);
      c.realSol = 0;
    } else if (kind === "CompleteEvent") {
      c.completed = true;
    } else if (kind === "TradeEvent") {
      const sol = num(e["sol_amount"]) / LAMPORTS;
      const user = String(e["user"] ?? "");
      const isBuy = e["is_buy"] === true;
      if (!c.creator) c.creator = String(e["creator"] ?? "");
      c.virtualSol = num(e["virtual_sol_reserves"]) / LAMPORTS;
      c.virtualTok = num(e["virtual_token_reserves"]);
      c.realSol = num(e["real_sol_reserves"]) / LAMPORTS;
      c.lastTradeAt = t;
      c.lastWasBuy = isBuy;
      c.trades.push({ t, user, buy: isBuy, sol });
      if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
      if (isBuy) {
        c.buySol += sol;
        c.buyCount += 1;
        c.buyers.set(user, (c.buyers.get(user) ?? 0) + sol);
      } else {
        c.sellSol += sol;
        c.sellers.add(user);
        if (user && user === c.creator) c.creatorSold = true;
      }
      const p = price(c);
      if (p > 0) {
        c.priceHist.push({ t, price: p });
        if (c.priceHist.length > 400) c.priceHist.splice(0, c.priceHist.length - 400);
      }
    }
  }
  for (const m of marks) {
    const mint = String(m["mint"] ?? "");
    if (!mint) continue;
    const c = getCoin(mint);
    const vs = num(m["virtual_quote_reserves"]) / LAMPORTS;
    const vt = num(m["virtual_token_reserves"]);
    if (vs > 0 && vt > 0) {
      c.virtualSol = vs;
      c.virtualTok = vt;
    }
    const rs = num(m["real_quote_reserves"]) / LAMPORTS;
    if (rs > 0) c.realSol = rs;
  }
  if (firstBatchAt < 0 && nowSec > 0) firstBatchAt = nowSec;
  if (nowSec === 0) nowSec = slot * 0.4;

  // Fills: open/close our tracked positions.
  for (const f of fills) {
    const mint = String(f["mint"] ?? "");
    const side = String(f["side"] ?? "");
    const status = String(f["status"] ?? "");
    const cid = String(f["client_id"] ?? "");
    if (cid.startsWith("_")) {
      if (side === "sell") positions.delete(mint);
      continue;
    }
    if (side === "buy") {
      pendingBuys.delete(cid);
      if (status === "filled") {
        positions.set(mint, {
          mint,
          tokens: num(f["token_amount"]),
          costSol: (num(f["quote_lamports"]) + num(f["fee_lamports"]) + num(f["tx_fee_lamports"])) / LAMPORTS,
          openedAt: nowSec,
          peakNet: -1,
          sellPending: false,
        });
      }
    } else if (side === "sell") {
      const pos = positions.get(mint);
      if (pos) {
        pos.sellPending = false;
        if (status === "filled") positions.delete(mint);
      }
    }
  }
  // Reconcile with the account snapshot (source of truth for holdings).
  const held = Array.isArray(account["positions"]) ? (account["positions"] as Json[]) : [];
  const heldMints = new Set<string>();
  for (const h of held) {
    const mint = String(h["mint"] ?? "");
    const tokens = num(h["token_amount"]);
    if (!mint || tokens <= 0) continue;
    heldMints.add(mint);
    const pos = positions.get(mint);
    if (pos) {
      pos.tokens = tokens;
    } else if (![...pendingBuys.keys()].length || true) {
      positions.set(mint, {
        mint,
        tokens,
        costSol: num(h["cost_lamports"]) / LAMPORTS,
        openedAt: nowSec,
        peakNet: -1,
        sellPending: false,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!heldMints.has(mint) && !positions.get(mint)?.sellPending) positions.delete(mint);
  }

  const orders: Json[] = [];

  // Exits first: freeing a slot matters more than a new entry.
  for (const pos of positions.values()) {
    if (pos.sellPending || orders.length >= 16) continue;
    const c = coins.get(pos.mint);
    if (!c) continue;
    if (exitReason(c, pos)) {
      pos.sellPending = true;
      orders.push({
        side: "sell",
        client_id: `s${orderSeq++}`,
        mint: pos.mint,
        token_amount: String(Math.floor(pos.tokens)),
        max_slippage_bps: P.sellSlippageBps,
      });
    }
  }

  // Entries: rank touched coins, respect position cap and cash.
  const openCount = positions.size + pendingBuys.size;
  if (openCount < P.maxPositions && orders.length < 16) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c) continue;
      const s = entryScore(c);
      if (s >= 0) candidates.push({ c, score: s });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let slots = P.maxPositions - openCount;
    for (const { c } of candidates) {
      if (slots <= 0 || orders.length >= 16) break;
      const size = Math.min(P.targetSol, c.realSol * P.reserveFrac, cashSol * 0.25);
      if (size < P.minBuySol) continue;
      const cid = `b${orderSeq++}`;
      pendingBuys.set(cid, nowSec);
      tried.add(c.mint);
      buysPlaced += 1;
      slots -= 1;
      orders.push({
        side: "buy",
        client_id: cid,
        mint: c.mint,
        quote_lamports: String(Math.floor(size * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
    }
  }

  // Drop state for old, untouched, unheld coins to bound memory.
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!positions.has(mint) && nowSec - c.lastTradeAt > 1800) coins.delete(mint);
      if (coins.size <= 3000) break;
    }
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    const type = String(msg["type"] ?? "");
    if (type === "hello") {
      const caps = (msg["caps"] ?? {}) as Json;
      const cap = num(caps["max_open_positions"]);
      if (cap > 0 && cap < P.maxPositions) P.maxPositions = cap;
      const capital = num(((msg["capital"] ?? {}) as Json)["lamports"]) / LAMPORTS;
      if (capital > 0) cashSol = capital;
    } else if (type === "batch") {
      let orders: Json[] = [];
      try {
        orders = handleBatch(msg);
      } catch {
        orders = [];
      }
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg["seq"], orders }) + "\n");
    } else if (type === "done") {
      // Harness closes anything left; nothing to send.
    }
  }
});
