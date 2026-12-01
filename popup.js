/**
 * FinGroww Paper Trading Monitor - Popup Script
 * Real-time synchronization with background service worker & open tabs
 */

const {
  API_HOSTS,
  getIstDateInfo,
  isIndianMarketOpenNow,
  filterCurrentDayTradesAndPositions,
  computeDailyMetricsFromTrades,
  filterRealHistory,
  computeDailyPnlSummary: computeDailyPnlSummaryBase,
  sortPositions,
  formatInr,
  escapeCsvCell
} = window.FinGrowwUtils;

let popupRefreshPromise = null;

async function refreshPopupAuthToken() {
  if (popupRefreshPromise) return popupRefreshPromise;
  popupRefreshPromise = (async () => {
    try {
      const st = await chrome.storage.local.get(["fg_refresh_token"]);
      const rt = st?.fg_refresh_token || "";
      if (!rt) {
        await chrome.storage.local.set({ fg_auth_required: true });
        return false;
      }
      for (const host of API_HOSTS) {
        try {
          const res = await fetch(`${host}/api/v2/auth/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refresh_token: rt }),
          });
          if (res.ok) {
            const data = await res.json();
            if (data && data.access_token) {
              await chrome.storage.local.set({
                fg_access_token: data.access_token,
                fg_refresh_token: data.refresh_token || rt,
                fg_auth_user: data.user || null,
                fg_auth_required: false,
              });
              return true;
            }
          } else if (res.status === 401 || res.status === 403) {
            await chrome.storage.local.set({
              fg_access_token: "",
              fg_refresh_token: "",
              fg_auth_user: null,
              fg_auth_required: true,
            });
            return false;
          }
        } catch (e) {}
      }
      return false;
    } finally {
      popupRefreshPromise = null;
    }
  })();
  return popupRefreshPromise;
}

async function popupAuthFetch(path, options = {}) {
  let st = await chrome.storage.local.get(["fg_access_token"]);
  let token = st?.fg_access_token || "";

  for (const host of API_HOSTS) {
    try {
      const doReq = async (tok) => {
        const headers = {
          "Content-Type": "application/json",
          ...(options.headers || {}),
        };
        if (tok && !headers["Authorization"]) {
          headers["Authorization"] = `Bearer ${tok}`;
        }
        return fetch(`${host}${path}`, { ...options, headers });
      };

      let res = await doReq(token);
      if (res.status === 401) {
        const refreshed = await refreshPopupAuthToken();
        if (refreshed) {
          st = await chrome.storage.local.get(["fg_access_token"]);
          token = st?.fg_access_token || "";
          res = await doReq(token);
        } else {
          return null;
        }
      }
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {}
  }
  return null;
}

let currentProfile = "";
let previousPrices = {};
let cachedAccount = {};
let cachedPositions = [];
let cachedLeaderboard = [];
let cachedProfiles = [];
let cachedDailyHistory = null;
let selectedDailyUser = "";
let activeTab = "positions";

// Update popup UI with latest synchronized data (Stale-While-Revalidate)
function updatePopupUi(payload) {
  if (!payload) return;

  const { profile, account, positions, status, leaderboard, profiles } =
    payload;

  if (leaderboard && Array.isArray(leaderboard) && leaderboard.length > 0)
    cachedLeaderboard = leaderboard;
  if (profiles && Array.isArray(profiles) && profiles.length > 0)
    cachedProfiles = profiles;

  // Reject payloads that belong to a different profile than the currently selected one!
  if (profile && currentProfile && profile !== currentProfile) {
    return;
  }

  if (profile) currentProfile = profile;

  if (account && Object.keys(account).length > 0) cachedAccount = account;
  if (positions && Array.isArray(positions)) {
    cachedPositions = positions;
  }

  // 1. Populate Profile Selector (Merge all real profiles from server)
  const sel = document.getElementById("selProfile");
  const profileMap = new Map();
  if (Array.isArray(cachedProfiles)) {
    cachedProfiles.forEach((p) => {
      const u = typeof p === "string" ? p : p.user_name;
      if (u) profileMap.set(u, p);
    });
  }
  if (Array.isArray(cachedLeaderboard)) {
    cachedLeaderboard.forEach((p) => {
      const u = p.user_name || p.name;
      if (u && !profileMap.has(u)) profileMap.set(u, p);
    });
  }
  const profList = Array.from(profileMap.values());

  if (sel && profList.length > 0) {
    if (
      sel.children.length !== profList.length ||
      sel.value !== currentProfile
    ) {
      sel.innerHTML = profList
        .map((p) => {
          const u = typeof p === "string" ? p : p.user_name;
          const style = p.trading_style ? ` (${p.trading_style})` : "";
          const isSel = u === currentProfile ? "selected" : "";
          return `<option value="${u}" ${isSel}>${u}${style}</option>`;
        })
        .join("");
      sel.value = currentProfile;
    }
  }

  // 2. Leaderboard Rank among Running Profiles Only
  const rankVal = document.getElementById("rankVal");
  const rankBadge = document.getElementById("rankBadge");
  const lb = cachedLeaderboard || [];

  // Filter running profiles only
  const runningList = lb.filter(p => {
    const st = (p.status || "").toUpperCase();
    return st === "RUNNING" || st === "STOPPED_NEW_TRADES";
  });
  const totalRunning = runningList.length || 6;

  const entry = lb.find((p) => (p.user_name || p.name) === currentProfile);
  const isRunning = entry && ((entry.status || "").toUpperCase() === "RUNNING" || (entry.status || "").toUpperCase() === "STOPPED_NEW_TRADES");

  let r = null;
  if (isRunning) {
    if (entry.rank) {
      r = entry.rank;
    } else {
      const idx = runningList.findIndex((p) => (p.user_name || p.name) === currentProfile);
      if (idx !== -1) r = idx + 1;
    }
  }

  if (isRunning && r) {
    rankVal.textContent = `Rank #${r} of ${totalRunning} Running`;
    rankBadge.className = "rank-badge" + (Number(r) === 1 ? " top-1" : "");
    rankBadge.title = `${currentProfile} is Rank #${r} out of ${totalRunning} active running profiles`;
  } else {
    const st = entry?.status || "NOT RUNNING";
    rankVal.textContent = `Rank -- of ${totalRunning} Running`;
    rankBadge.className = "rank-badge";
    rankBadge.title = `${currentProfile} is ${st} (not in running competition)`;
  }

  // 3. Today's P&L, Overall Total P&L & Virtual Equity
  const acc = cachedAccount || {};
  const totalPnl = Number(acc.total_pnl !== undefined ? acc.total_pnl : (entry?.net_pnl !== undefined ? entry.net_pnl : (entry?.total_pnl !== undefined ? entry.total_pnl : 0))) || 0;
  const retPct = Number(acc.overall_return_pct !== undefined ? acc.overall_return_pct : (entry?.roi_pct !== undefined ? entry.roi_pct : 0)) || 0;

  const todayPnl = Number(acc.today_pnl !== undefined ? acc.today_pnl : totalPnl) || 0;
  const todayRetPct = Number(acc.today_return_pct !== undefined ? acc.today_return_pct : retPct) || 0;

  const todayPnlEl = document.getElementById("todayPnl");
  const todayRetEl = document.getElementById("todayReturnPct");
  if (todayPnlEl) {
    todayPnlEl.textContent = (todayPnl > 0 ? "+" : "") + formatInr(todayPnl);
    todayPnlEl.className =
      "kpi-val " + (todayPnl > 0 ? "val-green" : todayPnl < 0 ? "val-red" : "");
  }
  if (todayRetEl) {
    todayRetEl.textContent = `${todayRetPct >= 0 ? "+" : ""}${todayRetPct.toFixed(2)}% Today`;
    todayRetEl.style.color =
      todayRetPct > 0 ? "var(--green)" : todayRetPct < 0 ? "var(--red)" : "var(--text-dim)";
  }

  const pnlEl = document.getElementById("totalPnl");
  const retEl = document.getElementById("returnPct");

  pnlEl.textContent = (totalPnl > 0 ? "+" : "") + formatInr(totalPnl);
  pnlEl.className =
    "kpi-val " + (totalPnl > 0 ? "val-green" : totalPnl < 0 ? "val-red" : "");

  const charges = Number(acc.total_charges || acc.charges || 0);
  let realized = Number(acc.realized_pnl !== undefined ? acc.realized_pnl : 0);
  const openCount = (cachedPositions && Array.isArray(cachedPositions)) ? cachedPositions.length : 0;
  if (realized === 0 && (openCount === 0 || !acc.unrealized_pnl)) {
    realized = totalPnl;
  }

  retEl.textContent = `${retPct >= 0 ? "+" : ""}${retPct.toFixed(2)}% Overall`;
  retEl.style.color =
    retPct > 0 ? "var(--green)" : retPct < 0 ? "var(--red)" : "var(--text-dim)";

  // Update Professional Financial Breakdown Strip (Charges & Taxes, Realized P&L directly from backend)
  const elBrokerage = document.getElementById("kpiBrokerageVal");
  if (elBrokerage) {
    elBrokerage.textContent = formatInr(charges);
  }
  const elTotalProfit = document.getElementById("kpiTotalProfitVal");
  if (elTotalProfit) {
    elTotalProfit.textContent = (realized > 0 ? "+" : "") + formatInr(realized);
    elTotalProfit.className =
      "strip-value " + (realized > 0 ? "val-green" : realized < 0 ? "val-red" : "");
  }

  document.getElementById("accountEquity").textContent = formatInr(
    acc.account_equity || entry?.equity || entry?.account_equity || 100000,
  );
  document.getElementById("availableBal").textContent =
    `Bal: ${formatInr(acc.available_balance || (entry?.equity || entry?.account_equity || 100000) - (acc.used_margin || 0))}`;

  // Update Trade Details CSV badge
  const tradesBadge = document.getElementById("tradesExportCountBadge");
  if (tradesBadge) {
    const totalTr =
      entry?.total_trades !== undefined
        ? entry.total_trades
        : acc.closed_trades_count !== undefined
          ? acc.closed_trades_count
          : cachedPositions.length || "--";
    tradesBadge.textContent = `${totalTr} Trades`;
  }

  // 4. Trading Engine Status Badge
  const st = status || "RUNNING";
  const stBadge = document.getElementById("engineStatusBadge");
  const stText = document.getElementById("engineStatusText");
  stText.textContent = st;
  stBadge.className = `status-badge status-${st.toLowerCase()}`;

  // 5. Open Positions Count & List
  const posList = sortPositions(cachedPositions);
  document.getElementById("posCountBadge").textContent = posList.length;

  const flashMap = {};
  posList.forEach((pos) => {
    const key = pos.trade_id || pos.symbol;
    const prev = previousPrices[key];
    const curr = Number(pos.current_price) || 0;
    if (prev !== undefined && prev !== null) {
      if (curr > prev) flashMap[key] = "up";
      else if (curr < prev) flashMap[key] = "down";
    }
    previousPrices[key] = curr;
  });

  renderPositionsList(posList, flashMap);

  // 6. Last Updated Time
  const now = new Date();
  document.getElementById("lastUpdatedTime").textContent =
    now.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
}

// Render Positions Cards with Individual Exit Button
function renderPositionsList(positions, flashMap) {
  const container = document.getElementById("positionsList");
  if (!container) return;

  const sortedPositions = sortPositions(positions);

  if (!sortedPositions || sortedPositions.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">
          <svg class="ui-icon ui-icon-lg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="18" y1="20" x2="18" y2="10"></line>
            <line x1="12" y1="20" x2="12" y2="4"></line>
            <line x1="6" y1="20" x2="6" y2="14"></line>
          </svg>
        </div>
        <div class="empty-text">No open trades for <strong>${currentProfile}</strong></div>
      </div>
    `;
    return;
  }

  container.innerHTML = sortedPositions
    .map((pos) => {
      const key = pos.trade_id || pos.symbol;
      const isBuy = pos.side === "BUY";
      const pnl = Number(pos.unrealized_pnl) || 0;
      const isProfit = pnl > 0;
      const isLoss = pnl < 0;
      const pnlClass = isProfit ? "val-green" : isLoss ? "val-red" : "";
      const borderClass = isProfit ? "pos-profit" : isLoss ? "pos-loss" : "";
      const flashClass =
        flashMap[key] === "up"
          ? "flash-up"
          : flashMap[key] === "down"
            ? "flash-down"
            : "";
      const ltp = (Number(pos.current_price) || 0).toFixed(2);
      const entry = (Number(pos.entry_price) || 0).toFixed(2);
      const targetVal =
        Number(pos.target_price) > 0
          ? `₹${Number(pos.target_price).toFixed(2)}`
          : Number(pos.target) > 0
            ? `₹${Number(pos.target).toFixed(2)}`
            : "--";
      const targetColor = targetVal !== "--" ? "var(--green)" : "var(--text-dim)";

      let pct = Number(pos.pnl_pct);
      if (isNaN(pct) || pct === undefined || pct === null) {
        if (Number(entry) > 0) {
          pct =
            pos.side === "SELL"
              ? ((Number(entry) - Number(ltp)) / Number(entry)) * 100
              : ((Number(ltp) - Number(entry)) / Number(entry)) * 100;
        } else {
          pct = 0;
        }
      }
      const pctSign = pct > 0 ? "+" : "";
      const pctFormatted = `${pctSign}${pct.toFixed(2)}%`;

      return `
      <div class="pos-card ${borderClass}">
        <div class="pos-header">
          <div class="pos-symbol-wrap">
            <span class="side-badge ${isBuy ? "side-buy" : "side-sell"}">${pos.side}</span>
            <span class="pos-symbol">${pos.symbol}</span>
          </div>
          <div class="pos-ltp ${flashClass}">₹${ltp}</div>
        </div>
        <div class="pos-body">
          <div class="pos-meta-col">
            <div>Entry: ₹${entry}</div>
            <div>Target: <span style="color:${targetColor};font-weight:700;">${targetVal}</span></div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="pos-pnl ${pnlClass}">${pnl > 0 ? "+" : ""}${formatInr(pnl)} (${pctFormatted})</span>
            <button type="button" class="btn-pos-exit" data-trade-id="${pos.trade_id}" data-symbol="${pos.symbol}" title="Close this position">✕ Exit</button>
          </div>
        </div>
      </div>
    `;
    })
    .join("");

  // Attach Exit Handlers
  const exitBtns = container.querySelectorAll(".btn-pos-exit");
  exitBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const tradeId = btn.getAttribute("data-trade-id");
      const sym = btn.getAttribute("data-symbol");
      btn.textContent = "Exiting...";
      btn.disabled = true;
      chrome.runtime.sendMessage({
        type: "CLOSE_POSITION",
        profile: currentProfile,
        tradeId: tradeId,
      });
    });
  });
}

// Check Indian Market Hours (IST 9:00 AM - 3:30 PM, Mon-Fri)
function updateMarketStatusIndicator(isOpenFromServer) {
  const descEl = document.getElementById("marketStatusDesc");
  const textEl = document.getElementById("marketStatusText");
  if (!descEl || !textEl) return;

  // Strictly closed past 3:30 PM IST or weekends; during hours, respect backend closed (holiday)
  const isOpen = isIndianMarketOpenNow() && isOpenFromServer !== false;

  if (isOpen) {
    descEl.className = "setting-desc market-open";
    textEl.textContent = "Market Open (Closes 3:30 PM IST)";
  } else {
    descEl.className = "setting-desc market-closed";
    textEl.textContent = "Market Closed (Opens 9:00 AM Mon-Fri)";
  }
}

// Compute Day-to-Day P&L Summary & Records for a specific trader profile or ALL active profiles
function computeDailyPnlSummary(historyByUser, targetUser) {
  return computeDailyPnlSummaryBase(historyByUser, targetUser, currentProfile);
}

// Render Day-to-Day Profit & Loss View (Supporting both ALL Active Profiles and Individual Profile)
function renderDailyPnlView() {
  const cleanHistory = filterRealHistory(cachedDailyHistory);
  cachedDailyHistory = cleanHistory;
  const historyByUser = cleanHistory?.byUser || {};

  // 1. Populate User Filter Dropdown (Strictly Real Server Profiles)
  const selDailyUser = document.getElementById("selDailyUser");
  if (selDailyUser) {
    const userSet = new Set();
    // Prioritize verified profiles from server
    cachedProfiles.forEach((p) => {
      const u = typeof p === "string" ? p : p.user_name;
      if (u) userSet.add(u);
    });
    cachedLeaderboard.forEach((p) => {
      const u = p.user_name || p.name;
      if (u) userSet.add(u);
    });
    // Add any profile from history that has real activity
    Object.keys(historyByUser).forEach((u) => {
      if (userSet.size === 0 || userSet.has(u)) userSet.add(u);
    });

    const userList = Array.from(userSet).sort();
    if (
      !selectedDailyUser ||
      (!userSet.has(selectedDailyUser) && selectedDailyUser !== "ALL")
    ) {
      selectedDailyUser = currentProfile || userList[0] || "ALL";
    }

    let optionsHtml = `<option value="ALL" ${selectedDailyUser === "ALL" ? "selected" : ""}>All Active Profiles</option>`;
    optionsHtml += userList
      .map(
        (u) =>
          `<option value="${u}" ${selectedDailyUser === u ? "selected" : ""}>${u}</option>`,
      )
      .join("");

    selDailyUser.innerHTML = optionsHtml;
    selDailyUser.value = selectedDailyUser;
  }

  // 2. Compute Summary Metrics for the Selected Profile / All Profiles
  const summary = computeDailyPnlSummary(historyByUser, selectedDailyUser);

  const profitEl = document.getElementById("dailyTotalProfit");
  const profitSubEl = document.getElementById("dailyProfitDaysCount");
  const lossEl = document.getElementById("dailyTotalLoss");
  const lossSubEl = document.getElementById("dailyLossDaysCount");
  const netEl = document.getElementById("dailyNetPnl");
  const winRateEl = document.getElementById("dailyWinRate");
  const countBadge = document.getElementById("dailyDaysCountBadge");
  const syncTimeEl = document.getElementById("dailySyncTime");

  if (profitEl) profitEl.textContent = "+" + formatInr(summary.totalProfit);
  if (profitSubEl)
    profitSubEl.textContent = `${summary.winDaysCount} winning day${summary.winDaysCount === 1 ? "" : "s"}`;
  if (lossEl) lossEl.textContent = "-" + formatInr(summary.totalLoss);
  if (lossSubEl)
    lossSubEl.textContent = `${summary.lossDaysCount} losing day${summary.lossDaysCount === 1 ? "" : "s"}`;

  if (netEl) {
    const sign = summary.netPnl > 0 ? "+" : "";
    netEl.textContent = sign + formatInr(summary.netPnl);
    netEl.className =
      "daily-kpi-val " +
      (summary.netPnl > 0 ? "val-green" : summary.netPnl < 0 ? "val-red" : "");
  }

  if (winRateEl) {
    if (summary.totalWinsSum > 0 || summary.totalLossesSum > 0) {
      winRateEl.textContent = `Win Rate: ${summary.overallWinRate.toFixed(1)}% (${summary.totalWinsSum}W - ${summary.totalLossesSum}L)`;
    } else {
      winRateEl.textContent = `Win Rate: ${summary.overallWinRate.toFixed(1)}% (${summary.winDaysCount}W - ${summary.lossDaysCount}L Days)`;
    }
  }
  if (countBadge) countBadge.textContent = `${summary.totalTradingDays} Days`;
  if (syncTimeEl) {
    const now = new Date();
    syncTimeEl.textContent = now.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  // 3. Render Day Cards List
  const listContainer = document.getElementById("dailyPnlList");
  if (!listContainer) return;

  const isAllView = selectedDailyUser === "ALL";

  if (summary.records.length === 0) {
    listContainer.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">
          <svg class="ui-icon ui-icon-lg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
            <line x1="16" y1="2" x2="16" y2="6"></line>
            <line x1="8" y1="2" x2="8" y2="6"></line>
            <line x1="3" y1="10" x2="21" y2="10"></line>
          </svg>
        </div>
        <div class="empty-text">No real trading history logged yet for <strong>${isAllView ? "active profiles" : selectedDailyUser || "this profile"}</strong></div>
      </div>
    `;
    return;
  }

  let todayKey = "";
  try {
    todayKey = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch (e) {
    todayKey = new Date().toISOString().slice(0, 10);
  }

  listContainer.innerHTML = summary.records
    .map((r) => {
      const pnl = Number(r.totalPnl) || 0;
      const isProfit = pnl > 0;
      const isLoss = pnl < 0;
      const isToday = r.date === todayKey;

      const rowClass = isProfit
        ? "is-profit"
        : isLoss
          ? "is-loss"
          : "is-breakeven";
      const pillClass = isProfit
        ? "pill-profit"
        : isLoss
          ? "pill-loss"
          : "pill-neutral";
      const pnlSign = isProfit ? "+" : "";

      // Dynamic trade statistics breakdown
      const trades = Number(r.tradesCount) || 0;
      const wins = Number(r.winningTrades) || 0;
      const losses = Number(r.losingTrades) || 0;
      const openPos = Number(r.openPositionsCount) || 0;
      const wr =
        Number(r.winRate) ||
        (wins + losses > 0 ? (wins / (wins + losses)) * 100 : 0);

      // If viewing ALL profiles, display the multi-trader breakdown list (Image 2 style)
      if (isAllView && Array.isArray(r.userBreakdown)) {
        return `
        <div class="daily-pnl-item ${rowClass}">
          <div class="daily-item-top">
            <div class="daily-date-group">
              <span class="daily-date-title">${r.displayDate || r.date}</span>
              <span class="daily-day-badge">${r.dayName || ""}</span>
              ${isToday ? `<span class="daily-today-badge">Today</span>` : ""}
            </div>
            <span class="daily-pnl-pill ${pillClass}">
              ${pnlSign}${formatInr(pnl)}
            </span>
          </div>

          <div class="daily-item-sub">
            <span class="daily-sub-traders"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg> ${r.userBreakdown.length} Trader${r.userBreakdown.length === 1 ? "" : "s"} (${r.winningUsers || 0}W / ${r.losingUsers || 0}L)</span>
            <span class="daily-sub-trades"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg> ${trades} trades</span>
          </div>

          <div class="daily-users-breakdown">
            ${r.userBreakdown
              .map((u) => {
                const uProfit = u.pnl > 0;
                const uLoss = u.pnl < 0;
                const uSign = uProfit ? "+" : "";
                const uColorClass = uProfit
                  ? "val-green"
                  : uLoss
                    ? "val-red"
                    : "";
                return `
                <div class="daily-user-breakdown-row">
                  <span class="user-row-name"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg> ${u.user}</span>
                  <span class="user-row-trades">${u.tradesCount} trade${u.tradesCount === 1 ? "" : "s"}</span>
                  <span class="user-row-pnl ${uColorClass}">
                    ${uSign}${formatInr(u.pnl)}
                  </span>
                </div>
              `;
              })
              .join("")}
          </div>
        </div>
      `;
      }

      const chg = Number(r.charges) || 0;
      const realizedVal = Number(r.realizedPnl !== undefined && r.realizedPnl !== 0 ? r.realizedPnl : (openPos === 0 ? pnl : 0));

      // Single Profile View: Sleek Segmented Metrics Grid (ZERO text wrapping)
      return `
      <div class="daily-pnl-item ${rowClass}">
        <div class="daily-item-top">
          <div class="daily-date-group">
            <span class="daily-date-title">${r.displayDate || r.date}</span>
            <span class="daily-day-badge">${r.dayName || ""}</span>
            ${isToday ? `<span class="daily-today-badge">Today</span>` : ""}
          </div>
          <span class="daily-pnl-pill ${pillClass}">
            ${pnlSign}${formatInr(pnl)}
          </span>
        </div>

        <div class="daily-profile-row">
          <span class="daily-user-tag"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg> ${selectedDailyUser || r.user}</span>
          <span class="daily-status-tag ${isProfit ? "tag-profit" : isLoss ? "tag-loss" : "tag-neutral"}">${r.status || (isProfit ? "PROFIT" : isLoss ? "LOSS" : "BREAKEVEN")}</span>
        </div>

        <div class="daily-metrics-bar">
          <div class="metric-chip" title="Total trades executed">
            <span class="chip-label">TRADES</span>
            <span class="chip-val">${trades}</span>
          </div>
          <div class="metric-chip" title="Charges & Taxes">
            <span class="chip-label">CHARGES</span>
            <span class="chip-val val-gold">${formatInr(chg)}</span>
          </div>
          <div class="metric-chip" title="Realized P&L from closed trades">
            <span class="chip-label">REALIZED</span>
            <span class="chip-val ${realizedVal >= 0 ? "val-win" : "val-loss"}">${(realizedVal > 0 ? "+" : "") + formatInr(realizedVal)}</span>
          </div>
          <div class="metric-chip" title="Winning / Losing trades">
            <span class="chip-label">W / L</span>
            <span class="chip-val"><span class="val-win">${wins}W</span> / <span class="val-loss">${losses}L</span></span>
          </div>
          <div class="metric-chip" title="Session win rate percentage">
            <span class="chip-label">WIN RATE</span>
            <span class="chip-val val-rate">${wr.toFixed(1)}%</span>
          </div>
          <div class="metric-chip" title="Currently open positions">
            <span class="chip-label">OPEN</span>
            <span class="chip-val val-open">${openPos} Open</span>
          </div>
        </div>
      </div>
    `;
    })
    .join("");
}

// Generate & Download CSV of All Recorded Daily P&L (Strictly Profile-by-Profile, NO COMBINED ROWS)
function exportDailyPnlToCsv() {
  const cleanHistory = filterRealHistory(cachedDailyHistory);
  const historyByUser = cleanHistory?.byUser || {};
  const allDates = Array.from(
    new Set(Object.values(historyByUser).flatMap((u) => Object.keys(u))),
  ).sort((a, b) => b.localeCompare(a));

  if (allDates.length === 0) {
    alert("No real daily P&L records available to export.");
    return;
  }

  const csvRows = [
    [
      "Date",
      "Day",
      "Time (IST)",
      "Trader / Profile",
      "Total P&L (INR)",
      "Brokrage (INR)",
      "Total Profit (INR)",
      "Realized P&L (INR)",
      "Unrealized P&L (INR)",
      "Account Equity (INR)",
      "Trades Count",
      "Session Status",
      "Win Rate / Notes",
    ],
  ];

  for (const dKey of allDates) {
    for (const [userName, userDays] of Object.entries(historyByUser)) {
      const dayRecord = userDays[dKey];
      if (!dayRecord || dayRecord.isReal === false) continue;

      const pnl = Number(dayRecord.totalPnl) || 0;
      const charges = Number(dayRecord.charges !== undefined ? dayRecord.charges : (cachedAccount?.total_charges || 0)) || 0;
      const netAfterCharges = pnl;
      const realized = Number(dayRecord.realizedPnl) || 0;
      const unrealized = Number(dayRecord.unrealizedPnl) || 0;
      const eq = Number(dayRecord.equity) || 100000;
      const trades = Number(dayRecord.tradesCount) || 0;
      const wins = Number(dayRecord.winningTrades) || 0;
      const losses = Number(dayRecord.losingTrades) || 0;
      const wr =
        Number(dayRecord.winRate) ||
        (wins + losses > 0 ? (wins / (wins + losses)) * 100 : 0);
      const openPos = Number(dayRecord.openPositionsCount) || 0;

      let notes = `${trades} trades executed`;
      if (wins > 0 || losses > 0) {
        notes = `${trades} trades (${wins}W / ${losses}L - ${wr.toFixed(1)}% WR)${openPos > 0 ? ` • ${openPos} Open` : ""}`;
      }

      // Only export profiles with actual trading activity
      if (trades > 0 || pnl !== 0 || realized !== 0) {
        csvRows.push([
          `"${dayRecord.displayDate || dKey}"`,
          `"${dayRecord.dayName || ""}"`,
          `"15:30:00"`,
          `"${userName}"`,
          pnl.toFixed(2),
          charges.toFixed(2),
          netAfterCharges.toFixed(2),
          realized.toFixed(2),
          unrealized.toFixed(2),
          eq.toFixed(2),
          trades,
          `"${dayRecord.status || (pnl >= 0 ? "PROFIT" : "LOSS")}"`,
          `"${notes}"`,
        ]);
      }
    }
  }

  if (csvRows.length <= 1) {
    alert("No active trading records found to export.");
    return;
  }

  const csvContent = csvRows.map((e) => e.join(",")).join("\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const todayIso = new Date().toISOString().slice(0, 10);
  link.setAttribute("href", url);
  link.setAttribute("download", `FinGroww_Daily_PnL_Profiles_${todayIso}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Download CSV content via browser Blob & <a> element
function triggerBrowserDownload(csvText, filename) {
  const bom = "\uFEFF";
  const blob = new Blob([bom + csvText], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Controller to export selected profile's trades CSV
async function exportSelectedProfileTradesCsv() {
  const btn = document.getElementById("btnExportTradesCsv");
  const btnDaily = document.getElementById("btnExportTradesCsvDaily");
  const alertBox = document.getElementById("tradesExportAlertMsg");
  const targetProfile =
    currentProfile || document.getElementById("selProfile")?.value;

  if (!targetProfile) {
    if (alertBox) {
      alertBox.className = "trades-export-msg error";
      alertBox.textContent = "Please select a trader profile first.";
      alertBox.style.display = "block";
    }
    return;
  }

  const setButtonsLoading = (loading) => {
    if (btn) {
      btn.disabled = loading;
      btn.innerHTML = loading
        ? `<span class="btn-icon-wrap spinning"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19"/></svg></span> <span>Fetching Trades...</span>`
        : `<span id="exportTradesIcon" class="btn-icon-wrap"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg></span> <span>Selected Profile CSV Only</span>`;
    }
    if (btnDaily) {
      btnDaily.disabled = loading;
      btnDaily.innerHTML = loading
        ? `<span class="btn-icon-wrap spinning"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19"/></svg></span> <span>Fetching...</span>`
        : `<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg> <span>Selected Profile CSV</span>`;
    }
  };

  setButtonsLoading(true);
  if (alertBox) {
    alertBox.className = "trades-export-msg";
    alertBox.textContent = `Fetching all trade details for "${targetProfile}" from server...`;
    alertBox.style.display = "block";
  }

  try {
    chrome.runtime.sendMessage(
      { type: "EXPORT_TRADES_CSV", profile: targetProfile },
      (res) => {
        setButtonsLoading(false);
        if (chrome.runtime.lastError) {
          if (alertBox) {
            alertBox.className = "trades-export-msg error";
            alertBox.textContent = `${chrome.runtime.lastError.message || "Background worker unavailable. Please retry."}`;
            alertBox.style.display = "block";
          }
          return;
        }

        if (res && res.success) {
          if (alertBox) {
            alertBox.className = "trades-export-msg success";
            alertBox.textContent = `Successfully exported ${res.count} trades for ${targetProfile} to ${res.filename}.`;
            alertBox.style.display = "block";
          }
          // Trigger browser download if background downloadId not created
          if (
            res.csvContent &&
            (!res.downloadId || typeof chrome.downloads === "undefined")
          ) {
            triggerBrowserDownload(res.csvContent, res.filename);
          }
        } else {
          if (alertBox) {
            alertBox.className = "trades-export-msg error";
            alertBox.textContent = `${res?.error || "No trade details found for this profile."}`;
            alertBox.style.display = "block";
          }
        }
      },
    );
  } catch (err) {
    setButtonsLoading(false);
    console.error(
      "[FinGroww Popup] exportSelectedProfileTradesCsv error:",
      err,
    );
    if (alertBox) {
      alertBox.className = "trades-export-msg error";
      alertBox.textContent = `⚠️ ${err?.message || "Failed to export trade details."}`;
      alertBox.style.display = "block";
    }
  }
}

// Controller to export individual CSV files for ALL profiles in profit or loss
async function exportAllProfilesTradesCsvAction() {
  const btnAll = document.getElementById("btnExportAllProfilesCsv");
  const btnDailyAll = document.getElementById("btnExportAllTradesCsvDaily");
  const alertBox = document.getElementById("tradesExportAlertMsg");

  const setButtonsLoading = (loading) => {
    if (btnAll) {
      btnAll.disabled = loading;
      btnAll.innerHTML = loading
        ? `<span class="btn-icon-wrap spinning"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19"/></svg></span> <span>Downloading All Profiles CSVs...</span>`
        : `<span id="exportAllTradesIcon" class="btn-icon-wrap"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg></span> <span>Download All Profiles CSVs (Loss & Profit)</span>`;
    }
    if (btnDailyAll) {
      btnDailyAll.disabled = loading;
      btnDailyAll.innerHTML = loading
        ? `<span class="btn-icon-wrap spinning"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19"/></svg></span> <span>Downloading...</span>`
        : `<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg> <span>All Profiles CSVs</span>`;
    }
  };

  setButtonsLoading(true);
  if (alertBox) {
    alertBox.className = "trades-export-msg";
    alertBox.textContent =
      "Fetching trade details and generating individual CSV files for all profiles in profit/loss...";
    alertBox.style.display = "block";
  }

  try {
    chrome.runtime.sendMessage(
      { type: "EXPORT_ALL_PROFILES_TRADES_CSV", force: true },
      (res) => {
        setButtonsLoading(false);
        if (chrome.runtime.lastError) {
          if (alertBox) {
            alertBox.className = "trades-export-msg error";
            alertBox.textContent = `${chrome.runtime.lastError.message || "Background worker unavailable. Please retry."}`;
            alertBox.style.display = "block";
          }
          return;
        }

        if (res && res.success) {
          if (alertBox) {
            alertBox.className = "trades-export-msg success";
            alertBox.textContent = `${res.message || `Successfully downloaded ${res.exportedCount} individual CSV files (${res.totalTradesCount} trades).`}`;
            alertBox.style.display = "block";
          }
          // If background downloads were not triggered, fallback to browser download
          if (Array.isArray(res.exportedFiles)) {
            res.exportedFiles.forEach((f, idx) => {
              if (
                f.csvContent &&
                (!f.downloadId || typeof chrome.downloads === "undefined")
              ) {
                setTimeout(
                  () => triggerBrowserDownload(f.csvContent, f.filename),
                  idx * 400,
                );
              }
            });
          }
        } else {
          if (alertBox) {
            alertBox.className = "trades-export-msg error";
            alertBox.textContent = `⚠️ ${res?.error || "Failed to download trades CSV files."}`;
            alertBox.style.display = "block";
          }
        }
      },
    );
  } catch (err) {
    setButtonsLoading(false);
    console.error(
      "[FinGroww Popup] exportAllProfilesTradesCsvAction error:",
      err,
    );
    if (alertBox) {
      alertBox.className = "trades-export-msg error";
      alertBox.textContent = `⚠️ ${err?.message || "Failed to export all profiles CSVs."}`;
      alertBox.style.display = "block";
    }
  }
}

// Trade Details CSV Export UI Controllers
function setupTradesExportControls() {
  const btn = document.getElementById("btnExportTradesCsv");
  const btnDaily = document.getElementById("btnExportTradesCsvDaily");
  const btnAll = document.getElementById("btnExportAllProfilesCsv");
  const btnDailyAll = document.getElementById("btnExportAllTradesCsvDaily");
  const chkAuto = document.getElementById("chkAutoDownloadTradesCsv");
  const lastTime = document.getElementById("tradesLastDownloadTime");

  if (btn) btn.addEventListener("click", exportSelectedProfileTradesCsv);
  if (btnDaily)
    btnDaily.addEventListener("click", exportSelectedProfileTradesCsv);
  if (btnAll) btnAll.addEventListener("click", exportAllProfilesTradesCsvAction);
  if (btnDailyAll)
    btnDailyAll.addEventListener("click", exportAllProfilesTradesCsvAction);

  if (chkAuto) {
    chrome.storage.local.get(
      [
        "fg_auto_download_csv_eod",
        "fg_eod_csv_last_time",
        "fg_eod_csv_last_msg",
      ],
      (res) => {
        chkAuto.checked = res.fg_auto_download_csv_eod !== false;
        if (lastTime && res.fg_eod_csv_last_time) {
          lastTime.textContent = `Last: ${res.fg_eod_csv_last_time} (${res.fg_eod_csv_last_msg || "Completed"})`;
        }
      },
    );

    chkAuto.addEventListener("change", (e) => {
      chrome.storage.local.set({ fg_auto_download_csv_eod: e.target.checked });
    });
  }
}

// Google Sheet Sync & Webhook UI Controllers
function setupGsheetSyncControls() {
  const gsheetBadge = document.getElementById("gsheetStatusBadge");
  const gsheetDesc = document.getElementById("gsheetStatusDesc");
  const btnToggleConfig = document.getElementById("btnToggleGsheetConfig");
  const configBox = document.getElementById("gsheetConfigBox");
  const txtUrl = document.getElementById("txtGsheetUrl");
  const btnSave = document.getElementById("btnSaveGsheetUrl");
  const chkAutoSync = document.getElementById("chkGsheetAutoSync");
  const btnSyncNow = document.getElementById("btnSyncGsheetNow");
  const btnExportCsv = document.getElementById("btnExportCsv");
  const syncIcon = document.getElementById("gsheetSyncIcon");
  const syncMsg = document.getElementById("gsheetLastSyncMsg");

  // Read stored Google Sheet config
  chrome.storage.local.get(
    [
      "fg_gsheet_url",
      "fg_gsheet_autosync",
      "fg_gsheet_last_sync_date",
      "fg_gsheet_last_sync_time",
      "fg_gsheet_last_sync_status",
      "fg_gsheet_last_sync_msg",
    ],
    (res) => {
      if (txtUrl && res.fg_gsheet_url) {
        txtUrl.value = res.fg_gsheet_url;
      }
      if (chkAutoSync && res.fg_gsheet_autosync !== undefined) {
        chkAutoSync.checked = res.fg_gsheet_autosync === true;
      }

      updateGsheetStatusUi(res);
    },
  );

  function updateGsheetStatusUi(state) {
    if (!gsheetBadge) return;
    const url = state?.fg_gsheet_url || txtUrl?.value?.trim();
    const status = state?.fg_gsheet_last_sync_status;
    const lastDate = state?.fg_gsheet_last_sync_date;

    if (!url) {
      gsheetBadge.className = "gsheet-badge gsheet-badge-idle";
      gsheetBadge.textContent = "Not Configured";
      if (gsheetDesc)
        gsheetDesc.textContent = "Click Config to connect Google Sheet";
    } else if (status === "SUCCESS") {
      gsheetBadge.className = "gsheet-badge gsheet-badge-ok";
      gsheetBadge.textContent = lastDate ? `Synced (${lastDate})` : "Connected";
      if (gsheetDesc)
        gsheetDesc.textContent = "Connected • Auto-syncs at 3:30 PM IST";
    } else if (status === "ERROR") {
      gsheetBadge.className = "gsheet-badge gsheet-badge-err";
      gsheetBadge.textContent = "Sync Error";
      if (gsheetDesc)
        gsheetDesc.textContent = "Error during last sync • Check Config";
    } else {
      gsheetBadge.className = "gsheet-badge gsheet-badge-ok";
      gsheetBadge.textContent = "Connected";
      if (gsheetDesc)
        gsheetDesc.textContent = "Connected • Auto-syncs at 3:30 PM IST";
    }

    if (syncMsg && state?.fg_gsheet_last_sync_msg) {
      syncMsg.textContent = state.fg_gsheet_last_sync_msg;
    }
  }

  const defaultConfigHtml = btnToggleConfig ? btnToggleConfig.innerHTML : "Config";
  const defaultSyncIconHtml = syncIcon ? syncIcon.innerHTML : "";
  const svgCheck = `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
  const svgAlert = `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;

  // Toggle Config Drawer
  if (btnToggleConfig && configBox) {
    btnToggleConfig.setAttribute("aria-expanded", "false");
    btnToggleConfig.addEventListener("click", () => {
      const isHidden = configBox.style.display === "none";
      configBox.style.display = isHidden ? "block" : "none";
      btnToggleConfig.setAttribute("aria-expanded", isHidden ? "true" : "false");
      if (isHidden) {
        btnToggleConfig.textContent = "✕ Close";
        if (txtUrl) txtUrl.focus();
      } else {
        btnToggleConfig.innerHTML = defaultConfigHtml;
      }
    });
  }

  // Save Webhook URL
  if (btnSave && txtUrl) {
    btnSave.addEventListener("click", () => {
      const url = txtUrl.value.trim();
      if (!url) {
        alert("Please paste your Google Apps Script Web App URL.");
        return;
      }
      if (url.includes("docs.google.com/spreadsheets")) {
        alert(
          "⚠️ You pasted the Google Sheet document URL!\n\nYou need the Apps Script Web App URL:\n1. In your sheet, click Extensions > Apps Script.\n2. Click Deploy > New deployment.\n3. Choose Web app, set access to 'Anyone', click Deploy.\n4. Copy the Web App URL (ends in /exec) and paste it here.",
        );
        return;
      }
      if (!url.startsWith("http")) {
        alert(
          "Please enter a valid Google Apps Script Web App URL (starts with https://script.google.com/...)",
        );
        return;
      }
      chrome.storage.local.set({ fg_gsheet_url: url }, () => {
        btnSave.textContent = "Saved ✓";
        setTimeout(() => {
          btnSave.textContent = "Save";
        }, 1500);
        updateGsheetStatusUi({ fg_gsheet_url: url });
      });
    });
  }

  // Auto-sync Checkbox
  if (chkAutoSync) {
    chkAutoSync.addEventListener("change", (e) => {
      chrome.storage.local.set({ fg_gsheet_autosync: e.target.checked });
    });
  }

  // Sync to Sheet Now Button (delegated to background service worker)
  if (btnSyncNow) {
    btnSyncNow.addEventListener("click", () => {
      chrome.storage.local.get(["fg_gsheet_url"], (res) => {
        const url = res.fg_gsheet_url || txtUrl?.value?.trim();
        if (!url) {
          if (configBox) configBox.style.display = "block";
          if (btnToggleConfig) {
            btnToggleConfig.setAttribute("aria-expanded", "true");
            btnToggleConfig.textContent = "✕ Close";
          }
          if (txtUrl) {
            txtUrl.focus();
            alert(
              "Please paste your Google Apps Script Webhook URL and click Save first.",
            );
          }
          return;
        }

        if (url.includes("docs.google.com/spreadsheets")) {
          alert(
            "You pasted the Google Sheet URL!\n\nPlease deploy the Apps Script Web App and paste the URL ending in /exec (see Config).",
          );
          return;
        }

        btnSyncNow.disabled = true;
        if (syncIcon) {
          syncIcon.innerHTML = defaultSyncIconHtml;
          syncIcon.classList.add("spinning");
        }
        if (syncMsg) syncMsg.textContent = "Syncing records to Google Sheet...";

        chrome.runtime.sendMessage(
          { type: "SYNC_GOOGLE_SHEET", options: { url } },
          (syncRes) => {
            btnSyncNow.disabled = false;
            if (syncIcon) syncIcon.classList.remove("spinning");
            const errMsg =
              chrome.runtime.lastError?.message ||
              (syncRes && !syncRes.success ? syncRes.error : null);

            if (syncRes && syncRes.success) {
              if (syncIcon) syncIcon.innerHTML = svgCheck;
              if (syncMsg)
                syncMsg.textContent = `Synced ${syncRes.count} rows successfully to Google Sheet!`;
              updateGsheetStatusUi({
                fg_gsheet_url: url,
                fg_gsheet_last_sync_status: "SUCCESS",
                fg_gsheet_last_sync_msg: `Synced ${syncRes.count} rows`,
              });
            } else {
              if (syncIcon) syncIcon.innerHTML = svgAlert;
              const msg = errMsg || "Sync failed";
              if (syncMsg) syncMsg.textContent = `Sync failed: ${msg}`;
              updateGsheetStatusUi({
                fg_gsheet_url: url,
                fg_gsheet_last_sync_status: "ERROR",
                fg_gsheet_last_sync_msg: msg,
              });
            }

            setTimeout(() => {
              if (syncIcon) syncIcon.innerHTML = defaultSyncIconHtml;
            }, 3000);
          },
        );
      });
    });
  }

  // Export CSV Button
  if (btnExportCsv) {
    btnExportCsv.addEventListener("click", exportDailyPnlToCsv);
  }
}

// Event Listeners & Boot
document.addEventListener("DOMContentLoaded", async () => {
  // Read stored data first for instant render
  try {
    const stored = await chrome.storage.local.get([
      "fg_latest_data",
      "fg_selected_profile",
      "fg_show_after_hours",
      "fg_pill_hidden",
      "fg_daily_pnl_history",
      "fg_profiles_cache",
    ]);

    if (stored && stored.fg_selected_profile) {
      currentProfile = stored.fg_selected_profile;
    }
    if (stored && stored.fg_profiles_cache) {
      cachedProfiles = stored.fg_profiles_cache;
    }
    if (stored && stored.fg_daily_pnl_history) {
      cachedDailyHistory = filterRealHistory(stored.fg_daily_pnl_history);
      chrome.storage.local.set({ fg_daily_pnl_history: cachedDailyHistory });
    }
    if (stored && stored.fg_latest_data) {
      updatePopupUi(stored.fg_latest_data);
      if (stored.fg_latest_data.daily_pnl) {
        cachedDailyHistory = filterRealHistory(stored.fg_latest_data.daily_pnl);
      }
      if (typeof stored.fg_latest_data.is_market_open === "boolean") {
        updateMarketStatusIndicator(stored.fg_latest_data.is_market_open);
      }
    }

    renderDailyPnlView();

    const toggleShowPill = document.getElementById("toggleShowPill");
    if (toggleShowPill) {
      toggleShowPill.checked = stored?.fg_pill_hidden !== true;
      toggleShowPill.addEventListener("change", (e) => {
        chrome.storage.local.set({ fg_pill_hidden: !e.target.checked });
      });
    }

    const toggleShow = document.getElementById("toggleShowAfterHours");
    if (toggleShow) {
      toggleShow.checked = stored?.fg_show_after_hours === true;
      toggleShow.addEventListener("change", (e) => {
        chrome.storage.local.set({ fg_show_after_hours: e.target.checked });
      });
    }
  } catch (e) {}

  // Trigger end-of-day auto sync & CSV download check if after market close
  chrome.runtime.sendMessage({ type: "CHECK_END_OF_DAY_SYNC" });
  chrome.runtime.sendMessage({ type: "CHECK_END_OF_DAY_CSV_DOWNLOAD" });

  updateMarketStatusIndicator();
  setInterval(updateMarketStatusIndicator, 1000);

  // Initialize Trade Details CSV controls & Google Sheet sync
  setupTradesExportControls();
  setupGsheetSyncControls();

  // Tab Navigation Handling
  const tabBtnPositions = document.getElementById("tabBtnPositions");
  const tabBtnDailyPnl = document.getElementById("tabBtnDailyPnl");
  const panelPositions = document.getElementById("panelPositions");
  const panelDailyPnl = document.getElementById("panelDailyPnl");

  function switchTab(tab) {
    activeTab = tab;
    if (tab === "positions") {
      tabBtnPositions.classList.add("active");
      tabBtnPositions.setAttribute("aria-selected", "true");
      tabBtnDailyPnl.classList.remove("active");
      tabBtnDailyPnl.setAttribute("aria-selected", "false");
      if (panelPositions) panelPositions.style.display = "block";
      if (panelDailyPnl) panelDailyPnl.style.display = "none";
    } else {
      tabBtnDailyPnl.classList.add("active");
      tabBtnDailyPnl.setAttribute("aria-selected", "true");
      tabBtnPositions.classList.remove("active");
      tabBtnPositions.setAttribute("aria-selected", "false");
      if (panelDailyPnl) panelDailyPnl.style.display = "block";
      if (panelPositions) panelPositions.style.display = "none";
      renderDailyPnlView();
    }
  }

  if (tabBtnPositions)
    tabBtnPositions.addEventListener("click", () => switchTab("positions"));
  if (tabBtnDailyPnl)
    tabBtnDailyPnl.addEventListener("click", () => switchTab("dailyPnl"));

  // Daily P&L User Filter Change
  const selDailyUser = document.getElementById("selDailyUser");
  if (selDailyUser) {
    selDailyUser.addEventListener("change", (e) => {
      selectedDailyUser = e.target.value;
      renderDailyPnlView();
    });
  }

  // Fetch live profiles directly from API with JWT auth (merges profiles + leaderboard for ALL profiles)
  async function fetchLiveProfiles() {
    const [data, lbData] = await Promise.all([
      popupAuthFetch("/api/paper/profiles"),
      popupAuthFetch("/api/paper/leaderboard"),
    ]);
    const profMap = new Map();
    const addCand = (p) => {
      const u = typeof p === "string" ? p : p?.user_name || p?.name;
      if (!u || u.includes("ALL USERS")) return;
      profMap.set(u, { ...(profMap.get(u) || {}), ...(typeof p === "object" ? p : { user_name: u }), user_name: u });
    };
    const pArr = Array.isArray(data) ? data : data?.profiles || [];
    const lArr = Array.isArray(lbData) ? lbData : lbData?.leaderboard || [];
    pArr.forEach(addCand);
    lArr.forEach(addCand);
    const list = Array.from(profMap.values());
    if (list.length > 0) {
      cachedProfiles = list;
      chrome.storage.local.set({ fg_profiles_cache: list });
      updatePopupUi({ profiles: list, profile: currentProfile });
      renderDailyPnlView();
      return list;
    }
  }

  // Directly fetch session data + today's trades for selected profile from server
  async function fetchAndApplyProfileSession(profileName) {
    if (!profileName) return;
    const [data, tData] = await Promise.all([
      popupAuthFetch(`/api/paper/session/state?user=${encodeURIComponent(profileName)}`),
      popupAuthFetch(`/api/paper/trades?user=${encodeURIComponent(profileName)}&limit=10000`),
    ]);
    if (data && currentProfile === profileName) {
      const acc = data.account || {};
      const positions = data.active_positions || [];
      if (tData && Array.isArray(tData.trades)) {
        const { dateKey: todayKey } = getIstDateInfo();
        const { dayClosedTrades, dayOpenPositions } = filterCurrentDayTradesAndPositions(
          tData.trades,
          positions,
          todayKey,
        );
        const metrics = computeDailyMetricsFromTrades(dayClosedTrades, dayOpenPositions);
        const initCap = Number(acc.initial_capital) || 100000;
        acc.today_pnl = metrics.totalPnl;
        acc.today_realized_pnl = metrics.realizedPnl;
        acc.today_unrealized_pnl = metrics.unrealizedPnl;
        acc.today_charges = metrics.charges;
        acc.today_trades_count = metrics.tradesCount;
        acc.today_return_pct = Number(((metrics.totalPnl / initCap) * 100).toFixed(2));
      }
      updatePopupUi({
        profile: profileName,
        account: acc,
        positions: positions,
        status: data.status || "RUNNING",
        leaderboard: cachedLeaderboard,
        profiles: cachedProfiles,
      });
    }
  }

  // Request fresh sync from background
  chrome.runtime.sendMessage({ type: "FORCE_REFRESH" });
  fetchLiveProfiles();

  // Listen for real-time background sync updates
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") {
      if (changes.fg_show_after_hours !== undefined) {
        const toggleShow = document.getElementById("toggleShowAfterHours");
        if (toggleShow)
          toggleShow.checked = changes.fg_show_after_hours.newValue === true;
      }
      if (changes.fg_pill_hidden !== undefined) {
        const toggleShowPill = document.getElementById("toggleShowPill");
        if (toggleShowPill)
          toggleShowPill.checked = changes.fg_pill_hidden.newValue !== true;
      }
      if (changes.fg_selected_profile) {
        const newProf = changes.fg_selected_profile.newValue;
        if (newProf && newProf !== currentProfile) {
          currentProfile = newProf;
          const selProf = document.getElementById("selProfile");
          if (selProf && selProf.value !== currentProfile) {
            selProf.value = currentProfile;
          }
          fetchAndApplyProfileSession(currentProfile);
        }
      }
      if (
        changes.fg_profiles_cache &&
        Array.isArray(changes.fg_profiles_cache.newValue)
      ) {
        cachedProfiles = changes.fg_profiles_cache.newValue;
        updatePopupUi({ profiles: cachedProfiles, profile: currentProfile });
        renderDailyPnlView();
      }
      if (changes.fg_daily_pnl_history) {
        cachedDailyHistory = filterRealHistory(
          changes.fg_daily_pnl_history.newValue,
        );
        renderDailyPnlView();
      }
      if (changes.fg_access_token !== undefined || changes.fg_auth_required !== undefined || changes.fg_auth_user !== undefined) {
        refreshAuthBannerState();
      }
      if (changes.fg_latest_data) {
        updatePopupUi(changes.fg_latest_data.newValue);
        if (changes.fg_latest_data.newValue?.daily_pnl) {
          cachedDailyHistory = filterRealHistory(
            changes.fg_latest_data.newValue.daily_pnl,
          );
          renderDailyPnlView();
        }
        if (
          typeof changes.fg_latest_data.newValue?.is_market_open === "boolean"
        ) {
          updateMarketStatusIndicator(
            changes.fg_latest_data.newValue.is_market_open,
          );
        }
      }
    }
  });

  // Profile Selector Change
  const sel = document.getElementById("selProfile");
  if (sel) {
    sel.addEventListener("change", (e) => {
      const selected = e.target.value;
      if (selected && selected !== currentProfile) {
        currentProfile = selected;
        cachedAccount = {};
        cachedPositions = [];

        // Visual feedback
        const rankVal = document.getElementById("rankVal");
        if (rankVal) rankVal.textContent = "Loading profile...";
        const pnlVal = document.getElementById("totalPnl");
        if (pnlVal) pnlVal.textContent = "₹...";
        const posBody = document.getElementById("positionsTableBody");
        if (posBody) {
          posBody.innerHTML = `<tr><td colspan="7" class="empty-state">Loading active positions for <strong>${selected}</strong>...</td></tr>`;
        }

        chrome.storage.local.set({ fg_selected_profile: selected });
        chrome.runtime.sendMessage({ type: "SET_PROFILE", profile: selected });
        fetchAndApplyProfileSession(selected);
      }
    });
  }

  // Refresh Button
  const btnRefresh = document.getElementById("btnRefresh");
  if (btnRefresh) {
    btnRefresh.addEventListener("click", () => {
      const icon = document.getElementById("refreshIcon");
      if (icon) icon.classList.add("spinning");
      chrome.runtime.sendMessage({ type: "FORCE_REFRESH" }, () => {
        setTimeout(() => {
          if (icon) icon.classList.remove("spinning");
        }, 600);
      });
    });
  }

  // Leaderboard Link
  const btnLeaderboard = document.getElementById("btnOpenLeaderboard");
  if (btnLeaderboard) {
    btnLeaderboard.addEventListener("click", () => {
      chrome.tabs.create({
        url: "https://fingroww.tech/ai-auto-paper-trading.html#leaderboardSection",
      });
    });
  }

  // Auth Banner & Login/Logout Controls
  async function refreshAuthBannerState() {
    const st = await chrome.storage.local.get(["fg_access_token", "fg_auth_required", "fg_auth_user"]);
    const hasToken = Boolean(st?.fg_access_token);
    const authReq = st?.fg_auth_required === true;
    const user = st?.fg_auth_user || null;

    const loginCard = document.getElementById("authLoginCard");
    const userStrip = document.getElementById("authUserStrip");
    const userLabel = document.getElementById("authUserLabel");

    if (!hasToken || authReq) {
      if (loginCard) loginCard.style.display = "block";
      if (userStrip) userStrip.style.display = "none";
    } else {
      if (loginCard) loginCard.style.display = "none";
      if (userStrip) userStrip.style.display = "flex";
      if (userLabel) {
        const displayName = user?.full_name || user?.trading_profile_name || user?.email || user?.username || "Signed in";
        userLabel.textContent = displayName;
        userLabel.title = user?.email ? `Signed in as ${user.email}` : displayName;
      }
    }
  }

  const authLoginForm = document.getElementById("authLoginForm");
  if (authLoginForm) {
    authLoginForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const emailEl = document.getElementById("authEmailInput");
      const passEl = document.getElementById("authPasswordInput");
      const btnLogin = document.getElementById("btnAuthLogin");
      const errBox = document.getElementById("authLoginError");

      const email = (emailEl?.value || "").trim();
      const password = passEl?.value || "";
      if (!email || !password) return;

      if (btnLogin) {
        btnLogin.disabled = true;
        btnLogin.textContent = "Signing In...";
      }
      if (errBox) errBox.style.display = "none";

      chrome.runtime.sendMessage({ type: "AUTH_LOGIN", email, password }, (res) => {
        if (btnLogin) {
          btnLogin.disabled = false;
          btnLogin.textContent = "Sign In";
        }
        if (res && res.success) {
          if (passEl) passEl.value = "";
          refreshAuthBannerState();
          fetchLiveProfiles();
          chrome.runtime.sendMessage({ type: "FORCE_REFRESH" });
        } else {
          if (errBox) {
            errBox.textContent = res?.error || "Login failed. Check credentials.";
            errBox.style.display = "block";
          }
        }
      });
    });
  }

  const btnAuthLogout = document.getElementById("btnAuthLogout");
  if (btnAuthLogout) {
    btnAuthLogout.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "AUTH_LOGOUT" }, () => {
        refreshAuthBannerState();
      });
    });
  }

  refreshAuthBannerState();
});
