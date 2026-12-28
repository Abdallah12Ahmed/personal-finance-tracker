// ==================== GLOBAL STATE ====================
const TAB_UNLOCK_KEY = "sf_tab_unlocked_v6";
const LAST_ACTIVE_KEY = "sf_last_active_ts_v6";
const REQUEST_TIMEOUT_MS = 15000;

let activeTab = "overview";
let currentYear = new Date().getFullYear();
let currentMonthNum = new Date().getMonth() + 1;

let userProfile = {
  user_name: "Abdallah",
  user_title: "Personal Money Hub",
  user_avatar: "👤",
  currency: "EGP",
  lock_on_close: true,
  auto_lock_minutes: 5,
  privacy_mode: false,
  pin_length: 4,
  stats: null,
};

let privacyMode = false;
let expectedPinLength = 4;
let isSubmittingPin = false;
let isAppUnlocked = false;
let idleLockTimer = null;
let lastActivityStamp = Date.now();
let pinLockoutInterval = null;
let pinLockoutUntilTs = 0;

let dashboardData = null;
let allCategories = [];
let allWallets = [];
let allTransfers = [];
let allDebts = [];
let allGoals = [];
let allTemplates = [];
let recurringData = {
  bills: [],
  active_count: 0,
  overdue_count: 0,
  due_soon_count: 0,
  monthly_commitment: 0,
  paid_this_month: 0,
  remaining_this_month: 0,
};

let debtFilter = "all";
let recurringFilter = "all";
let selectedOverviewWalletFilter = "all";

// Date Picker State (Day / Month / Year)
const PICKER_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PICKER_WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const FULL_WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
let selectedDate = null; // null = Full Month, or "YYYY-MM-DD"
let pickerMode = "days"; // "days" | "months"
let pickerYear = currentYear;
let pickerMonth = currentMonthNum;

// Reports State
let reportMode = "daily"; // "daily" | "monthly"
let lastReportData = null;

// Add/Edit Transaction or Debt Modal State
let currentMode = "expense"; // "expense" | "income" | "debt"
let selectedCategoryId = null;
let selectedWalletId = null;
let debtDirection = "debit"; // "credit" | "debit"
let editingId = null;

// Daily Limit Modal State
let selectedLimitMode = "manual";

// Wallet Modal State
let editingWalletId = null;

// Template Modal State
let editingTemplateId = null;
let templateFormType = "expense";
let activeQuickUseTemplateId = null;

// Recurring Modal State
let editingRecurringId = null;
let activePayBillId = null;

// Debt Payment Modal State
let activeDebtPayId = null;
let activeDebtPayRemaining = 0;

// Goal Modal State
let editingGoalId = null;
let activeContributeGoalId = null;
let activeContributeGoalBalance = 0;
let contributeType = "deposit";

// Overdraft Confirmation Modal State
let overdraftResolver = null;

// Accessible Modal Focus-Trap Stack
const openModalStack = []; // Array<{ id: string, prevFocus: Element | null }>

// Lazy-loaded External Script Cache
const scriptLoadPromises = {};

// Charts
let catDoughnutChart = null;
let monthlyTrendChart = null;
let deepDiveChart = null;

// ==================== UTILITIES ====================
function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons();
  }
}

function getCurrency() {
  return userProfile?.currency || "EGP";
}

function formatRawMoney(val) {
  const num = Number(val || 0);
  return `${num.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${getCurrency()}`;
}

function formatMoney(val) {
  if (privacyMode) return `•••• ${getCurrency()}`;
  return formatRawMoney(val);
}

function formatReportMoney(val) {
  return `<span class="privacy-blur">${escapeHtml(formatRawMoney(val))}</span>`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getSelectedMonthStr() {
  return `${currentYear}-${String(currentMonthNum).padStart(2, "0")}`;
}

function formatMonthLabel(year, monthNum) {
  return `${PICKER_MONTHS[(monthNum || 1) - 1] || "Jan"} ${year}`;
}

function getTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatShortDate(dateStr) {
  if (!dateStr) return "";
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return `${days[dt.getDay()]}, ${PICKER_MONTHS[m - 1]} ${d}`;
}

function formatHeaderDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return `${PICKER_MONTHS[m - 1]} ${d}, ${y}`;
}

function getTimeGreeting() {
  const hr = new Date().getHours();
  if (hr < 12) return "Good morning";
  if (hr < 18) return "Good afternoon";
  return "Good evening";
}

function getDefaultWalletId() {
  const def = allWallets.find((w) => w.is_default) || allWallets[0];
  return def ? def.id : null;
}

function buildWalletOptionsHtml(selectedId = null) {
  if (!allWallets.length) return `<option value="">Default Wallet</option>`;
  const target = selectedId ?? getDefaultWalletId();
  return allWallets
    .map(
      (w) =>
        `<option value="${w.id}" ${Number(w.id) === Number(target) ? "selected" : ""}>${escapeHtml(w.icon)} ${escapeHtml(w.name)}</option>`
    )
    .join("");
}

function buildCategoryOptionsHtml(type = "expense", selectedId = null, includeNone = false) {
  const cats = allCategories.filter((c) => !type || c.type === type);
  let html = includeNone ? `<option value="">None / Auto</option>` : "";
  html += cats
    .map(
      (c) =>
        `<option value="${c.id}" ${Number(c.id) === Number(selectedId) ? "selected" : ""}>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`
    )
    .join("");
  return html;
}

function loadExternalScript(src, globalCheckFn) {
  if (globalCheckFn()) return Promise.resolve();
  if (scriptLoadPromises[src]) return scriptLoadPromises[src];

  scriptLoadPromises[src] = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = () => {
      if (globalCheckFn()) resolve();
      else {
        delete scriptLoadPromises[src];
        reject(new Error("Library loaded but unavailable"));
      }
    };
    s.onerror = () => {
      delete scriptLoadPromises[src];
      reject(new Error("Could not load export library — check your internet connection"));
    };
    document.head.appendChild(s);
  });
  return scriptLoadPromises[src];
}

// ==================== APP STATE BANNER (LOADING / TIMEOUT / RETRY) ====================
function showAppBanner(message, { loading = false, error = false, retryFn = null } = {}) {
  const banner = document.getElementById("appStateBanner");
  const spinner = document.getElementById("appStateSpinner");
  const textEl = document.getElementById("appStateText");
  const retryBtn = document.getElementById("retryLoadBtn");
  if (!banner) return;

  textEl.textContent = message;
  spinner.classList.toggle("hidden", !loading);
  banner.classList.remove("hidden", "border-slate-700/70", "border-rose-500/40", "bg-rose-500/10");
  if (error) {
    banner.classList.add("border-rose-500/40", "bg-rose-500/10");
  } else {
    banner.classList.add("border-slate-700/70");
  }

  if (retryFn) {
    retryBtn.classList.remove("hidden");
    retryBtn.onclick = () => retryFn();
  } else {
    retryBtn.classList.add("hidden");
    retryBtn.onclick = null;
  }
}

function hideAppBanner() {
  const banner = document.getElementById("appStateBanner");
  if (banner) banner.classList.add("hidden");
}

// ==================== TOASTS (BOTTOM-CENTER, MAX 2 STACKED) ====================
function showToast(message, type = "success") {
  const container = document.getElementById("toastContainer");
  if (!container) return;

  // Keep at most 2 toasts visible so they never pile up
  while (container.children.length >= 2) {
    container.firstElementChild.remove();
  }

  const colors = {
    success: "bg-emerald-500/95 text-slate-950 border-emerald-300/40",
    danger: "bg-rose-500/95 text-white border-rose-300/40",
    info: "bg-cyan-500/95 text-slate-950 border-cyan-300/40",
  };
  const el = document.createElement("div");
  el.className = `pointer-events-auto px-4 py-2.5 rounded-2xl text-xs font-bold shadow-xl border backdrop-blur-md text-center animate-in ${colors[type] || colors.success}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 250);
  }, 2900);
}

// ==================== MODAL ACCESSIBILITY & FOCUS TRAP ====================
function getFocusableElements(container) {
  if (!container) return [];
  const selectors = [
    "a[href]",
    "button:not([disabled]):not([tabindex='-1'])",
    "input:not([disabled]):not([type='hidden'])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]:not([tabindex='-1'])",
  ].join(",");
  return Array.from(container.querySelectorAll(selectors)).filter((el) => {
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && el.offsetParent !== null;
  });
}

function openModalElement(modalId) {
  const el = document.getElementById(modalId);
  if (!el) return;
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  el.classList.remove("hidden");
  el.classList.add("flex");

  const idx = openModalStack.findIndex((m) => m.id === modalId);
  if (idx !== -1) openModalStack.splice(idx, 1);
  openModalStack.push({ id: modalId, prevFocus });

  setTimeout(() => {
    const focusables = getFocusableElements(el);
    if (focusables.length) focusables[0].focus();
  }, 30);
}

function closeModalElement(modalId) {
  const el = document.getElementById(modalId);
  if (!el) return;
  el.classList.add("hidden");
  el.classList.remove("flex");

  const idx = openModalStack.findIndex((m) => m.id === modalId);
  let prevFocus = null;
  if (idx !== -1) {
    prevFocus = openModalStack[idx].prevFocus;
    openModalStack.splice(idx, 1);
  }
  if (prevFocus && typeof prevFocus.focus === "function" && document.contains(prevFocus)) {
    prevFocus.focus();
  }
}

function getActiveTrapContainer() {
  const pinOverlay = document.getElementById("pinOverlay");
  if (pinOverlay && !pinOverlay.classList.contains("hidden")) {
    return pinOverlay;
  }
  if (openModalStack.length > 0) {
    return document.getElementById(openModalStack[openModalStack.length - 1].id);
  }
  return null;
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    const pop = document.getElementById("monthPickerPopover");
    if (pop && !pop.classList.contains("hidden")) {
      pop.classList.add("hidden");
      document.getElementById("monthPickerToggleBtn")?.setAttribute("aria-expanded", "false");
      document.getElementById("monthPickerToggleBtn")?.focus();
      return;
    }
    if (openModalStack.length > 0) {
      const topId = openModalStack[openModalStack.length - 1].id;
      if (topId === "overdraftModal") {
        resolveOverdraftModal(false);
      } else if (topId === "mobileMoreSheet") {
        closeMobileMore();
      } else {
        closeModalElement(topId);
      }
    }
    return;
  }

  if (e.key === "Tab") {
    const container = getActiveTrapContainer();
    if (!container) return;
    const focusables = getFocusableElements(container);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    if (e.shiftKey) {
      if (document.activeElement === first || !container.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last || !container.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }
});

// ==================== FETCH WITH TIMEOUT & OVERDRAFT CONFIRMATION ====================
async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      credentials: "same-origin",
      ...options,
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error("Request timed out — server is not responding");
    }
    throw new Error("Network error — check your connection or server");
  } finally {
    clearTimeout(timer);
  }
}

async function apiFetch(url, options = {}) {
  const config = {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  };
  const res = await fetchWithTimeout(url, config);
  if (res.status === 401) {
    try {
      sessionStorage.removeItem(TAB_UNLOCK_KEY);
    } catch (_) {}
    showPinOverlay();
    throw new Error("Session expired, enter PIN");
  }
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_) {
    data = {};
  }
  if (!res.ok) {
    const err = new Error(data.error || `Server error (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function promptOverdraftConfirmation(info) {
  return new Promise((resolve) => {
    overdraftResolver = resolve;
    document.getElementById("odWalletName").textContent = info.wallet_name || "Wallet";
    document.getElementById("odCurrentBal").textContent = formatMoney(info.current_balance);
    document.getElementById("odRequiredAmt").textContent = formatMoney(info.required_amount);
    document.getElementById("odProjectedBal").textContent = formatMoney(info.projected_balance);
    openModalElement("overdraftModal");
    refreshIcons();
  });
}

function resolveOverdraftModal(confirmed) {
  closeModalElement("overdraftModal");
  if (overdraftResolver) {
    const fn = overdraftResolver;
    overdraftResolver = null;
    fn(Boolean(confirmed));
  }
}

document.getElementById("overdraftCancelBtn").addEventListener("click", () => resolveOverdraftModal(false));
document.getElementById("overdraftConfirmBtn").addEventListener("click", () => resolveOverdraftModal(true));

async function apiMutateWithOverdraft(url, method, payload) {
  try {
    return await apiFetch(url, {
      method,
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (err.status === 409 && err.data && err.data.code === "overdraft_warning") {
      const proceed = await promptOverdraftConfirmation(err.data);
      if (!proceed) {
        return { _cancelled: true };
      }
      return await apiFetch(url, {
        method,
        body: JSON.stringify({ ...payload, allow_overdraft: true }),
      });
    }
    throw err;
  }
}

// ==================== AUTO-LOCK & IDLE TIMEOUT ====================
function clearIdleLockTimer() {
  if (idleLockTimer) {
    clearTimeout(idleLockTimer);
    idleLockTimer = null;
  }
}

function resetIdleLockTimer() {
  clearIdleLockTimer();
  if (!isAppUnlocked) return;
  const mins = Number(userProfile.auto_lock_minutes || 0);
  if (mins <= 0) return;
  lastActivityStamp = Date.now();
  try {
    sessionStorage.setItem(LAST_ACTIVE_KEY, String(lastActivityStamp));
  } catch (_) {}

  idleLockTimer = setTimeout(() => {
    lockApp("Locked after inactivity");
  }, mins * 60 * 1000);
}

async function lockApp(reasonMsg = "App locked") {
  clearIdleLockTimer();
  isAppUnlocked = false;
  try {
    sessionStorage.removeItem(TAB_UNLOCK_KEY);
    sessionStorage.removeItem(LAST_ACTIVE_KEY);
  } catch (_) {}
  try {
    await fetchWithTimeout("/api/auth/logout", { method: "POST" }, 5000);
  } catch (_) {}
  showPinOverlay();
  if (reasonMsg) showToast(reasonMsg, "info");
}

let activityThrottleTs = 0;
function onUserActivity() {
  if (!isAppUnlocked) return;
  const now = Date.now();
  if (now - activityThrottleTs < 4000) return;
  activityThrottleTs = now;
  resetIdleLockTimer();
}

["click", "keydown", "touchstart", "mousemove", "scroll"].forEach((evt) => {
  window.addEventListener(evt, onUserActivity, { passive: true });
});

document.addEventListener("visibilitychange", () => {
  if (!isAppUnlocked) return;
  const mins = Number(userProfile.auto_lock_minutes || 0);
  if (mins <= 0) return;
  if (document.visibilityState === "hidden") {
    lastActivityStamp = Date.now();
    try {
      sessionStorage.setItem(LAST_ACTIVE_KEY, String(lastActivityStamp));
    } catch (_) {}
  } else if (document.visibilityState === "visible") {
    const stored = Number(sessionStorage.getItem(LAST_ACTIVE_KEY) || lastActivityStamp || Date.now());
    if (Date.now() - stored >= mins * 60 * 1000) {
      lockApp("Locked after inactivity");
    } else {
      resetIdleLockTimer();
    }
  }
});

// ==================== PRIVACY EYE MODE ====================
function applyPrivacyUI() {
  document.body.classList.toggle("privacy-on", privacyMode);
  const showSpan = document.getElementById("privacyIconShow");
  const hideSpan = document.getElementById("privacyIconHide");
  const btn = document.getElementById("privacyToggleBtn");

  if (showSpan && hideSpan) {
    showSpan.classList.toggle("hidden", privacyMode);
    showSpan.classList.toggle("flex", !privacyMode);
    hideSpan.classList.toggle("hidden", !privacyMode);
    hideSpan.classList.toggle("flex", privacyMode);
  }
  if (btn) {
    btn.setAttribute("aria-pressed", privacyMode ? "true" : "false");
    btn.classList.toggle("border-emerald-500/50", privacyMode);
    btn.classList.toggle("bg-emerald-500/15", privacyMode);
  }
}

function rerenderAllViews() {
  renderDashboard();
  renderWalletsTab();
  renderAnalytics();
  renderRecurringTab();
  renderGoals();
  renderDebts();
  renderCategoriesTab();
}

document.getElementById("privacyToggleBtn").addEventListener("click", async () => {
  privacyMode = !privacyMode;
  userProfile.privacy_mode = privacyMode;
  applyPrivacyUI();
  rerenderAllViews();
  showToast(privacyMode ? "Privacy mode ON — amounts hidden" : "Privacy mode OFF", "info");
  try {
    await apiFetch("/api/profile", {
      method: "PUT",
      body: JSON.stringify({ privacy_mode: privacyMode }),
    });
  } catch (_) {}
});

// ==================== AUTO-UNLOCK PIN AUTH WITH LOCKOUT COUNTDOWN ====================
function renderPinDots(filledCount) {
  const dotsWrap = document.getElementById("pinDots");
  const count = Math.max(4, Math.min(8, Number(expectedPinLength) || 4));
  let html = "";
  for (let i = 0; i < count; i++) {
    const filled = i < filledCount;
    html += `<span class="w-3.5 h-3.5 rounded-full transition-all duration-150 ${
      filled
        ? "bg-emerald-400 scale-110 shadow-md shadow-emerald-400/50"
        : "bg-slate-800 border border-slate-600"
    }"></span>`;
  }
  dotsWrap.innerHTML = html;
}

function setPinControlsDisabled(disabled) {
  const input = document.getElementById("pinInput");
  if (input) input.disabled = disabled;
  document.querySelectorAll("#pinKeypad button").forEach((b) => {
    b.disabled = disabled;
    b.classList.toggle("opacity-40", disabled);
    b.classList.toggle("cursor-not-allowed", disabled);
  });
}

function clearPinLockoutTimer() {
  if (pinLockoutInterval) {
    clearInterval(pinLockoutInterval);
    pinLockoutInterval = null;
  }
  pinLockoutUntilTs = 0;
  setPinControlsDisabled(false);
}

function formatCountdown(secs) {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

function startPinLockoutCountdown(seconds, baseMessage = null) {
  clearPinLockoutTimer();
  const totalSec = Math.max(1, Math.ceil(Number(seconds) || 0));
  pinLockoutUntilTs = Date.now() + totalSec * 1000;
  setPinControlsDisabled(true);

  const errEl = document.getElementById("pinError");
  const statusEl = document.getElementById("pinStatusMsg");
  const input = document.getElementById("pinInput");
  input.value = "";
  renderPinDots(0);

  const tick = () => {
    const rem = Math.ceil((pinLockoutUntilTs - Date.now()) / 1000);
    if (rem <= 0) {
      clearPinLockoutTimer();
      errEl.classList.add("hidden");
      statusEl.textContent = `Enter your ${expectedPinLength}-digit PIN — unlocks automatically`;
      input.focus();
      return;
    }
    const label = formatCountdown(rem);
    errEl.textContent = baseMessage && rem === totalSec ? baseMessage : `Locked. Try again in ${label}.`;
    errEl.classList.remove("hidden");
    statusEl.textContent = `Temporarily locked (${label})`;
  };

  tick();
  pinLockoutInterval = setInterval(tick, 1000);
}

function showPinOverlay(retryAfterSec = 0) {
  isAppUnlocked = false;
  clearIdleLockTimer();

  const overlay = document.getElementById("pinOverlay");
  const input = document.getElementById("pinInput");
  const errEl = document.getElementById("pinError");
  const statusEl = document.getElementById("pinStatusMsg");

  document.getElementById("pinUserAvatar").textContent = userProfile.user_avatar || "👤";
  document.getElementById("pinUserName").textContent = userProfile.user_name
    ? `Welcome, ${userProfile.user_name}`
    : "Welcome Back";

  input.value = "";
  renderPinDots(0);
  overlay.classList.remove("hidden");
  overlay.classList.add("flex");

  if (retryAfterSec > 0) {
    startPinLockoutCountdown(retryAfterSec);
  } else {
    clearPinLockoutTimer();
    errEl.classList.add("hidden");
    statusEl.textContent = `Enter your ${expectedPinLength}-digit PIN — unlocks automatically`;
    setTimeout(() => input.focus(), 100);
  }
}

function hidePinOverlay() {
  clearPinLockoutTimer();
  isAppUnlocked = true;
  const overlay = document.getElementById("pinOverlay");
  overlay.classList.add("hidden");
  overlay.classList.remove("flex");
  resetIdleLockTimer();
}

async function submitPinLogin(pinVal) {
  if (isSubmittingPin || pinLockoutUntilTs > Date.now()) return;
  const pin = String(pinVal || "").trim();
  if (!pin) return;

  const errEl = document.getElementById("pinError");
  const statusEl = document.getElementById("pinStatusMsg");
  const input = document.getElementById("pinInput");
  const card = document.getElementById("pinCard");

  isSubmittingPin = true;
  errEl.classList.add("hidden");
  statusEl.textContent = "Unlocking...";

  try {
    const res = await fetchWithTimeout(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin }),
      },
      12000
    );
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      card.classList.remove("animate-shake");
      void card.offsetWidth;
      card.classList.add("animate-shake");

      if (data.retry_after && data.retry_after > 0) {
        startPinLockoutCountdown(data.retry_after, data.error);
      } else {
        errEl.textContent = data.error || "Incorrect PIN, try again.";
        errEl.classList.remove("hidden");
        statusEl.textContent = `Enter your ${expectedPinLength}-digit PIN`;
        setTimeout(() => {
          input.value = "";
          renderPinDots(0);
          input.focus();
        }, 260);
      }
      return;
    }

    try {
      sessionStorage.setItem(TAB_UNLOCK_KEY, "1");
      sessionStorage.setItem(LAST_ACTIVE_KEY, String(Date.now()));
    } catch (_) {}

    if (data.profile) {
      userProfile = { ...userProfile, ...data.profile };
      privacyMode = Boolean(userProfile.privacy_mode);
      applyProfileToUI();
      applyPrivacyUI();
    }
    input.value = "";
    renderPinDots(0);
    hidePinOverlay();
    await loadAllData();
    showToast(`Welcome back, ${userProfile.user_name}!`);
  } catch (err) {
    errEl.textContent = err.message || "Network error, try again.";
    errEl.classList.remove("hidden");
    statusEl.textContent = "Check your connection";
    input.value = "";
    renderPinDots(0);
  } finally {
    isSubmittingPin = false;
  }
}

function handlePinValueChange(rawVal) {
  if (pinLockoutUntilTs > Date.now()) return;
  const input = document.getElementById("pinInput");
  const clean = String(rawVal || "").replace(/\D/g, "").slice(0, 8);
  if (input.value !== clean) input.value = clean;
  document.getElementById("pinError").classList.add("hidden");
  renderPinDots(clean.length);

  if (clean.length === expectedPinLength && !isSubmittingPin) {
    submitPinLogin(clean);
  }
}

document.getElementById("pinInput").addEventListener("input", (e) => {
  handlePinValueChange(e.target.value);
});

document.getElementById("pinForm").addEventListener("submit", (e) => {
  e.preventDefault();
  submitPinLogin(document.getElementById("pinInput").value);
});

document.querySelectorAll("[data-pin-key]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (isSubmittingPin || pinLockoutUntilTs > Date.now()) return;
    const input = document.getElementById("pinInput");
    if (input.value.length >= expectedPinLength) return;
    handlePinValueChange(input.value + btn.dataset.pinKey);
  });
});

