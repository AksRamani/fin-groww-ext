/**
 * Shared pure utilities for FinGroww Paper Trading Monitor.
 * Loaded across the background service worker, popup, content script, and Node.js tools.
 */
(function (root, factory) {
  const api = factory();
  root.FinGrowwUtils = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const API_BASE = "https://fingroww-trading.onrender.com";
  const FALLBACK_API_BASE = "https://api.fingroww.tech";
  const LOCAL_API_BASE = "http://127.0.0.1:8787";
  const LEGACY_API_BASE = "https://fingroww-trading-y3na.onrender.com";

  const API_HOSTS = [API_BASE, FALLBACK_API_BASE, LOCAL_API_BASE, LEGACY_API_BASE];

  const TRADE_CSV_HEADERS = [
    "Trade ID",
    "Trader Profile",
    "Symbol",
    "Instrument Name",
    "Instrument Type",
    "Side",
    "Status",
    "Quantity",
    "Entry Price (INR)",
    "Exit / Current Price (INR)",
    "Target Price (INR)",
    "Stop Loss (INR)",
    "Gross P&L (INR)",
    "Charges (INR)",
    "Net P&L (INR)",
    "Return %",
    "Outcome",
    "Exit Reason",
    "Entry Time",
    "Exit Time",
    "Holding Duration",
    "Strategy",
    "Trailing State",
    "Slippage (INR)",
    "Allocated Margin (INR)",
    "Expiry Date",
    "Signal Rationale"
  ];

  function getIstDateInfo(d = new Date()) {
    try {
      const dateKey = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }).format(d);
      const displayDate = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        year: "numeric"
      }).format(d);
      const dayName = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        weekday: "short"
      }).format(d);
      return { dateKey, displayDate, dayName };
    } catch (e) {
      const iso = d.toISOString().slice(0, 10);
      return { dateKey: iso, displayDate: iso, dayName: "" };
    }
  }

  /**
   * Extracts YYYY-MM-DD in IST from an epoch timestamp or date string.
   */
  function getIstDateKeyFromValue(val) {
    if (val === undefined || val === null || val === "") return "";
    if (typeof val === "number") {
      const ms = val < 1e12 ? val * 1000 : val;
      const d = new Date(ms);
      return !isNaN(d.getTime()) ? getIstDateInfo(d).dateKey : "";
    }
    const str = String(val).trim();
    if (!str) return "";
    if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
      const d = new Date(str);
      if (!isNaN(d.getTime())) return getIstDateInfo(d).dateKey;
    }
    const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoMatch) return isoMatch[1];
    const dmyMatch = str.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
    if (dmyMatch) return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
    const parsed = new Date(str);
    return !isNaN(parsed.getTime()) ? getIstDateInfo(parsed).dateKey : "";
  }

  /**
   * Returns true during NSE trading window in IST (Mon-Fri, 09:00 to 15:30).
   */
  function isIndianMarketOpenNow(now = new Date()) {
    try {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Kolkata",
        hour12: false,
        weekday: "short",
        hour: "numeric",
        minute: "numeric",
        second: "numeric"
      });
      const parts = formatter.formatToParts(now);
      const map = {};
      for (const p of parts) map[p.type] = p.value;
      const isWeekday = map.weekday !== "Sat" && map.weekday !== "Sun";
      if (!isWeekday) return false;
      const hour = parseInt(map.hour, 10) % 24;
      const minute = parseInt(map.minute, 10);
      const totalMins = hour * 60 + minute;
      return totalMins >= 540 && totalMins < 930;
    } catch (e) {
      const utc = now.getTime() + now.getTimezoneOffset() * 60000;
      const ist = new Date(utc + 3600000 * 5.5);
      const day = ist.getDay();
      if (day === 0 || day === 6) return false;
      const totalMins = ist.getHours() * 60 + ist.getMinutes();
      return totalMins >= 540 && totalMins < 930;
    }
  }

  /**
   * Filters closed trades and open positions strictly to a single IST date key.
   */
  function filterCurrentDayTradesAndPositions(
    closedTrades = [],
    openPositions = [],
    targetDateKey = getIstDateInfo().dateKey
  ) {
    const dayClosedTrades = (Array.isArray(closedTrades) ? closedTrades : []).filter((t) => {
      const dKey = getIstDateKeyFromValue(t.exit_time || t.closed_at || t.entry_time || t.market_data_timestamp);
      return dKey === targetDateKey;
    });

    const dayOpenPositions = (Array.isArray(openPositions) ? openPositions : []).filter((pos) => {
      const dKey = getIstDateKeyFromValue(pos.entry_time || pos.entry_timestamp || pos.last_updated);
      return dKey === targetDateKey;
    });

    return { dayClosedTrades, dayOpenPositions };
  }

  /**
   * Computes realized/unrealized P&L, charges, trade counts, and win rate from day trades.
   */
  function computeDailyMetricsFromTrades(dayClosedTrades = [], dayOpenPositions = []) {
    let realizedPnl = 0;
    let closedCharges = 0;
    let wins = 0;
    let losses = 0;

    for (const t of dayClosedTrades) {
      const net = Number(t.net_pnl) || 0;
      realizedPnl += net;
      closedCharges += Number(t.charges) || 0;
      const isWin = t.is_win !== undefined ? Boolean(t.is_win) : net > 0;
      if (isWin) wins++;
      else if (net < 0) losses++;
    }

    let unrealizedPnl = 0;
    let openCharges = 0;
    for (const pos of dayOpenPositions) {
      unrealizedPnl += Number(pos.unrealized_pnl) || 0;
      openCharges += Number(pos.total_charges || pos.entry_charges) || 0;
    }

    const charges = closedCharges + openCharges;
    const totalPnl = realizedPnl + unrealizedPnl;
    const tradesCount = dayClosedTrades.length + dayOpenPositions.length;
    const winRate = wins + losses > 0 ? (wins / (wins + losses)) * 100 : 0;

    return {
      totalPnl: Number(totalPnl.toFixed(2)),
      realizedPnl: Number(realizedPnl.toFixed(2)),
      unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
      charges: Number(charges.toFixed(2)),
      tradesCount,
      closedCount: dayClosedTrades.length,
      openCount: dayOpenPositions.length,
      wins,
      losses,
      winRate
    };
  }

  function filterRealHistory(history) {
    if (!history || !history.byUser) return { byUser: {} };
    const cleanByUser = {};
    for (const [user, days] of Object.entries(history.byUser)) {
      const cleanDays = {};
      for (const [dateKey, dayRec] of Object.entries(days || {})) {
        if (!dayRec || dayRec.isReal === false) continue;
        const trades = Number(dayRec.tradesCount) || 0;
        const pnl = Number(dayRec.totalPnl) || 0;
        const realized = Number(dayRec.realizedPnl) || 0;
        if (trades > 0 || pnl !== 0 || realized !== 0) {
          cleanDays[dateKey] = dayRec;
        }
      }
      if (Object.keys(cleanDays).length > 0) {
        cleanByUser[user] = cleanDays;
      }
    }
    return { byUser: cleanByUser };
  }

  function computeDailyPnlSummary(historyByUser, targetUser, fallbackUser = "") {
    let records = [];

    if (targetUser === "ALL") {
      const dateMap = {};
      for (const [user, userDays] of Object.entries(historyByUser || {})) {
        for (const [dateKey, dayData] of Object.entries(userDays || {})) {
          if (!dayData || dayData.isReal === false) continue;
          const pnl = Number(dayData.totalPnl) || 0;
          const trades = Number(dayData.tradesCount) || 0;
          const realized = Number(dayData.realizedPnl) || 0;
          if (trades === 0 && pnl === 0 && realized === 0) continue;

          if (!dateMap[dateKey]) {
            dateMap[dateKey] = {
              date: dateKey,
              displayDate: dayData.displayDate || dateKey,
              dayName: dayData.dayName || "",
              totalPnl: 0,
              charges: 0,
              realizedPnl: 0,
              unrealizedPnl: 0,
              tradesCount: 0,
              winningTrades: 0,
              losingTrades: 0,
              openPositionsCount: 0,
              winningUsers: 0,
              losingUsers: 0,
              userBreakdown: []
            };
          }

          const dayCharges = Number(dayData.charges) || 0;
          dateMap[dateKey].totalPnl += pnl;
          dateMap[dateKey].charges += dayCharges;
          dateMap[dateKey].realizedPnl += realized;
          dateMap[dateKey].unrealizedPnl += Number(dayData.unrealizedPnl) || 0;
          dateMap[dateKey].tradesCount += trades;
          dateMap[dateKey].winningTrades += Number(dayData.winningTrades) || 0;
          dateMap[dateKey].losingTrades += Number(dayData.losingTrades) || 0;
          dateMap[dateKey].openPositionsCount += Number(dayData.openPositionsCount) || 0;

          if (pnl > 0) dateMap[dateKey].winningUsers++;
          else if (pnl < 0) dateMap[dateKey].losingUsers++;

          dateMap[dateKey].userBreakdown.push({
            user,
            pnl,
            charges: dayCharges,
            netAfterCharges: pnl,
            tradesCount: trades,
            winningTrades: Number(dayData.winningTrades) || 0,
            losingTrades: Number(dayData.losingTrades) || 0,
            winRate: Number(dayData.winRate) || 0,
            status: dayData.status || (pnl >= 0 ? "PROFIT" : "LOSS")
          });
        }
      }

      for (const d of Object.values(dateMap)) {
        d.userBreakdown.sort((a, b) => b.pnl - a.pnl);
        const totalDecided = d.winningTrades + d.losingTrades;
        d.winRate = totalDecided > 0 ? (d.winningTrades / totalDecided) * 100 : 0;
      }
      records = Object.values(dateMap);
    } else {
      let resolvedUser = targetUser;
      if (!resolvedUser) {
        const availableUsers = Object.keys(historyByUser || {});
        resolvedUser = fallbackUser || availableUsers[0] || "";
      }

      const userDays = (historyByUser && historyByUser[resolvedUser]) || {};
      records = Object.values(userDays)
        .filter((d) => {
          if (!d || d.isReal === false) return false;
          const trades = Number(d.tradesCount) || 0;
          const pnl = Number(d.totalPnl) || 0;
          const realized = Number(d.realizedPnl) || 0;
          return trades > 0 || pnl !== 0 || realized !== 0;
        })
        .map((d) => ({ ...d, user: resolvedUser }));
    }

    records.sort((a, b) => b.date.localeCompare(a.date));

    let totalProfit = 0;
    let totalLoss = 0;
    let netPnl = 0;
    let winDaysCount = 0;
    let lossDaysCount = 0;
    let breakevenDaysCount = 0;
    let totalTradesSum = 0;
    let totalWinsSum = 0;
    let totalLossesSum = 0;

    for (const r of records) {
      const pnl = Number(r.totalPnl) || 0;
      netPnl += pnl;
      if (pnl > 0) {
        totalProfit += pnl;
        winDaysCount++;
      } else if (pnl < 0) {
        totalLoss += Math.abs(pnl);
        lossDaysCount++;
      } else {
        breakevenDaysCount++;
      }
      totalTradesSum += Number(r.tradesCount) || 0;
      totalWinsSum += Number(r.winningTrades) || 0;
      totalLossesSum += Number(r.losingTrades) || 0;
    }

    const totalTradingDays = records.length;
    const overallWinRate =
      totalWinsSum + totalLossesSum > 0
        ? (totalWinsSum / (totalWinsSum + totalLossesSum)) * 100
        : totalTradingDays > 0
          ? (winDaysCount / totalTradingDays) * 100
          : 0;

    return {
      records,
      totalProfit,
      totalLoss,
      netPnl,
      winDaysCount,
      lossDaysCount,
      breakevenDaysCount,
      totalTradingDays,
      totalTradesSum,
      totalWinsSum,
      totalLossesSum,
      overallWinRate
    };
  }

  function getPositionPct(pos) {
    const pct = Number(pos.pnl_pct);
    if (!isNaN(pct) && pos.pnl_pct !== undefined && pos.pnl_pct !== null) {
      return pct;
    }
    const entry = Number(pos.entry_price) || 0;
    const curr = Number(pos.current_price) || entry;
    if (entry > 0) {
      return pos.side === "SELL"
        ? ((entry - curr) / entry) * 100
        : ((curr - entry) / entry) * 100;
    }
    return 0;
  }

  function sortPositions(positions) {
    if (!positions || !Array.isArray(positions)) return [];
    return [...positions].sort((a, b) => {
      const pnlA = Number(a.unrealized_pnl) || 0;
      const pnlB = Number(b.unrealized_pnl) || 0;
      if (pnlB !== pnlA) return pnlB - pnlA;
      return getPositionPct(b) - getPositionPct(a);
    });
  }

  function formatInr(val) {
    const num = Number(val) || 0;
    const sign = num < 0 ? "-₹" : "₹";
    return (
      sign +
      Math.abs(num).toLocaleString("en-IN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      })
    );
  }

  function formatPct(val) {
    const num = Number(val) || 0;
    const sign = num > 0 ? "+" : "";
    return `${sign}${num.toFixed(2)}%`;
  }

  function escapeCsvCell(val) {
    if (val === null || val === undefined) return "";
    const s = String(val).replace(/\r?\n/g, " ").trim();
    if (s.includes(",") || s.includes('"')) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function buildProfileTradesCsv(targetProfile, closedTrades = [], openPositions = []) {
    const rawRows = [];

    for (const t of closedTrades) {
      const net = Number(t.net_pnl) || 0;
      const gross = Number(t.gross_pnl) || 0;
      const charges = Number(t.charges) || 0;
      const retPct = Number(t.return_pct) || 0;
      const isWin = t.is_win !== undefined ? Boolean(t.is_win) : net > 0;
      const outcome = isWin ? "WIN" : net < 0 ? "LOSS" : "BREAKEVEN";

      rawRows.push([
        escapeCsvCell(t.trade_id || ""),
        escapeCsvCell(targetProfile),
        escapeCsvCell(t.symbol || ""),
        escapeCsvCell(t.name || t.symbol || ""),
        escapeCsvCell(t.instrument_type || "STOCK_OPTIONS"),
        escapeCsvCell(t.side || "BUY"),
        escapeCsvCell("CLOSED"),
        escapeCsvCell(t.quantity || 0),
        escapeCsvCell(Number(t.entry_price || 0).toFixed(2)),
        escapeCsvCell(Number(t.exit_price || 0).toFixed(2)),
        escapeCsvCell(Number(t.target_price || 0).toFixed(2)),
        escapeCsvCell(Number(t.stop_loss || 0).toFixed(2)),
        escapeCsvCell(gross.toFixed(2)),
        escapeCsvCell(charges.toFixed(2)),
        escapeCsvCell(net.toFixed(2)),
        escapeCsvCell(retPct.toFixed(2) + "%"),
        escapeCsvCell(outcome),
        escapeCsvCell(t.exit_reason || "MANUAL_EXIT"),
        escapeCsvCell(t.entry_time || ""),
        escapeCsvCell(t.exit_time || t.closed_at || ""),
        escapeCsvCell(
          t.holding_duration_str || (t.holding_seconds ? `${t.holding_seconds}s` : "")
        ),
        escapeCsvCell(t.strategy || ""),
        escapeCsvCell(t.trailing_state || ""),
        escapeCsvCell(Number(t.slippage || 0).toFixed(2)),
        escapeCsvCell(Number(t.allocated_margin || t.used_amount || 0).toFixed(2)),
        escapeCsvCell(t.expiry_date || t.expiry_label || ""),
        escapeCsvCell(t.signal_rationale || "")
      ]);
    }

    for (const pos of openPositions) {
      const unPnl = Number(pos.unrealized_pnl) || 0;
      const pnlPct = Number(pos.pnl_pct) || 0;
      const outcome =
        unPnl > 0 ? "UNREALIZED_WIN" : unPnl < 0 ? "UNREALIZED_LOSS" : "OPEN";

      rawRows.push([
        escapeCsvCell(pos.trade_id || ""),
        escapeCsvCell(targetProfile),
        escapeCsvCell(pos.symbol || ""),
        escapeCsvCell(pos.name || pos.symbol || ""),
        escapeCsvCell(pos.instrument_type || "STOCK_OPTIONS"),
        escapeCsvCell(pos.side || "BUY"),
        escapeCsvCell("OPEN"),
        escapeCsvCell(pos.quantity || 0),
        escapeCsvCell(Number(pos.entry_price || 0).toFixed(2)),
        escapeCsvCell(
          Number(pos.current_price || pos.ltp || pos.entry_price || 0).toFixed(2)
        ),
        escapeCsvCell(Number(pos.target_price || 0).toFixed(2)),
        escapeCsvCell(Number(pos.stop_loss || 0).toFixed(2)),
        escapeCsvCell(unPnl.toFixed(2)),
        escapeCsvCell(Number(pos.total_charges || pos.entry_charges || 0).toFixed(2)),
        escapeCsvCell(unPnl.toFixed(2)),
        escapeCsvCell(pnlPct.toFixed(2) + "%"),
        escapeCsvCell(outcome),
        escapeCsvCell(pos.exit_reason || "OPEN_POSITION"),
        escapeCsvCell(pos.entry_time || ""),
        escapeCsvCell("-"),
        escapeCsvCell(pos.holding_duration_display || "-"),
        escapeCsvCell(pos.strategy || ""),
        escapeCsvCell(pos.trailing_state || ""),
        escapeCsvCell(Number(pos.slippage || 0).toFixed(2)),
        escapeCsvCell(Number(pos.allocated_margin || pos.used_amount || 0).toFixed(2)),
        escapeCsvCell(pos.expiry_date || pos.expiry_label || ""),
        escapeCsvCell(pos.signal_rationale || "")
      ]);
    }

    const csvContent = [
      TRADE_CSV_HEADERS.join(","),
      ...rawRows.map((r) => r.join(","))
    ].join("\r\n");

    return {
      headers: TRADE_CSV_HEADERS,
      rawRows,
      csvContent,
      totalTradesCount: rawRows.length,
      closedCount: closedTrades.length,
      openCount: openPositions.length
    };
  }

  function getTradesSignature(closedTrades = [], openPositions = []) {
    const ids = [];
    for (const t of closedTrades) {
      if (t && t.trade_id) ids.push(String(t.trade_id));
    }
    for (const p of openPositions) {
      if (p && p.trade_id) ids.push(String(p.trade_id));
    }
    if (ids.length === 0) return "";
    ids.sort();
    return ids.join("|");
  }

  function isResponseScopedToDifferentProfile(
    requestedUser,
    sessionRes,
    rawClosedTrades,
    rawOpenPositions,
    seenTradeSigs
  ) {
    const returnedUser = sessionRes?.user_name || sessionRes?.account?.user_name || "";
    if (
      returnedUser &&
      returnedUser.trim().toLowerCase() !== requestedUser.trim().toLowerCase()
    ) {
      return true;
    }
    const sig = getTradesSignature(rawClosedTrades, rawOpenPositions);
    if (sig && seenTradeSigs.has(sig)) {
      return true;
    }
    if (sig) {
      seenTradeSigs.add(sig);
    }
    return false;
  }

  return {
    API_BASE,
    FALLBACK_API_BASE,
    LOCAL_API_BASE,
    LEGACY_API_BASE,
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
  };
});
