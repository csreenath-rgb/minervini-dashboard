/**
 * Dashboard application: wires the analysis engine and data layer to the DOM.
 * initApp() is dependency-injected (document, storage, fetch, notify) so the
 * full flow is testable headlessly; in a real browser it auto-initializes.
 */
import { analyzeTicker } from './engine.js';
import { fetchTickerBundle, fetchProviderFundamentals, fetchMfSearch, fetchMfHistory, fetchSymbolSearch, setCustomProxy } from './data.js';
import { mfReturns, mfSummary } from './mf.js';
import { BROWSER_OK } from './providers.js';
import { buildGistFiles, publishGist, readGistFiles, discoverGistId, mergeGistToCollection, GIST_FILE } from './sync.js';
import {
  addToWatchlist, removeFromWatchlist, deriveAlerts, alertKey,
  filterNewAlerts, verdictBadge,
  getListSchedule, setListSchedule, nextDashboardCheckMs,
  migrateCollection, getActiveItems, setActiveItems, getActiveList, listNames,
  createWatchlist, setActiveWatchlist, renameWatchlist, deleteWatchlist,
  addSubscriber, removeSubscriber, updateSubscriber, isValidEmail,
  exportPublicWatchlist, exportMailingLists,
  MARKETS, normalizeMarket, normalizeTicker,
} from './app-core.js';

const WATCHLIST_KEY = 'minervini_watchlist';        // legacy single-list key (read once for migration)
const COLLECTION_KEY = 'minervini_watchlists';      // v3 named-collection key
const FUND_KEY = 'minervini_fundamentals';          // { provider, key } for fundamentals
const MARKET_KEY = 'minervini_market';              // 'US' | 'IN'
const GH_TOKEN_KEY = 'minervini_gh_token';          // classic token, gist scope only (browser-held)
const PROXY_KEY = 'minervini_proxy';                 // optional user CORS proxy template
const SYNC_KEY = 'minervini_sync';                  // { gistId, lastPushedAt, lastError }
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

/**
 * @param {{document: Document, storage: Storage, fetchImpl?: typeof fetch,
 *          notify?: (title: string, body: string) => void, autoRefreshMs?: number}} deps
 */