document.getElementById("pinClearBtn").addEventListener("click", () => {
  if (isSubmittingPin || pinLockoutUntilTs > Date.now()) return;
  handlePinValueChange("");
  document.getElementById("pinInput").focus();
});

document.getElementById("pinBackspaceBtn").addEventListener("click", () => {
  if (isSubmittingPin || pinLockoutUntilTs > Date.now()) return;
  const input = document.getElementById("pinInput");
  handlePinValueChange(input.value.slice(0, -1));
});

document.getElementById("logoutBtn").addEventListener("click", () => {
  lockApp("App locked");
});

// ==================== APP INITIALIZATION & PWA SERVICE WORKER ====================
function registerServiceWorker() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
}

async function initApp() {
  document.getElementById("currentMonthLabel").textContent = formatMonthLabel(currentYear, currentMonthNum);
  document.getElementById("reportDateInput").value = getTodayStr();
  document.getElementById("reportMonthInput").value = getSelectedMonthStr();
  refreshIcons();
  registerServiceWorker();

  try {
    const res = await fetchWithTimeout("/api/auth/status", {}, 12000);
    const data = await res.json();

    if (data.user_name) userProfile.user_name = data.user_name;
    if (data.user_avatar) userProfile.user_avatar = data.user_avatar;
    if (data.pin_length) expectedPinLength = Number(data.pin_length) || 4;
    if (typeof data.lock_on_close === "boolean") userProfile.lock_on_close = data.lock_on_close;
    if (typeof data.auto_lock_minutes === "number") userProfile.auto_lock_minutes = data.auto_lock_minutes;
    applyProfileToUI();

    const retryAfter = Number(data.lockout_retry_after || 0);
    const tabUnlocked = sessionStorage.getItem(TAB_UNLOCK_KEY) === "1";

    if (data.authenticated && userProfile.lock_on_close && !tabUnlocked) {
      await fetchWithTimeout("/api/auth/logout", { method: "POST" }, 5000).catch(() => {});
      showPinOverlay(retryAfter);
      return;
    }

    if (data.authenticated && userProfile.auto_lock_minutes > 0 && tabUnlocked) {
      const lastTs = Number(sessionStorage.getItem(LAST_ACTIVE_KEY) || 0);
      if (lastTs > 0 && Date.now() - lastTs >= userProfile.auto_lock_minutes * 60 * 1000) {
        await lockApp("Session timed out — enter PIN");
        return;
      }
    }

    if (data.authenticated) {
      try {
        sessionStorage.setItem(TAB_UNLOCK_KEY, "1");
        sessionStorage.setItem(LAST_ACTIVE_KEY, String(Date.now()));
      } catch (_) {}
      hidePinOverlay();
      await loadAllData();
    } else {
      showPinOverlay(retryAfter);
    }
  } catch (err) {
    showPinOverlay();
    const errEl = document.getElementById("pinError");
    if (errEl) {
      errEl.textContent = err.message || "Cannot reach server — check connection";
      errEl.classList.remove("hidden");
    }
  }
}

// ==================== DATA LOADING (SINGLE-REQUEST BOOTSTRAP & BUNDLE) ====================
async function loadAllData() {
  showAppBanner("Loading your financial data...", { loading: true });
  try {
    const boot = await apiFetch(`/api/bootstrap?month=${encodeURIComponent(getSelectedMonthStr())}`);

    userProfile = { ...userProfile, ...(boot.profile || {}) };
    privacyMode = Boolean(userProfile.privacy_mode);
    expectedPinLength = Number(userProfile.pin_length) || 4;

    allCategories = boot.categories || [];
    dashboardData = boot.dashboard || null;
    allWallets = dashboardData?.wallets || [];
    allTemplates = dashboardData?.quick_templates || [];
    allTransfers = boot.transfers || [];
    allDebts = boot.debts || [];
    allGoals = boot.goals || [];
    recurringData = boot.recurring || recurringData;

    applyProfileToUI();
    applyPrivacyUI();
    resetIdleLockTimer();
    syncTxWalletFilterOptions();
    renderProfileTab();
    rerenderAllViews();

    if (activeTab === "reports") {
      await loadReport();
    }
    hideAppBanner();
    refreshIcons();
  } catch (err) {
    const msg = err.message || "Failed to load data";
    showAppBanner(msg, { error: true, retryFn: loadAllData });
    showToast(msg, "danger");
  }
}

async function loadDashboard() {
  try {
    dashboardData = await apiFetch(`/api/dashboard?month=${encodeURIComponent(getSelectedMonthStr())}`);
    if (dashboardData.profile) {
      userProfile = { ...userProfile, ...dashboardData.profile };
      privacyMode = Boolean(userProfile.privacy_mode);
      applyProfileToUI();
      applyPrivacyUI();
    }
    allWallets = dashboardData.wallets || [];
    allTemplates = dashboardData.quick_templates || [];
    syncTxWalletFilterOptions();
    renderDashboard();
    renderWalletsTab();
    renderAnalytics();
    hideAppBanner();
    refreshIcons();
  } catch (err) {
    showAppBanner(err.message || "Failed to refresh dashboard", { error: true, retryFn: loadDashboard });
    showToast(err.message || "Failed to refresh dashboard", "danger");
  }
}

async function loadWalletsAndTransfers() {
  try {
    // Single combined request instead of 2 parallel requests
    const bundle = await apiFetch("/api/wallets/bundle?limit=40");
    allWallets = bundle.wallets || [];
    if (dashboardData) dashboardData.wallets = allWallets;
    allTransfers = bundle.transfers || [];
    syncTxWalletFilterOptions();
    renderWalletsTab();
    renderOverviewWalletsStrip();
    refreshIcons();
  } catch (err) {
    showToast(err.message || "Failed to load wallets", "danger");
  }
}

async function loadRecurring() {
  try {
    recurringData = await apiFetch("/api/recurring");
    renderRecurringTab();
    updateBillsAlertIndicators();
    refreshIcons();
  } catch (err) {
    showToast(err.message || "Failed to load bills", "danger");
  }
}

async function loadTemplates() {
  try {
    allTemplates = await apiFetch("/api/templates");
    if (dashboardData) dashboardData.quick_templates = allTemplates;
    renderQuickTemplatesStrip();
    refreshIcons();
  } catch (err) {
    showToast(err.message || "Failed to load shortcuts", "danger");
  }
}

async function loadDebts() {
  try {
    allDebts = await apiFetch("/api/debts");
    renderDebts();
    refreshIcons();
  } catch (err) {
    showToast(err.message || "Failed to load debts", "danger");
  }
}

async function loadGoals() {
  try {
    allGoals = await apiFetch("/api/goals");
    renderGoals();
    refreshIcons();
  } catch (err) {
    showToast(err.message || "Failed to load goals", "danger");
  }
}

async function loadCategories() {
  try {
    allCategories = await apiFetch("/api/categories");
    renderCategoriesTab();
    refreshIcons();
  } catch (err) {
    showToast(err.message || "Failed to load categories", "danger");
  }
}

async function loadProfile() {
  try {
    const prof = await apiFetch("/api/profile");
    userProfile = { ...userProfile, ...prof };
    privacyMode = Boolean(userProfile.privacy_mode);
    expectedPinLength = Number(userProfile.pin_length) || 4;
    applyProfileToUI();
    applyPrivacyUI();
    renderProfileTab();
    resetIdleLockTimer();
  } catch (err) {
    showToast(err.message || "Failed to load profile", "danger");
  }
}

function syncTxWalletFilterOptions() {
  const sel = document.getElementById("txWalletFilter");
  if (!sel) return;
  const currentVal = selectedOverviewWalletFilter;
  sel.innerHTML =
    `<option value="all">All Wallets</option>` +
    allWallets.map((w) => `<option value="${w.id}">${escapeHtml(w.icon)} ${escapeHtml(w.name)}</option>`).join("");
  if (currentVal !== "all" && allWallets.some((w) => String(w.id) === String(currentVal))) {
    sel.value = String(currentVal);
  } else {
    selectedOverviewWalletFilter = "all";
    sel.value = "all";
  }
}

// ==================== PROFILE UI & HANDLERS ====================
function applyProfileToUI() {
  const name = userProfile.user_name || "User";
  const title = userProfile.user_title || "Personal Money Hub";
  const avatar = userProfile.user_avatar || "👤";
  const currency = getCurrency();

  document.title = `${name} — Smart Finance`;
  document.getElementById("headerUserName").textContent = name;
  document.getElementById("headerUserTitle").textContent = title;
  document.getElementById("headerUserAvatar").textContent = avatar;
  document.getElementById("heroGreeting").textContent = `${getTimeGreeting()}, ${name} 👋`;

  document.querySelectorAll(".currency-code").forEach((el) => {
    el.textContent = currency;
  });
}

function renderProfileTab() {
  document.getElementById("profHeaderAvatar").textContent = userProfile.user_avatar || "👤";
  document.getElementById("profHeaderName").textContent = userProfile.user_name || "User";
  document.getElementById("profHeaderCurrency").textContent = getCurrency();
  document.getElementById("profHeaderTitle").textContent = userProfile.user_title || "Personal Money Hub";

  if (userProfile.stats) {
    document.getElementById("profStatTx").textContent = userProfile.stats.total_transactions ?? 0;
    document.getElementById("profStatGoals").textContent = userProfile.stats.goals_count ?? 0;
    document.getElementById("profStatSince").textContent = userProfile.stats.member_since || "---";
  }

  document.getElementById("profNameInput").value = userProfile.user_name || "";
  document.getElementById("profTitleInput").value = userProfile.user_title || "";
  document.getElementById("profAvatarInput").value = userProfile.user_avatar || "👤";
  document.getElementById("profCurrencyInput").value = getCurrency();
  document.getElementById("profLockOnCloseInput").checked = Boolean(userProfile.lock_on_close);
  const autoLockSel = document.getElementById("profAutoLockInput");
  if (autoLockSel) {
    autoLockSel.value = String(userProfile.auto_lock_minutes ?? 5);
  }
}

function pickProfileAvatar(emoji) {
  document.getElementById("profAvatarInput").value = emoji;
}

document.getElementById("headerProfileBtn").addEventListener("click", () => {
  switchTab("profile");
});

