const test = require("node:test");
const assert = require("node:assert/strict");

const {
  API_BASE,
  FALLBACK_API_BASE,
  API_HOSTS,
  TRADE_CSV_HEADERS,
  getIstDateInfo,
  getIstDateKeyFromValue,
  isIndianMarketOpenNow,
  filterCurrentDayTradesAndPositions,
  computeDailyMetricsFromTrades,
  filterRealHistory,
  computeDailyPnlSummary,
  getPositionPct,
  sortPositions,
  formatInr,
  formatPct,
  escapeCsvCell,
  buildProfileTradesCsv,
  getTradesSignature,
  isResponseScopedToDifferentProfile
} = require("../shared/utils.js");

test("getIstDateInfo formats UTC timestamp into IST date key", () => {
  // 2026-11-30T19:00:00Z is 2026-12-01 00:30:00 IST
  const info = getIstDateInfo(new Date("2026-11-30T19:00:00Z"));
  assert.equal(info.dateKey, "2026-12-01");
  assert.equal(info.dayName, "Tue");
});

test("getIstDateKeyFromValue handles ISO, DD-MM-YYYY, and epoch seconds", () => {
  assert.equal(getIstDateKeyFromValue("2026-11-30T04:00:00Z"), "2026-11-30");
  assert.equal(getIstDateKeyFromValue("30-11-2026 10:15:00"), "2026-11-30");
  const epochSec = Math.floor(new Date("2026-11-30T05:00:00Z").getTime() / 1000);
  assert.equal(getIstDateKeyFromValue(epochSec), "2026-11-30");
  assert.equal(getIstDateKeyFromValue(""), "");
});

test("isIndianMarketOpenNow checks Mon-Fri 09:00-15:30 IST", () => {
  // Monday 2026-11-30 10:00 IST = 04:30 UTC
  assert.equal(isIndianMarketOpenNow(new Date("2026-11-30T04:30:00Z")), true);
  // Monday 2026-11-30 15:30 IST = 10:00 UTC (cutoff is strictly < 15:30)
  assert.equal(isIndianMarketOpenNow(new Date("2026-11-30T10:00:00Z")), false);
  // Sunday 2026-11-29 11:00 IST = 05:30 UTC
  assert.equal(isIndianMarketOpenNow(new Date("2026-11-29T05:30:00Z")), false);
});

test("filterCurrentDayTradesAndPositions filters strictly by target IST date", () => {
  const closed = [
    { trade_id: "T1", exit_time: "2026-11-30T06:00:00Z", net_pnl: 500 },
    { trade_id: "T2", exit_time: "2026-11-29T06:00:00Z", net_pnl: -200 }
  ];
  const open = [
    { trade_id: "P1", entry_time: "2026-11-30T04:00:00Z", unrealized_pnl: 100 },
    { trade_id: "P2", entry_time: "2026-11-28T04:00:00Z", unrealized_pnl: 50 }
  ];

  const { dayClosedTrades, dayOpenPositions } = filterCurrentDayTradesAndPositions(
    closed,
    open,
    "2026-11-30"
  );
  assert.deepEqual(dayClosedTrades.map((t) => t.trade_id), ["T1"]);
  assert.deepEqual(dayOpenPositions.map((p) => p.trade_id), ["P1"]);
});

test("computeDailyMetricsFromTrades computes realized, unrealized, charges, and win rate", () => {
  const closed = [
    { net_pnl: 1000, charges: 25, is_win: true },
    { net_pnl: -400, charges: 20, is_win: false }
  ];
  const open = [
    { unrealized_pnl: 150.5, total_charges: 15 }
  ];
  const m = computeDailyMetricsFromTrades(closed, open);
  assert.equal(m.realizedPnl, 600);
  assert.equal(m.unrealizedPnl, 150.5);
  assert.equal(m.totalPnl, 750.5);
  assert.equal(m.charges, 60);
  assert.equal(m.tradesCount, 3);
  assert.equal(m.wins, 1);
  assert.equal(m.losses, 1);
  assert.equal(m.winRate, 50);
});