export function initApp({ document: doc, storage, fetchImpl, notify, autoRefreshMs = 0, autoSchedule = false, syncDebounceMs = 1500 }) {
  const $ = (id) => doc.getElementById(id);
  const state = {
    lastReport: null,
    seenAlertKeys: new Set(),
    chart: null,
    lastStatuses: {},
    mfChart: null,
    suggestTimer: null,
  };
  const winObj = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  const setTimer = (winObj && winObj.setTimeout) ? winObj.setTimeout.bind(winObj) : setTimeout;
  const clearTimer = (winObj && winObj.clearTimeout) ? winObj.clearTimeout.bind(winObj) : clearTimeout;
  const timers = new Map(); // per-list dashboard check timers
  let toastTimer = null;
  function showToast(message, ok = true) {
    const el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.className = `toast show ${ok ? 'ok' : 'err'}`;
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    const setT = (win && win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
    const clrT = (win && win.clearTimeout) ? win.clearTimeout.bind(win) : clearTimeout;
    if (toastTimer) clrT(toastTimer);
    toastTimer = setT(() => { el.className = 'toast'; }, 3000);
  }

  // ---------- watchlist collection persistence ----------
  function getCollection() {
    const market = getMarket();
    const key = `${COLLECTION_KEY}_${market}`;
    let parsedNew = null;
    try { parsedNew = JSON.parse(storage.getItem(key)); } catch { parsedNew = null; }
    if (!parsedNew && market === 'US') { // migrate pre-market data into US once
      try { parsedNew = JSON.parse(storage.getItem(COLLECTION_KEY)); } catch { parsedNew = null; }
    }
    let parsedLegacy = null;
    if (!parsedNew && market === 'US') { try { parsedLegacy = JSON.parse(storage.getItem(WATCHLIST_KEY)); } catch { parsedLegacy = null; } }
    return migrateCollection(parsedNew, parsedLegacy);
  }
  function saveCollection(col) {
    storage.setItem(`${COLLECTION_KEY}_${getMarket()}`, JSON.stringify(col));
    renderAll(col);
    if (autoSchedule) scheduleAllLists();
    schedulePublish(); // auto-sync to the secret gist (no-op if no token configured)
  }

  // ---------- auto-sync to a secret GitHub gist ----------
  // The dashboard publishes your watchlists + mailing lists to one secret gist so
  // the server-side email job can read what you last saved (committed files = backup).
  // The token (classic, "gist" scope only) lives only in this browser's localStorage.
  function getGhToken() { return (storage.getItem(GH_TOKEN_KEY) || '').trim(); }
  // ---------- data proxy (advanced) ----------
  function getDataProxy() { return (storage.getItem(PROXY_KEY) || '').trim(); }
  function applyDataProxy() { setCustomProxy(getDataProxy() || null); }
  function saveDataProxy(t) {
    const v = (t || '').trim();
    if (v) storage.setItem(PROXY_KEY, v); else storage.removeItem(PROXY_KEY);
    applyDataProxy();
    renderProxyStatus();
  }
  function renderProxyStatus() {
    const el = $('proxy-status'); if (!el) return;
    const v = getDataProxy();
    el.textContent = v ? `Using your proxy: ${v}` : 'Using the built-in proxy list (default).';
    const inp = $('data-proxy'); if (inp && v && !inp.value) inp.value = v;
  }
  function saveGhToken(t) {
    const v = (t || '').trim();
    if (v) storage.setItem(GH_TOKEN_KEY, v); else storage.removeItem(GH_TOKEN_KEY);
    renderSyncStatus();
  }
  function getSyncStore() {
    try { const s = JSON.parse(storage.getItem(SYNC_KEY)); if (s && typeof s === 'object') return s; } catch { /* ignore */ }
    return { gistId: null, lastPushedAt: null, lastError: null };
  }
  function saveSyncStore(s) { storage.setItem(SYNC_KEY, JSON.stringify(s)); renderSyncStatus(); }
  function setSyncGistId(id) { const s = getSyncStore(); s.gistId = id || null; saveSyncStore(s); }
  // Is there any real watchlist/subscriber data in this browser (vs a fresh/wiped store)?
  function hasAnyLocalData() {
    for (const mk of ['US', 'IN']) {
      const col = readCollectionForMarket(mk);
      if (col.lists.some((l) => (l.items && l.items.length) || (l.subscribers && l.subscribers.length))) return true;
      if (col.lists.length > 1) return true;
      if (col.activeName && col.activeName !== 'Default') return true;
    }
    return false;
  }
  // Pull watchlists + subscribers back from the secret gist into localStorage.
  // Used to recover after a browser cache/history ("site data") cleanup.
  async function restoreFromGist({ silent = false } = {}) {
    const token = getGhToken();
    if (!token) { if (!silent) showError('Paste your gist token in the Auto-sync panel first, then Restore.'); return { error: 'no-token' }; }
    try {
      let gistId = getSyncStore().gistId;
      if (!gistId) { gistId = await discoverGistId(token, { fetchImpl }); if (gistId) setSyncGistId(gistId); }
      if (!gistId) { if (!silent) showError('No sync gist found for this token (nothing to restore yet).'); return { error: 'not-found' }; }
      const files = await readGistFiles(gistId, { token, fetchImpl });
      const map = { US: [GIST_FILE.watchlistUS, GIST_FILE.mailingUS], IN: [GIST_FILE.watchlistIN, GIST_FILE.mailingIN] };
      let restored = 0;
      for (const mk of ['US', 'IN']) {
        const [wlName, mlName] = map[mk];
        const col = mergeGistToCollection(files[wlName], files[mlName]);
        if (col) { storage.setItem(`${COLLECTION_KEY}_${mk}`, JSON.stringify(col)); restored += col.lists.length; }
      }
      if (restored === 0) { if (!silent) showError('The sync gist had no watchlists to restore.'); return { error: 'empty' }; }
      renderAll(getCollection());
      if (autoSchedule) scheduleAllLists();
      showToast(`✓ Restored ${restored} watchlist${restored > 1 ? 's' : ''} from GitHub`);
      return { restored };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!silent) showError(`Restore from GitHub failed: ${msg}`);
      return { error: msg };
    }
  }
  function readCollectionForMarket(market) {
    const key = `${COLLECTION_KEY}_${market}`;
    let pn = null; try { pn = JSON.parse(storage.getItem(key)); } catch { pn = null; }
    let pl = null;
    if (!pn && market === 'US') {
      try { pn = JSON.parse(storage.getItem(COLLECTION_KEY)); } catch { pn = null; }
      try { pl = JSON.parse(storage.getItem(WATCHLIST_KEY)); } catch { pl = null; }
    }
    return migrateCollection(pn, pl);
  }
  // A market is "managed in the browser" once its collection key exists; only those
  // are published, so an untouched market keeps using its committed-file backup.
  function marketManaged(market) {
    if (storage.getItem(`${COLLECTION_KEY}_${market}`) != null) return true;
    if (market === 'US') return storage.getItem(COLLECTION_KEY) != null || storage.getItem(WATCHLIST_KEY) != null;
    return false;
  }
  function buildSyncFiles() {
    const collections = {};
    if (marketManaged('US')) collections.US = readCollectionForMarket('US');
    if (marketManaged('IN')) collections.IN = readCollectionForMarket('IN');
    return buildGistFiles(collections);
  }
  async function publishSync() {
    const token = getGhToken();
    if (!token) return { skipped: true, reason: 'no-token' };
    const files = buildSyncFiles();
    if (!Object.keys(files).length) return { skipped: true, reason: 'no-data' };
    const sync = getSyncStore();
    try {
      const out = await publishGist({ token, gistId: sync.gistId, files, fetchImpl });
      saveSyncStore({ gistId: out.id, lastPushedAt: Date.now(), lastError: null });
      showToast('✓ Synced watchlists + mailing lists to GitHub');
      return out;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      saveSyncStore({ ...sync, lastError: msg });
      showError(`Auto-sync to GitHub failed: ${msg}`);
      showToast('Auto-sync failed — see message above', false);
      return { error: msg };
    }
  }
  let publishTimer = null;
  function schedulePublish() {
    if (!getGhToken()) return;            // not configured -> nothing to do
    if (publishTimer) clearTimer(publishTimer);
    publishTimer = setTimer(() => { publishSync(); }, syncDebounceMs);
  }
  function renderSyncStatus() {
    const st = $('sync-status'); const idEl = $('sync-gist-id');
    if (st) {
      if (!getGhToken()) st.textContent = 'Not configured — paste a gist-scope token to auto-sync (otherwise use the manual copy buttons below).';
      else {
        const s = getSyncStore();
        st.textContent = s.lastError ? `Last sync error: ${s.lastError}`
          : (s.gistId ? `Auto-sync on. Last pushed: ${s.lastPushedAt ? new Date(s.lastPushedAt).toLocaleString() : 'pending'}.`
                      : 'Token saved — will create the secret gist on your next save (or click “Sync now”).');
      }
    }
    if (idEl) {
      const s = getSyncStore();
      idEl.style.display = s.gistId ? 'block' : 'none';
      if (s.gistId) idEl.innerHTML = `Secret gist ID: <code>${esc(s.gistId)}</code> — set this once as the repository Actions secret <code>SYNC_GIST_ID</code> so the email job reads it.`;
    }
  }
  // ---------- clear the dashboard when switching markets ----------
  function clearAnalysisView() {
    const ti = $('ticker-input'); if (ti) ti.value = '';
    const ep = $('entry-price-input'); if (ep) ep.value = '';
    const sg = $('ticker-suggestions'); if (sg) { sg.innerHTML = ''; sg.style.display = 'none'; }
    const title = $('report-title'); if (title) title.textContent = 'Enter a stock or ETF symbol to analyze';
    for (const id of ['verdict-entry', 'verdict-exit']) { const el = $(id); if (el) el.innerHTML = '<span class="muted">No analysis yet.</span>'; }
    for (const id of ['trend-template', 'fundamentals', 'levels']) { const el = $(id); if (el) el.innerHTML = '<span class="muted">—</span>'; }
    if (state.chart) { try { state.chart.destroy(); } catch { /* jsdom */ } state.chart = null; }
    state.lastReport = null;
  }
  function clearMarketView() {
    clearAnalysisView();
    clearAlerts();              // wipes alert banners + resets the dedupe set
    state.lastStatuses = {};    // drop cached verdicts so US/IN don't bleed across the toggle
  }
  function renderAll(col) {
    renderListSelector(col);
    renderSubscribers(col);
    renderSchedule(col);
    renderWatchlist(getActiveItems(col), state.lastStatuses[getActiveList(col).name] || {});
  }
  // The "active list" is what the rest of the app reads/writes, so the existing
  // analyze / add / remove flows keep working unchanged on the selected list.
  function getWatchlist() { return getActiveItems(getCollection()); }
  function saveWatchlist(list) { saveCollection(setActiveItems(getCollection(), list)); }

  // ---------- named-list actions ----------
  function newWatchlist(name) { saveCollection(createWatchlist(getCollection(), name)); }
  function selectWatchlist(name) { saveCollection(setActiveWatchlist(getCollection(), name)); }
  function renameActiveWatchlist(newName) {
    const col = getCollection();
    saveCollection(renameWatchlist(col, getActiveList(col).name, newName));
  }
  function deleteActiveWatchlist() {
    const col = getCollection();
    saveCollection(deleteWatchlist(col, getActiveList(col).name));
  }
  // ---------- subscriber actions (operate on the active list) ----------
  function addSubscriberToActive(email) {
    const col = getCollection();
    saveCollection(addSubscriber(col, getActiveList(col).name, email));
  }
  function removeSubscriberFromActive(email) {
    const col = getCollection();
    saveCollection(removeSubscriber(col, getActiveList(col).name, email));
  }
  function updateSubscriberOnActive(oldEmail, newEmail) {
    const col = getCollection();
    saveCollection(updateSubscriber(col, getActiveList(col).name, oldEmail, newEmail));
  }
  function setScheduleOnActive(schedule) {
    const col = getCollection();
    saveCollection(setListSchedule(col, getActiveList(col).name, schedule));
  }
  // ---------- fundamentals data provider ----------
  const PROVIDER_LABELS = { yahoo: 'Yahoo (free)', finnhub: 'Finnhub', fmp: 'Financial Modeling Prep', alphavantage: 'Alpha Vantage' };
  // Store shape: { active: 'yahoo'|'finnhub'|'fmp'|'alphavantage', keys: { provider: key } }.
  // ALL provider keys are retained; `active` selects which one analysis uses.
  function getMarket() { return normalizeMarket(storage.getItem(MARKET_KEY)); }
  function setMarket(m) { const mk = normalizeMarket(m); const prev = getMarket(); storage.setItem(MARKET_KEY, mk); if (mk !== prev) clearMarketView(); applyMarket(mk); return mk; }
  function getFundamentalsStore() {
    try {
      const s = JSON.parse(storage.getItem(FUND_KEY));
      if (s && s.keys) return { active: s.active || 'yahoo', keys: { ...s.keys } };
      if (s && s.provider) { // migrate legacy { provider, key }
        return { active: s.provider, keys: (s.provider !== 'yahoo' && s.key) ? { [s.provider]: s.key } : {} };
      }
    } catch { /* ignore */ }
    return { active: 'yahoo', keys: {} };
  }
  function saveFundamentalsStore(store) { storage.setItem(FUND_KEY, JSON.stringify(store)); renderFundamentalsConfig(); }
  function getFundamentalsConfig() {
    const s = getFundamentalsStore();
    return s.active === 'yahoo' ? { provider: 'yahoo' } : { provider: s.active, key: s.keys[s.active] };
  }
  // What the BROWSER should use: the active provider if it works in a browser and has a
  // key; otherwise the best saved browser-compatible provider; otherwise Yahoo. (FMP is
  // browser-blocked on free, so it's skipped here and used only by the server email job.)
  const BROWSER_PROVIDER_PREFERENCE = ['alphavantage', 'finnhub'];
  function resolveBrowserConfig() {
    const s = getFundamentalsStore();
    const active = s.active || 'yahoo';
    if (active === 'yahoo') return { provider: 'yahoo' };
    if (BROWSER_OK[active] && s.keys[active]) return { provider: active, key: s.keys[active] };
    for (const p of BROWSER_PROVIDER_PREFERENCE) {
      if (BROWSER_OK[p] && s.keys[p]) return { provider: p, key: s.keys[p] };
    }
    return { provider: 'yahoo' };
  }
  function saveProviderKey(provider, key) {
    const s = getFundamentalsStore();
    if (provider === 'yahoo') { s.active = 'yahoo'; }
    else { if (key) s.keys[provider] = key; s.active = provider; }
    saveFundamentalsStore(s);
  }
  // back-compat / test helper: set active provider and optionally its key (keys retained)
  function setFundamentalsConfig(cfg) {
    const provider = (cfg && cfg.provider) || 'yahoo';
    saveProviderKey(provider, cfg && cfg.key);
  }
  async function testFundamentals() {
    // Test the provider currently SELECTED in the form (not just the saved one),
    // using the key in the field or the saved key for that provider.
    const store = getFundamentalsStore();
    const provider = ($('fund-provider') && $('fund-provider').value) || store.active || 'yahoo';
    const key = ((($('fund-key') && $('fund-key').value) || '').trim()) || store.keys[provider] || '';
    const label = PROVIDER_LABELS[provider] || provider;
    const status = $('fund-status');
    if (provider === 'yahoo' || !key) { if (status) status.textContent = 'Choose a provider and enter its key first.'; return; }
    if (status) status.textContent = `Testing ${label}…`;
    try {
      const { quarters } = await fetchProviderFundamentals('AAPL', { provider, key }, { fetchImpl });
      if (status) {
        status.textContent = quarters.length >= 5
          ? `✓ Key works — ${label} returned ${quarters.length} quarters for AAPL.`
          : `⚠ ${label} responded but returned only ${quarters.length} quarter(s) for AAPL (need 5+ for year-over-year growth) — analysis falls back to Yahoo.`;
      }
      return quarters.length;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      let hint = ' Analysis falls back to Yahoo.';
      if (/\b40[23]\b/.test(msg)) hint = ' That status means this provider\'s free plan does not allow this data from a browser — it still works server-side in the scheduled email job (set it as the FUNDAMENTALS_PROVIDER / FUNDAMENTALS_API_KEY secrets). Analysis falls back to Yahoo.';
      else if (/Failed to fetch|NetworkError|CORS/i.test(msg)) hint = ' The provider is blocking browser (CORS) requests; use it in the email job instead. Analysis falls back to Yahoo.';
      if (status) status.textContent = `✗ ${label} request failed (${msg}).${hint}`;
      return 0;
    }
  }
  function renderFundamentalsConfig() {
    const sel = $('fund-provider'); if (!sel) return;
    const s = getFundamentalsStore();
    sel.value = s.active;
    const keyEl = $('fund-key');
    if (keyEl) { keyEl.value = s.active === 'yahoo' ? '' : (s.keys[s.active] || ''); keyEl.disabled = s.active === 'yahoo'; }
    const status = $('fund-status');
    if (status) {
      const browser = resolveBrowserConfig();
      const saved = Object.keys(s.keys).filter((k) => s.keys[k]);
      const savedNote = saved.length ? ` Saved keys: ${saved.map((k) => PROVIDER_LABELS[k] || k).join(', ')}.` : '';
      const needKeyNote = (browser.provider === 'yahoo' && s.active !== 'yahoo')
        ? ' Add an Alpha Vantage or Finnhub key for richer live fundamentals.' : '';
      const fmpNote = s.keys.fmp
        ? ' FMP is browser-restricted on its free plan, so it powers the scheduled email job (server-side), not the live page.' : '';
      status.textContent = `Live dashboard uses ${PROVIDER_LABELS[browser.provider] || browser.provider}.${needKeyNote}${fmpNote}${savedNote}`;
    }
  }

  // ---------- rendering ----------
  function renderVerdict(el, verdict, reasons, extra = '') {
    const b = verdictBadge(verdict);
    el.innerHTML = `<span class="badge ${b.cls}">${esc(b.label)}</span>` +
      `<div class="reasons">${(reasons || []).map((r) => `<p>${esc(r)}</p>`).join('')}${extra}</div>`;
  }

  function renderTrendTemplate(tt) {
    const benchName = (MARKETS[getMarket()] || MARKETS.US).benchmarkName;
    $('trend-template').innerHTML = (tt.criteria.map((c) =>
      `<div class="tt-row ${c.pass ? 'pass' : 'fail'}">
        <span class="tt-icon">${c.pass ? '✔' : '✘'}</span>
        <span class="tt-label">${esc(c.label)}</span>
        <span class="tt-detail">${esc(c.detail)}</span>
      </div>`).join('') +
      `<div class="tt-summary ${tt.passed ? 'pass' : 'fail'}">Trend Template: ${tt.passed ? 'PASSED (Stage-2 uptrend)' : 'FAILED — not a Minervini buy candidate'}</div>`).split('S&amp;P 500').join(esc(benchName));
  }

  function renderFundamentals(f) {
    const el = $('fundamentals');
    if (!f.available) {
      el.innerHTML = `<p class="muted">${esc((f.reasons || ['No fundamental data']).join(' '))}</p>`;
      return;
    }
    el.innerHTML =
      `<div class="tt-row ${f.pass ? 'pass' : 'fail'}"><span class="tt-icon">${f.pass ? '✔' : '✘'}</span>
       <span class="tt-label">Minervini earnings check (EPS growth ≥20–25% and accelerating)</span></div>` +
      (f.reasons || []).map((r) => `<p>${esc(r)}</p>`).join('') +
      (f.epsGrowthYoY?.length ? `<p class="muted">Quarterly EPS growth YoY (oldest→latest): ${f.epsGrowthYoY.map((x) => `${x}%`).join(', ')}</p>` : '');
  }

  function renderLevels(r) {
    const el = $('levels');
    if (!el) return;
    const fmt = (x) => (x == null ? '—' : Number(x).toFixed(2));
    const rows = [
      ['Current price', fmt(r.price)],
      ['Pivot (buy point)', fmt(r.levels.pivot)],
      ['Buy zone', r.entry.buyZone ? `${fmt(r.entry.buyZone[0])} – ${fmt(r.entry.buyZone[1])}` : '—'],
      ['Stop-loss', fmt(r.levels.stop)],
      ['50-day MA', fmt(r.levels.sma50)],
      ['150-day MA', fmt(r.levels.sma150)],
      ['200-day MA', fmt(r.levels.sma200)],
      ['52-week high', fmt(r.levels.high52w)],
      ['52-week low', fmt(r.levels.low52w)],
    ];
    el.innerHTML = rows.map(([k, v]) => `<div class="lvl"><span>${k}</span><strong>${v}</strong></div>`).join('');
  }

  function renderChart(r) {
    const ChartLib = (typeof globalThis !== 'undefined' && globalThis.Chart) || null;
    const canvas = $('price-chart');
    if (!ChartLib || !canvas || typeof canvas.getContext !== 'function') return; // headless/test env
    const candles = r.candles.slice(-250);
    const labels = candles.map((c) => c.date.toISOString().slice(0, 10));
    const closes = candles.map((c) => c.close);
    const smaSeries = (period) => {
      const all = r.candles.map((c) => c.close);
      const out = [];
      for (let i = all.length - candles.length; i < all.length; i++) {
        const slice = all.slice(Math.max(0, i - period + 1), i + 1);
        out.push(slice.length === period ? slice.reduce((a, b) => a + b, 0) / period : null);
      }
      return out;
    };
    const hline = (v) => (v == null ? null : candles.map(() => v));
    if (state.chart) state.chart.destroy();
    state.chart = new ChartLib(canvas.getContext('2d'), {
      type: 'line',
      data: {
        labels,
        datasets: [
          { label: 'Close', data: closes, borderColor: '#4dabf7', borderWidth: 2, pointRadius: 0 },
          { label: '50d MA', data: smaSeries(50), borderColor: '#ffd43b', borderWidth: 1, pointRadius: 0 },
          { label: '150d MA', data: smaSeries(150), borderColor: '#ff922b', borderWidth: 1, pointRadius: 0 },
          { label: '200d MA', data: smaSeries(200), borderColor: '#f06595', borderWidth: 1, pointRadius: 0 },
          { label: 'Pivot', data: hline(r.levels.pivot), borderColor: '#51cf66', borderWidth: 1.5, borderDash: [6, 4], pointRadius: 0 },
          { label: 'Stop', data: hline(r.levels.stop), borderColor: '#fa5252', borderWidth: 1.5, borderDash: [6, 4], pointRadius: 0 },
        ].filter((d) => d.data != null),
      },
      options: {
        animation: false, responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        scales: { x: { ticks: { maxTicksLimit: 10, color: '#8b949e' }, grid: { color: '#21262d' } },
                  y: { ticks: { color: '#8b949e' }, grid: { color: '#21262d' } } },
        plugins: { legend: { labels: { color: '#c9d1d9' } } },
      },
    });
  }

  const revealAlertsToolbar = () => { const t = $('alerts-toolbar'); if (t) t.style.display = 'flex'; };

  function clearAlerts() {
    const el = $('alerts');
    if (el) el.innerHTML = '';
    state.seenAlertKeys = new Set(); // reset dedupe so still-valid triggers can re-fire
    const t = $('alerts-toolbar'); if (t) t.style.display = 'none';
  }

  function showAlerts(alerts, { notifyUser = false } = {}) {
    const el = $('alerts');
    if (alerts.length === 0) return;
    revealAlertsToolbar();
    const html = alerts.map((a) =>
      `<div class="alert ${a.type === 'ENTRY' ? 'good' : a.type === 'EXIT' ? 'bad' : 'warn'}">
        <strong>[${esc(a.type)}] ${esc(a.symbol)}</strong>${a.watchlist ? ` <span class="muted">(${esc(a.watchlist)})</span>` : ''} @ ${a.price.toFixed(2)} — ${esc(a.message)}
      </div>`).join('');
    el.innerHTML = html + el.innerHTML;
    if (notifyUser && notify) {
      for (const a of alerts) notify(`${a.type}: ${a.symbol}`, a.message);
    }
  }

  function showError(message) {
    revealAlertsToolbar();
    $('alerts').innerHTML =
      `<div class="alert bad"><strong>Error:</strong> ${esc(message)}</div>` + $('alerts').innerHTML;
  }

  function renderListSelector(col) {
    const sel = $('watchlist-select');
    if (!sel) return;
    sel.innerHTML = listNames(col).map((n) =>
      `<option value="${esc(n)}"${n === col.activeName ? ' selected' : ''}>${esc(n)}</option>`).join('');
    sel.value = col.activeName;
  }

  function renderSubscribers(col) {
    const el = $('subscribers');
    if (!el) return;
    const subs = getActiveList(col).subscribers;
    if (!subs.length) {
      el.innerHTML = '<p class="muted">No subscribers yet. Alerts for this list go to the dashboard owner.</p>';
      return;
    }
    el.innerHTML = subs.map((e) =>
      `<div class="watch-row"><strong>${esc(e)}</strong>
        <button class="remove-sub" data-email="${esc(e)}">✕</button></div>`).join('');
    for (const btn of el.querySelectorAll('.remove-sub')) {
      btn.addEventListener('click', () => api.removeSubscriberFromActive(btn.getAttribute('data-email')));
    }
  }

  function describeSchedule(s) {
    if (s.mode === 'interval') return `Every ${s.intervalMinutes} minutes while the dashboard is open. Email alerts use the two default daily slots (13:45 & 19:45 UTC).`;
    if (s.mode === 'times') return `At ${s.times.join(', ')} UTC, on the dashboard and by email.`;
    return 'Twice each trading day (default): 13:45 & 19:45 UTC (~9:45am & 3:45pm ET).';
  }

  function renderSchedule(col) {
    const modeEl = $('schedule-mode');
    if (!modeEl) return;
    const s = getListSchedule(getActiveList(col));
    modeEl.value = s.mode;
    const iv = $('schedule-interval');
    if (iv && s.mode === 'interval') iv.value = s.intervalMinutes;
    for (const box of doc.querySelectorAll('.schedule-time')) {
      box.checked = s.mode === 'times' && s.times.includes(box.value);
    }
    const ig = $('schedule-interval-group'); if (ig) ig.style.display = s.mode === 'interval' ? 'inline' : 'none';
    const tg = $('schedule-times-group'); if (tg) tg.style.display = s.mode === 'times' ? 'inline' : 'none';
    const sum = $('schedule-summary'); if (sum) sum.textContent = describeSchedule(s);
  }

  function renderWatchlist(list, statuses = {}) {
    const el = $('watchlist');
    if (list.length === 0) {
      el.innerHTML = '<p class="muted">Watchlist is empty. Analyze a ticker, then add it.</p>';
      return;
    }
    el.innerHTML = list.map((item) => {
      const st = statuses[item.symbol];
      const stHtml = st
        ? `<span class="badge ${verdictBadge(st.entryVerdict).cls}">${esc(st.entryVerdict)}</span>
           <span class="badge ${verdictBadge(st.exitVerdict).cls}">${esc(st.exitVerdict)}</span>
           <span class="muted">@${st.price.toFixed(2)}</span>`
        : '<span class="muted">not checked yet</span>';
      return `<div class="watch-row" data-symbol="${esc(item.symbol)}">
        <button class="link-symbol" data-symbol="${esc(item.symbol)}"${item.entryPrice != null ? ` data-entry="${esc(String(item.entryPrice))}"` : ''} title="Analyze ${esc(item.symbol)}">${esc(item.symbol)}</button>
        ${item.entryPrice != null ? `<span class="muted">entry ${Number(item.entryPrice).toFixed(2)}</span>` : ''}
        ${stHtml}
        <button class="remove-watch" data-symbol="${esc(item.symbol)}">✕</button>
      </div>`;
    }).join('');
    for (const b of el.querySelectorAll('.link-symbol')) {
      b.addEventListener('click', () => {
        const ep = b.getAttribute('data-entry');
        api.analyzeSymbol(b.getAttribute('data-symbol'), ep != null ? parseFloat(ep) : undefined);
      });
    }
    for (const btn of el.querySelectorAll('.remove-watch')) {
      btn.addEventListener('click', () => api.removeWatch(btn.getAttribute('data-symbol')));
    }
  }

  // ---------- actions ----------
  async function analyze() {
    const market = getMarket();
    const sugg = $('ticker-suggestions'); if (sugg) { sugg.innerHTML = ''; sugg.style.display = 'none'; }
    const symbol = normalizeTicker(market, $('ticker-input').value);
    if (!symbol) return null;
    const tiEl = $('ticker-input'); if (tiEl) tiEl.value = symbol; // reflect normalized (.NS) symbol
    const btn = $('analyze-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Analyzing…'; }
    try {
      const entryPriceRaw = $('entry-price-input') ? parseFloat($('entry-price-input').value) : NaN;
      const bundle = await fetchTickerBundle(symbol, { fetchImpl, fundamentals: marketFundamentalsConfig(), cache: storage, market });
      const report = analyzeTicker({
        chartJson: bundle.chartJson, benchJson: bundle.benchJson, fundJson: bundle.fundJson,
        entryPrice: isFinite(entryPriceRaw) && entryPriceRaw > 0 ? entryPriceRaw : null,
      });
      state.lastReport = report;
      const title = $('report-title');
      if (title) title.textContent = `${report.symbol} — ${report.isEtf ? 'ETF' : 'Stock'} @ ${report.price.toFixed(2)}`;
      renderVerdict($('verdict-entry'), report.entry.verdict, report.entry.reasons,
        report.entry.pivot ? `<p><strong>Pivot ${report.entry.pivot.toFixed(2)} · Buy zone ${report.entry.buyZone[0].toFixed(2)}–${report.entry.buyZone[1].toFixed(2)} · Stop ${report.entry.stop.toFixed(2)}</strong></p>` : '');
      renderVerdict($('verdict-exit'), report.exit.verdict, report.exit.reasons,
        `<p><strong>Stop-loss: ${report.exit.stop.toFixed(2)}</strong>${report.exit.gainPct != null ? ` · Gain: ${report.exit.gainPct}%` : ''}</p>`);
      renderTrendTemplate(report.trendTemplate);
      renderFundamentals(report.fundamentals);
      renderLevels(report);
      renderChart(report);
      return report;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showError(/not found|no data/i.test(msg) ? 'Please enter a valid ticker symbol.' : msg);
      return null;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Analyze'; }
    }
  }

  async function analyzeSymbol(symbol, entryPrice) {
    const ti = $('ticker-input'); if (ti) ti.value = String(symbol || '').toUpperCase();
    const ep = $('entry-price-input'); if (ep) ep.value = (entryPrice != null && isFinite(entryPrice)) ? String(entryPrice) : '';
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    if (win && typeof win.scrollTo === 'function') { try { win.scrollTo({ top: 0, behavior: 'smooth' }); } catch { /* jsdom */ } }
    return analyze();
  }

  async function addCurrentToWatchlist() {
    try {
      const raw = state.lastReport?.symbol || ($('ticker-input').value || '');
      const symbol = normalizeTicker(getMarket(), raw);
      if (!symbol) { showToast('Enter a ticker to add to the watchlist.', false); return false; }
      const entryPriceRaw = $('entry-price-input') ? parseFloat($('entry-price-input').value) : NaN;
      const entryPrice = isFinite(entryPriceRaw) && entryPriceRaw > 0 ? entryPriceRaw : undefined;
      const before = getWatchlist().length;
      saveWatchlist(addToWatchlist(getWatchlist(), { symbol, entryPrice }));
      const listName = getActiveList(getCollection()).name;
      const added = getWatchlist().length > before;
      showToast(`✓ ${symbol} ${added ? 'added to' : 'updated in'} "${listName}".`, true);
      return true;
    } catch (e) {
      showToast('Couldn\'t add to the watchlist — please try again.', false);
      return false;
    }
  }

  function removeWatch(symbol) {
    saveWatchlist(removeFromWatchlist(getWatchlist(), symbol));
  }

  function setWatchlist(list) {
    saveWatchlist(list);
  }

  function exportWatchlistJson() {
    return JSON.stringify(exportPublicWatchlist(getCollection()), null, 2);
  }
  function exportMailingListsJson() {
    return JSON.stringify(exportMailingLists(getCollection()), null, 2);
  }

  // Check one list's items, surface its alerts (deduped per list+symbol+type+day).
  async function checkListItems(listName, items, { notifyUser = true, fundamentals } = {}) {
    const statuses = {};
    const market = getMarket();
    const cfg = fundamentals || marketFundamentalsConfig();
    const today = new Date().toISOString().slice(0, 10);
    for (const item of items) {
      try {
        const bundle = await fetchTickerBundle(item.symbol, { fetchImpl, fundamentals: cfg, cache: storage, market });
        const report = analyzeTicker({
          chartJson: bundle.chartJson, benchJson: bundle.benchJson, fundJson: bundle.fundJson,
          entryPrice: item.entryPrice ?? null,
        });
        statuses[item.symbol] = {
          price: report.price, entryVerdict: report.entry.verdict, exitVerdict: report.exit.verdict,
        };
        const tagged = deriveAlerts(report).map((al) => ({ ...al, watchlist: listName }));
        const fresh = tagged.filter((al) => !state.seenAlertKeys.has(`${listName}|${alertKey(al, today)}`));
        for (const al of fresh) state.seenAlertKeys.add(`${listName}|${alertKey(al, today)}`);
        showAlerts(fresh, { notifyUser });
      } catch (err) {
        statuses[item.symbol] = null;
        showError(`${listName ? `${listName}: ` : ''}${item.symbol}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Cache latest non-null verdicts so they survive re-renders (subscriber/schedule edits, list switches).
    const prev = state.lastStatuses[listName] || {};
    const merged = { ...prev };
    for (const [sym, st] of Object.entries(statuses)) if (st) merged[sym] = st;
    state.lastStatuses[listName] = merged;
    return statuses;
  }

  function stampChecked() {
    const stamp = $('last-refresh');
    if (stamp) stamp.textContent = `Watchlist last checked: ${new Date().toLocaleTimeString()}`;
  }

  // Fundamentals config from the PROVIDER CURRENTLY SELECTED ON SCREEN (dropdown + key field),
  // falling back to the saved browser resolution. Note: this only affects the Fundamentals section;
  // entry/exit verdicts come from live price/technical data regardless of provider.
  function screenFundamentalsConfig() {
    const sel = $('fund-provider');
    if (!sel) return resolveBrowserConfig();
    const provider = sel.value || 'yahoo';
    if (provider === 'yahoo') return { provider: 'yahoo' };
    const key = ((($('fund-key') && $('fund-key').value) || '').trim()) || getFundamentalsStore().keys[provider] || '';
    if (!BROWSER_OK[provider] || !key) return resolveBrowserConfig();
    return { provider, key };
  }

  // Fundamentals config for the ACTIVE market: India -> indianapi (if key), else US on-screen provider.
  function marketFundamentalsConfig() {
    if (getMarket() === 'IN') {
      const key = getFundamentalsStore().keys.indianapi;
      return key ? { provider: 'indianapi', key } : { provider: 'yahoo' };
    }
    return screenFundamentalsConfig();
  }
  function applyMarket() {
    const col = getCollection();
    renderAll(col);
    renderFundamentalsConfig();
    updateMarketLabels();
    if (autoSchedule) { for (const l of col.lists) checkOneList(l.name); scheduleAllLists(); }
  }
  function updateMarketLabels() {
    const mk = getMarket();
    const ti = $('ticker-input');
    if (ti) ti.placeholder = mk === 'IN' ? 'Ticker (e.g. RELIANCE, TCS)' : 'Ticker (e.g. AAPL, QQQ)';
    const tg = $('market-toggle');
    if (tg) for (const b of tg.querySelectorAll('[data-market]')) b.classList.toggle('active', b.getAttribute('data-market') === mk);
    const mfp = $('mf-panel'); if (mfp) mfp.style.display = mk === 'IN' ? 'block' : 'none';
  }

  // Live refresh of the ACTIVE list (button + programmatic). Uses the on-screen provider.
  async function refreshWatchlist() {
    const btn = $('refresh-btn');
    if (btn && !btn.dataset.label) btn.dataset.label = btn.textContent;
    if (btn) { btn.disabled = true; btn.textContent = 'Refreshing…'; }
    try {
      const active = getActiveList(getCollection());
      const statuses = await checkListItems(active.name, active.items, { notifyUser: true, fundamentals: marketFundamentalsConfig() });
      renderWatchlist(active.items, statuses);
      stampChecked();
      return statuses;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || 'Refresh'; }
    }
  }

  // Scheduler entry point: check a specific list (may not be the active one).
  async function checkOneList(name) {
    const list = getCollection().lists.find((l) => l.name === name);
    if (!list) return {};
    const statuses = await checkListItems(name, list.items, { notifyUser: true });
    if (getActiveList(getCollection()).name === name) { renderWatchlist(list.items, statuses); stampChecked(); }
    return statuses;
  }

  // ---------- per-list scheduling (each list on its own cadence) ----------
  function scheduleList(name) {
    if (!autoSchedule) return;
    const old = timers.get(name);
    if (old) clearTimer(old);
    const list = getCollection().lists.find((l) => l.name === name);
    if (!list) { timers.delete(name); return; }
    const ms = nextDashboardCheckMs(getListSchedule(list), new Date());
    timers.set(name, setTimer(() => { checkOneList(name).finally(() => scheduleList(name)); }, ms));
  }
  function scheduleAllLists() {
    if (!autoSchedule) return;
    for (const id of timers.values()) clearTimer(id);
    timers.clear();
    for (const l of getCollection().lists) scheduleList(l.name);
  }

  // ---------- wiring ----------
  const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  on('analyze-btn', () => analyze());
  on('add-watch-btn', () => addCurrentToWatchlist());
  on('refresh-btn', () => refreshWatchlist());
  on('clear-alerts-btn', () => clearAlerts());
  on('copy-watchlist-btn', () => {
    const json = exportWatchlistJson();
    if (doc.defaultView?.navigator?.clipboard) doc.defaultView.navigator.clipboard.writeText(json);
    const out = $('watchlist-json');
    if (out) { out.value = json; out.style.display = 'block'; }
  });
  on('copy-mailing-btn', () => {
    const json = exportMailingListsJson();
    if (doc.defaultView?.navigator?.clipboard) doc.defaultView.navigator.clipboard.writeText(json);
    const out = $('mailing-json');
    if (out) { out.value = json; out.style.display = 'block'; }
  });
  const winOf = () => doc.defaultView || (typeof window !== 'undefined' ? window : null);
  const selEl = $('watchlist-select');
  if (selEl) selEl.addEventListener('change', () => selectWatchlist(selEl.value));
  on('new-watchlist-btn', () => {
    const w = winOf(); const name = w && w.prompt ? w.prompt('Name for the new watchlist:') : null;
    if (name) newWatchlist(name);
  });
  on('rename-watchlist-btn', () => {
    const w = winOf(); const col = getCollection();
    const name = w && w.prompt ? w.prompt('Rename this watchlist:', getActiveList(col).name) : null;
    if (name) renameActiveWatchlist(name);
  });
  on('delete-watchlist-btn', () => {
    const w = winOf(); const col = getCollection();
    const ok = w && w.confirm ? w.confirm(`Delete watchlist "${getActiveList(col).name}"? Its subscribers are removed too.`) : true;
    if (ok) deleteActiveWatchlist();
  });
  on('add-subscriber-btn', () => {
    const inp = $('subscriber-input'); if (!inp) return;
    const email = (inp.value || '').trim();
    if (!isValidEmail(email)) { showError(`"${email}" is not a valid email address.`); return; }
    addSubscriberToActive(email); inp.value = '';
  });
  const schedModeEl = $('schedule-mode');
  if (schedModeEl) schedModeEl.addEventListener('change', () => {
    const ig = $('schedule-interval-group'); const tg = $('schedule-times-group');
    if (ig) ig.style.display = schedModeEl.value === 'interval' ? 'inline' : 'none';
    if (tg) tg.style.display = schedModeEl.value === 'times' ? 'inline' : 'none';
  });
  const fundSel = $('fund-provider');
  if (fundSel) fundSel.addEventListener('change', () => {
    const s = getFundamentalsStore();
    const keyEl = $('fund-key');
    if (keyEl) { keyEl.value = fundSel.value === 'yahoo' ? '' : (s.keys[fundSel.value] || ''); keyEl.disabled = fundSel.value === 'yahoo'; }
  });
  on('save-fund-btn', () => {
    const provider = ($('fund-provider') && $('fund-provider').value) || 'yahoo';
    const key = ($('fund-key') && $('fund-key').value || '').trim();
    if (provider !== 'yahoo' && !key) { showError('Enter the API key for the selected provider, or choose Yahoo.'); return; }
    saveProviderKey(provider, key);
  });
  on('test-fund-btn', () => { testFundamentals(); });
  on('mf-search-btn', () => mfSearch());
  const mfSearchEl = $('mf-search');
  if (mfSearchEl) mfSearchEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') mfSearch(); });
  const marketTg = $('market-toggle');
  if (marketTg) for (const b of marketTg.querySelectorAll('[data-market]')) b.addEventListener('click', () => setMarket(b.getAttribute('data-market')));
  on('save-proxy-btn', () => { saveDataProxy($('data-proxy') && $('data-proxy').value); showToast(getDataProxy() ? 'Data proxy saved' : 'Using default proxies'); });
  on('clear-proxy-btn', () => { const inp = $('data-proxy'); if (inp) inp.value = ''; saveDataProxy(''); showToast('Using default proxies'); });
  on('save-gh-token-btn', async () => {
    const hadData = hasAnyLocalData();
    saveGhToken($('gh-token') && $('gh-token').value);
    showToast(getGhToken() ? 'GitHub token saved' : 'Token cleared');
    if (getGhToken() && !hadData) { await restoreFromGist({ silent: true }); } // recover after a wipe
    publishSync();
  });
  on('restore-sync-btn', () => { restoreFromGist(); });
  on('sync-now-btn', () => { publishSync(); });
  on('save-schedule-btn', () => {
    const mode = ($('schedule-mode') && $('schedule-mode').value) || 'default';
    let schedule = { mode: 'default' };
    if (mode === 'interval') {
      const n = parseInt($('schedule-interval') && $('schedule-interval').value, 10);
      if (!Number.isFinite(n) || n < 5) { showError('Check interval must be at least 5 minutes.'); return; }
      schedule = { mode: 'interval', intervalMinutes: n };
    } else if (mode === 'times') {
      const times = [...doc.querySelectorAll('.schedule-time')].filter((b) => b.checked).map((b) => b.value);
      if (!times.length) { showError('Pick at least one time slot, or use Default.'); return; }
      schedule = { mode: 'times', times };
    }
    setScheduleOnActive(schedule);
  });
  const input = $('ticker-input');
  if (input) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') analyze(); });
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
    const setT = (win && win.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
    const clrT = (win && win.clearTimeout) ? win.clearTimeout.bind(win) : clearTimeout;
    input.addEventListener('input', () => { if (state.suggestTimer) clrT(state.suggestTimer); state.suggestTimer = setT(() => searchTickers(), 250); });
    input.addEventListener('blur', () => setT(() => { const el = $('ticker-suggestions'); if (el) el.style.display = 'none'; }, 200));
  }

  renderAll(getCollection());
  renderFundamentalsConfig();
  updateMarketLabels();
  applyDataProxy();
  renderProxyStatus();
  renderSyncStatus();
  if (getGhToken() && !hasAnyLocalData()) { restoreFromGist({ silent: true }); } // recover watchlists after a cache/history wipe
  if (autoSchedule) {
    for (const l of getCollection().lists) checkOneList(l.name); // check every list once on open
    scheduleAllLists();                                          // then each on its own cadence
  } else if (autoRefreshMs > 0) {
    setInterval(() => { refreshWatchlist(); }, autoRefreshMs);
    if (getWatchlist().length > 0) refreshWatchlist();
  }

  // ---------- India mutual funds (informational; NAV-based, not buy/sell signals) ----------
  function renderMfResults(list) {
    const el = $('mf-results'); if (!el) return;
    if (!list.length) { el.innerHTML = '<p class="muted">No funds found. Try another name.</p>'; return; }
    el.innerHTML = list.slice(0, 12).map((f) =>
      `<div class="watch-row"><button class="link-symbol mf-pick" data-code="${esc(String(f.code))}" data-name="${esc(f.name)}">${esc(f.name)}</button><span class="muted">#${esc(String(f.code))}</span></div>`).join('');
    for (const b of el.querySelectorAll('.mf-pick')) b.addEventListener('click', () => api.mfSelect(b.getAttribute('data-code'), b.getAttribute('data-name')));
  }
  function renderMfChart(navs) {
    const ChartLib = (typeof globalThis !== 'undefined' && globalThis.Chart) || null;
    const canvas = $('mf-chart');
    if (!ChartLib || !canvas || typeof canvas.getContext !== 'function') return;
    const pts = navs.slice(-250);
    if (state.mfChart) state.mfChart.destroy();
    state.mfChart = new ChartLib(canvas.getContext('2d'), {
      type: 'line',
      data: { labels: pts.map((p) => p.date), datasets: [{ label: 'NAV', data: pts.map((p) => p.nav), borderColor: '#4dabf7', borderWidth: 2, pointRadius: 0 }] },
      options: { animation: false, responsive: true, maintainAspectRatio: false,
        scales: { x: { ticks: { maxTicksLimit: 8, color: '#8b949e' }, grid: { color: '#21262d' } }, y: { ticks: { color: '#8b949e' }, grid: { color: '#21262d' } } },
        plugins: { legend: { labels: { color: '#c9d1d9' } } } },
    });
  }
  function renderMfDetail(parsed) {
    const el = $('mf-detail'); if (!el) return;
    const m = parsed.meta || {}; const navs = parsed.navs || [];
    if (!navs.length) { el.innerHTML = '<p class="muted">No NAV history available for this fund.</p>'; return; }
    const ret = mfReturns(navs); const s = mfSummary(navs);
    const pct = (v) => (v == null ? '—' : `${v}%`);
    el.innerHTML =
      `<h2 style="text-transform:none; color:#fff">${esc(m.scheme_name || 'Fund')}</h2>` +
      `<p class="muted">${esc(m.fund_house || '')}${m.scheme_category ? ` · ${esc(m.scheme_category)}` : ''}</p>` +
      `<p><strong>NAV ₹${s.latestNav != null ? s.latestNav.toFixed(2) : '—'}</strong> <span class="muted">as of ${esc(s.latestDate || '')}</span></p>` +
      `<div id="levels">` +
      [['1M', ret['1m']], ['3M', ret['3m']], ['6M', ret['6m']], ['1Y', ret['1y']], ['3Y', ret['3y']], ['5Y', ret['5y']]]
        .map(([k, v]) => `<div class="lvl"><span>${k} return</span><strong>${pct(v)}</strong></div>`).join('') +
      `</div>` +
      `<p class="muted">NAV vs 50-day MA: ${s.ma50 == null ? '—' : (s.navAbove50 ? 'above' : 'below')} · vs 200-day MA: ${s.ma200 == null ? '—' : (s.navAbove200 ? 'above' : 'below')}</p>` +
      `<p class="muted">Informational only — based on NAV; mutual funds have no intraday/volume data, so this is <strong>not</strong> a SEPA buy/sell signal.</p>` +
      `<div style="height:300px; position:relative"><canvas id="mf-chart"></canvas></div>`;
    renderMfChart(navs);
  }
  async function mfSearch() {
    const q = (($('mf-search') && $('mf-search').value) || '').trim();
    if (q.length < 2) { showToast('Type at least 2 characters to search funds.', false); return []; }
    const res = $('mf-results'); if (res) res.innerHTML = '<p class="muted">Searching…</p>';
    try { const list = await fetchMfSearch(q, { fetchImpl }); renderMfResults(list); return list; }
    catch (e) { if (res) res.innerHTML = `<p class="muted">Search failed: ${esc(e instanceof Error ? e.message : String(e))}</p>`; return []; }
  }
  async function mfSelect(code, name) {
    const el = $('mf-detail'); if (el) el.innerHTML = `<p class="muted">Loading ${esc(name || code)}…</p>`;
    try { const parsed = await fetchMfHistory(code, { fetchImpl, cache: storage }); renderMfDetail(parsed); return parsed; }
    catch (e) { if (el) el.innerHTML = `<p class="muted">Could not load fund: ${esc(e instanceof Error ? e.message : String(e))}</p>`; return null; }
  }

  // ---------- ticker type-ahead ----------
  function renderTickerSuggestions(list) {
    const el = $('ticker-suggestions'); if (!el) return;
    if (!list || !list.length) {
      el.innerHTML = '<div class="ac-empty muted">Please enter a valid ticker symbol.</div>';
      el.style.display = 'block'; return;
    }
    el.innerHTML = list.slice(0, 10).map((x) =>
      `<div class="ac-item" data-symbol="${esc(x.symbol)}"><strong>${esc(x.symbol)}</strong> — ${esc(x.name)}${x.exchange ? ` <span class="muted">(${esc(x.exchange)})</span>` : ''}</div>`).join('');
    el.style.display = 'block';
    for (const it of el.querySelectorAll('.ac-item')) {
      it.addEventListener('click', () => {
        const ti = $('ticker-input'); if (ti) ti.value = it.getAttribute('data-symbol');
        el.innerHTML = ''; el.style.display = 'none';
      });
    }
  }
  async function searchTickers(query) {
    const q = String(query != null ? query : (($('ticker-input') && $('ticker-input').value) || '')).trim();
    const el = $('ticker-suggestions');
    if (q.length < 2) { if (el) { el.innerHTML = ''; el.style.display = 'none'; } return []; }
    try { const list = await fetchSymbolSearch(q, { fetchImpl, market: getMarket() }); renderTickerSuggestions(list); return list; }
    catch (e) { if (el) { el.innerHTML = ''; el.style.display = 'none'; } return []; }
  }

  const api = {
    analyze, analyzeSymbol, addCurrentToWatchlist, removeWatch, setWatchlist,
    exportWatchlistJson, refreshWatchlist, getWatchlist, clearAlerts,
    getCollection, newWatchlist, selectWatchlist, renameActiveWatchlist, deleteActiveWatchlist,
    addSubscriberToActive, removeSubscriberFromActive, updateSubscriberOnActive, exportMailingListsJson,
    checkOneList, setScheduleOnActive, getFundamentalsConfig, setFundamentalsConfig, testFundamentals, resolveBrowserConfig,
    getMarket, setMarket, mfSearch, mfSelect, searchTickers,
    publishSync, getSyncStore, saveGhToken, getGhToken, setSyncGistId,
    restoreFromGist, hasAnyLocalData,
    saveDataProxy, getDataProxy,
  };
  return api;
}

// ---------- browser auto-init (skipped in tests/Node) ----------
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__MINERVINI_TEST__) {
  const notify = (title, body) => {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'granted') new Notification(title, { body });
    else if (Notification.permission !== 'denied') {
      Notification.requestPermission().then((p) => { if (p === 'granted') new Notification(title, { body }); });
    }
  };
  window.app = initApp({ document, storage: window.localStorage, notify, autoSchedule: true });
}