document.getElementById("profileForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("profSaveBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    const autoLockVal = document.getElementById("profAutoLockInput")?.value ?? "5";
    const res = await apiFetch("/api/profile", {
      method: "PUT",
      body: JSON.stringify({
        user_name: document.getElementById("profNameInput").value.trim(),
        user_title: document.getElementById("profTitleInput").value.trim(),
        user_avatar: document.getElementById("profAvatarInput").value.trim() || "👤",
        currency: document.getElementById("profCurrencyInput").value,
        lock_on_close: document.getElementById("profLockOnCloseInput").checked,
        auto_lock_minutes: Number(autoLockVal),
      }),
    });
    if (res.profile) {
      userProfile = { ...userProfile, ...res.profile };
    }
    applyProfileToUI();
    renderProfileTab();
    resetIdleLockTimer();
    rerenderAllViews();
    showToast("Profile & lock settings updated!");
  } catch (err) {
    showToast(err.message || "Failed to update profile", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

document.getElementById("pinChangeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const currentPin = document.getElementById("currentPinInput").value.trim();
  const newPin = document.getElementById("newPinInput").value.trim();
  const confirmPin = document.getElementById("confirmPinInput").value.trim();

  if (newPin !== confirmPin) {
    showToast("New PIN and confirmation do not match", "danger");
    return;
  }
  if (!/^\d{4,8}$/.test(newPin)) {
    showToast("PIN must be 4 to 8 digits", "danger");
    return;
  }

  const btn = document.getElementById("pinChangeBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Updating...";

  try {
    const res = await apiFetch("/api/profile/pin", {
      method: "PUT",
      body: JSON.stringify({ current_pin: currentPin, new_pin: newPin }),
    });
    expectedPinLength = Number(res.pin_length) || newPin.length;
    userProfile.pin_length = expectedPinLength;
    e.target.reset();
    showToast("PIN updated successfully!");
  } catch (err) {
    showToast(err.message || "Could not update PIN", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

document.getElementById("backupCsvBtn").addEventListener("click", () => {
  window.location.href = `/api/export/csv?month=${encodeURIComponent(getSelectedMonthStr())}`;
  showToast("Downloading CSV...", "info");
});

document.getElementById("backupDbBtn").addEventListener("click", () => {
  window.location.href = "/api/export/backup";
  showToast("Downloading safe database backup...", "info");
});

// ==================== NAVIGATION & MOBILE MORE SHEET ====================
const ALL_TABS = ["overview", "wallets", "analytics", "recurring", "reports", "goals", "debts", "categories", "profile"];
const MOBILE_PRIMARY_TABS = ["overview", "wallets", "analytics", "reports"];

function switchTab(tabName) {
  activeTab = tabName;
  ALL_TABS.forEach((t) => {
    const el = document.getElementById(`tab-${t}`);
    if (el) el.classList.toggle("hidden", t !== tabName);
  });
  document.querySelectorAll("[data-tab]").forEach((btn) => {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle("active", isActive);
    if (isActive) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  });

  const moreBtn = document.getElementById("mobileMoreBtn");
  if (moreBtn) {
    moreBtn.classList.toggle("active", !MOBILE_PRIMARY_TABS.includes(tabName));
  }

  if (tabName === "analytics" && dashboardData) {
    renderAnalyticsCharts();
  } else if (tabName === "reports") {
    loadReport();
  } else if (tabName === "wallets") {
    loadWalletsAndTransfers();
  } else if (tabName === "recurring") {
    loadRecurring();
  } else if (tabName === "profile") {
    loadProfile();
  }
  refreshIcons();
}

document.querySelectorAll("[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

function openMobileMore() {
  document.getElementById("mobileMoreBtn")?.setAttribute("aria-expanded", "true");
  openModalElement("mobileMoreSheet");
  refreshIcons();
}

function closeMobileMore() {
  document.getElementById("mobileMoreBtn")?.setAttribute("aria-expanded", "false");
  closeModalElement("mobileMoreSheet");
}

document.getElementById("mobileMoreBtn").addEventListener("click", openMobileMore);

// ==================== DATE PICKER (DAY / MONTH / YEAR) ====================
function closeMonthPickerPopover() {
  const pop = document.getElementById("monthPickerPopover");
  if (pop) pop.classList.add("hidden");
  document.getElementById("monthPickerToggleBtn")?.setAttribute("aria-expanded", "false");
}

async function selectSpecificDate(dateStr) {
  selectedDate = dateStr;
  const [y, m] = dateStr.split("-").map(Number);
  closeMonthPickerPopover();

  if (y !== currentYear || m !== currentMonthNum) {
    currentYear = y;
    currentMonthNum = m;
    await loadDashboard();
  } else {
    renderDashboard();
  }
}

async function clearSelectedDate() {
  selectedDate = null;
  renderDashboard();
}

async function toggleDaySelection(dateStr) {
  if (selectedDate === dateStr) {
    await clearSelectedDate();
  } else {
    await selectSpecificDate(dateStr);
  }
}

async function shiftSelectedDate(deltaDays) {
  const [y, m, d] = selectedDate.split("-").map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  const newStr = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  await selectSpecificDate(newStr);
}

function renderDatePickerBody() {
  const headerLabel = document.getElementById("pickerHeaderLabel");
  const body = document.getElementById("pickerBody");
  const todayStr = getTodayStr();

  if (pickerMode === "months") {
    headerLabel.textContent = String(pickerYear);
    const now = new Date();
    body.innerHTML = `<div class="grid grid-cols-3 gap-1.5">${PICKER_MONTHS.map((name, idx) => {
      const mNum = idx + 1;
      const isSelected = pickerYear === currentYear && mNum === currentMonthNum;
      const isNow = pickerYear === now.getFullYear() && mNum === now.getMonth() + 1;
      const cls = isSelected
        ? "bg-emerald-500 text-slate-950 font-extrabold"
        : isNow
        ? "bg-slate-800 text-emerald-300 border border-emerald-500/40 font-bold hover:bg-slate-700"
        : "bg-slate-900/80 text-slate-300 hover:bg-slate-800 font-semibold";
      return `<button type="button" aria-pressed="${isSelected}" onclick="pickMonthFromPopover(${mNum})" class="py-2 rounded-xl text-xs transition ${cls}">${name}</button>`;
    }).join("")}</div>`;
    return;
  }

  headerLabel.textContent = `${PICKER_MONTHS[pickerMonth - 1]} ${pickerYear}`;
  const firstWeekday = new Date(pickerYear, pickerMonth - 1, 1).getDay();
  const daysInMonth = new Date(pickerYear, pickerMonth, 0).getDate();

  const activeDaysSet = new Set();
  if (pickerYear === currentYear && pickerMonth === currentMonthNum) {
    (dashboardData?.transactions || []).forEach((tx) => activeDaysSet.add(tx.date));
  }

  let html = `<div class="grid grid-cols-7 gap-1 text-center mb-1.5">`;
  html += PICKER_WEEKDAYS.map((w) => `<span class="text-[10px] font-bold text-slate-500">${w}</span>`).join("");
  html += `</div><div class="grid grid-cols-7 gap-1">`;

  for (let i = 0; i < firstWeekday; i++) {
    html += `<div></div>`;
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dStr = `${pickerYear}-${String(pickerMonth).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const isSel = selectedDate === dStr;
    const isToday = dStr === todayStr;
    const hasTx = activeDaysSet.has(dStr);

    let cls = "bg-slate-900/60 text-slate-300 hover:bg-slate-800";
    if (isSel) {
      cls = "bg-emerald-500 text-slate-950 font-extrabold shadow-md shadow-emerald-500/30";
    } else if (isToday) {
      cls = "bg-slate-800 text-emerald-300 border border-emerald-500/50 font-bold hover:bg-slate-700";
    }

    html += `
      <button type="button" aria-label="${dStr}" aria-pressed="${isSel}" onclick="selectSpecificDate('${dStr}')" class="relative h-8 rounded-lg text-xs flex flex-col items-center justify-center transition ${cls}">
        <span>${day}</span>
        ${hasTx ? `<span aria-hidden="true" class="w-1 h-1 rounded-full ${isSel ? "bg-slate-950" : "bg-emerald-400"} absolute bottom-1"></span>` : ""}
      </button>
    `;
  }

  html += `</div>`;
  body.innerHTML = html;
}

async function pickMonthFromPopover(mNum) {
  currentYear = pickerYear;
  currentMonthNum = mNum;
  pickerMonth = mNum;
  selectedDate = null;
  pickerMode = "days";
  closeMonthPickerPopover();
  await loadDashboard();
}

document.getElementById("monthPrevBtn").addEventListener("click", async () => {
  if (selectedDate) {
    await shiftSelectedDate(-1);
    return;
  }
  currentMonthNum -= 1;
  if (currentMonthNum < 1) {
    currentMonthNum = 12;
    currentYear -= 1;
  }
  await loadDashboard();
});

document.getElementById("monthNextBtn").addEventListener("click", async () => {
  if (selectedDate) {
    await shiftSelectedDate(1);
    return;
  }
  currentMonthNum += 1;
  if (currentMonthNum > 12) {
    currentMonthNum = 1;
    currentYear += 1;
  }
  await loadDashboard();
});

document.getElementById("monthPickerToggleBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const pop = document.getElementById("monthPickerPopover");
  if (pop.classList.contains("hidden")) {
    pickerYear = currentYear;
    pickerMonth = currentMonthNum;
    pickerMode = "days";
    renderDatePickerBody();
    pop.classList.remove("hidden");
    document.getElementById("monthPickerToggleBtn")?.setAttribute("aria-expanded", "true");
    refreshIcons();
  } else {
    closeMonthPickerPopover();
  }
});

document.getElementById("pickerHeaderToggleBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  pickerMode = pickerMode === "days" ? "months" : "days";
  renderDatePickerBody();
});

document.getElementById("pickerPrevBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  if (pickerMode === "months") {
    pickerYear -= 1;
  } else {
    pickerMonth -= 1;
    if (pickerMonth < 1) {
      pickerMonth = 12;
      pickerYear -= 1;
    }
  }
  renderDatePickerBody();
});

document.getElementById("pickerNextBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  if (pickerMode === "months") {
    pickerYear += 1;
  } else {
    pickerMonth += 1;
    if (pickerMonth > 12) {
      pickerMonth = 1;
      pickerYear += 1;
    }
  }
  renderDatePickerBody();
});

document.getElementById("pickerFullMonthBtn").addEventListener("click", async (e) => {
  e.stopPropagation();
  selectedDate = null;
  currentYear = pickerYear;
  currentMonthNum = pickerMonth;
  closeMonthPickerPopover();
  await loadDashboard();
});

document.getElementById("pickerTodayBtn").addEventListener("click", async (e) => {
  e.stopPropagation();
  await selectSpecificDate(getTodayStr());
});

document.addEventListener("click", (e) => {
  const pop = document.getElementById("monthPickerPopover");
  const toggle = document.getElementById("monthPickerToggleBtn");
  if (pop && !pop.classList.contains("hidden") && !pop.contains(e.target) && !toggle.contains(e.target)) {
    closeMonthPickerPopover();
  }
});

// ==================== OVERVIEW, WALLETS STRIP & QUICK TEMPLATES ====================
function updateBillsAlertIndicators() {
  const rec = dashboardData?.recurring_summary || recurringData;
  const overdue = Number(rec?.overdue_count || 0);
  const soon = Number(rec?.due_soon_count || 0);
  const hasAlert = overdue > 0 || soon > 0;

  document.getElementById("navBillsAlertDot")?.classList.toggle("hidden", !hasAlert);
  document.getElementById("mobileMoreAlertDot")?.classList.toggle("hidden", !hasAlert);

  const banner = document.getElementById("overviewBillsAlert");
  const text = document.getElementById("overviewBillsAlertText");
  if (!banner || !text) return;

  if (hasAlert) {
    const parts = [];
    if (overdue > 0) parts.push(`${overdue} overdue bill${overdue > 1 ? "s" : ""}`);
    if (soon > 0) parts.push(`${soon} due soon`);
    text.textContent = `Heads up: ${parts.join(" & ")} awaiting payment.`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

function renderDashboard() {
  document.getElementById("currentMonthLabel").textContent = selectedDate
    ? formatHeaderDate(selectedDate)
    : dashboardData?.month_label || formatMonthLabel(currentYear, currentMonthNum);

  if (!dashboardData) {
    document.getElementById("heroOverallBalance").textContent = formatMoney(0);
    document.getElementById("heroBalance").textContent = formatMoney(0);
    document.getElementById("heroIncome").textContent = formatMoney(0);
    document.getElementById("heroExpense").textContent = formatMoney(0);
    document.getElementById("dailyRemainingValue").textContent = formatMoney(0);
    document.getElementById("dailySpentValue").textContent = formatMoney(0);
    document.getElementById("dailyLimitTotal").textContent = formatMoney(0);
    renderOverviewWalletsStrip();
    return;
  }

  const d = dashboardData;
  document.getElementById("heroOverallBalance").textContent = formatMoney(d.overall_balance);
  document.getElementById("heroBalance").textContent = formatMoney(d.month_balance);
  document.getElementById("heroIncome").textContent = formatMoney(d.total_income);
  document.getElementById("heroExpense").textContent = formatMoney(d.total_expense);

  const rateEl = document.getElementById("heroSavingsRate");
  rateEl.textContent = `${d.savings_rate}% saved`;
  rateEl.className =
    d.savings_rate >= 0
      ? "px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 shrink-0"
      : "px-3 py-1 rounded-full text-xs font-bold bg-rose-500/15 text-rose-300 border border-rose-500/25 shrink-0";

  updateBillsAlertIndicators();
  renderOverviewWalletsStrip();
  renderDailyLimitWidget(d.daily_limit);
  renderQuickTemplatesStrip();
  renderTransactionsList();
}

function renderOverviewWalletsStrip() {
  const strip = document.getElementById("overviewWalletsStrip");
  if (!strip) return;
  if (!allWallets.length) {
    strip.innerHTML = `<span class="text-xs text-slate-500">No wallets yet</span>`;
    return;
  }

  strip.innerHTML = allWallets
    .map((w) => {
      const isActive = String(selectedOverviewWalletFilter) === String(w.id);
      return `
        <button type="button" aria-pressed="${isActive}" onclick="toggleOverviewWalletFilter(${w.id})" class="shrink-0 flex items-center gap-2 px-3 py-2 rounded-2xl border text-left transition ${
          isActive
            ? "bg-emerald-500/15 border-emerald-400/60"
            : "bg-slate-900/75 border-slate-800 hover:border-slate-700"
        }">
          <span aria-hidden="true" class="w-7 h-7 rounded-xl flex items-center justify-center text-sm" style="background:${w.color}22; border:1px solid ${w.color}44;">${escapeHtml(w.icon)}</span>
          <div>
            <p class="text-[11px] font-bold text-slate-200 leading-tight">${escapeHtml(w.name)}</p>
            <p class="text-xs font-extrabold ${w.balance >= 0 ? "text-emerald-400" : "text-rose-400"}">${formatMoney(w.balance)}</p>
          </div>
        </button>
      `;
    })
    .join("");
}

function toggleOverviewWalletFilter(walletId) {
  const sel = document.getElementById("txWalletFilter");
  if (String(selectedOverviewWalletFilter) === String(walletId)) {
    selectedOverviewWalletFilter = "all";
  } else {
    selectedOverviewWalletFilter = String(walletId);
  }
  if (sel) sel.value = selectedOverviewWalletFilter;
  renderOverviewWalletsStrip();
  renderTransactionsList();
}

function renderDailyLimitWidget(dl) {
  if (!dl) return;

  const viewDate = selectedDate || dl.today;
  const isViewingToday = viewDate === dl.today;

  let spent, limit, remaining, pctUsed;
  if (isViewingToday) {
    spent = dl.spent_today;
    limit = dl.effective_limit;
    remaining = dl.remaining_today;
    pctUsed = dl.percent_used;
  } else {
    const day7 = (dl.last_7_days || []).find((d) => d.date === viewDate);
    if (day7) {
      spent = day7.spent;
    } else {
      spent = (dashboardData?.transactions || [])
        .filter((t) => t.type === "expense" && t.date === viewDate)
        .reduce((sum, t) => sum + Number(t.amount || 0), 0);
    }
    limit = dl.base_limit;
    remaining = Number((limit - spent).toFixed(2));
    pctUsed = limit > 0 ? Math.round((spent / limit) * 1000) / 10 : spent > 0 ? 100 : 0;
  }

  const circumference = 2 * Math.PI * 42;
  const clampedPct = Math.min(100, Math.max(0, pctUsed));
  const offset = circumference - (clampedPct / 100) * circumference;

  const ring = document.getElementById("dailyRingProgress");
  ring.style.strokeDasharray = circumference.toFixed(2);
  ring.style.strokeDashoffset = offset.toFixed(2);

  const shortLabel = formatShortDate(viewDate);
  let ringColor = "#10B981";
  let remClass = "text-2xl font-extrabold text-emerald-400 truncate";
  let statusText = isViewingToday ? "Safe to spend today" : `Left under limit (${shortLabel})`;

  if (remaining < 0) {
    ringColor = "#F43F5E";
    remClass = "text-2xl font-extrabold text-rose-400 truncate";
    statusText = isViewingToday ? "Over today's limit by" : `Over limit (${shortLabel}) by`;
  } else if (pctUsed >= 80) {
    ringColor = "#F59E0B";
    remClass = "text-2xl font-extrabold text-amber-400 truncate";
    statusText = isViewingToday ? "Almost at today's limit" : `Near limit (${shortLabel})`;
  }

  ring.style.stroke = ringColor;
  document.getElementById("dailyPctLabel").textContent = `${Math.round(pctUsed)}%`;
  document.getElementById("dailyStatusText").textContent = statusText;

  const remEl = document.getElementById("dailyRemainingValue");
  remEl.className = remClass;
  remEl.textContent = formatMoney(Math.abs(remaining));

  document.getElementById("dailySpentValue").textContent = formatMoney(spent);
  document.getElementById("dailyLimitTotal").textContent = formatMoney(limit);
  document.getElementById("dailyModeBadge").textContent = isViewingToday
    ? dl.mode === "auto"
      ? `Auto Smart (${dl.remaining_days_in_month}d left)`
      : "Manual Daily Cap"
    : `Inspecting ${shortLabel}`;

  const rolloverEl = document.getElementById("dailyRolloverBadge");
  if (isViewingToday && dl.mode === "manual" && dl.rollover_enabled && dl.rollover_amount > 0) {
    rolloverEl.textContent = privacyMode ? "+••• rollover" : `+${dl.rollover_amount.toLocaleString()} rollover`;
    rolloverEl.classList.remove("hidden");
  } else {
    rolloverEl.classList.add("hidden");
  }

  const streakTextEl = document.getElementById("dailyStreakText");
  if (streakTextEl) {
    streakTextEl.textContent = `${dl.streak}d streak`;
  }

  const bar = document.getElementById("daily7DaysBar");
  bar.innerHTML = (dl.last_7_days || [])
    .map((day) => {
      const dotColor =
        day.status === "over"
          ? "bg-rose-500 shadow-rose-500/40"
          : day.status === "near"
          ? "bg-amber-400 shadow-amber-400/40"
          : "bg-emerald-400 shadow-emerald-400/40";

      const isSel = selectedDate === day.date;
      let btnStyle = "bg-slate-900/50 hover:bg-slate-800/80 border border-transparent";
      let textStyle = "text-slate-400";

      if (isSel) {
        btnStyle = "ring-2 ring-emerald-400 bg-emerald-500/15 border border-emerald-400/40";
        textStyle = "text-emerald-300 font-bold";
      } else if (day.is_today) {
        btnStyle = selectedDate
          ? "bg-slate-800/50 border border-slate-700/80 hover:bg-slate-800"
          : "ring-2 ring-white/50 bg-slate-800/80 border border-transparent";
        textStyle = "text-white font-bold";
      }

      return `
        <button type="button" aria-pressed="${isSel}" aria-label="${day.day} ${day.date}" onclick="toggleDaySelection('${day.date}')" class="flex flex-col items-center py-1.5 rounded-xl cursor-pointer active:scale-95 transition ${btnStyle}" title="${day.date}: ${formatMoney(day.spent)}">
          <span class="text-[10px] ${textStyle}">${day.day}</span>
          <span aria-hidden="true" class="w-2.5 h-2.5 rounded-full mt-1 shadow-sm ${dotColor}"></span>
        </button>
      `;
    })
    .join("");
}

function renderQuickTemplatesStrip() {
  const strip = document.getElementById("quickTemplatesStrip");
  if (!strip) return;
  if (!allTemplates.length) {
    strip.innerHTML = `<p class="text-xs text-slate-400 py-2">No shortcuts yet — tap <strong>+ New</strong> to create your daily 1-tap entries.</p>`;
    return;
  }

  strip.innerHTML = allTemplates
    .map((t) => {
      const isInc = t.type === "income";
      const amtCls = isInc ? "text-emerald-400" : "text-rose-400";
      const sign = isInc ? "+" : "-";
      return `
        <div class="shrink-0 flex items-center gap-2 pl-3 pr-2 py-2 rounded-2xl bg-slate-900/80 hover:bg-slate-800/90 border border-slate-800 hover:border-emerald-500/35 transition">
          <button type="button" onclick="openQuickUseModal(${t.id})" aria-label="Customize and log ${escapeHtml(t.title)}" class="flex items-center gap-2 text-left min-w-0 rounded-xl">
            <span aria-hidden="true" class="text-lg">${escapeHtml(t.icon || "⚡")}</span>
            <div class="min-w-0">
              <p class="text-xs font-bold text-slate-100 leading-tight max-w-[110px] truncate">${escapeHtml(t.title)}</p>
              <p class="text-[11px] font-extrabold ${amtCls}">${sign}${formatMoney(t.amount)}</p>
            </div>
          </button>
          <button type="button" onclick="instantUseTemplate(${t.id})" aria-label="Instant log ${escapeHtml(t.title)}" class="w-8 h-8 rounded-xl bg-emerald-500/15 hover:bg-emerald-500 hover:text-slate-950 text-emerald-300 border border-emerald-500/30 flex items-center justify-center active:scale-90 transition shrink-0" title="Log immediately">
            <i data-lucide="zap" class="w-3.5 h-3.5" aria-hidden="true"></i>
          </button>
        </div>
      `;
    })
    .join("");
  refreshIcons();
}

function renderTransactionsList() {
  const container = document.getElementById("transactionsList");
  const search = document.getElementById("txSearchInput").value.trim().toLowerCase();
  const typeFilter = document.getElementById("txTypeFilter").value;
  const walletFilter = selectedOverviewWalletFilter;

  const list = (dashboardData?.transactions || []).filter((tx) => {
    if (selectedDate && tx.date !== selectedDate) return false;
    if (typeFilter !== "all" && tx.type !== typeFilter) return false;
    if (walletFilter !== "all" && String(tx.wallet_id || "") !== String(walletFilter)) return false;
    if (search) {
      const hay = `${tx.title} ${tx.category_name || ""} ${tx.wallet_name || ""}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const chip = document.getElementById("activeDayFilterChip");
  if (chip) {
    if (selectedDate) {
      document.getElementById("activeDayFilterLabel").textContent = `📅 ${formatShortDate(selectedDate)}`;
      chip.classList.remove("hidden");
      chip.classList.add("inline-flex");
    } else {
      chip.classList.add("hidden");
      chip.classList.remove("inline-flex");
    }
  }

  document.getElementById("txCountBadge").textContent = list.length;

  if (list.length === 0) {
    container.innerHTML = `
      <div class="text-center py-10 text-slate-400">
        <p class="text-sm font-semibold">No transactions found</p>
        <p class="text-xs mt-1">${selectedDate ? `No entries on ${formatShortDate(selectedDate)}` : "Tap + or a quick shortcut to log an entry"}</p>
      </div>
    `;
    return;
  }

  container.innerHTML = list
    .map((tx) => {
      const isInc = tx.type === "income";
      const sign = isInc ? "+" : "-";
      const amtColor = isInc ? "text-emerald-400" : "text-rose-400";
      const color = tx.category_color || "#64748B";
      const icon = tx.category_icon || "📌";
      const catName = tx.category_name || "Uncategorized";
      const walletBadge = tx.wallet_name
        ? `<span class="px-1.5 py-0.5 rounded-md bg-slate-800/90 text-slate-300 text-[10px] font-semibold">${escapeHtml(tx.wallet_icon || "💳")} ${escapeHtml(tx.wallet_name)}</span>`
        : "";

      return `
        <div class="flex items-center justify-between gap-2.5 p-3 rounded-2xl bg-slate-900/65 hover:bg-slate-900 border border-slate-800/80 transition">
          <div class="flex items-center gap-3 min-w-0">
            <div aria-hidden="true" class="w-11 h-11 rounded-2xl flex items-center justify-center text-lg shrink-0" style="background:${color}22; border:1px solid ${color}44;">
              ${escapeHtml(icon)}
            </div>
            <div class="min-w-0">
              <p class="font-semibold text-sm text-slate-100 truncate">${escapeHtml(tx.title)}</p>
              <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400 mt-0.5">
                <span class="truncate">${escapeHtml(catName)}</span>
                ${walletBadge}
                <span aria-hidden="true">•</span>
                <span>${escapeHtml(tx.date)}</span>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <span class="font-bold text-xs sm:text-sm ${amtColor}">${sign}${formatMoney(tx.amount)}</span>
            <button type="button" aria-label="Edit ${escapeHtml(tx.title)}" onclick="editTransaction(${tx.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-cyan-400 transition" title="Edit">
              <i data-lucide="pencil" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>
            <button type="button" aria-label="Delete ${escapeHtml(tx.title)}" onclick="deleteTransaction(${tx.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-rose-400 transition" title="Delete">
              <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>
          </div>
        </div>
      `;
    })
    .join("");
  refreshIcons();
}

document.getElementById("txSearchInput").addEventListener("input", renderTransactionsList);
document.getElementById("txTypeFilter").addEventListener("change", renderTransactionsList);
document.getElementById("txWalletFilter").addEventListener("change", (e) => {
  selectedOverviewWalletFilter = e.target.value;
  renderOverviewWalletsStrip();
  renderTransactionsList();
});

document.getElementById("quickDailyReportBtn").addEventListener("click", () => {
  if (selectedDate) {
    reportMode = "daily";
    document.getElementById("reportDateInput").value = selectedDate;
  } else {
    reportMode = "monthly";
    document.getElementById("reportMonthInput").value = getSelectedMonthStr();
  }
  updateReportModeUI();
  switchTab("reports");
});

// ==================== QUICK-ADD TEMPLATES MODALS ====================
async function instantUseTemplate(tplId) {
  try {
    const res = await apiMutateWithOverdraft(`/api/templates/${tplId}/use`, "POST", {
      date: selectedDate || getTodayStr(),
    });
    if (res && res._cancelled) return;
    await loadDashboard();
    showToast("⚡ Logged instantly!");
  } catch (err) {
    showToast(err.message || "Failed to log shortcut", "danger");
  }
}

function openQuickUseModal(tplId) {
  const t = allTemplates.find((x) => x.id === tplId);
  if (!t) return;
  activeQuickUseTemplateId = tplId;

  document.getElementById("quickUseIcon").textContent = t.icon || "⚡";
  document.getElementById("quickUseHeader").textContent = `Quick Log (${t.type === "income" ? "Income" : "Expense"})`;
  document.getElementById("quickUseAmountInput").value = t.amount;
  document.getElementById("quickUseTitleInput").value = t.title;
  document.getElementById("quickUseWalletSelect").innerHTML = buildWalletOptionsHtml(t.wallet_id);
  document.getElementById("quickUseDateInput").value = selectedDate || getTodayStr();

  openModalElement("quickUseModal");
  refreshIcons();
}

function closeQuickUseModal() {
  closeModalElement("quickUseModal");
}

document.getElementById("quickUseEditTplBtn").addEventListener("click", () => {
  const id = activeQuickUseTemplateId;
  closeQuickUseModal();
  if (id) openTemplateModal(id);
});

document.getElementById("quickUseForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("quickUseSubmitBtn");
  btn.disabled = true;
  btn.textContent = "Logging...";
  try {
    const res = await apiMutateWithOverdraft(`/api/templates/${activeQuickUseTemplateId}/use`, "POST", {
      amount: document.getElementById("quickUseAmountInput").value,
      title: document.getElementById("quickUseTitleInput").value.trim(),
      wallet_id: document.getElementById("quickUseWalletSelect").value || null,
      date: document.getElementById("quickUseDateInput").value || getTodayStr(),
    });
    if (res && res._cancelled) return;
    closeQuickUseModal();
    await loadDashboard();
    showToast("⚡ Logged successfully!");
  } catch (err) {
    showToast(err.message || "Failed to log entry", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = "⚡ Log Now";
  }
});

function setTemplateType(type) {
  templateFormType = type;
  const expBtn = document.getElementById("tplTypeExpenseBtn");
  const incBtn = document.getElementById("tplTypeIncomeBtn");
  expBtn.setAttribute("aria-pressed", type === "expense" ? "true" : "false");
  incBtn.setAttribute("aria-pressed", type === "income" ? "true" : "false");

  if (type === "expense") {
    expBtn.className = "py-2 rounded-xl text-xs font-bold bg-rose-500 text-white transition";
    incBtn.className = "py-2 rounded-xl text-xs font-bold text-slate-400 transition";
  } else {
    incBtn.className = "py-2 rounded-xl text-xs font-bold bg-emerald-500 text-slate-950 transition";
    expBtn.className = "py-2 rounded-xl text-xs font-bold text-slate-400 transition";
  }
  document.getElementById("tplCategorySelect").innerHTML = buildCategoryOptionsHtml(type, null, true);
}

function openTemplateModal(tplId = null) {
  editingTemplateId = tplId;
  const delBtn = document.getElementById("tplDeleteBtn");
  document.getElementById("templateForm").reset();
  document.getElementById("tplWalletSelect").innerHTML = buildWalletOptionsHtml();

  if (tplId) {
    const t = allTemplates.find((x) => x.id === tplId);
    if (!t) return;
    document.getElementById("templateModalTitle").textContent = "Edit Quick Shortcut";
    document.getElementById("tplSubmitBtn").textContent = "Update Shortcut";
    setTemplateType(t.type || "expense");
    document.getElementById("tplTitleInput").value = t.title;
    document.getElementById("tplIconInput").value = t.icon || "⚡";
    document.getElementById("tplAmountInput").value = t.amount;
    document.getElementById("tplCategorySelect").innerHTML = buildCategoryOptionsHtml(t.type || "expense", t.category_id, true);
    document.getElementById("tplWalletSelect").innerHTML = buildWalletOptionsHtml(t.wallet_id);
    delBtn.classList.remove("hidden");
  } else {
    document.getElementById("templateModalTitle").textContent = "New Quick Shortcut";
    document.getElementById("tplSubmitBtn").textContent = "Create Shortcut";
    setTemplateType("expense");
    document.getElementById("tplIconInput").value = "⚡";
    delBtn.classList.add("hidden");
  }

  openModalElement("templateModal");
}

function closeTemplateModal() {
  closeModalElement("templateModal");
}

document.getElementById("openAddTemplateBtn").addEventListener("click", () => openTemplateModal(null));

document.getElementById("tplDeleteBtn").addEventListener("click", async () => {
  if (!editingTemplateId || !confirm("Delete this shortcut?")) return;
  try {
    await apiFetch(`/api/templates/${editingTemplateId}`, { method: "DELETE" });
    closeTemplateModal();
    await loadTemplates();
    showToast("Shortcut deleted", "info");
  } catch (err) {
    showToast(err.message || "Failed to delete shortcut", "danger");
  }
});

document.getElementById("templateForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("tplSubmitBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const payload = {
      title: document.getElementById("tplTitleInput").value.trim(),
      icon: document.getElementById("tplIconInput").value.trim() || "⚡",
      amount: document.getElementById("tplAmountInput").value,
      type: templateFormType,
      category_id: document.getElementById("tplCategorySelect").value || null,
      wallet_id: document.getElementById("tplWalletSelect").value || null,
    };
    if (editingTemplateId) {
      await apiFetch(`/api/templates/${editingTemplateId}`, { method: "PUT", body: JSON.stringify(payload) });
      showToast("Shortcut updated!");
    } else {
      await apiFetch("/api/templates", { method: "POST", body: JSON.stringify(payload) });
      showToast("Shortcut added!");
    }
    closeTemplateModal();
    await loadTemplates();
  } catch (err) {
    showToast(err.message || "Failed to save shortcut", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

// ==================== WALLETS & TRANSFERS TAB ====================
function renderWalletsTab() {
  const totalBal = allWallets.reduce((s, w) => s + Number(w.balance || 0), 0);
  document.getElementById("walletsTotalBalance").textContent = formatMoney(totalBal);
  document.getElementById("walletsCountSubtitle").textContent = `${allWallets.length} active account${allWallets.length === 1 ? "" : "s"}`;

  const grid = document.getElementById("walletsGrid");
  if (!allWallets.length) {
    grid.innerHTML = `<p class="col-span-full text-center text-sm text-slate-400 py-8">No wallets yet.</p>`;
  } else {
    grid.innerHTML = allWallets
      .map(
        (w) => `
      <div class="glass rounded-3xl p-5 flex flex-col justify-between relative card-clip">
        <div aria-hidden="true" class="absolute -top-10 -right-10 w-28 h-28 rounded-full blur-2xl opacity-20 pointer-events-none" style="background:${w.color};"></div>
        <div>
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-center gap-3 min-w-0">
              <div aria-hidden="true" class="w-12 h-12 rounded-2xl flex items-center justify-center text-2xl shrink-0" style="background:${w.color}22; border:1px solid ${w.color}44;">
                ${escapeHtml(w.icon)}
              </div>
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <h4 class="font-bold text-base truncate">${escapeHtml(w.name)}</h4>
                  ${w.is_default ? `<span class="px-1.5 py-0.5 rounded-md text-[9px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">DEFAULT</span>` : ""}
                </div>
                <p class="text-[11px] text-slate-400">${w.tx_count || 0} transactions</p>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button type="button" aria-label="Edit ${escapeHtml(w.name)}" onclick="openWalletModal(${w.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-cyan-400" title="Edit Wallet"><i data-lucide="pencil" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              <button type="button" aria-label="Delete ${escapeHtml(w.name)}" onclick="deleteWallet(${w.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-rose-400" title="Delete Wallet"><i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
            </div>
          </div>

          <p class="text-2xl font-extrabold mt-4 ${w.balance >= 0 ? "text-white" : "text-rose-400"}">${formatMoney(w.balance)}</p>
          <div class="flex items-center gap-3 text-[11px] text-slate-400 mt-1.5">
            <span>In: <strong class="text-emerald-400">${formatMoney(w.total_income + w.transfer_in)}</strong></span>
            <span>Out: <strong class="text-rose-400">${formatMoney(w.total_expense + w.transfer_out)}</strong></span>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2 mt-4 pt-3 border-t border-slate-800/80">
          <button type="button" onclick="openTransferModal(${w.id})" class="py-2 rounded-xl text-xs font-bold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/25 transition">
            Transfer Out
          </button>
          <button type="button" onclick="filterByWalletFromTab(${w.id})" class="py-2 rounded-xl text-xs font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 transition">
            View Entries
          </button>
        </div>
      </div>
    `
      )
      .join("");
  }

  const trList = document.getElementById("transfersList");
  if (!allTransfers.length) {
    trList.innerHTML = `<p class="text-center text-xs text-slate-400 py-6">No transfers recorded yet.</p>`;
  } else {
    trList.innerHTML = allTransfers
      .map(
        (tr) => `
      <div class="flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-slate-900/70 border border-slate-800">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-1.5 text-sm font-bold">
            <span>${escapeHtml(tr.from_wallet_icon)} ${escapeHtml(tr.from_wallet_name)}</span>
            <span aria-hidden="true" class="text-cyan-400">→</span>
            <span>${escapeHtml(tr.to_wallet_icon)} ${escapeHtml(tr.to_wallet_name)}</span>
          </div>
          <p class="text-[11px] text-slate-400 mt-0.5">
            ${escapeHtml(tr.date)}${tr.fee > 0 ? ` • Fee: ${formatMoney(tr.fee)}` : ""}${tr.note ? ` • ${escapeHtml(tr.note)}` : ""}
          </p>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <span class="font-extrabold text-sm text-cyan-300">${formatMoney(tr.amount)}</span>
          <button type="button" aria-label="Delete transfer" onclick="deleteTransfer(${tr.id})" class="p-1.5 rounded-lg bg-slate-800 text-slate-400 hover:text-rose-400" title="Delete Transfer">
            <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
          </button>
        </div>
      </div>
    `
      )
      .join("");
  }
  refreshIcons();
}

function filterByWalletFromTab(walletId) {
  selectedOverviewWalletFilter = String(walletId);
  const sel = document.getElementById("txWalletFilter");
  if (sel) sel.value = selectedOverviewWalletFilter;
  switchTab("overview");
  renderOverviewWalletsStrip();
  renderTransactionsList();
}

function openWalletModal(walletId = null) {
  editingWalletId = walletId;
  document.getElementById("walletForm").reset();
  if (walletId) {
    const w = allWallets.find((x) => x.id === walletId);
    if (!w) return;
    document.getElementById("walletModalTitle").textContent = "Edit Wallet";
    document.getElementById("walletSubmitBtn").textContent = "Update Wallet";
    document.getElementById("walletNameInput").value = w.name;
    document.getElementById("walletInitialInput").value = w.initial_balance;
    document.getElementById("walletIconInput").value = w.icon || "💳";
    document.getElementById("walletColorInput").value = w.color || "#3B82F6";
    document.getElementById("walletDefaultInput").checked = Boolean(w.is_default);
  } else {
    document.getElementById("walletModalTitle").textContent = "Add New Wallet";
    document.getElementById("walletSubmitBtn").textContent = "Create Wallet";
    document.getElementById("walletIconInput").value = "💳";
    document.getElementById("walletColorInput").value = "#3B82F6";
    document.getElementById("walletInitialInput").value = "0";
  }
  openModalElement("walletModal");
}

function closeWalletModal() {
  closeModalElement("walletModal");
}

document.getElementById("openAddWalletBtn").addEventListener("click", () => openWalletModal(null));

document.getElementById("walletForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("walletSubmitBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const payload = {
      name: document.getElementById("walletNameInput").value.trim(),
      initial_balance: document.getElementById("walletInitialInput").value || 0,
      icon: document.getElementById("walletIconInput").value.trim() || "💳",
      color: document.getElementById("walletColorInput").value || "#3B82F6",
      is_default: document.getElementById("walletDefaultInput").checked,
    };
    if (editingWalletId) {
      await apiFetch(`/api/wallets/${editingWalletId}`, { method: "PUT", body: JSON.stringify(payload) });
      showToast("Wallet updated!");
    } else {
      await apiFetch("/api/wallets", { method: "POST", body: JSON.stringify(payload) });
      showToast("Wallet created!");
    }
    closeWalletModal();
    await loadDashboard();
    if (activeTab === "wallets") await loadWalletsAndTransfers();
  } catch (err) {
    showToast(err.message || "Failed to save wallet", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

async function deleteWallet(walletId) {
  if (!confirm("Delete this wallet? (Only wallets with no transactions/transfers can be deleted)")) return;
  try {
    await apiFetch(`/api/wallets/${walletId}`, { method: "DELETE" });
    await loadDashboard();
    if (activeTab === "wallets") await loadWalletsAndTransfers();
    showToast("Wallet deleted", "info");
  } catch (err) {
    showToast(err.message || "Cannot delete wallet", "danger");
  }
}

function openTransferModal(fromWalletId = null) {
  if (allWallets.length < 2) {
    showToast("Create at least 2 wallets to transfer between them", "info");
    return;
  }
  document.getElementById("transferForm").reset();
  const fromId = fromWalletId || allWallets[0].id;
  const toWallet = allWallets.find((w) => Number(w.id) !== Number(fromId)) || allWallets[1];

  document.getElementById("transferFromSelect").innerHTML = buildWalletOptionsHtml(fromId);
  document.getElementById("transferToSelect").innerHTML = buildWalletOptionsHtml(toWallet.id);
  document.getElementById("transferFeeInput").value = "0";
  document.getElementById("transferDateInput").value = selectedDate || getTodayStr();

  openModalElement("transferModal");
}

function closeTransferModal() {
  closeModalElement("transferModal");
}

document.getElementById("transferForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fromId = document.getElementById("transferFromSelect").value;
  const toId = document.getElementById("transferToSelect").value;
  if (fromId === toId) {
    showToast("Source and destination wallets must be different", "danger");
    return;
  }

  const btn = document.getElementById("transferSubmitBtn");
  btn.disabled = true;
  btn.textContent = "Transferring...";
  try {
    const res = await apiMutateWithOverdraft("/api/transfers", "POST", {
      from_wallet_id: fromId,
      to_wallet_id: toId,
      amount: document.getElementById("transferAmountInput").value,
      fee: document.getElementById("transferFeeInput").value || 0,
      note: document.getElementById("transferNoteInput").value.trim(),
      date: document.getElementById("transferDateInput").value || getTodayStr(),
    });
    if (res && res._cancelled) return;
    closeTransferModal();
    await loadDashboard();
    await loadWalletsAndTransfers();
    showToast("Transfer completed!");
  } catch (err) {
    showToast(err.message || "Transfer failed", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = "Confirm Transfer";
  }
});

async function deleteTransfer(transferId) {
  if (!confirm("Delete this transfer record? Wallet balances will revert.")) return;
  try {
    await apiFetch(`/api/transfers/${transferId}`, { method: "DELETE" });
    await loadDashboard();
    await loadWalletsAndTransfers();
    showToast("Transfer reverted", "info");
  } catch (err) {
    showToast(err.message || "Failed to delete transfer", "danger");
  }
}

// ==================== ANALYTICS, CATEGORY BUDGETS & DEEP-DIVE ====================
function renderAnalytics() {
  if (!dashboardData) {
    document.getElementById("analyticsIncome").textContent = formatMoney(0);
    document.getElementById("analyticsExpense").textContent = formatMoney(0);
    document.getElementById("analyticsNet").textContent = formatMoney(0);
    document.getElementById("analyticsDailyAvg").textContent = formatMoney(0);
    return;
  }
  const d = dashboardData;

  document.getElementById("analyticsIncome").textContent = formatMoney(d.total_income);
  document.getElementById("analyticsExpense").textContent = formatMoney(d.total_expense);
  document.getElementById("analyticsNet").textContent = formatMoney(d.month_balance);
  document.getElementById("analyticsDailyAvg").textContent = formatMoney(d.daily_avg);

  renderCategoryBudgetsSection(d.category_budgets);

  const listEl = document.getElementById("categoryBreakdownList");
  const breakdown = d.category_breakdown || [];

  if (breakdown.length === 0) {
    listEl.innerHTML = `<p class="col-span-full text-center text-sm text-slate-400 py-8">No expenses recorded in ${escapeHtml(d.month_label)}.</p>`;
  } else {
    listEl.innerHTML = breakdown
      .map((cat) => {
        const capTag =
          cat.monthly_budget > 0
            ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-md ${
                cat.budget_percent > 100
                  ? "bg-rose-500/20 text-rose-300"
                  : cat.budget_percent >= 80
                  ? "bg-amber-500/20 text-amber-300"
                  : "bg-emerald-500/15 text-emerald-300"
              }">${cat.budget_percent}% cap</span>`
            : "";
        return `
          <button type="button" onclick="openCategoryDeepDive(${cat.id})" class="text-left p-4 rounded-2xl bg-slate-900/75 hover:bg-slate-800/90 border border-slate-800 hover:border-emerald-500/40 transition group">
            <div class="flex items-center justify-between gap-2 mb-2.5">
              <div class="flex items-center gap-2.5 min-w-0">
                <span aria-hidden="true" class="w-10 h-10 rounded-xl flex items-center justify-center text-lg shrink-0" style="background:${cat.color}22; border:1px solid ${cat.color}44;">
                  ${escapeHtml(cat.icon)}
                </span>
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5">
                    <p class="font-bold text-sm text-slate-100 truncate">${escapeHtml(cat.name)}</p>
                    ${capTag}
                  </div>
                  <p class="text-[11px] text-slate-400">${cat.count} ${cat.count === 1 ? "entry" : "entries"} • ${cat.percentage}%</p>
                </div>
              </div>
              <div class="text-right shrink-0">
                <p class="font-extrabold text-sm text-slate-100">${formatMoney(cat.total)}</p>
                <span class="text-[10px] text-emerald-400 font-semibold group-hover:underline">Inspect →</span>
              </div>
            </div>
            <div class="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
              <div class="h-full rounded-full" style="width:${Math.min(100, cat.percentage)}%; background:${cat.color};"></div>
            </div>
          </button>
        `;
      })
      .join("");
  }

  if (activeTab === "analytics") {
    renderAnalyticsCharts();
  }
}

function renderCategoryBudgetsSection(budgets) {
  const grid = document.getElementById("categoryBudgetsGrid");
  const barWrap = document.getElementById("budgetsOverviewBarWrap");
  const badge = document.getElementById("budgetsHealthBadge");
  const items = budgets?.items || [];

  if (!items.length) {
    barWrap.classList.add("hidden");
    badge.textContent = "Not Configured";
    badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-800 text-slate-400";
    grid.innerHTML = `
      <div class="col-span-full text-center py-7 rounded-2xl bg-slate-900/50 border border-dashed border-slate-800">
        <p class="text-sm font-semibold text-slate-300">No monthly category caps set yet</p>
        <p class="text-xs text-slate-400 mt-1">Click <strong>Set Category Budget</strong> to put a smart monthly cap on Food, Shopping, Transport, etc.</p>
      </div>
    `;
    return;
  }

  barWrap.classList.remove("hidden");
  document.getElementById("budgetsTotalSpent").textContent = formatMoney(budgets.total_spent);
  document.getElementById("budgetsTotalCap").textContent = formatMoney(budgets.total_budgeted);
  const overallPct = budgets.overall_percent || 0;
  document.getElementById("budgetsOverallPct").textContent = `${overallPct}%`;
  const overallBar = document.getElementById("budgetsOverallBar");
  overallBar.style.width = `${Math.min(100, overallPct)}%`;
  overallBar.className = `h-full rounded-full transition-all duration-700 ${
    overallPct > 100 ? "bg-rose-500" : overallPct >= 80 ? "bg-amber-400" : "bg-emerald-400"
  }`;

  if (budgets.exceeded_count > 0) {
    badge.textContent = `${budgets.exceeded_count} Over Cap`;
    badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30";
  } else if (budgets.warning_count > 0) {
    badge.textContent = `${budgets.warning_count} Near Limit`;
    badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30";
  } else {
    badge.textContent = "All On Track";
    badge.className = "px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";
  }

  grid.innerHTML = items
    .map((b) => {
      const barColor = b.status === "exceeded" ? "#F43F5E" : b.status === "warning" ? "#F59E0B" : b.color || "#10B981";
      const statusPill =
        b.status === "exceeded"
          ? `<span class="text-[11px] font-bold text-rose-400">Over by ${formatMoney(Math.abs(b.remaining))}</span>`
          : `<span class="text-[11px] font-bold text-emerald-400">${formatMoney(b.remaining)} left</span>`;

      let paceTag = "";
      if (b.will_exceed) {
        paceTag = `<span class="px-2 py-0.5 rounded-lg text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/25">⚠ Pace: ${formatMoney(b.projected_spend)}</span>`;
      } else if (b.daily_safe_spend > 0) {
        paceTag = `<span class="px-2 py-0.5 rounded-lg text-[10px] font-semibold bg-cyan-500/10 text-cyan-300 border border-cyan-500/20">Safe: ${formatMoney(b.daily_safe_spend)}/day</span>`;
      }

      return `
        <div class="p-4 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2.5">
          <div class="flex items-start justify-between gap-2">
            <button type="button" onclick="openCategoryDeepDive(${b.id})" class="flex items-center gap-2.5 min-w-0 text-left rounded-xl">
              <span aria-hidden="true" class="w-10 h-10 rounded-xl flex items-center justify-center text-lg shrink-0" style="background:${b.color}22; border:1px solid ${b.color}44;">${escapeHtml(b.icon)}</span>
              <div class="min-w-0">
                <p class="font-bold text-sm truncate hover:text-emerald-300 transition">${escapeHtml(b.name)}</p>
                <p class="text-[11px] text-slate-400">${formatMoney(b.spent)} of ${formatMoney(b.budget)}</p>
              </div>
            </button>
            <div class="flex items-center gap-1.5 shrink-0">
              <span class="text-xs font-extrabold ${b.status === "exceeded" ? "text-rose-400" : b.status === "warning" ? "text-amber-400" : "text-emerald-400"}">${b.percent_used}%</span>
              <button type="button" aria-label="Edit budget for ${escapeHtml(b.name)}" onclick="openBudgetModal(${b.id})" class="p-1.5 rounded-lg bg-slate-800 text-slate-400 hover:text-cyan-400" title="Edit Budget">
                <i data-lucide="sliders-horizontal" class="w-3.5 h-3.5" aria-hidden="true"></i>
              </button>
            </div>
          </div>

          <div class="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
            <div class="h-full rounded-full transition-all duration-700" style="width:${Math.min(100, b.percent_used)}%; background:${barColor};"></div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            ${statusPill}
            ${paceTag}
          </div>
        </div>
      `;
    })
    .join("");
  refreshIcons();
}

function openBudgetModal(catId = null) {
  const expCats = allCategories.filter((c) => c.type === "expense");
  if (!expCats.length) {
    showToast("Add an expense category first", "info");
    return;
  }
  const sel = document.getElementById("budgetCategorySelect");
  sel.innerHTML = buildCategoryOptionsHtml("expense", catId || expCats[0].id, false);
  const chosen = expCats.find((c) => Number(c.id) === Number(sel.value)) || expCats[0];
  document.getElementById("budgetAmountInput").value = chosen?.monthly_budget || "";

  openModalElement("budgetModal");
}

function closeBudgetModal() {
  closeModalElement("budgetModal");
}

document.getElementById("openAddBudgetBtn").addEventListener("click", () => openBudgetModal(null));
document.getElementById("budgetCategorySelect").addEventListener("change", (e) => {
  const cat = allCategories.find((c) => Number(c.id) === Number(e.target.value));
  document.getElementById("budgetAmountInput").value = cat?.monthly_budget || 0;
});

document.getElementById("budgetForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const catId = document.getElementById("budgetCategorySelect").value;
  const amount = document.getElementById("budgetAmountInput").value || 0;
  const btn = document.getElementById("budgetSubmitBtn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    await apiFetch(`/api/categories/${catId}/budget`, {
      method: "PATCH",
      body: JSON.stringify({ monthly_budget: amount }),
    });
    closeBudgetModal();
    await loadCategories();
    await loadDashboard();
    showToast(Number(amount) > 0 ? "Category budget saved!" : "Category budget removed", "success");
  } catch (err) {
    showToast(err.message || "Failed to save budget", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save Budget Cap";
  }
});

function renderAnalyticsCharts() {
  if (!dashboardData || typeof Chart !== "function") return;
  const breakdown = dashboardData.category_breakdown || [];
  const trend = dashboardData.monthly_trend || [];
  const totalExpense = dashboardData.total_expense || 0;

  const doughCtx = document.getElementById("categoryDoughnutCanvas").getContext("2d");
  if (catDoughnutChart) catDoughnutChart.destroy();

  const centerTextPlugin = {
    id: "centerText",
    afterDraw(chart) {
      const { ctx, chartArea } = chart;
      if (!chartArea) return;

      const meta = chart.getDatasetMeta(0);
      const centerX = meta?.data?.[0]?.x ?? (chartArea.left + chartArea.right) / 2;
      const centerY = meta?.data?.[0]?.y ?? (chartArea.top + chartArea.bottom) / 2;

      const active = chart.getActiveElements();
      let topLabel = "Total Spent";
      let mainValue = formatMoney(totalExpense);
      let subLabel = `${breakdown.length} ${breakdown.length === 1 ? "category" : "categories"}`;
      let mainColor = "#F8FAFC";

      if (active.length > 0 && breakdown[active[0].index]) {
        const cat = breakdown[active[0].index];
        topLabel = cat.name.length > 14 ? cat.name.slice(0, 13) + "…" : cat.name;
        mainValue = formatMoney(cat.total);
        subLabel = `${cat.percentage}% of total`;
        mainColor = cat.color || "#34D399";
      } else if (!breakdown.length) {
        topLabel = "No Expenses";
        mainValue = formatMoney(0);
        subLabel = "";
      }

      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      ctx.fillStyle = "#94A3B8";
      ctx.font = "600 11px 'Plus Jakarta Sans', 'Cairo', sans-serif";
      ctx.fillText(topLabel, centerX, centerY - 18);

      const fontSize = mainValue.length > 12 ? 14 : 17;
      ctx.fillStyle = mainColor;
      ctx.font = `800 ${fontSize}px 'Plus Jakarta Sans', 'Cairo', sans-serif`;
      ctx.fillText(mainValue, centerX, centerY + 2);

      if (subLabel) {
        ctx.fillStyle = "#64748B";
        ctx.font = "600 10px 'Plus Jakarta Sans', 'Cairo', sans-serif";
        ctx.fillText(subLabel, centerX, centerY + 21);
      }

      ctx.restore();
    },
  };

  catDoughnutChart = new Chart(doughCtx, {
    type: "doughnut",
    data: {
      labels: breakdown.length ? breakdown.map((c) => c.name) : ["No Data"],
      datasets: [
        {
          data: breakdown.length ? breakdown.map((c) => c.total) : [1],
          backgroundColor: breakdown.length ? breakdown.map((c) => c.color) : ["#1E293B"],
          borderWidth: 0,
          hoverOffset: 8,
        },
      ],
    },
    plugins: [centerTextPlugin],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "70%",
      onClick: (_, elements) => {
        if (elements.length > 0 && breakdown[elements[0].index]) {
          openCategoryDeepDive(breakdown[elements[0].index].id);
        }
      },
      plugins: {
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.label}: ${formatMoney(ctx.raw)}`,
          },
        },
        legend: {
          position: "bottom",
          labels: { color: "#94A3B8", boxWidth: 10, padding: 12, font: { size: 11 } },
        },
      },
    },
  });

  const barCtx = document.getElementById("monthlyTrendCanvas").getContext("2d");
  if (monthlyTrendChart) monthlyTrendChart.destroy();

  monthlyTrendChart = new Chart(barCtx, {
    type: "bar",
    data: {
      labels: trend.map((m) => m.label),
      datasets: [
        {
          label: "Income",
          data: trend.map((m) => m.income),
          backgroundColor: "rgba(16, 185, 129, 0.85)",
          borderRadius: 8,
          maxBarThickness: 24,
        },
        {
          label: "Expenses",
          data: trend.map((m) => m.expense),
          backgroundColor: "rgba(244, 63, 94, 0.85)",
          borderRadius: 8,
          maxBarThickness: 24,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { grid: { display: false }, ticks: { color: "#94A3B8", font: { size: 11 } } },
        y: {
          grid: { color: "rgba(148,163,184,0.08)" },
          ticks: {
            color: "#94A3B8",
            font: { size: 11 },
            callback: (v) => (privacyMode ? "•••" : v),
          },
        },
      },
      plugins: {
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.dataset.label}: ${formatMoney(ctx.raw)}`,
          },
        },
        legend: { labels: { color: "#CBD5E1", boxWidth: 10, font: { size: 11 } } },
      },
    },
  });
}

async function openCategoryDeepDive(catId) {
  openModalElement("deepDiveModal");

  try {
    const data = await apiFetch(`/api/analytics/category/${catId}?month=${encodeURIComponent(getSelectedMonthStr())}`);
    const cat = data.category;

    const iconEl = document.getElementById("ddIcon");
    iconEl.textContent = cat.icon;
    iconEl.style.background = `${cat.color}25`;
    iconEl.style.border = `1px solid ${cat.color}55`;

    document.getElementById("ddName").textContent = cat.name;
    document.getElementById("ddMonthLabel").textContent = `${data.month_label} Deep-Dive`;
    document.getElementById("ddTotal").textContent = formatMoney(data.total_spent);
    document.getElementById("ddShare").textContent = `${data.share_pct}%`;
    document.getElementById("ddCount").textContent = data.tx_count;
    document.getElementById("ddAvg").textContent = formatMoney(data.avg_tx);
    document.getElementById("ddMax").textContent = data.max_tx ? formatMoney(data.max_tx.amount) : "-";
    document.getElementById("ddInsightText").textContent = data.insight;

    const budgetCard = document.getElementById("ddBudgetCard");
    if (data.budget_info) {
      const bi = data.budget_info;
      budgetCard.classList.remove("hidden");
      document.getElementById("ddBudgetText").textContent = `${bi.percent_used}% (${formatMoney(data.total_spent)} / ${formatMoney(bi.budget)})`;
      const bBar = document.getElementById("ddBudgetBar");
      bBar.style.width = `${Math.min(100, bi.percent_used)}%`;
      bBar.className = `h-full rounded-full ${bi.percent_used > 100 ? "bg-rose-500" : bi.percent_used >= 80 ? "bg-amber-400" : "bg-emerald-400"}`;
    } else {
      budgetCard.classList.add("hidden");
    }

    const badge = document.getElementById("ddTrendBadge");
    if (data.diff_amount > 0) {
      badge.className = "px-3 py-1.5 rounded-xl text-xs font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30";
      badge.textContent = `▲ +${data.diff_pct}% vs last mo`;
    } else if (data.diff_amount < 0) {
      badge.className = "px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";
      badge.textContent = `▼ ${data.diff_pct}% vs last mo`;
    } else {
      badge.className = "px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-800 text-slate-300";
      badge.textContent = "Same as last month";
    }

    if (typeof Chart === "function") {
      const ctx = document.getElementById("ddChartCanvas").getContext("2d");
      if (deepDiveChart) deepDiveChart.destroy();
      deepDiveChart = new Chart(ctx, {
        type: "line",
        data: {
          labels: data.trend.map((t) => t.label),
          datasets: [
            {
              label: cat.name,
              data: data.trend.map((t) => t.total),
              borderColor: cat.color || "#10B981",
              backgroundColor: `${cat.color || "#10B981"}25`,
              borderWidth: 2.5,
              pointRadius: 4,
              pointBackgroundColor: cat.color || "#10B981",
              fill: true,
              tension: 0.35,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            x: { grid: { display: false }, ticks: { color: "#94A3B8", font: { size: 11 } } },
            y: {
              grid: { color: "rgba(148,163,184,0.08)" },
              ticks: { color: "#94A3B8", font: { size: 11 }, callback: (v) => (privacyMode ? "•••" : v) },
            },
          },
          plugins: {
            legend: { display: false },
            tooltip: { callbacks: { label: (c) => formatMoney(c.raw) } },
          },
        },
      });
    }

    const txListEl = document.getElementById("ddTransactionsList");
    if (!data.transactions.length) {
      txListEl.innerHTML = `<p class="text-center text-xs text-slate-400 py-5">No entries in this category for ${escapeHtml(data.month_label)}.</p>`;
    } else {
      txListEl.innerHTML = data.transactions
        .map(
          (tx) => `
        <div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-900/80 border border-slate-800">
          <div class="min-w-0">
            <p class="text-sm font-semibold truncate">${escapeHtml(tx.title)}</p>
            <p class="text-[11px] text-slate-400">${escapeHtml(tx.date)}${tx.wallet_name ? ` • ${escapeHtml(tx.wallet_icon || "")} ${escapeHtml(tx.wallet_name)}` : ""}</p>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="font-bold text-sm text-rose-400">${formatMoney(tx.amount)}</span>
            <button type="button" aria-label="Edit ${escapeHtml(tx.title)}" onclick="closeDeepDiveModal(); editTransaction(${tx.id})" class="p-1.5 rounded-lg bg-slate-800 text-slate-400 hover:text-cyan-400">
              <i data-lucide="pencil" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>
          </div>
        </div>
      `
        )
        .join("");
    }
    refreshIcons();
  } catch (err) {
    showToast(err.message || "Failed to load category analytics", "danger");
    closeDeepDiveModal();
  }
}

function closeDeepDiveModal() {
  closeModalElement("deepDiveModal");
}

// ==================== RECURRING BILLS & SUBSCRIPTIONS ====================
function renderRecurringTab() {
  document.getElementById("recMonthlyCommitment").textContent = formatMoney(recurringData.monthly_commitment || 0);
  document.getElementById("recPaidThisMonth").textContent = formatMoney(recurringData.paid_this_month || 0);
  document.getElementById("recRemThisMonth").textContent = formatMoney(recurringData.remaining_this_month || 0);

  const bills = (recurringData.bills || []).filter((b) => {
    if (recurringFilter === "due") return b.is_active && !b.is_paid_current;
    if (recurringFilter === "paid") return b.is_paid_current;
    if (recurringFilter === "paused") return !b.is_active;
    return true;
  });

  const grid = document.getElementById("recurringGrid");
  if (!bills.length) {
    grid.innerHTML = `
      <div class="col-span-full glass rounded-3xl p-10 text-center">
        <div aria-hidden="true" class="text-4xl mb-2">📅</div>
        <h4 class="font-bold text-base">No recurring bills here</h4>
        <p class="text-xs text-slate-400 mt-1">Add your fixed bills (Internet, Rent, Gym, Subscriptions) to track due dates &amp; pay in 1 tap.</p>
      </div>
    `;
    return;
  }

  grid.innerHTML = bills
    .map((b) => {
      let badgeHtml = "";
      if (b.status === "overdue") {
        badgeHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30">Overdue ${Math.abs(b.days_until_due)}d</span>`;
      } else if (b.status === "due_soon") {
        badgeHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">${b.days_until_due === 0 ? "Due Today!" : `Due in ${b.days_until_due}d`}</span>`;
      } else if (b.status === "paid") {
        badgeHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">✓ Paid (${escapeHtml(b.last_paid_date || "")})</span>`;
      } else if (b.status === "paused") {
        badgeHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-slate-800 text-slate-400">Paused${b.is_paid_current ? " • Paid" : ""}</span>`;
      } else {
        badgeHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-indigo-500/15 text-indigo-300 border border-indigo-500/25">In ${b.days_until_due}d (${escapeHtml(b.due_date)})</span>`;
      }

      const scheduleLabel =
        b.frequency === "weekly"
          ? `Every ${FULL_WEEKDAYS[b.due_day] || "Week"}`
          : b.frequency === "yearly"
          ? `Yearly • ${PICKER_MONTHS[(b.due_month || 1) - 1]} ${b.due_day}`
          : `Monthly • Day ${b.due_day}`;

      return `
        <div class="glass rounded-3xl p-5 flex flex-col justify-between ${!b.is_active ? "opacity-60" : ""}">
          <div>
            <div class="flex items-start justify-between gap-2">
              <div class="flex items-center gap-3 min-w-0">
                <div aria-hidden="true" class="w-12 h-12 rounded-2xl flex items-center justify-center text-2xl shrink-0" style="background:${b.color}22; border:1px solid ${b.color}44;">
                  ${escapeHtml(b.icon)}
                </div>
                <div class="min-w-0">
                  <h4 class="font-bold text-base truncate">${escapeHtml(b.title)}</h4>
                  <p class="text-[11px] text-slate-400">${escapeHtml(scheduleLabel)}${b.wallet_name ? ` • ${escapeHtml(b.wallet_icon || "")} ${escapeHtml(b.wallet_name)}` : ""}</p>
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" aria-label="${b.is_active ? "Pause" : "Resume"} ${escapeHtml(b.title)}" onclick="toggleRecurringBill(${b.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-amber-300" title="${b.is_active ? "Pause" : "Resume"}">
                  <i data-lucide="${b.is_active ? "pause" : "play"}" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </button>
                <button type="button" aria-label="Edit ${escapeHtml(b.title)}" onclick="openRecurringModal(${b.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-cyan-400" title="Edit">
                  <i data-lucide="pencil" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </button>
                <button type="button" aria-label="Delete ${escapeHtml(b.title)}" onclick="deleteRecurringBill(${b.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-rose-400" title="Delete">
                  <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </button>
              </div>
            </div>

            <div class="mt-4 flex items-center justify-between gap-2">
              <span class="text-xl font-extrabold text-white">${formatMoney(b.amount)}</span>
              ${badgeHtml}
            </div>
          </div>

          <div class="mt-4 pt-3 border-t border-slate-800/80 flex items-center justify-between gap-2">
            <span class="text-[11px] text-slate-400 truncate">${b.category_name ? `${escapeHtml(b.category_icon || "")} ${escapeHtml(b.category_name)}` : "Auto category"}</span>
            ${
              b.is_active
                ? `<button type="button" onclick="openPayBillModal(${b.id})" class="px-3.5 py-1.5 rounded-xl text-xs font-bold ${
                    b.is_paid_current
                      ? "bg-slate-800 hover:bg-slate-700 text-slate-300"
                      : "bg-emerald-500 hover:bg-emerald-400 text-slate-950"
                  } transition">
                    ${b.is_paid_current ? "Pay Again" : "Pay Now"}
                  </button>`
                : ""
            }
          </div>
        </div>
      `;
    })
    .join("");
  refreshIcons();
}

document.querySelectorAll(".rec-filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    recurringFilter = btn.dataset.recFilter;
    document.querySelectorAll(".rec-filter-btn").forEach((b) => {
      const active = b.dataset.recFilter === recurringFilter;
      b.setAttribute("aria-pressed", active ? "true" : "false");
      b.className = active
        ? "rec-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-800 text-white transition"
        : "rec-filter-btn px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-400 hover:text-white transition";
    });
    renderRecurringTab();
  });
});

function updateRecurringFrequencyFields() {
  const freq = document.getElementById("recFreqSelect").value;
  const dayWrap = document.getElementById("recDueDayWrapper");
  const dayInp = document.getElementById("recDueDayInput");
  const wdWrap = document.getElementById("recDueWeekdayWrapper");
  const mWrap = document.getElementById("recDueMonthWrapper");

  if (freq === "weekly") {
    dayWrap.classList.add("hidden");
    dayInp.required = false;
    wdWrap.classList.remove("hidden");
    mWrap.classList.add("hidden");
  } else if (freq === "yearly") {
    dayWrap.classList.remove("hidden");
    dayInp.required = true;
    wdWrap.classList.add("hidden");
    mWrap.classList.remove("hidden");
  } else {
    dayWrap.classList.remove("hidden");
    dayInp.required = true;
    wdWrap.classList.add("hidden");
    mWrap.classList.add("hidden");
  }
}

document.getElementById("recFreqSelect").addEventListener("change", updateRecurringFrequencyFields);

function openRecurringModal(billId = null) {
  editingRecurringId = billId;
  document.getElementById("recurringForm").reset();
  document.getElementById("recCategorySelect").innerHTML = buildCategoryOptionsHtml("expense", null, true);
  document.getElementById("recWalletSelect").innerHTML = buildWalletOptionsHtml();

  if (billId) {
    const b = (recurringData.bills || []).find((x) => x.id === billId);
    if (!b) return;
    document.getElementById("recurringModalTitle").textContent = "Edit Recurring Bill";
    document.getElementById("recSubmitBtn").textContent = "Update Bill";
    document.getElementById("recTitleInput").value = b.title;
    document.getElementById("recIconInput").value = b.icon || "📅";
    document.getElementById("recColorInput").value = b.color || "#6366F1";
    document.getElementById("recAmountInput").value = b.amount;
    document.getElementById("recFreqSelect").value = b.frequency || "monthly";
    if (b.frequency === "weekly") {
      document.getElementById("recDueWeekdaySelect").value = String(b.due_day ?? 0);
    } else {
      document.getElementById("recDueDayInput").value = b.due_day || 1;
    }
    if (b.due_month) document.getElementById("recDueMonthSelect").value = String(b.due_month);
    document.getElementById("recCategorySelect").innerHTML = buildCategoryOptionsHtml("expense", b.category_id, true);
    document.getElementById("recWalletSelect").innerHTML = buildWalletOptionsHtml(b.wallet_id);
  } else {
    document.getElementById("recurringModalTitle").textContent = "New Recurring Bill";
    document.getElementById("recSubmitBtn").textContent = "Save Recurring Bill";
    document.getElementById("recIconInput").value = "📅";
    document.getElementById("recColorInput").value = "#6366F1";
    document.getElementById("recFreqSelect").value = "monthly";
    document.getElementById("recDueDayInput").value = String(new Date().getDate());
    document.getElementById("recDueMonthSelect").value = String(new Date().getMonth() + 1);
  }

  updateRecurringFrequencyFields();
  openModalElement("recurringModal");
}

function closeRecurringModal() {
  closeModalElement("recurringModal");
}

document.getElementById("openAddRecurringBtn").addEventListener("click", () => openRecurringModal(null));

document.getElementById("recurringForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("recSubmitBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    const freq = document.getElementById("recFreqSelect").value;
    const dueDay =
      freq === "weekly"
        ? Number(document.getElementById("recDueWeekdaySelect").value)
        : Number(document.getElementById("recDueDayInput").value || 1);

    const payload = {
      title: document.getElementById("recTitleInput").value.trim(),
      icon: document.getElementById("recIconInput").value.trim() || "📅",
      color: document.getElementById("recColorInput").value || "#6366F1",
      amount: document.getElementById("recAmountInput").value,
      frequency: freq,
      due_day: dueDay,
      due_month: freq === "yearly" ? Number(document.getElementById("recDueMonthSelect").value) : null,
      category_id: document.getElementById("recCategorySelect").value || null,
      wallet_id: document.getElementById("recWalletSelect").value || null,
    };

    if (editingRecurringId) {
      await apiFetch(`/api/recurring/${editingRecurringId}`, { method: "PUT", body: JSON.stringify(payload) });
      showToast("Recurring bill updated!");
    } else {
      await apiFetch("/api/recurring", { method: "POST", body: JSON.stringify(payload) });
      showToast("Recurring bill added!");
    }
    closeRecurringModal();
    await loadRecurring();
    await loadDashboard();
  } catch (err) {
    showToast(err.message || "Failed to save bill", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

function openPayBillModal(billId) {
  const b = (recurringData.bills || []).find((x) => x.id === billId);
  if (!b) return;
  activePayBillId = billId;
  document.getElementById("payBillTitle").textContent = `${b.icon} ${b.title}`;
  document.getElementById("payBillAmountInput").value = b.amount;
  document.getElementById("payBillWalletSelect").innerHTML = buildWalletOptionsHtml(b.wallet_id);
  document.getElementById("payBillDateInput").value = getTodayStr();
  openModalElement("payBillModal");
}

function closePayBillModal() {
  closeModalElement("payBillModal");
}

document.getElementById("payBillForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("payBillSubmitBtn");
  btn.disabled = true;
  btn.textContent = "Processing...";
  try {
    const res = await apiMutateWithOverdraft(`/api/recurring/${activePayBillId}/pay`, "POST", {
      amount: document.getElementById("payBillAmountInput").value,
      wallet_id: document.getElementById("payBillWalletSelect").value || null,
      date: document.getElementById("payBillDateInput").value || getTodayStr(),
    });
    if (res && res._cancelled) return;
    closePayBillModal();
    await loadRecurring();
    await loadDashboard();
    showToast("Bill paid & logged as expense!");
  } catch (err) {
    showToast(err.message || "Failed to pay bill", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = "Pay & Log Expense";
  }
});

async function toggleRecurringBill(billId) {
  try {
    await apiFetch(`/api/recurring/${billId}/toggle`, { method: "PATCH" });
    await loadRecurring();
    await loadDashboard();
  } catch (err) {
    showToast(err.message || "Failed to update bill", "danger");
  }
}

async function deleteRecurringBill(billId) {
  if (!confirm("Delete this recurring bill? Past paid transactions will remain.")) return;
  try {
    await apiFetch(`/api/recurring/${billId}`, { method: "DELETE" });
    await loadRecurring();
    await loadDashboard();
    showToast("Bill deleted", "info");
  } catch (err) {
    showToast(err.message || "Failed to delete bill", "danger");
  }
}

// ==================== DAILY & MONTHLY REPORTS + DIRECT SHARE / PNG / PDF / CSV ====================
function updateReportModeUI() {
  const dBtn = document.getElementById("reportModeDailyBtn");
  const mBtn = document.getElementById("reportModeMonthlyBtn");
  const dInp = document.getElementById("reportDateInput");
  const mInp = document.getElementById("reportMonthInput");

  dBtn.setAttribute("aria-pressed", reportMode === "daily" ? "true" : "false");
  mBtn.setAttribute("aria-pressed", reportMode === "monthly" ? "true" : "false");

  if (reportMode === "daily") {
    dBtn.className = "px-4 py-2 rounded-xl text-xs font-bold bg-emerald-500 text-slate-950 transition";
    mBtn.className = "px-4 py-2 rounded-xl text-xs font-bold text-slate-400 hover:text-white transition";
    dInp.classList.remove("hidden");
    mInp.classList.add("hidden");
  } else {
    mBtn.className = "px-4 py-2 rounded-xl text-xs font-bold bg-emerald-500 text-slate-950 transition";
    dBtn.className = "px-4 py-2 rounded-xl text-xs font-bold text-slate-400 hover:text-white transition";
    mInp.classList.remove("hidden");
    dInp.classList.add("hidden");
  }
}

async function loadReport() {
  const content = document.getElementById("reportContent");
  content.innerHTML = `<div class="py-12 text-center text-slate-400 text-sm">Generating report...</div>`;

  try {
    if (reportMode === "daily") {
      const dateVal = document.getElementById("reportDateInput").value || selectedDate || getTodayStr();
      document.getElementById("reportDateInput").value = dateVal;
      const data = await apiFetch(`/api/reports/daily?date=${encodeURIComponent(dateVal)}`);
      lastReportData = data;
      renderDailyReportHtml(data);
    } else {
      const monthVal = document.getElementById("reportMonthInput").value || getSelectedMonthStr();
      document.getElementById("reportMonthInput").value = monthVal;
      const data = await apiFetch(`/api/reports/monthly?month=${encodeURIComponent(monthVal)}`);
      lastReportData = data;
      renderMonthlyReportHtml(data);
    }
    refreshIcons();
  } catch (err) {
    content.innerHTML = `<div class="py-10 text-center text-rose-400 text-sm">${escapeHtml(err.message || "Failed to generate report")}</div>`;
  }
}

function renderDailyReportHtml(r) {
  const s = r.summary;
  const dl = r.daily_limit;
  const prof = r.profile || userProfile;

  const limitBadge =
    dl.status === "over"
      ? `<span class="px-2.5 py-1 rounded-xl text-xs font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30">Over Limit (${dl.percent_used}%)</span>`
      : dl.status === "near"
      ? `<span class="px-2.5 py-1 rounded-xl text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">Near Limit (${dl.percent_used}%)</span>`
      : `<span class="px-2.5 py-1 rounded-xl text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">Within Limit (${dl.percent_used}%)</span>`;

  const catHtml = r.category_breakdown.length
    ? r.category_breakdown
        .map(
          (c) => `
      <div class="space-y-1">
        <div class="flex items-center justify-between text-xs">
          <span class="font-semibold text-slate-200">${escapeHtml(c.icon)} ${escapeHtml(c.name)} <span class="text-slate-500">(${c.count})</span></span>
          <span class="font-bold text-slate-100">${formatReportMoney(c.total)} <span class="text-slate-400 font-normal">(${c.percentage}%)</span></span>
        </div>
        <div class="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
          <div class="h-full rounded-full" style="width:${Math.min(100, c.percentage)}%; background:${c.color};"></div>
        </div>
      </div>
    `
        )
        .join("")
    : `<p class="text-xs text-slate-500 py-3">No expenses recorded on this day.</p>`;

  const txHtml = r.transactions.length
    ? r.transactions
        .map(
          (t) => `
      <div class="flex items-center justify-between gap-2 py-2.5 border-b border-slate-800/80 last:border-0 text-xs">
        <div class="flex items-center gap-2.5 min-w-0">
          <span aria-hidden="true" class="text-base">${escapeHtml(t.category_icon || "📌")}</span>
          <div class="min-w-0">
            <p class="font-semibold text-slate-100 truncate">${escapeHtml(t.title)}</p>
            <p class="text-[11px] text-slate-400">${escapeHtml(t.category_name || "Uncategorized")}${t.wallet_name ? ` • ${escapeHtml(t.wallet_icon || "")} ${escapeHtml(t.wallet_name)}` : ""}</p>
          </div>
        </div>
        <span class="font-bold shrink-0 ${t.type === "income" ? "text-emerald-400" : "text-rose-400"}">
          ${t.type === "income" ? "+" : "-"}${formatReportMoney(t.amount)}
        </span>
      </div>
    `
        )
        .join("")
    : `<p class="text-xs text-slate-500 py-4 text-center">No transactions on this date.</p>`;

  const walletsHtml = (r.wallets_snapshot || []).length
    ? `<div class="flex flex-wrap gap-2">
        ${r.wallets_snapshot
          .map(
            (w) => `
          <div class="px-3 py-1.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs flex items-center gap-1.5">
            <span aria-hidden="true">${escapeHtml(w.icon)}</span>
            <span class="text-slate-400">${escapeHtml(w.name)}:</span>
            <strong class="text-slate-100">${formatReportMoney(w.balance)}</strong>
          </div>
        `
          )
          .join("")}
      </div>`
    : "";

  const extras = [];
  if (r.goal_contributions.length) {
    extras.push(`
      <div class="bg-slate-900/70 rounded-2xl p-4 border border-slate-800">
        <p class="text-xs font-bold text-emerald-300 mb-2">🎯 Savings Contributions Today</p>
        <div class="space-y-1.5">
          ${r.goal_contributions
            .map(
              (c) => `
            <div class="flex justify-between text-xs">
              <span class="text-slate-300">${escapeHtml(c.goal_icon)} ${escapeHtml(c.goal_name)} ${c.note ? `— ${escapeHtml(c.note)}` : ""}</span>
              <span class="font-bold ${c.amount >= 0 ? "text-emerald-400" : "text-rose-400"}">${c.amount >= 0 ? "+" : ""}${formatReportMoney(c.amount)}</span>
            </div>
          `
            )
            .join("")}
        </div>
      </div>
    `);
  }
  if (r.debts_due.length) {
    extras.push(`
      <div class="bg-slate-900/70 rounded-2xl p-4 border border-amber-500/25">
        <p class="text-xs font-bold text-amber-300 mb-2">⏰ Debts Due Today</p>
        <div class="space-y-1.5">
          ${r.debts_due
            .map(
              (d) => `
            <div class="flex justify-between text-xs">
              <span class="text-slate-300">${escapeHtml(d.title)} (${d.direction === "credit" ? "Owed to me" : "I owe"})</span>
              <span class="font-bold ${d.direction === "credit" ? "text-emerald-400" : "text-rose-400"}">${formatReportMoney(d.remaining_amount ?? d.amount)}</span>
            </div>
          `
            )
            .join("")}
        </div>
      </div>
    `);
  }

  document.getElementById("reportContent").innerHTML = `
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-800">
      <div class="flex items-center gap-3">
        <div aria-hidden="true" class="w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-2xl">
          ${escapeHtml(prof.user_avatar || "👤")}
        </div>
        <div>
          <p class="text-[11px] uppercase tracking-widest text-emerald-400 font-bold">Daily Financial Report</p>
          <h2 class="text-xl font-extrabold text-white">${escapeHtml(r.date_label)}</h2>
          <p class="text-xs text-slate-400">${escapeHtml(prof.user_name)} • Generated ${escapeHtml(r.generated_at)}</p>
        </div>
      </div>
      <div>${limitBadge}</div>
    </div>

    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
      <div class="bg-slate-900/80 rounded-2xl p-3.5 border border-slate-800">
        <p class="text-[11px] text-slate-400">Income</p>
        <p class="text-lg font-extrabold text-emerald-400 mt-0.5">${formatReportMoney(s.total_income)}</p>
      </div>
      <div class="bg-slate-900/80 rounded-2xl p-3.5 border border-slate-800">
        <p class="text-[11px] text-slate-400">Expenses</p>
        <p class="text-lg font-extrabold text-rose-400 mt-0.5">${formatReportMoney(s.total_expense)}</p>
      </div>
      <div class="bg-slate-900/80 rounded-2xl p-3.5 border border-slate-800">
        <p class="text-[11px] text-slate-400">Net Cashflow</p>
        <p class="text-lg font-extrabold ${s.net >= 0 ? "text-cyan-400" : "text-rose-400"} mt-0.5">${formatReportMoney(s.net)}</p>
      </div>
      <div class="bg-slate-900/80 rounded-2xl p-3.5 border border-slate-800">
        <p class="text-[11px] text-slate-400">Daily Cap (${formatReportMoney(dl.limit)})</p>
        <p class="text-lg font-extrabold ${dl.remaining >= 0 ? "text-emerald-300" : "text-rose-400"} mt-0.5">
          ${dl.remaining >= 0 ? formatReportMoney(dl.remaining) + " left" : formatReportMoney(Math.abs(dl.remaining)) + " over"}
        </p>
      </div>
    </div>

    ${walletsHtml}

    <div class="p-3.5 rounded-2xl bg-cyan-500/10 border border-cyan-500/20 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-cyan-200">
      <span>✨ ${escapeHtml(r.insight)}</span>
      <span class="text-slate-400 shrink-0">Yesterday: <strong class="text-slate-200">${formatReportMoney(s.yesterday_expense)}</strong> • Month avg: <strong class="text-slate-200">${formatReportMoney(s.month_daily_avg)}/d</strong></span>
    </div>

    <div class="grid grid-cols-1 md:grid-cols-12 gap-4 items-start">
      <div class="md:col-span-5 bg-slate-900/65 rounded-2xl p-4 border border-slate-800 space-y-3">
        <h4 class="text-xs font-bold uppercase tracking-wider text-slate-300">Category Breakdown</h4>
        ${catHtml}
        ${
          r.largest_expense
            ? `<div class="pt-3 mt-2 border-t border-slate-800 text-xs">
                <p class="text-slate-400">Largest Expense</p>
                <p class="font-bold text-amber-300 mt-0.5">${escapeHtml(r.largest_expense.category_icon)} ${escapeHtml(r.largest_expense.title)} — ${formatReportMoney(r.largest_expense.amount)}</p>
              </div>`
            : ""
        }
      </div>

      <div class="md:col-span-7 bg-slate-900/65 rounded-2xl p-4 border border-slate-800">
        <h4 class="text-xs font-bold uppercase tracking-wider text-slate-300 mb-2">Transactions (${s.tx_count})</h4>
        ${txHtml}
      </div>
    </div>

    ${extras.length ? `<div class="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">${extras.join("")}</div>` : ""}

    <div class="pt-3 border-t border-slate-800/80 flex items-center justify-between text-[11px] text-slate-500">
      <span>Smart Finance • ${escapeHtml(prof.user_name)}</span>
      <span>Daily Report (${escapeHtml(r.date)})</span>
    </div>
  `;
}

function renderMonthlyReportHtml(r) {
  const s = r.summary;
  const prof = r.profile || userProfile;

  const expTrendChip =
    s.expense_change_pct > 0
      ? `<span class="text-[11px] font-bold text-rose-400">▲ +${s.expense_change_pct}% vs ${escapeHtml(r.prev_month_label)}</span>`
      : s.expense_change_pct < 0
      ? `<span class="text-[11px] font-bold text-emerald-400">▼ ${s.expense_change_pct}% vs ${escapeHtml(r.prev_month_label)}</span>`
      : `<span class="text-[11px] font-semibold text-slate-400">Same as ${escapeHtml(r.prev_month_label)}</span>`;

  const maxWeek = Math.max(1, ...r.weekly_breakdown.map((w) => w.total));
  const weeklyHtml = r.weekly_breakdown
    .map((w) => {
      const pct = Math.round((w.total / maxWeek) * 100);
      return `
        <div class="space-y-1">
          <div class="flex justify-between text-xs">
            <span class="text-slate-300 font-medium">${escapeHtml(w.label)}</span>
            <span class="font-bold text-slate-100">${formatReportMoney(w.total)}</span>
          </div>
          <div class="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
            <div class="h-full rounded-full bg-gradient-to-r from-cyan-400 to-emerald-400" style="width:${pct}%;"></div>
          </div>
        </div>
      `;
    })
    .join("");

  const catHtml = r.category_breakdown.length
    ? r.category_breakdown
        .map((c) => {
          const chg =
            c.prev_total > 0
              ? `<span class="text-[10px] ${c.change_pct > 0 ? "text-rose-400" : "text-emerald-400"}">(${c.change_pct > 0 ? "+" : ""}${c.change_pct}%)</span>`
              : "";
          return `
            <div class="space-y-1">
              <div class="flex items-center justify-between text-xs gap-2">
                <span class="font-semibold text-slate-200 truncate">${escapeHtml(c.icon)} ${escapeHtml(c.name)} <span class="text-slate-500">(${c.count})</span></span>
                <span class="font-bold text-slate-100 shrink-0">${formatReportMoney(c.total)} <span class="text-slate-400 font-normal">${c.percentage}%</span> ${chg}</span>
              </div>
              <div class="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                <div class="h-full rounded-full" style="width:${Math.min(100, c.percentage)}%; background:${c.color};"></div>
              </div>
            </div>
          `;
        })
        .join("")
    : `<p class="text-xs text-slate-500 py-3">No expenses recorded in this month.</p>`;

  const topExpHtml = r.top_expenses.length
    ? r.top_expenses
        .map(
          (t, i) => `
      <div class="flex items-center justify-between gap-2 py-2 border-b border-slate-800/80 last:border-0 text-xs">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-5 h-5 rounded-md bg-slate-800 text-slate-400 font-bold text-[10px] flex items-center justify-center shrink-0">${i + 1}</span>
          <div class="min-w-0">
            <p class="font-semibold text-slate-100 truncate">${escapeHtml(t.category_icon)} ${escapeHtml(t.title)}</p>
            <p class="text-[10px] text-slate-400">${escapeHtml(t.category_name)} • ${escapeHtml(t.date)}</p>
          </div>
        </div>
        <span class="font-bold text-rose-400 shrink-0">${formatReportMoney(t.amount)}</span>
      </div>
    `
        )
        .join("")
    : `<p class="text-xs text-slate-500 py-3">No expenses yet.</p>`;

  const insightsHtml = r.insights.length
    ? r.insights.map((ins) => `<li class="flex items-start gap-2"><span aria-hidden="true" class="text-cyan-400">•</span><span>${escapeHtml(ins)}</span></li>`).join("")
    : `<li>No activity yet for this month.</li>`;

  const walletsHtml = (r.wallets_snapshot || []).length
    ? `<div class="flex flex-wrap gap-2">
        ${r.wallets_snapshot
          .map(
            (w) => `
          <div class="px-3 py-1.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs flex items-center gap-1.5">
            <span aria-hidden="true">${escapeHtml(w.icon)}</span>
            <span class="text-slate-400">${escapeHtml(w.name)}:</span>
            <strong class="text-slate-100">${formatReportMoney(w.balance)}</strong>
          </div>
        `
          )
          .join("")}
      </div>`
    : "";

  document.getElementById("reportContent").innerHTML = `
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-800">
      <div class="flex items-center gap-3">
        <div aria-hidden="true" class="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-500/25 to-cyan-500/25 border border-emerald-500/35 flex items-center justify-center text-2xl">
          ${escapeHtml(prof.user_avatar || "👤")}
        </div>
        <div>
          <p class="text-[11px] uppercase tracking-widest text-emerald-400 font-bold">Monthly Financial Report</p>
          <h2 class="text-2xl font-extrabold text-white">${escapeHtml(r.month_label)}</h2>
          <p class="text-xs text-slate-400">${escapeHtml(prof.user_name)} • Generated ${escapeHtml(r.generated_at)}</p>
        </div>
      </div>
      <div class="text-left sm:text-right">
        <span class="inline-block px-3 py-1 rounded-xl text-xs font-bold ${
          s.savings_rate >= 0
            ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
            : "bg-rose-500/20 text-rose-300 border border-rose-500/30"
        }">Savings Rate: ${s.savings_rate}%</span>
        <div class="mt-1">${expTrendChip}</div>
      </div>
    </div>

    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <div class="bg-slate-900/80 rounded-2xl p-4 border border-slate-800">
        <p class="text-[11px] text-slate-400">Total Income</p>
        <p class="text-xl font-extrabold text-emerald-400 mt-0.5">${formatReportMoney(s.total_income)}</p>
        <p class="text-[10px] text-slate-500 mt-1">Prev: ${formatReportMoney(s.prev_income)}</p>
      </div>
      <div class="bg-slate-900/80 rounded-2xl p-4 border border-slate-800">
        <p class="text-[11px] text-slate-400">Total Expenses</p>
        <p class="text-xl font-extrabold text-rose-400 mt-0.5">${formatReportMoney(s.total_expense)}</p>
        <p class="text-[10px] text-slate-500 mt-1">Prev: ${formatReportMoney(s.prev_expense)}</p>
      </div>
      <div class="bg-slate-900/80 rounded-2xl p-4 border border-slate-800">
        <p class="text-[11px] text-slate-400">Net Balance</p>
        <p class="text-xl font-extrabold ${s.net_balance >= 0 ? "text-cyan-400" : "text-rose-400"} mt-0.5">${formatReportMoney(s.net_balance)}</p>
        <p class="text-[10px] text-slate-500 mt-1">${s.tx_count} transactions</p>
      </div>
      <div class="bg-slate-900/80 rounded-2xl p-4 border border-slate-800">
        <p class="text-[11px] text-slate-400">Daily Average</p>
        <p class="text-xl font-extrabold text-amber-400 mt-0.5">${formatReportMoney(s.daily_avg)}</p>
        <p class="text-[10px] text-slate-500 mt-1">${s.within_limit_days}/${s.elapsed_days}d within cap • ${s.zero_spend_days} zero days</p>
      </div>
    </div>

    ${walletsHtml}

    <div class="p-4 rounded-2xl bg-cyan-500/10 border border-cyan-500/20">
      <p class="text-xs font-bold text-cyan-300 mb-2">✨ Key Insights</p>
      <ul class="space-y-1.5 text-xs text-cyan-100/90">${insightsHtml}</ul>
    </div>

    <div class="grid grid-cols-1 md:grid-cols-12 gap-4 items-start">
      <div class="md:col-span-7 bg-slate-900/65 rounded-2xl p-4 border border-slate-800 space-y-3">
        <h4 class="text-xs font-bold uppercase tracking-wider text-slate-300">Expenses by Category</h4>
        ${catHtml}
      </div>

      <div class="md:col-span-5 bg-slate-900/65 rounded-2xl p-4 border border-slate-800 space-y-2.5">
        <h4 class="text-xs font-bold uppercase tracking-wider text-slate-300">Weekly Spending Pace</h4>
        ${weeklyHtml}
        ${
          s.highest_spend_day
            ? `<p class="text-[11px] text-amber-300 pt-2 border-t border-slate-800">Peak spend day: <strong>${escapeHtml(s.highest_spend_day.date)}</strong> (${formatReportMoney(s.highest_spend_day.total)})</p>`
            : ""
        }
      </div>
    </div>

    <div class="grid grid-cols-1 md:grid-cols-12 gap-4 items-start">
      <div class="md:col-span-7 bg-slate-900/65 rounded-2xl p-4 border border-slate-800">
        <h4 class="text-xs font-bold uppercase tracking-wider text-slate-300 mb-2">Top 5 Largest Expenses</h4>
        ${topExpHtml}
      </div>

      <div class="md:col-span-5 space-y-3">
        <div class="bg-slate-900/65 rounded-2xl p-4 border border-slate-800 space-y-1.5 text-xs">
          <h4 class="text-xs font-bold uppercase tracking-wider text-emerald-300 mb-1">🎯 Savings Goals Snapshot</h4>
          <div class="flex justify-between"><span class="text-slate-400">Saved this month:</span><strong class="text-emerald-400">${formatReportMoney(r.goals_summary.contributed_this_month)}</strong></div>
          <div class="flex justify-between"><span class="text-slate-400">Total saved:</span><strong class="text-slate-100">${formatReportMoney(r.goals_summary.total_saved)} / ${formatReportMoney(r.goals_summary.total_target)}</strong></div>
          <div class="flex justify-between"><span class="text-slate-400">Completed goals:</span><strong class="text-cyan-300">${r.goals_summary.completed_count} of ${r.goals_summary.total_count}</strong></div>
        </div>

        <div class="bg-slate-900/65 rounded-2xl p-4 border border-slate-800 space-y-1.5 text-xs">
          <h4 class="text-xs font-bold uppercase tracking-wider text-indigo-300 mb-1">⚖️ Credit &amp; Debit Snapshot</h4>
          <div class="flex justify-between"><span class="text-slate-400">Credit Remaining:</span><strong class="text-emerald-400">${formatReportMoney(r.debts_summary.unpaid_credit)}</strong></div>
          <div class="flex justify-between"><span class="text-slate-400">Debit Remaining:</span><strong class="text-rose-400">${formatReportMoney(r.debts_summary.unpaid_debit)}</strong></div>
          <div class="flex justify-between pt-1 border-t border-slate-800"><span class="text-slate-400">Net Position:</span><strong class="text-cyan-300">${formatReportMoney(r.debts_summary.net_position)}</strong></div>
        </div>
      </div>
    </div>

    <div class="pt-3 border-t border-slate-800/80 flex items-center justify-between text-[11px] text-slate-500">
      <span>Smart Finance • ${escapeHtml(prof.user_name)}</span>
      <span>Monthly Report (${escapeHtml(r.month)})</span>
    </div>
  `;
}

document.getElementById("reportModeDailyBtn").addEventListener("click", () => {
  reportMode = "daily";
  updateReportModeUI();
  loadReport();
});

document.getElementById("reportModeMonthlyBtn").addEventListener("click", () => {
  reportMode = "monthly";
  updateReportModeUI();
  loadReport();
});

document.getElementById("reportDateInput").addEventListener("change", loadReport);
document.getElementById("reportMonthInput").addEventListener("change", loadReport);
document.getElementById("reportRefreshBtn").addEventListener("click", loadReport);

function getReportFileBase() {
  if (reportMode === "daily") {
    const d = document.getElementById("reportDateInput").value || getTodayStr();
    return `Daily_Report_${d}`;
  }
  const m = document.getElementById("reportMonthInput").value || getSelectedMonthStr();
  return `Monthly_Report_${m}`;
}

async function captureReportCanvas() {
  await loadExternalScript(
    "https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js",
    () => typeof window.html2canvas === "function"
  );
  const el = document.getElementById("reportExportCard");
  const wasPrivate = document.body.classList.contains("privacy-on");
  if (wasPrivate) document.body.classList.remove("privacy-on");
  try {
    return await window.html2canvas(el, {
      scale: 2,
      backgroundColor: "#090D16",
      useCORS: true,
      logging: false,
    });
  } finally {
    if (wasPrivate) document.body.classList.add("privacy-on");
  }
}

function canvasToBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Could not generate report image"));
    }, "image/png");
  });
}