test("sortPositions orders highest profit to largest loss and calculates fallback pct", () => {
  const sorted = sortPositions([
    { trade_id: "1", unrealized_pnl: -500, entry_price: 100, current_price: 90, side: "BUY" },
    { trade_id: "2", unrealized_pnl: 1200, entry_price: 100, current_price: 120, side: "BUY" },
    { trade_id: "3", unrealized_pnl: 0, entry_price: 100, current_price: 95, side: "SELL" }
  ]);
  assert.deepEqual(sorted.map((p) => p.trade_id), ["2", "3", "1"]);
  assert.equal(getPositionPct({ entry_price: 100, current_price: 95, side: "SELL" }), 5);
});

test("formatInr and formatPct format currency and percentages", () => {
  assert.equal(formatInr(1234.5), "₹1,234.50");
  assert.equal(formatInr(-500), "-₹500.00");
  assert.equal(formatPct(3.456), "+3.46%");
  assert.equal(formatPct(-1.2), "-1.20%");
});

test("buildProfileTradesCsv escapes cells and emits all 27 columns", () => {
  assert.equal(escapeCsvCell('a,"b"\nc'), '"a,""b"" c"');
  const csv = buildProfileTradesCsv(
    "Aks-new-55k",
    [{ trade_id: "T1", symbol: "NIFTY,CE", net_pnl: 250, gross_pnl: 270, charges: 20, entry_price: 100, exit_price: 120 }],
    [{ trade_id: "P1", symbol: "BANKNIFTY", unrealized_pnl: -80, entry_price: 50, current_price: 42 }]
  );
  assert.equal(csv.headers.length, 27);
  assert.equal(TRADE_CSV_HEADERS.length, 27);
  assert.equal(csv.totalTradesCount, 2);
  assert.equal(csv.closedCount, 1);
  assert.equal(csv.openCount, 1);
  assert.match(csv.csvContent, /"NIFTY,CE"/);
});

test("filterRealHistory and computeDailyPnlSummary aggregate real records", () => {
  const raw = {
    byUser: {
      Alice: {
        "2026-11-30": { date: "2026-11-30", totalPnl: 500, tradesCount: 2, winningTrades: 2, losingTrades: 0, isReal: true },
        "2026-11-29": { date: "2026-11-29", totalPnl: 999, tradesCount: 1, isReal: false }
      },
      Bob: {
        "2026-11-30": { date: "2026-11-30", totalPnl: -200, tradesCount: 1, winningTrades: 0, losingTrades: 1, isReal: true }
      }
    }
  };
  const clean = filterRealHistory(raw);
  assert.equal(Object.keys(clean.byUser.Alice).length, 1);

  const allSummary = computeDailyPnlSummary(clean.byUser, "ALL");
  assert.equal(allSummary.totalProfit, 300);
  assert.equal(allSummary.netPnl, 300);
  assert.equal(allSummary.records[0].userBreakdown.length, 2);
});

test("isResponseScopedToDifferentProfile catches mismatched or duplicate trade signatures", () => {
  const seen = new Set();
  assert.equal(
    isResponseScopedToDifferentProfile("Alice", { user_name: "Alice" }, [{ trade_id: "T1" }], [], seen),
    false
  );
  // Same signature returned for a different user
  assert.equal(
    isResponseScopedToDifferentProfile("Bob", {}, [{ trade_id: "T1" }], [], seen),
    true
  );
  // Explicit user mismatch
  assert.equal(
    isResponseScopedToDifferentProfile("Carol", { user_name: "Alice" }, [], [], seen),
    true
  );
});

test("API_HOSTS prioritizes web Render URL first and api.fingroww.tech second", () => {
  assert.equal(API_BASE, "https://fingroww-trading.onrender.com");
  assert.equal(FALLBACK_API_BASE, "https://api.fingroww.tech");
  assert.equal(API_HOSTS[0], "https://fingroww-trading.onrender.com");
  assert.equal(API_HOSTS[1], "https://api.fingroww.tech");
});