function downloadBlob(blob, fileName) {
  const link = document.createElement("a");
  link.download = fileName;
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 3000);
}

document.getElementById("shareReportBtn").addEventListener("click", async () => {
  const btn = document.getElementById("shareReportBtn");
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Preparing...";

  try {
    const canvas = await captureReportCanvas();
    const blob = await canvasToBlob(canvas);
    const fileName = `${getReportFileBase()}.png`;
    const file = new File([blob], fileName, { type: "image/png" });
    const title = reportMode === "daily" ? "Daily Financial Report" : "Monthly Financial Report";
    const shareText = lastReportData?.share_text || `${title} — ${userProfile.user_name}`;

    // 1) Try native file + text share (mobile browsers)
    if (navigator.share && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ title, text: shareText, files: [file] });
        showToast("Report shared!");
        return;
      } catch (shareErr) {
        if (shareErr && shareErr.name === "AbortError") return;
        // Otherwise fall through gracefully to download + clipboard copy
      }
    }

    // 2) Try native text share if supported, without triggering false error when no share target exists
    if (navigator.share) {
      try {
        await navigator.share({ title, text: shareText });
        downloadBlob(blob, fileName);
        showToast("Summary shared & image saved!");
        return;
      } catch (shareErr) {
        if (shareErr && shareErr.name === "AbortError") return;
        // Fall through smoothly to download + clipboard
      }
    }

    // 3) Clean fallback: download PNG + copy image or text summary to clipboard
    let copiedMsg = "";
    try {
      if (navigator.clipboard && window.ClipboardItem) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        copiedMsg = "Image copied to clipboard & saved!";
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(shareText);
        copiedMsg = "Summary copied & image saved!";
      }
    } catch (_) {
      try {
        if (navigator.clipboard) {
          await navigator.clipboard.writeText(shareText);
          copiedMsg = "Summary copied & image saved!";
        }
      } catch (__) {
        copiedMsg = "Report image saved — ready to share!";
      }
    }

    downloadBlob(blob, fileName);
    showToast(copiedMsg || "Report image saved — ready to share!", "info");
  } catch (err) {
    showToast(err.message || "Could not prepare report image", "danger");
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
    refreshIcons();
  }
});

document.getElementById("exportReportImgBtn").addEventListener("click", async () => {
  const btn = document.getElementById("exportReportImgBtn");
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Rendering...";
  try {
    const canvas = await captureReportCanvas();
    const link = document.createElement("a");
    link.download = `${getReportFileBase()}.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
    showToast("Report image saved!");
  } catch (err) {
    showToast(err.message || "Failed to export image", "danger");
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
    refreshIcons();
  }
});

document.getElementById("exportReportPdfBtn").addEventListener("click", async () => {
  const btn = document.getElementById("exportReportPdfBtn");
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Building...";
  try {
    await loadExternalScript(
      "https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js",
      () => Boolean(window.jspdf && window.jspdf.jsPDF)
    );
    const canvas = await captureReportCanvas();
    const imgData = canvas.toDataURL("image/png");
    const pdfWidth = 210;
    const margin = 8;
    const contentWidth = pdfWidth - margin * 2;
    const contentHeight = (canvas.height * contentWidth) / canvas.width;
    const pageHeight = Math.max(297, contentHeight + margin * 2);

    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({
      orientation: "p",
      unit: "mm",
      format: [pdfWidth, pageHeight],
    });

    pdf.setFillColor(9, 13, 22);
    pdf.rect(0, 0, pdfWidth, pageHeight, "F");
    pdf.addImage(imgData, "PNG", margin, margin, contentWidth, contentHeight, undefined, "FAST");
    pdf.save(`${getReportFileBase()}.pdf`);
    showToast("Report PDF exported!");
  } catch (err) {
    showToast(err.message || "Failed to export PDF", "danger");
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
    refreshIcons();
  }
});

document.getElementById("exportReportCsvBtn").addEventListener("click", () => {
  const query =
    reportMode === "daily"
      ? `date=${encodeURIComponent(document.getElementById("reportDateInput").value || getTodayStr())}`
      : `month=${encodeURIComponent(document.getElementById("reportMonthInput").value || getSelectedMonthStr())}`;
  window.location.href = `/api/export/csv?${query}`;
  showToast("Downloading CSV...", "info");
});

// ==================== SAVINGS GOALS ====================
function renderGoals() {
  const totalSaved = allGoals.reduce((acc, g) => acc + g.current_amount, 0);
  const totalTarget = allGoals.reduce((acc, g) => acc + g.target_amount, 0);
  const pct = totalTarget > 0 ? Math.min(100, Math.round((totalSaved / totalTarget) * 100)) : 0;

  document.getElementById("goalsTotalSaved").textContent = formatMoney(totalSaved);
  document.getElementById("goalsTotalTarget").textContent = formatMoney(totalTarget);
  document.getElementById("goalsOverallPct").textContent = `${pct}%`;
  document.getElementById("goalsOverallBar").style.width = `${pct}%`;

  const grid = document.getElementById("goalsGrid");
  if (!allGoals.length) {
    grid.innerHTML = `
      <div class="col-span-full glass rounded-3xl p-10 text-center">
        <div aria-hidden="true" class="text-4xl mb-2">🎯</div>
        <h4 class="font-bold text-base">No savings goals yet</h4>
        <p class="text-xs text-slate-400 mt-1">Set a target (Emergency fund, Laptop, Travel...) and track every step.</p>
      </div>
    `;
    return;
  }

  grid.innerHTML = allGoals
    .map((g) => {
      let paceHtml = "";
      if (g.is_completed) {
        paceHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">🎉 Goal Reached!</span>`;
      } else if (g.deadline) {
        if (g.is_overdue) {
          paceHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/25">Deadline passed • ${formatMoney(g.remaining)} left</span>`;
        } else {
          paceHtml = `<span class="px-2.5 py-1 rounded-xl text-[11px] font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/25">Pace: ${formatMoney(g.daily_needed)}/day • ${g.days_left}d left</span>`;
        }
      } else {
        paceHtml = `<span class="text-[11px] text-slate-400">${formatMoney(g.remaining)} remaining</span>`;
      }

      const historyHtml = (g.contributions || []).length
        ? `<div class="mt-3 pt-3 border-t border-slate-800/80 space-y-1.5">
            <p class="text-[10px] uppercase tracking-wider text-slate-500 font-bold">Recent Activity</p>
            ${g.contributions
              .slice(0, 3)
              .map(
                (c) => `
              <div class="flex items-center justify-between text-xs">
                <span class="text-slate-400 truncate pr-2">${escapeHtml(c.note || (c.amount >= 0 ? "Deposit" : "Withdrawal"))} <span class="text-[10px] text-slate-500">(${c.date})</span></span>
                <span class="font-bold shrink-0 ${c.amount >= 0 ? "text-emerald-400" : "text-rose-400"}">${c.amount >= 0 ? "+" : ""}${formatMoney(c.amount)}</span>
              </div>
            `
              )
              .join("")}
          </div>`
        : "";

      return `
        <div class="glass rounded-3xl p-5 flex flex-col justify-between relative card-clip">
          <div>
            <div class="flex items-start justify-between gap-2">
              <div class="flex items-center gap-3 min-w-0">
                <div aria-hidden="true" class="w-12 h-12 rounded-2xl flex items-center justify-center text-2xl shrink-0" style="background:${g.color}22; border:1px solid ${g.color}44;">
                  ${escapeHtml(g.icon)}
                </div>
                <div class="min-w-0">
                  <h4 class="font-bold text-base truncate">${escapeHtml(g.name)}</h4>
                  <p class="text-xs text-slate-400">${g.deadline ? `Target: ${escapeHtml(g.deadline)}` : "Flexible timeline"}</p>
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" aria-label="Edit ${escapeHtml(g.name)}" onclick="openEditGoalModal(${g.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-cyan-400"><i data-lucide="pencil" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
                <button type="button" aria-label="Delete ${escapeHtml(g.name)}" onclick="deleteGoal(${g.id})" class="p-1.5 rounded-lg bg-slate-800/80 text-slate-400 hover:text-rose-400"><i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              </div>
            </div>

            <div class="mt-4">
              <div class="flex items-baseline justify-between mb-1.5">
                <span class="text-xl font-extrabold" style="color:${g.color};">${formatMoney(g.current_amount)}</span>
                <span class="text-xs text-slate-400">of ${formatMoney(g.target_amount)} <strong class="text-slate-200">(${g.percent}%)</strong></span>
              </div>
              <div class="w-full h-2.5 bg-slate-800/90 rounded-full overflow-hidden">
                <div class="h-full rounded-full transition-all duration-700" style="width:${g.percent}%; background:${g.color};"></div>
              </div>
            </div>

            <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
              ${paceHtml}
              <button type="button" onclick="openContributeModal(${g.id})" class="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 transition">
                + Add / Withdraw
              </button>
            </div>
          </div>
          ${historyHtml}
        </div>
      `;
    })
    .join("");
  refreshIcons();
}

document.getElementById("openAddGoalModalBtn").addEventListener("click", () => {
  editingGoalId = null;
  document.getElementById("goalModalTitle").textContent = "New Savings Goal";
  document.getElementById("goalSubmitBtn").textContent = "Create Goal";
  document.getElementById("goalForm").reset();
  document.getElementById("goalIconInput").value = "🎯";
  document.getElementById("goalColorInput").value = "#10B981";
  document.getElementById("goalCurrentWrapper").classList.remove("hidden");
  openModalElement("goalModal");
});

function openEditGoalModal(goalId) {
  const g = allGoals.find((x) => x.id === goalId);
  if (!g) return;
  editingGoalId = goalId;
  document.getElementById("goalModalTitle").textContent = "Edit Savings Goal";
  document.getElementById("goalSubmitBtn").textContent = "Update Goal";
  document.getElementById("goalNameInput").value = g.name;
  document.getElementById("goalTargetInput").value = g.target_amount;
  document.getElementById("goalDeadlineInput").value = g.deadline || "";
  document.getElementById("goalIconInput").value = g.icon || "🎯";
  document.getElementById("goalColorInput").value = g.color || "#10B981";
  document.getElementById("goalCurrentWrapper").classList.add("hidden");
  openModalElement("goalModal");
}

function closeGoalModal() {
  closeModalElement("goalModal");
}

document.getElementById("goalForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("goalSubmitBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    const payload = {
      name: document.getElementById("goalNameInput").value.trim(),
      target_amount: document.getElementById("goalTargetInput").value,
      current_amount: document.getElementById("goalCurrentInput").value || 0,
      deadline: document.getElementById("goalDeadlineInput").value || null,
      icon: document.getElementById("goalIconInput").value.trim() || "🎯",
      color: document.getElementById("goalColorInput").value || "#10B981",
    };

    if (editingGoalId) {
      await apiFetch(`/api/goals/${editingGoalId}`, { method: "PUT", body: JSON.stringify(payload) });
      showToast("Goal updated!");
    } else {
      await apiFetch("/api/goals", { method: "POST", body: JSON.stringify(payload) });
      showToast("Goal created!");
    }
    closeGoalModal();
    await loadGoals();
  } catch (err) {
    showToast(err.message || "Failed to save goal", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

async function deleteGoal(goalId) {
  if (!confirm("Delete this savings goal and its history?")) return;
  try {
    await apiFetch(`/api/goals/${goalId}`, { method: "DELETE" });
    await loadGoals();
    showToast("Goal deleted", "info");
  } catch (err) {
    showToast(err.message || "Failed to delete goal", "danger");
  }
}

function openContributeModal(goalId) {
  const g = allGoals.find((x) => x.id === goalId);
  if (!g) return;
  activeContributeGoalId = goalId;
  activeContributeGoalBalance = Number(g.current_amount || 0);
  document.getElementById("contributeGoalName").textContent = `${g.icon} ${g.name}`;
  document.getElementById("contributeGoalBalance").textContent = `Saved: ${formatMoney(activeContributeGoalBalance)} of ${formatMoney(g.target_amount)}`;
  document.getElementById("contributeForm").reset();
  document.getElementById("contributeWalletSelect").innerHTML = buildWalletOptionsHtml();
  document.getElementById("contributeWalletWrapper").classList.add("hidden");
  setContributeType("deposit");
  openModalElement("contributeModal");
}

function closeContributeModal() {
  closeModalElement("contributeModal");
}

document.getElementById("contributeRecordExpense").addEventListener("change", (e) => {
  document.getElementById("contributeWalletWrapper").classList.toggle("hidden", !e.target.checked);
});

function setContributeType(type) {
  contributeType = type;
  const depBtn = document.getElementById("contributeTypeDeposit");
  const wdBtn = document.getElementById("contributeTypeWithdraw");
  const subBtn = document.getElementById("contributeSubmitBtn");
  const amtInp = document.getElementById("contributeAmountInput");
  const linkTitle = document.getElementById("contributeLinkTitle");
  const linkDesc = document.getElementById("contributeLinkDesc");
  const walletLabel = document.getElementById("contributeWalletLabel");

  depBtn.setAttribute("aria-pressed", type === "deposit" ? "true" : "false");
  wdBtn.setAttribute("aria-pressed", type === "withdraw" ? "true" : "false");

  if (type === "deposit") {
    depBtn.className = "py-2 rounded-xl text-xs font-bold bg-emerald-500 text-slate-950 transition";
    wdBtn.className = "py-2 rounded-xl text-xs font-bold text-slate-400 transition";
    amtInp.removeAttribute("max");
    linkTitle.textContent = "Deduct from wallet balance";
    linkDesc.textContent = 'Also logs an expense entry under "Savings" category.';
    walletLabel.textContent = "Deduct From Wallet";
    subBtn.textContent = "Confirm Deposit";
    subBtn.className = "w-full py-3 rounded-2xl font-bold text-sm bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition";
  } else {
    wdBtn.className = "py-2 rounded-xl text-xs font-bold bg-rose-500 text-white transition";
    depBtn.className = "py-2 rounded-xl text-xs font-bold text-slate-400 transition";
    amtInp.max = String(activeContributeGoalBalance);
    linkTitle.textContent = "Return amount to wallet";
    linkDesc.textContent = 'Also adds this amount back to your selected wallet under "Savings Return".';
    walletLabel.textContent = "Add To Wallet";
    subBtn.textContent = "Confirm Withdrawal";
    subBtn.className = "w-full py-3 rounded-2xl font-bold text-sm bg-rose-500 hover:bg-rose-400 text-white transition";
  }
}

function quickAddContribute(val) {
  const input = document.getElementById("contributeAmountInput");
  const cur = parseFloat(input.value || 0);
  let next = cur + val;
  if (contributeType === "withdraw" && next > activeContributeGoalBalance) {
    next = activeContributeGoalBalance;
  }
  input.value = next > 0 ? String(Math.round(next * 100) / 100) : "";
}

document.getElementById("contributeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const rawAmt = Math.abs(parseFloat(document.getElementById("contributeAmountInput").value));
  if (!rawAmt || rawAmt <= 0) {
    showToast("Enter a valid positive amount", "danger");
    return;
  }
  if (contributeType === "withdraw" && rawAmt > activeContributeGoalBalance + 0.009) {
    showToast(`Cannot withdraw more than saved (${formatMoney(activeContributeGoalBalance)})`, "danger");
    return;
  }

  const btn = document.getElementById("contributeSubmitBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    const signedAmt = contributeType === "deposit" ? rawAmt : -rawAmt;
    const linkToWallet = document.getElementById("contributeRecordExpense").checked;
    const walletId = linkToWallet ? document.getElementById("contributeWalletSelect").value || null : null;

    const goalBefore = allGoals.find((g) => g.id === activeContributeGoalId);
    const res = await apiMutateWithOverdraft(`/api/goals/${activeContributeGoalId}/contribute`, "POST", {
      amount: signedAmt,
      note: document.getElementById("contributeNoteInput").value.trim(),
      link_to_wallet: linkToWallet,
      record_as_expense: linkToWallet,
      wallet_id: walletId,
    });
    if (res && res._cancelled) return;

    closeContributeModal();
    await loadGoals();
    if (linkToWallet) await loadDashboard();

    const goalAfter = allGoals.find((g) => g.id === activeContributeGoalId);
    if (goalBefore && !goalBefore.is_completed && goalAfter && goalAfter.is_completed) {
      showToast(`🎉 Congrats! You reached "${goalAfter.name}"!`);
    } else {
      showToast(contributeType === "deposit" ? "Deposit added!" : "Withdrawal recorded!");
    }
  } catch (err) {
    showToast(err.message || "Failed to update goal", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

// ==================== DAILY LIMIT MODAL ====================
document.getElementById("openDailyLimitModalBtn").addEventListener("click", () => {
  const dl = dashboardData?.daily_limit;
  selectedLimitMode = dl?.mode || "manual";
  document.getElementById("inputDailyLimit").value = dl?.manual_limit ?? dl?.base_limit ?? 250;
  document.getElementById("inputDailyRollover").checked = Boolean(dl?.rollover_enabled);
  document.getElementById("inputMonthlyBudget").value = dl?.monthly_budget ?? 6000;
  setLimitModeUI(selectedLimitMode);
  openModalElement("dailyLimitModal");
});

function closeDailyLimitModal() {
  closeModalElement("dailyLimitModal");
}

function setLimitModeUI(mode) {
  selectedLimitMode = mode;
  const manBtn = document.getElementById("limitModeManual");
  const autoBtn = document.getElementById("limitModeAuto");
  const manFields = document.getElementById("manualLimitFields");
  const autoFields = document.getElementById("autoLimitFields");

  manBtn.setAttribute("aria-pressed", mode === "manual" ? "true" : "false");
  autoBtn.setAttribute("aria-pressed", mode === "auto" ? "true" : "false");

  if (mode === "manual") {
    manBtn.className = "py-2.5 rounded-xl text-xs font-bold bg-amber-500 text-slate-950 transition";
    autoBtn.className = "py-2.5 rounded-xl text-xs font-bold text-slate-400 transition";
    manFields.classList.remove("hidden");
    autoFields.classList.add("hidden");
  } else {
    autoBtn.className = "py-2.5 rounded-xl text-xs font-bold bg-cyan-500 text-slate-950 transition";
    manBtn.className = "py-2.5 rounded-xl text-xs font-bold text-slate-400 transition";
    autoFields.classList.remove("hidden");
    manFields.classList.add("hidden");
  }
}

document.getElementById("dailyLimitForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("dailyLimitSaveBtn");
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    await apiFetch("/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        daily_limit_mode: selectedLimitMode,
        daily_limit_amount: document.getElementById("inputDailyLimit").value || 250,
        daily_rollover: document.getElementById("inputDailyRollover").checked,
        monthly_budget: document.getElementById("inputMonthlyBudget").value || 6000,
      }),
    });
    closeDailyLimitModal();
    await loadDashboard();
    showToast("Daily limit updated!");
  } catch (err) {
    showToast(err.message || "Failed to update limit", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save Limit Settings";
  }
});

// ==================== DEBTS (CREDIT & DEBIT + PARTIAL PAYMENTS) ====================
function renderDebts() {
  const unpaidCredit = allDebts
    .filter((d) => !d.is_paid && d.direction === "credit")
    .reduce((s, d) => s + Number(d.remaining_amount ?? d.amount), 0);
  const unpaidDebit = allDebts
    .filter((d) => !d.is_paid && d.direction === "debit")
    .reduce((s, d) => s + Number(d.remaining_amount ?? d.amount), 0);

  document.getElementById("debtsCreditTotal").textContent = formatMoney(unpaidCredit);
  document.getElementById("debtsDebitTotal").textContent = formatMoney(unpaidDebit);
  document.getElementById("debtsNetTotal").textContent = formatMoney(unpaidCredit - unpaidDebit);

  const filtered = allDebts.filter((d) => debtFilter === "all" || d.direction === debtFilter);
  const listEl = document.getElementById("debtsList");

  if (!filtered.length) {
    listEl.innerHTML = `<p class="text-center text-sm text-slate-400 py-8">No credit or debit records here.</p>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((d) => {
      const isCredit = d.direction === "credit";
      const badgeClass = isCredit
        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
        : "bg-rose-500/15 text-rose-300 border-rose-500/30";
      const pct = Number(d.percent_paid || 0);
      const hasPayments = (d.payments || []).length > 0;

      const paymentsHtml = hasPayments
        ? `<div class="mt-3 pt-2.5 border-t border-slate-800/80 space-y-1.5">
            <p class="text-[10px] uppercase tracking-wider text-slate-500 font-bold">Installments / Payments</p>
            ${d.payments
              .map(
                (p) => `
              <div class="flex items-center justify-between gap-2 text-xs">
                <span class="text-slate-400 truncate">
                  ${escapeHtml(p.date)}${p.wallet_name ? ` • ${escapeHtml(p.wallet_icon || "")} ${escapeHtml(p.wallet_name)}` : ""}${p.note ? ` — ${escapeHtml(p.note)}` : ""}
                  ${p.linked_tx_id ? `<span class="text-[10px] text-cyan-400 ml-1">🔗 synced</span>` : ""}
                </span>
                <div class="flex items-center gap-1.5 shrink-0">
                  <span class="font-bold ${isCredit ? "text-emerald-400" : "text-rose-400"}">${formatMoney(p.amount)}</span>
                  <button type="button" aria-label="Undo payment" onclick="deleteDebtPayment(${p.id}, ${Boolean(p.linked_tx_id)})" class="text-slate-500 hover:text-rose-400 px-1" title="Undo payment">×</button>
                </div>
              </div>
            `
              )
              .join("")}
          </div>`
        : "";

      return `
        <div class="p-4 rounded-2xl bg-slate-900/75 border border-slate-800 ${d.is_paid ? "opacity-60" : ""}">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="flex items-start gap-3 min-w-0">
              <button type="button" aria-label="Mark ${escapeHtml(d.title)} as ${d.is_paid ? "unpaid" : "settled"}" aria-pressed="${d.is_paid}" onclick="toggleDebtPaid(${d.id})" class="mt-0.5 w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 transition ${
                d.is_paid ? "bg-emerald-500 border-emerald-400 text-slate-950" : "border-slate-600 hover:border-emerald-400"
              }" title="Toggle Settled">
                ${d.is_paid ? '<i data-lucide="check" class="w-4 h-4" aria-hidden="true"></i>' : ""}
              </button>
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <p class="font-bold text-sm truncate ${d.is_paid ? "line-through text-slate-400" : ""}">${escapeHtml(d.title)}</p>
                  <span class="px-2 py-0.5 rounded-md text-[10px] font-bold border ${badgeClass}">${isCredit ? "Credit" : "Debit"}</span>
                </div>
                <p class="text-[11px] text-slate-400 mt-0.5">
                  Total: <strong class="text-slate-200">${formatMoney(d.amount)}</strong>
                  ${d.paid_amount > 0 && !d.is_paid ? ` • Paid: <strong class="text-cyan-300">${formatMoney(d.paid_amount)}</strong>` : ""}
                  ${d.due_date ? ` • Due: ${escapeHtml(d.due_date)}` : ""}
                  ${d.note ? ` • ${escapeHtml(d.note)}` : ""}
                </p>
              </div>
            </div>

            <div class="flex items-center justify-between sm:justify-end gap-2 shrink-0">
              <div class="text-left sm:text-right">
                <p class="text-[10px] text-slate-400 uppercase">${d.is_paid ? "Settled" : "Remaining"}</p>
                <p class="font-extrabold text-sm ${isCredit ? "text-emerald-400" : "text-rose-400"}">${formatMoney(d.is_paid ? d.amount : d.remaining_amount)}</p>
              </div>
              <div class="flex items-center gap-1.5">
                ${
                  !d.is_paid
                    ? `<button type="button" onclick="openDebtPayModal(${d.id})" class="px-3 py-1.5 rounded-xl text-xs font-bold ${
                        isCredit
                          ? "bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30"
                          : "bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/30"
                      } transition">${isCredit ? "Collect" : "Pay"}</button>`
                    : ""
                }
                <button type="button" aria-label="Edit ${escapeHtml(d.title)}" onclick="editDebt(${d.id})" class="p-1.5 rounded-lg bg-slate-800 text-slate-400 hover:text-cyan-400"><i data-lucide="pencil" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
                <button type="button" aria-label="Delete ${escapeHtml(d.title)}" onclick="deleteDebt(${d.id})" class="p-1.5 rounded-lg bg-slate-800 text-slate-400 hover:text-rose-400"><i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i></button>
              </div>
            </div>
          </div>

          ${
            pct > 0 && !d.is_paid
              ? `<div class="mt-3">
                  <div class="flex justify-between text-[10px] text-slate-400 mb-1">
                    <span>Repayment Progress</span>
                    <span class="font-bold text-slate-200">${pct}%</span>
                  </div>
                  <div class="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                    <div class="h-full rounded-full ${isCredit ? "bg-emerald-400" : "bg-rose-400"}" style="width:${Math.min(100, pct)}%;"></div>
                  </div>
                </div>`
              : ""
          }
          ${paymentsHtml}
        </div>
      `;
    })
    .join("");
  refreshIcons();
}

function setDebtFilter(f) {
  debtFilter = f;
  ["all", "credit", "debit"].forEach((k) => {
    const id = `debtsFilter${k.charAt(0).toUpperCase() + k.slice(1)}`;
    const btn = document.getElementById(id);
    const active = k === f;
    btn.setAttribute("aria-pressed", active ? "true" : "false");
    btn.className = active
      ? "px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 text-white transition"
      : "px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-white transition";
  });
  renderDebts();
}

document.getElementById("debtsFilterAll").addEventListener("click", () => setDebtFilter("all"));
document.getElementById("debtsFilterCredit").addEventListener("click", () => setDebtFilter("credit"));
document.getElementById("debtsFilterDebit").addEventListener("click", () => setDebtFilter("debit"));

function openDebtPayModal(debtId) {
  const d = allDebts.find((x) => x.id === debtId);
  if (!d) return;
  activeDebtPayId = debtId;
  activeDebtPayRemaining = Number(d.remaining_amount ?? d.amount);
  const isCredit = d.direction === "credit";

  document.getElementById("debtPayForm").reset();
  document.getElementById("debtPayTitle").textContent = d.title;
  document.getElementById("debtPaySummary").textContent = `Remaining: ${formatMoney(activeDebtPayRemaining)} (${isCredit ? "Collecting" : "Paying"})`;
  document.getElementById("debtPayAmountInput").value = activeDebtPayRemaining;
  document.getElementById("debtPayAmountInput").max = activeDebtPayRemaining;
  document.getElementById("debtPayLinkBalance").checked = true;
  document.getElementById("debtPayWalletWrapper").classList.remove("hidden");
  document.getElementById("debtPayLinkDesc").textContent = isCredit
    ? "Adds this amount as Income (Debt Collection) into your selected wallet."
    : "Deducts this amount as Expense (Debt Payment) from your selected wallet.";
  document.getElementById("debtPayWalletSelect").innerHTML = buildWalletOptionsHtml();
  document.getElementById("debtPayDateInput").value = getTodayStr();

  const btn = document.getElementById("debtPaySubmitBtn");
  btn.textContent = isCredit ? "Confirm Collection" : "Confirm Payment";
  btn.className = isCredit
    ? "w-full py-3 rounded-2xl font-bold text-sm bg-emerald-500 hover:bg-emerald-400 text-slate-950 transition"
    : "w-full py-3 rounded-2xl font-bold text-sm bg-rose-500 hover:bg-rose-400 text-white transition";

  openModalElement("debtPayModal");
}

function closeDebtPayModal() {
  closeModalElement("debtPayModal");
}

function setDebtPayFraction(frac) {
  const val = Math.max(0.01, Math.round(activeDebtPayRemaining * frac * 100) / 100);
  document.getElementById("debtPayAmountInput").value = val;
}

document.getElementById("debtPayLinkBalance").addEventListener("change", (e) => {
  document.getElementById("debtPayWalletWrapper").classList.toggle("hidden", !e.target.checked);
});

document.getElementById("debtPayForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("debtPaySubmitBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Recording...";
  try {
    const link = document.getElementById("debtPayLinkBalance").checked;
    const res = await apiMutateWithOverdraft(`/api/debts/${activeDebtPayId}/payments`, "POST", {
      amount: document.getElementById("debtPayAmountInput").value,
      wallet_id: link ? document.getElementById("debtPayWalletSelect").value || null : null,
      date: document.getElementById("debtPayDateInput").value || getTodayStr(),
      note: document.getElementById("debtPayNoteInput").value.trim(),
      link_to_balance: link,
    });
    if (res && res._cancelled) return;
    closeDebtPayModal();
    await loadDebts();
    if (link) await loadDashboard();
    showToast(res.is_paid ? "🎉 Debt fully settled!" : "Partial payment recorded!");
  } catch (err) {
    showToast(err.message || "Failed to record payment", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

async function deleteDebtPayment(paymentId, hasLinkedTx) {
  let deleteTx = false;
  if (hasLinkedTx) {
    if (!confirm("Undo this payment record?")) return;
    deleteTx = confirm("Also delete the linked transaction from your wallet balance?");
  } else if (!confirm("Undo this payment record?")) {
    return;
  }
  try {
    await apiFetch(`/api/debts/payments/${paymentId}?delete_tx=${deleteTx ? "1" : "0"}`, { method: "DELETE" });
    await loadDebts();
    if (deleteTx) await loadDashboard();
    showToast("Payment undone", "info");
  } catch (err) {
    showToast(err.message || "Failed to undo payment", "danger");
  }
}

async function toggleDebtPaid(debtId) {
  try {
    await apiFetch(`/api/debts/${debtId}/toggle`, { method: "PATCH" });
    await loadDebts();
  } catch (err) {
    showToast(err.message || "Failed to update status", "danger");
  }
}

async function deleteDebt(debtId) {
  if (!confirm("Delete this debt record and its payment history?")) return;
  try {
    await apiFetch(`/api/debts/${debtId}`, { method: "DELETE" });
    await loadDebts();
    showToast("Deleted", "info");
  } catch (err) {
    showToast(err.message || "Failed to delete", "danger");
  }
}

// ==================== CATEGORIES TAB ====================
function renderCategoriesTab() {
  const expEl = document.getElementById("categoriesExpenseList");
  const incEl = document.getElementById("categoriesIncomeList");

  const renderExpRow = (c) => `
    <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-900/70 border border-slate-800">
      <div class="flex items-center gap-2.5 min-w-0">
        <span aria-hidden="true" class="w-9 h-9 rounded-xl flex items-center justify-center text-base shrink-0" style="background:${c.color}22; border:1px solid ${c.color}44;">${escapeHtml(c.icon)}</span>
        <div class="min-w-0">
          <p class="text-sm font-semibold truncate">${escapeHtml(c.name)}</p>
          <p class="text-[11px] text-slate-400">${c.monthly_budget > 0 ? `Cap: ${formatMoney(c.monthly_budget)}/mo` : "No monthly cap"}</p>
        </div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button type="button" onclick="openBudgetModal(${c.id})" class="px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-800 hover:bg-emerald-500/20 hover:text-emerald-300 text-slate-300 transition">
          ${c.monthly_budget > 0 ? "Edit Cap" : "+ Cap"}
        </button>
        <button type="button" aria-label="Delete ${escapeHtml(c.name)}" onclick="deleteCategory(${c.id})" class="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-slate-800 transition">
          <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
        </button>
      </div>
    </div>
  `;

  const renderIncRow = (c) => `
    <div class="flex items-center justify-between p-2.5 rounded-xl bg-slate-900/70 border border-slate-800">
      <div class="flex items-center gap-2.5">
        <span aria-hidden="true" class="w-9 h-9 rounded-xl flex items-center justify-center text-base" style="background:${c.color}22; border:1px solid ${c.color}44;">${escapeHtml(c.icon)}</span>
        <span class="text-sm font-semibold">${escapeHtml(c.name)}</span>
      </div>
      <button type="button" aria-label="Delete ${escapeHtml(c.name)}" onclick="deleteCategory(${c.id})" class="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-slate-800 transition">
        <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
      </button>
    </div>
  `;

  const expCats = allCategories.filter((c) => c.type === "expense");
  const incCats = allCategories.filter((c) => c.type === "income");

  expEl.innerHTML = expCats.length
    ? expCats.map(renderExpRow).join("")
    : `<p class="text-xs text-slate-500 py-4 text-center">No expense categories yet.</p>`;
  incEl.innerHTML = incCats.length
    ? incCats.map(renderIncRow).join("")
    : `<p class="text-xs text-slate-500 py-4 text-center">No income categories yet.</p>`;
  refreshIcons();
}

document.getElementById("catTypeInput").addEventListener("change", (e) => {
  const bInp = document.getElementById("catBudgetInput");
  const isInc = e.target.value === "income";
  bInp.disabled = isInc;
  bInp.classList.toggle("opacity-40", isInc);
  if (isInc) bInp.value = "";
});

document.getElementById("categoryForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("catSubmitBtn");
  btn.disabled = true;
  try {
    const type = document.getElementById("catTypeInput").value;
    await apiFetch("/api/categories", {
      method: "POST",
      body: JSON.stringify({
        name: document.getElementById("catNameInput").value.trim(),
        type,
        monthly_budget: type === "expense" ? document.getElementById("catBudgetInput").value || 0 : 0,
        icon: document.getElementById("catIconInput").value.trim() || "📌",
        color: document.getElementById("catColorInput").value,
      }),
    });
    e.target.reset();
    document.getElementById("catIconInput").value = "✨";
    document.getElementById("catColorInput").value = "#10B981";
    document.getElementById("catBudgetInput").disabled = false;
    document.getElementById("catBudgetInput").classList.remove("opacity-40");
    await loadCategories();
    await loadDashboard();
    showToast("Category added!");
  } catch (err) {
    showToast(err.message || "Could not add category", "danger");
  } finally {
    btn.disabled = false;
  }
});

async function deleteCategory(catId) {
  if (!confirm("Delete this category? Existing transactions will stay uncategorized.")) return;
  try {
    await apiFetch(`/api/categories/${catId}`, { method: "DELETE" });
    await loadCategories();
    await loadDashboard();
    showToast("Category removed", "info");
  } catch (err) {
    showToast(err.message || "Failed to remove category", "danger");
  }
}

// ==================== ADD / EDIT ENTRY MODAL (WITH WALLET PICKER) ====================
function openAddModal(mode = "expense") {
  editingId = null;
  document.getElementById("addForm").reset();
  document.getElementById("inputDate").value = selectedDate || getTodayStr();
  document.getElementById("addModalTitle").textContent = "Add New Entry";
  document.getElementById("submitBtn").textContent = "Save Entry";
  selectedWalletId = getDefaultWalletId();
  setFormMode(mode);
  setDebtDirection("debit");
  openModalElement("addModal");
}

function closeAddModal() {
  closeModalElement("addModal");
}

document.getElementById("fabAddBtn").addEventListener("click", () => {
  openAddModal(activeTab === "debts" ? "debt" : "expense");
});
document.getElementById("desktopAddBtn").addEventListener("click", () => {
  openAddModal(activeTab === "debts" ? "debt" : "expense");
});

function setFormMode(mode) {
  if (editingId) {
    if (currentMode === "debt" && mode !== "debt") return;
    if (currentMode !== "debt" && mode === "debt") return;
  }
  currentMode = mode;

  const styles = {
    expense: "py-2 rounded-xl text-xs font-bold bg-rose-500 text-white transition",
    income: "py-2 rounded-xl text-xs font-bold bg-emerald-500 text-slate-950 transition",
    debt: "py-2 rounded-xl text-xs font-bold bg-indigo-500 text-white transition",
    inactive: "py-2 rounded-xl text-xs font-bold text-slate-400 hover:text-white transition",
  };
  const expBtn = document.getElementById("modeExpenseBtn");
  const incBtn = document.getElementById("modeIncomeBtn");
  const debtBtn = document.getElementById("modeDebtBtn");

  expBtn.className = mode === "expense" ? styles.expense : styles.inactive;
  incBtn.className = mode === "income" ? styles.income : styles.inactive;
  debtBtn.className = mode === "debt" ? styles.debt : styles.inactive;
  expBtn.setAttribute("aria-pressed", mode === "expense" ? "true" : "false");
  incBtn.setAttribute("aria-pressed", mode === "income" ? "true" : "false");
  debtBtn.setAttribute("aria-pressed", mode === "debt" ? "true" : "false");

  document.getElementById("categorySection").classList.toggle("hidden", mode === "debt");
  document.getElementById("walletSection").classList.toggle("hidden", mode === "debt");
  document.getElementById("debtDirectionSection").classList.toggle("hidden", mode !== "debt");
  document.getElementById("walletPickerLabel").textContent =
    mode === "income" ? "Receive Into Wallet (Cash / Bank)" : "Pay From Wallet";
  document.getElementById("dateLabel").textContent = mode === "debt" ? "Due Date (Optional)" : "Date";
  document.getElementById("inputTitle").placeholder =
    mode === "debt" ? "Person name / reason" : mode === "income" ? "e.g. Monthly Salary, Freelance" : "What did you spend on?";

  if (mode !== "debt") {
    const filtered = allCategories.filter((c) => c.type === mode);
    if (!filtered.some((c) => c.id === selectedCategoryId)) {
      selectedCategoryId = filtered.length ? filtered[0].id : null;
    }
    if (!allWallets.some((w) => Number(w.id) === Number(selectedWalletId))) {
      selectedWalletId = getDefaultWalletId();
    }
    renderWalletGrid();
    renderCategoryGrid();
  }
}

function renderWalletGrid() {
  const grid = document.getElementById("walletGrid");
  if (!grid) return;
  if (!allWallets.length) {
    grid.innerHTML = `<span class="text-xs text-slate-500">Default wallet</span>`;
    return;
  }
  grid.innerHTML = allWallets
    .map((w) => {
      const active = Number(w.id) === Number(selectedWalletId);
      return `
        <button type="button" aria-pressed="${active}" onclick="selectWalletForEntry(${w.id})" class="shrink-0 flex items-center gap-2 px-3 py-2 rounded-xl border text-left transition ${
          active
            ? "bg-cyan-500/15 border-cyan-400 text-white"
            : "bg-slate-900/70 border-slate-800 text-slate-400 hover:border-slate-600"
        }">
          <span aria-hidden="true" class="text-base">${escapeHtml(w.icon)}</span>
          <div>
            <p class="text-xs font-bold leading-tight">${escapeHtml(w.name)}</p>
            <p class="text-[10px] ${active ? "text-cyan-300" : "text-slate-500"}">${formatMoney(w.balance)}</p>
          </div>
        </button>
      `;
    })
    .join("");
}

function selectWalletForEntry(id) {
  selectedWalletId = id;
  renderWalletGrid();
}

function setDebtDirection(dir) {
  debtDirection = dir;
  const cBtn = document.getElementById("dirCreditBtn");
  const dBtn = document.getElementById("dirDebitBtn");
  cBtn.setAttribute("aria-pressed", dir === "credit" ? "true" : "false");
  dBtn.setAttribute("aria-pressed", dir === "debit" ? "true" : "false");
  cBtn.className =
    dir === "credit"
      ? "py-2.5 rounded-xl text-xs font-bold border bg-emerald-500/20 text-emerald-300 border-emerald-500/50 transition"
      : "py-2.5 rounded-xl text-xs font-bold border bg-slate-900/60 text-slate-400 border-slate-800 transition";
  dBtn.className =
    dir === "debit"
      ? "py-2.5 rounded-xl text-xs font-bold border bg-rose-500/20 text-rose-300 border-rose-500/50 transition"
      : "py-2.5 rounded-xl text-xs font-bold border bg-slate-900/60 text-slate-400 border-slate-800 transition";
}

function renderCategoryGrid() {
  const grid = document.getElementById("categoryGrid");
  const filtered = allCategories.filter((c) => c.type === currentMode);
  grid.innerHTML = filtered
    .map((c) => {
      const active = c.id === selectedCategoryId;
      return `
        <button type="button" aria-pressed="${active}" onclick="selectCategory(${c.id})" class="flex flex-col items-center p-2.5 rounded-xl border text-center transition ${
          active
            ? "bg-emerald-500/15 border-emerald-400 text-white"
            : "bg-slate-900/70 border-slate-800 text-slate-400 hover:border-slate-600"
        }">
          <span aria-hidden="true" class="text-lg">${escapeHtml(c.icon)}</span>
          <span class="text-[11px] font-semibold mt-1 truncate w-full">${escapeHtml(c.name)}</span>
        </button>
      `;
    })
    .join("");
}

function selectCategory(id) {
  selectedCategoryId = id;
  renderCategoryGrid();
}

function editTransaction(txId) {
  const tx =
    (dashboardData?.transactions || []).find((t) => t.id === txId) ||
    (lastReportData?.transactions || []).find((t) => t.id === txId);
  if (!tx) return;

  editingId = null;
  selectedCategoryId = tx.category_id;
  selectedWalletId = tx.wallet_id || getDefaultWalletId();
  setFormMode(tx.type);
  editingId = txId;

  document.getElementById("addModalTitle").textContent = "Edit Transaction";
  document.getElementById("submitBtn").textContent = "Update Transaction";
  document.getElementById("inputAmount").value = tx.amount;
  document.getElementById("inputTitle").value = tx.title;
  document.getElementById("inputDate").value = tx.date;
  openModalElement("addModal");
}

function editDebt(debtId) {
  const d = allDebts.find((x) => x.id === debtId);
  if (!d) return;

  editingId = null;
  setFormMode("debt");
  editingId = debtId;

  document.getElementById("addModalTitle").textContent = "Edit Credit / Debit";
  document.getElementById("submitBtn").textContent = "Update Record";
  setDebtDirection(d.direction);
  document.getElementById("inputAmount").value = d.amount;
  document.getElementById("inputTitle").value = d.title;
  document.getElementById("inputDebtNote").value = d.note || "";
  document.getElementById("inputDate").value = d.due_date || "";
  openModalElement("addModal");
}

async function deleteTransaction(txId) {
  if (!confirm("Delete this transaction?")) return;
  try {
    await apiFetch(`/api/transactions/${txId}`, { method: "DELETE" });
    await loadDashboard();
    if (activeTab === "reports") await loadReport();
    if (activeTab === "recurring") await loadRecurring();
    showToast("Deleted", "info");
  } catch (err) {
    showToast(err.message || "Failed to delete", "danger");
  }
}

document.getElementById("addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("submitBtn");
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";

  try {
    const amount = document.getElementById("inputAmount").value;
    let title = document.getElementById("inputTitle").value.trim();
    if (!title) {
      if (currentMode === "debt") {
        showToast("Please enter a person name or description", "danger");
        return;
      }
      const cat = allCategories.find((c) => c.id === selectedCategoryId);
      title = cat ? cat.name : currentMode === "income" ? "Income" : "Expense";
    }
    const dateVal = document.getElementById("inputDate").value || getTodayStr();
    const wasEditing = Boolean(editingId);

    if (currentMode === "debt") {
      const url = editingId ? `/api/debts/${editingId}` : "/api/debts";
      const method = editingId ? "PUT" : "POST";
      await apiFetch(url, {
        method,
        body: JSON.stringify({
          title,
          amount,
          direction: debtDirection,
          note: document.getElementById("inputDebtNote").value.trim(),
          due_date: document.getElementById("inputDate").value || null,
        }),
      });
      await loadDebts();
    } else {
      const url = editingId ? `/api/transactions/${editingId}` : "/api/transactions";
      const method = editingId ? "PUT" : "POST";
      const res = await apiMutateWithOverdraft(url, method, {
        title,
        amount,
        type: currentMode,
        category_id: selectedCategoryId,
        wallet_id: selectedWalletId,
        date: dateVal,
      });
      if (res && res._cancelled) return;
    }

    e.target.reset();
    closeAddModal();
    await loadDashboard();
    if (activeTab === "reports") await loadReport();
    showToast(wasEditing ? "Updated successfully" : "Saved successfully");
  } catch (err) {
    showToast(err.message || "Failed to save, try again", "danger");
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
});

// Close any modal / mobile sheet on backdrop click
[
  "addModal",
  "dailyLimitModal",
  "walletModal",
  "transferModal",
  "quickUseModal",
  "templateModal",
  "recurringModal",
  "payBillModal",
  "budgetModal",
  "debtPayModal",
  "goalModal",
  "contributeModal",
  "deepDiveModal",
  "mobileMoreSheet",
  "overdraftModal",
].forEach((id) => {
  const el = document.getElementById(id);
  if (el) {
    el.addEventListener("click", (e) => {
      if (e.target.id === id) {
        if (id === "overdraftModal") {
          resolveOverdraftModal(false);
        } else if (id === "mobileMoreSheet") {
          closeMobileMore();
        } else {
          closeModalElement(id);
        }
      }
    });
  }
});

// Start App
initApp();