// UI tests — written BEFORE js/app-core.js, js/app.js and index.html (TDD).
// Part 1: pure UI-logic unit tests (watchlist store, alert derivation/dedupe).
// Part 2: headless DOM end-to-end with jsdom (analyze flow, watchlist flow, alert banner).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  addToWatchlist, removeFromWatchlist, deriveAlerts, alertKey,
  filterNewAlerts, verdictBadge,
} from '../js/app-core.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

// ---------- watchlist store ----------
describe('watchlist store', () => {
  test('add normalizes symbol, dedupes, keeps entryPrice', () => {
    let wl = addToWatchlist([], { symbol: ' aapl ', entryPrice: 150 });
    wl = addToWatchlist(wl, { symbol: 'AAPL' }); // dup -> updates, no second row
    wl = addToWatchlist(wl, { symbol: 'spy' });
    assert.equal(wl.length, 2);
    assert.equal(wl[0].symbol, 'AAPL');
    assert.equal(wl[0].entryPrice, 150);
    assert.equal(wl[1].symbol, 'SPY');
  });
  test('add with new entryPrice updates existing row', () => {
    let wl = addToWatchlist([], { symbol: 'AAPL', entryPrice: 100 });
    wl = addToWatchlist(wl, { symbol: 'AAPL', entryPrice: 120 });
    assert.equal(wl.length, 1);
    assert.equal(wl[0].entryPrice, 120);
  });
  test('remove by symbol; original array not mutated', () => {
    const wl = addToWatchlist(addToWatchlist([], { symbol: 'AAPL' }), { symbol: 'SPY' });
    const out = removeFromWatchlist(wl, 'aapl');
    assert.equal(out.length, 1);
    assert.equal(out[0].symbol, 'SPY');
    assert.equal(wl.length, 2);
  });
  test('rejects empty/garbage symbols', () => {
    assert.equal(addToWatchlist([], { symbol: '  ' }).length, 0);
    assert.equal(addToWatchlist([], { symbol: null }).length, 0);
  });
});

// ---------- alert derivation (must mirror the server-side rules) ----------
describe('deriveAlerts', () => {
  const mkReport = (entryVerdict, exitVerdict) => ({
    symbol: 'TEST', price: 100,
    entry: { verdict: entryVerdict, reasons: ['r'], buyZone: [99, 104], pivot: 99, stop: 92 },
    exit: { verdict: exitVerdict, reasons: ['r'], stop: 92 },
  });
  test('ENTER -> ENTRY alert; EXIT -> EXIT alert; SELL_PARTIAL -> TAKE_PROFIT', () => {
    assert.equal(deriveAlerts(mkReport('ENTER', 'HOLD'))[0].type, 'ENTRY');
    assert.equal(deriveAlerts(mkReport('WAIT', 'EXIT'))[0].type, 'EXIT');
    assert.equal(deriveAlerts(mkReport('WAIT', 'SELL_PARTIAL'))[0].type, 'TAKE_PROFIT');
  });
  test('no trigger -> no alerts', () => {
    assert.equal(deriveAlerts(mkReport('WAIT', 'HOLD')).length, 0);
    assert.equal(deriveAlerts(mkReport('NO_ENTRY', 'RAISE_STOP')).length, 0);
  });
  test('same alert not re-fired the same day (dedupe), refires next day', () => {
    const alerts = deriveAlerts(mkReport('ENTER', 'HOLD'));
    const seen = new Set();
    const day1 = filterNewAlerts(alerts, seen, '2026-06-11');
    assert.equal(day1.length, 1);
    seen.add(alertKey(alerts[0], '2026-06-11'));
    assert.equal(filterNewAlerts(alerts, seen, '2026-06-11').length, 0);
    assert.equal(filterNewAlerts(alerts, seen, '2026-06-12').length, 1);
  });
});

// ---------- verdict presentation ----------
describe('verdictBadge', () => {
  test('maps verdicts to label and css class', () => {
    assert.deepEqual(verdictBadge('ENTER'), { label: 'ENTER NOW', cls: 'good' });
    assert.equal(verdictBadge('EXIT').cls, 'bad');
    assert.equal(verdictBadge('WAIT').cls, 'warn');
    assert.ok(verdictBadge('UNKNOWN_X').label); // never throws
  });
});

// ---------- headless DOM end-to-end (jsdom) ----------
describe('dashboard e2e (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');

  async function boot() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const fetchImpl = async (url) => {
      let body;
      if (url.includes('%5EGSPC')) body = fixture('chart_GSPC.json');
      else if (url.includes('fundamentals-timeseries')) body = fixture('fundamentals_AAPL.json');
      else if (url.includes('/SPY')) body = fixture('chart_SPY.json');
      else if (url.includes('INVALID')) body = fixture('chart_INVALID.json');
      else body = fixture('chart_AAPL.json');
      return { ok: true, status: 200, json: async () => body };
    };
    const { initApp } = await import('../js/app.js');
    const notifications = [];
    const app = initApp({
      document: dom.window.document,
      storage: dom.window.localStorage,
      fetchImpl,
      notify: (title, body) => notifications.push({ title, body }),
      autoRefreshMs: 0, // disable timers in tests
    });
    return { dom, app, notifications };
  }

  test('index.html declares required elements', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of ['ticker-input', 'analyze-btn', 'verdict-entry', 'verdict-exit',
      'trend-template', 'watchlist', 'add-watch-btn', 'alerts', 'fundamentals', 'price-chart']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.match(html, /not financial advice/i);
  });

  test('analyze flow renders verdicts, 8 checklist rows, levels and fundamentals', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    doc.getElementById('ticker-input').value = 'AAPL';
    await app.analyze();
    assert.ok(doc.getElementById('verdict-entry').textContent.length > 2);
    assert.ok(doc.getElementById('verdict-exit').textContent.length > 2);
    assert.equal(doc.querySelectorAll('#trend-template .tt-row').length, 8);
    assert.ok(doc.getElementById('fundamentals').textContent.trim().length > 0);
  });

  test('invalid ticker shows an error message, no crash', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    doc.getElementById('ticker-input').value = 'INVALIDXYZ123';
    await app.analyze();
    assert.match(doc.getElementById('alerts').textContent + doc.body.textContent, /not found|no data|error/i);
  });

  test('watchlist: add persists to localStorage and renders; remove clears', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    doc.getElementById('ticker-input').value = 'AAPL';
    await app.analyze();
    await app.addCurrentToWatchlist();
    const stored = JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_US'));
    const active = stored.lists.find((l) => l.name === stored.activeName);
    assert.equal(active.items.length, 1);
    assert.equal(active.items[0].symbol, 'AAPL');
    assert.match(doc.getElementById('watchlist').textContent, /AAPL/);
    app.removeWatch('AAPL');
    const after = JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_US'));
    assert.equal(after.lists.find((l) => l.name === after.activeName).items.length, 0);
  });

  test('watchlist refresh surfaces triggered alerts in the alerts panel and notifies', async () => {
    const { dom, app, notifications } = await boot();
    // SPY with entryPrice 1 guarantees a TAKE_PROFIT/EXIT trigger on fixture data
    app.setWatchlist([{ symbol: 'SPY', entryPrice: 1 }]);
    await app.refreshWatchlist();
    const text = dom.window.document.getElementById('alerts').textContent;
    assert.match(text, /SPY/);
    assert.ok(notifications.length >= 1, 'desktop notification should fire');
  });

  test('export: watchlist JSON for the repo matches the saved list', async () => {
    const { app } = await boot();
    app.setWatchlist([{ symbol: 'AAPL', entryPrice: 100 }]);
    const json = app.exportWatchlistJson();
    const pub = JSON.parse(json);
    const active = pub.lists.find((l) => l.name === pub.activeName);
    assert.deepEqual(active.items, [{ symbol: 'AAPL', entryPrice: 100 }]);
    assert.ok(pub.lists.every((l) => !('subscribers' in l)));
  });
});

// ===== Phase 1: clear & reset alerts (appended, TDD) =====
describe('clear & reset alerts', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const fetchImpl = async (url) => {
      let body;
      if (url.includes('%5EGSPC')) body = fx('chart_GSPC.json');
      else if (url.includes('fundamentals-timeseries')) body = fx('fundamentals_AAPL.json');
      else if (url.includes('/SPY')) body = fx('chart_SPY.json');
      else body = fx('chart_AAPL.json');
      return { ok: true, status: 200, json: async () => body };
    };
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl, notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html declares clear-alerts-btn', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('id="clear-alerts-btn"'), 'missing #clear-alerts-btn');
  });
  test('clearAlerts empties the panel and resets dedupe so triggers can re-fire', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.setWatchlist([{ symbol: 'SPY', entryPrice: 1 }]); // guarantees a trigger on fixture
    await app.refreshWatchlist();
    assert.match(doc.getElementById('alerts').textContent, /SPY/);
    app.clearAlerts();
    assert.equal(doc.getElementById('alerts').textContent.trim(), '');
    await app.refreshWatchlist(); // dedupe was reset -> same alert appears again
    assert.match(doc.getElementById('alerts').textContent, /SPY/);
  });
});

// ===== Twice-daily check scheduling helper (appended, TDD) =====
describe('msUntilNextSlot (twice-daily, UTC, weekdays only)', async () => {
  const { msUntilNextSlot } = await import('../js/app-core.js');
  const SLOTS = [[13, 45], [19, 45]];
  const at = (now, ms) => new Date(new Date(now).getTime() + ms).toISOString();
  test('before first slot -> waits until first slot same day', () => {
    const now = new Date('2026-06-15T10:00:00Z'); // Monday
    assert.equal(at(now, msUntilNextSlot(now, SLOTS)), '2026-06-15T13:45:00.000Z');
  });
  test('between slots -> waits until second slot same day', () => {
    const now = new Date('2026-06-15T14:00:00Z');
    assert.equal(at(now, msUntilNextSlot(now, SLOTS)), '2026-06-15T19:45:00.000Z');
  });
  test('after both slots on Friday -> skips weekend to Monday first slot', () => {
    const now = new Date('2026-06-12T20:00:00Z'); // Friday, after 19:45
    assert.equal(at(now, msUntilNextSlot(now, SLOTS)), '2026-06-15T13:45:00.000Z');
  });
  test('on a Saturday -> next is Monday first slot', () => {
    const now = new Date('2026-06-13T10:00:00Z'); // Saturday
    assert.equal(at(now, msUntilNextSlot(now, SLOTS)), '2026-06-15T13:45:00.000Z');
  });
});

// ===== Phase 2: named watchlists collection core (appended, TDD) =====
describe('named watchlists (collection core)', async () => {
  const core = await import('../js/app-core.js');
  const base = () => core.migrateCollection(null, [{ symbol: 'AAPL' }]);
  test('migrate from legacy array wraps into a Default list', () => {
    const c = core.migrateCollection(null, [{ symbol: 'AAPL', entryPrice: 10 }, { symbol: 'SPY' }]);
    assert.equal(c.version, 3);
    assert.equal(c.activeName, 'Default');
    assert.equal(c.lists.length, 1);
    assert.equal(c.lists[0].name, 'Default');
    assert.equal(c.lists[0].items.length, 2);
    assert.deepEqual(c.lists[0].subscribers, []);
  });
  test('migrate passes an existing collection through and fills missing defaults', () => {
    const raw = { version: 3, activeName: 'B', lists: [{ name: 'A', items: [{ symbol: 'X' }] }, { name: 'B', items: [] }] };
    const c = core.migrateCollection(raw, null);
    assert.equal(c.activeName, 'B');
    assert.deepEqual(c.lists[1].subscribers, []);
  });
  test('migrate with nothing stored yields a single empty Default list', () => {
    const c = core.migrateCollection(null, null);
    assert.equal(c.lists.length, 1);
    assert.equal(c.lists[0].items.length, 0);
  });
  test('create adds a uniquely named list and makes it active', () => {
    const c = core.createWatchlist(base(), 'Semis');
    assert.deepEqual(core.listNames(c), ['Default', 'Semis']);
    assert.equal(c.activeName, 'Semis');
  });
  test('create rejects blank or duplicate names (case-insensitive) as a no-op', () => {
    const c = base();
    assert.equal(core.createWatchlist(c, '   ').lists.length, 1);
    assert.equal(core.createWatchlist(c, 'default').lists.length, 1);
  });
  test('setActive switches only to an existing list', () => {
    let c = core.createWatchlist(base(), 'Semis');
    c = core.setActiveWatchlist(c, 'Default');
    assert.equal(c.activeName, 'Default');
    assert.equal(core.setActiveWatchlist(c, 'Nope').activeName, 'Default');
  });
  test('items operate on the active list only', () => {
    let c = core.createWatchlist(base(), 'Semis');
    c = core.setActiveItems(c, core.addToWatchlist(core.getActiveItems(c), { symbol: 'NVDA' }));
    assert.deepEqual(core.getActiveItems(c).map((i) => i.symbol), ['NVDA']);
    c = core.setActiveWatchlist(c, 'Default');
    assert.deepEqual(core.getActiveItems(c).map((i) => i.symbol), ['AAPL']);
  });
  test('rename updates the name and activeName, rejects duplicates', () => {
    let c = core.createWatchlist(base(), 'Semis');
    c = core.renameWatchlist(c, 'Semis', 'Chips');
    assert.deepEqual(core.listNames(c), ['Default', 'Chips']);
    assert.equal(c.activeName, 'Chips');
    const c2 = core.renameWatchlist(c, 'Chips', 'default'); // dup -> no-op
    assert.ok(core.listNames(c2).includes('Chips'));
  });
  test('delete removes a list, cannot delete the last, reassigns active', () => {
    let c = core.createWatchlist(base(), 'Semis'); // active = Semis
    c = core.deleteWatchlist(c, 'Semis');
    assert.deepEqual(core.listNames(c), ['Default']);
    assert.equal(c.activeName, 'Default');
    assert.equal(core.deleteWatchlist(c, 'Default').lists.length, 1); // last -> no-op
  });
});

// ===== Phase 3: subscribers + split exports (appended, TDD) =====
describe('subscribers (mailing lists per watchlist)', async () => {
  const core = await import('../js/app-core.js');
  const base = () => core.createWatchlist(core.migrateCollection(null, [{ symbol: 'AAPL' }]), 'Semis');
  test('isValidEmail accepts real addresses, rejects junk', () => {
    assert.ok(core.isValidEmail('a@b.com'));
    assert.ok(!core.isValidEmail('nope'));
    assert.ok(!core.isValidEmail('a@b'));
    assert.ok(!core.isValidEmail(''));
  });
  test('add subscriber validates and dedupes case-insensitively', () => {
    let c = base();
    c = core.addSubscriber(c, 'Semis', 'Alice@X.com');
    c = core.addSubscriber(c, 'Semis', 'alice@x.com'); // dup -> no-op
    c = core.addSubscriber(c, 'Semis', 'bad-email');    // invalid -> no-op
    assert.deepEqual(core.getActiveList(c).subscribers, ['Alice@X.com']);
  });
  test('remove subscriber is case-insensitive', () => {
    let c = core.addSubscriber(base(), 'Semis', 'a@b.com');
    c = core.removeSubscriber(c, 'Semis', 'A@B.COM');
    assert.deepEqual(core.getActiveList(c).subscribers, []);
  });
  test('update subscriber replaces email, rejects invalid/duplicate', () => {
    let c = core.addSubscriber(core.addSubscriber(base(), 'Semis', 'a@b.com'), 'Semis', 'c@d.com');
    c = core.updateSubscriber(c, 'Semis', 'a@b.com', 'x@y.com');
    assert.deepEqual(core.getActiveList(c).subscribers, ['x@y.com', 'c@d.com']);
    assert.deepEqual(core.getActiveList(core.updateSubscriber(c, 'Semis', 'x@y.com', 'c@d.com')).subscribers, ['x@y.com', 'c@d.com']);
    assert.deepEqual(core.getActiveList(core.updateSubscriber(c, 'Semis', 'x@y.com', 'bad')).subscribers, ['x@y.com', 'c@d.com']);
  });
  test('exportPublicWatchlist strips subscriber emails', () => {
    const c = core.addSubscriber(base(), 'Semis', 'a@b.com');
    const pub = core.exportPublicWatchlist(c);
    assert.ok(pub.lists.every((l) => !('subscribers' in l)));
    assert.equal(pub.lists.find((l) => l.name === 'Default').items.length, 1);
  });
  test('exportMailingLists maps list name to emails and omits empty lists', () => {
    const c = core.addSubscriber(base(), 'Semis', 'a@b.com');
    assert.deepEqual(core.exportMailingLists(c), { Semis: ['a@b.com'] });
  });
});

// ===== Phase 4: browser UI for lists & subscribers (appended, TDD) =====
describe('browser UI: lists & subscribers (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const fetchImpl = async (url) => {
      let body;
      if (url.includes('%5EGSPC')) body = fx('chart_GSPC.json');
      else if (url.includes('fundamentals-timeseries')) body = fx('fundamentals_AAPL.json');
      else if (url.includes('/SPY')) body = fx('chart_SPY.json');
      else body = fx('chart_AAPL.json');
      return { ok: true, status: 200, json: async () => body };
    };
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl, notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html declares the new list & subscriber controls', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of ['watchlist-select', 'new-watchlist-btn', 'rename-watchlist-btn',
      'delete-watchlist-btn', 'subscribers', 'subscriber-input', 'add-subscriber-btn',
      'copy-mailing-btn', 'mailing-json']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
  });
  test('create + switch lists keeps items separate; selector reflects the active list', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.setWatchlist([{ symbol: 'AAPL' }]);   // into Default
    app.newWatchlist('Semis');                 // active -> Semis
    app.setWatchlist([{ symbol: 'NVDA' }]);    // into Semis
    assert.equal(doc.getElementById('watchlist-select').value, 'Semis');
    assert.match(doc.getElementById('watchlist').textContent, /NVDA/);
    app.selectWatchlist('Default');
    assert.match(doc.getElementById('watchlist').textContent, /AAPL/);
    assert.equal(doc.getElementById('watchlist').textContent.includes('NVDA'), false);
  });
  test('subscriber add/remove reflects in the DOM and persists per list', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.newWatchlist('Semis');
    app.addSubscriberToActive('alice@example.com');
    assert.match(doc.getElementById('subscribers').textContent, /alice@example.com/);
    const stored = JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_US'));
    assert.deepEqual(stored.lists.find((l) => l.name === 'Semis').subscribers, ['alice@example.com']);
    app.removeSubscriberFromActive('alice@example.com');
    assert.equal(doc.getElementById('subscribers').textContent.includes('alice@example.com'), false);
  });
  test('exports split correctly: private holds emails keyed by list, public omits them', async () => {
    const { app } = await boot();
    app.newWatchlist('Semis');
    app.addSubscriberToActive('a@b.com');
    assert.deepEqual(JSON.parse(app.exportMailingListsJson()), { Semis: ['a@b.com'] });
    const pub = JSON.parse(app.exportWatchlistJson());
    assert.ok(pub.lists.every((l) => !('subscribers' in l)));
  });
});

// ===== Sched Phase 1: per-list schedule core (appended, TDD) =====
describe('per-list schedule core', async () => {
  const core = await import('../js/app-core.js');
  test('preset/default slot constants are sane', () => {
    assert.deepEqual(core.PRESET_SLOTS, ['13:45', '16:45', '19:45']);
    assert.deepEqual(core.DEFAULT_EMAIL_SLOTS, ['13:45', '19:45']);
  });
  test('normalizeSchedule defaults for missing/invalid input', () => {
    assert.deepEqual(core.normalizeSchedule(undefined), { mode: 'default' });
    assert.deepEqual(core.normalizeSchedule({ mode: 'bogus' }), { mode: 'default' });
    assert.deepEqual(core.normalizeSchedule({ mode: 'interval', intervalMinutes: 2 }), { mode: 'default' }); // <5 -> default
    assert.deepEqual(core.normalizeSchedule({ mode: 'times', times: ['99:99'] }), { mode: 'default' }); // none valid
  });
  test('normalizeSchedule keeps valid interval and preset times', () => {
    assert.deepEqual(core.normalizeSchedule({ mode: 'interval', intervalMinutes: 30 }), { mode: 'interval', intervalMinutes: 30 });
    assert.deepEqual(core.normalizeSchedule({ mode: 'times', times: ['19:45', '13:45', '13:45'] }), { mode: 'times', times: ['13:45', '19:45'] });
  });
  test('setListSchedule validates and persists; invalid is a no-op', () => {
    let c = core.createWatchlist(core.migrateCollection(null, [{ symbol: 'AAPL' }]), 'Semis');
    c = core.setListSchedule(c, 'Semis', { mode: 'interval', intervalMinutes: 15 });
    assert.deepEqual(core.getListSchedule(core.getActiveList(c)), { mode: 'interval', intervalMinutes: 15 });
    const c2 = core.setListSchedule(c, 'Semis', { mode: 'times', times: [] }); // invalid -> no-op
    assert.deepEqual(core.getListSchedule(core.getActiveList(c2)), { mode: 'interval', intervalMinutes: 15 });
    const c3 = core.setListSchedule(c, 'Semis', { mode: 'times', times: ['13:45', '16:45'] });
    assert.deepEqual(core.getListSchedule(core.getActiveList(c3)), { mode: 'times', times: ['13:45', '16:45'] });
  });
  test('slotsForEmail: times -> own slots; default & interval -> the two default slots', () => {
    assert.deepEqual(core.slotsForEmail({ mode: 'default' }), ['13:45', '19:45']);
    assert.deepEqual(core.slotsForEmail({ mode: 'interval', intervalMinutes: 10 }), ['13:45', '19:45']);
    assert.deepEqual(core.slotsForEmail({ mode: 'times', times: ['16:45'] }), ['16:45']);
  });
  test('isListDueAtSlot reflects the email slots', () => {
    assert.equal(core.isListDueAtSlot({ mode: 'default' }, '13:45'), true);
    assert.equal(core.isListDueAtSlot({ mode: 'default' }, '16:45'), false);
    assert.equal(core.isListDueAtSlot({ mode: 'times', times: ['16:45'] }, '16:45'), true);
    assert.equal(core.isListDueAtSlot({ mode: 'interval', intervalMinutes: 5 }, '19:45'), true);
  });
  test('nextDashboardCheckMs: interval -> N minutes; times/default -> next slot', () => {
    const now = new Date('2026-06-15T10:00:00Z'); // Monday
    assert.equal(core.nextDashboardCheckMs({ mode: 'interval', intervalMinutes: 20 }, now), 20 * 60000);
    const at = (ms) => new Date(now.getTime() + ms).toISOString();
    assert.equal(at(core.nextDashboardCheckMs({ mode: 'default' }, now)), '2026-06-15T13:45:00.000Z');
    assert.equal(at(core.nextDashboardCheckMs({ mode: 'times', times: ['16:45'] }, now)), '2026-06-15T16:45:00.000Z');
  });
});

// ===== Sched Phase 4: scheduler checks non-active lists too (appended, TDD) =====
describe('per-list scheduler surfaces alerts for any list (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const fetchImpl = async (url) => {
      let body;
      if (url.includes('%5EGSPC')) body = fx('chart_GSPC.json');
      else if (url.includes('fundamentals-timeseries')) body = fx('fundamentals_AAPL.json');
      else if (url.includes('/SPY')) body = fx('chart_SPY.json');
      else body = fx('chart_AAPL.json');
      return { ok: true, status: 200, json: async () => body };
    };
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl, notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('checkOneList on a non-active list still shows its alerts, tagged with the list name', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.setWatchlist([{ symbol: 'AAPL' }]);          // Default (active)
    app.newWatchlist('Trigger');                      // active -> Trigger
    app.setWatchlist([{ symbol: 'SPY', entryPrice: 1 }]); // SPY into Trigger
    app.selectWatchlist('Default');                   // active back to Default
    await app.checkOneList('Trigger');                // scheduler checks the non-active list
    const txt = doc.getElementById('alerts').textContent;
    assert.match(txt, /SPY/);
    assert.match(txt, /Trigger/); // alert is tagged with its list name
  });
  test('setScheduleOnActive persists a schedule on the active list', async () => {
    const { dom, app } = await boot();
    app.newWatchlist('Fast');
    app.setScheduleOnActive({ mode: 'interval', intervalMinutes: 15 });
    const stored = JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_US'));
    assert.deepEqual(stored.lists.find((l) => l.name === 'Fast').schedule, { mode: 'interval', intervalMinutes: 15 });
  });
});

// ===== Sched Phase 5: schedule editor UI (appended, TDD) =====
describe('schedule editor UI (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') }),
      notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html declares the schedule controls', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of ['schedule-mode', 'schedule-interval', 'schedule-times-group', 'save-schedule-btn', 'schedule-summary']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.ok(html.includes('class="schedule-time"'));
  });
  test('saving an interval schedule reflects in the editor and summary', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.newWatchlist('Fast');
    app.setScheduleOnActive({ mode: 'interval', intervalMinutes: 45 });
    assert.equal(doc.getElementById('schedule-mode').value, 'interval');
    assert.match(doc.getElementById('schedule-summary').textContent, /45 minutes/);
  });
  test('switching lists shows that list schedule', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.newWatchlist('Times');
    app.setScheduleOnActive({ mode: 'times', times: ['16:45'] });
    app.selectWatchlist('Default'); // default schedule
    assert.equal(doc.getElementById('schedule-mode').value, 'default');
    app.selectWatchlist('Times');
    assert.equal(doc.getElementById('schedule-mode').value, 'times');
    assert.match(doc.getElementById('schedule-summary').textContent, /16:45/);
  });
});

// ===== Fund Phase 3: fundamentals provider/key UI (appended, TDD) =====
describe('fundamentals provider UI (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot(fetchImpl) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') })),
      notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html declares provider controls and the security warning', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of ['fund-provider', 'fund-key', 'save-fund-btn', 'fund-status']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.match(html, /never a brokerage account key/i);
    assert.match(html, /FUNDAMENTALS_API_KEY/);
  });
  test('default config is Yahoo; status reflects it', async () => {
    const { dom, app } = await boot();
    assert.deepEqual(app.getFundamentalsConfig(), { provider: 'yahoo' });
    assert.match(dom.window.document.getElementById('fund-status').textContent, /Yahoo/);
  });
  test('saving a provider config persists and updates the status line', async () => {
    const { dom, app } = await boot();
    app.setFundamentalsConfig({ provider: 'fmp', key: 'K' });
    const stored = JSON.parse(dom.window.localStorage.getItem('minervini_fundamentals'));
    assert.equal(stored.active, 'fmp');
    assert.equal(stored.keys.fmp, 'K');
    assert.match(dom.window.document.getElementById('fund-status').textContent, /Modeling Prep/);
  });
  test('analyze uses the active browser-compatible provider for fundamentals', async () => {
    const avEarnings = { quarterlyEarnings: [
      { fiscalDateEnding: '2025-03-31', reportedEPS: '1.65' }, { fiscalDateEnding: '2025-06-30', reportedEPS: '1.57' },
      { fiscalDateEnding: '2025-09-30', reportedEPS: '1.85' }, { fiscalDateEnding: '2025-12-31', reportedEPS: '2.84' },
      { fiscalDateEnding: '2026-03-31', reportedEPS: '2.01' },
    ] };
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes('function=EARNINGS')) return { ok: true, status: 200, json: async () => avEarnings };
      if (url.includes('function=INCOME_STATEMENT')) return { ok: true, status: 200, json: async () => ({ quarterlyReports: [] }) };
      if (url.includes('%5EGSPC')) return { ok: true, status: 200, json: async () => fx('chart_GSPC.json') };
      return { ok: true, status: 200, json: async () => fx('chart_AAPL.json') };
    };
    const { dom, app } = await boot(fetchImpl);
    app.setFundamentalsConfig({ provider: 'alphavantage', key: 'SECRET' });
    dom.window.document.getElementById('ticker-input').value = 'AAPL';
    await app.analyze();
    assert.ok(calls.some((u) => u.includes('alphavantage.co') && u.includes('apikey=SECRET')));
  });
});

// ===== Fund: multi-key store + test-key button + migration (appended, TDD) =====
describe('fundamentals multi-key store (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  const fmpRows = [
    { date: '2025-03-31', epsDiluted: 1.65, revenue: 9.5e10, netIncome: 2.4e10 },
    { date: '2025-06-30', epsDiluted: 1.57, revenue: 9.4e10, netIncome: 2.3e10 },
    { date: '2025-09-30', epsDiluted: 1.85, revenue: 1.0e11, netIncome: 2.7e10 },
    { date: '2025-12-31', epsDiluted: 2.84, revenue: 1.4e11, netIncome: 4.2e10 },
    { date: '2026-03-31', epsDiluted: 2.01, revenue: 1.1e11, netIncome: 2.9e10 },
  ];
  async function boot(fetchImpl) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') })),
      notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html declares the Test key button', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('id="test-fund-btn"'));
  });
  test('keys for multiple providers are all retained across active switches', async () => {
    const { dom, app } = await boot();
    app.setFundamentalsConfig({ provider: 'fmp', key: 'FMPKEY' });
    app.setFundamentalsConfig({ provider: 'finnhub', key: 'FINKEY' });
    let stored = JSON.parse(dom.window.localStorage.getItem('minervini_fundamentals'));
    assert.equal(stored.active, 'finnhub');
    assert.deepEqual(stored.keys, { fmp: 'FMPKEY', finnhub: 'FINKEY' });
    app.setFundamentalsConfig({ provider: 'fmp' }); // switch active, no new key
    assert.deepEqual(app.getFundamentalsConfig(), { provider: 'fmp', key: 'FMPKEY' });
    stored = JSON.parse(dom.window.localStorage.getItem('minervini_fundamentals'));
    assert.deepEqual(stored.keys, { fmp: 'FMPKEY', finnhub: 'FINKEY' }); // both still there
  });
  test('legacy single-key config is migrated on read', async () => {
    const { dom, app } = await boot();
    dom.window.localStorage.setItem('minervini_fundamentals', JSON.stringify({ provider: 'fmp', key: 'OLD' }));
    assert.deepEqual(app.getFundamentalsConfig(), { provider: 'fmp', key: 'OLD' });
  });
  test('Test key button reports success when the provider returns enough quarters', async () => {
    const fetchImpl = async (url) => {
      if (url.includes('financialmodelingprep')) return { ok: true, status: 200, json: async () => fmpRows };
      return { ok: true, status: 200, json: async () => fx('chart_AAPL.json') };
    };
    const { dom, app } = await boot(fetchImpl);
    app.setFundamentalsConfig({ provider: 'fmp', key: 'K' });
    await app.testFundamentals();
    assert.match(dom.window.document.getElementById('fund-status').textContent, /Key works/);
  });
  test('Test key button reports failure (no false success via Yahoo fallback)', async () => {
    const fetchImpl = async (url) => {
      if (url.includes('financialmodelingprep')) throw new Error('CORS blocked');
      return { ok: true, status: 200, json: async () => fx('chart_AAPL.json') };
    };
    const { dom, app } = await boot(fetchImpl);
    app.setFundamentalsConfig({ provider: 'fmp', key: 'BAD' });
    await app.testFundamentals();
    assert.match(dom.window.document.getElementById('fund-status').textContent, /failed/);
  });
});

// ===== Fund: per-environment provider auto-pick (appended, TDD) =====
describe('browser auto-picks a browser-compatible provider (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot(fetchImpl) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') })),
      notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('active FMP + saved AV key -> browser resolves to Alpha Vantage', async () => {
    const { app } = await boot();
    app.setFundamentalsConfig({ provider: 'alphavantage', key: 'AVK' });
    app.setFundamentalsConfig({ provider: 'fmp', key: 'FMPK' }); // active=fmp, both keys saved
    assert.deepEqual(app.resolveBrowserConfig(), { provider: 'alphavantage', key: 'AVK' });
  });
  test('active FMP + no browser key -> browser resolves to Yahoo', async () => {
    const { app } = await boot();
    app.setFundamentalsConfig({ provider: 'fmp', key: 'FMPK' });
    assert.deepEqual(app.resolveBrowserConfig(), { provider: 'yahoo' });
  });
  test('active Alpha Vantage with key -> used directly', async () => {
    const { app } = await boot();
    app.setFundamentalsConfig({ provider: 'alphavantage', key: 'AVK' });
    assert.deepEqual(app.resolveBrowserConfig(), { provider: 'alphavantage', key: 'AVK' });
  });
  test('analyze routes to Alpha Vantage (browser) even when active is FMP', async () => {
    const avEarnings = { quarterlyEarnings: [
      { fiscalDateEnding: '2025-03-31', reportedEPS: '1.65' }, { fiscalDateEnding: '2025-06-30', reportedEPS: '1.57' },
      { fiscalDateEnding: '2025-09-30', reportedEPS: '1.85' }, { fiscalDateEnding: '2025-12-31', reportedEPS: '2.84' },
      { fiscalDateEnding: '2026-03-31', reportedEPS: '2.01' },
    ] };
    const avIncome = { quarterlyReports: [{ fiscalDateEnding: '2026-03-31', totalRevenue: '111184000000', netIncome: '29578000000' }] };
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes('function=EARNINGS')) return { ok: true, status: 200, json: async () => avEarnings };
      if (url.includes('function=INCOME_STATEMENT')) return { ok: true, status: 200, json: async () => avIncome };
      if (url.includes('%5EGSPC')) return { ok: true, status: 200, json: async () => fx('chart_GSPC.json') };
      return { ok: true, status: 200, json: async () => fx('chart_AAPL.json') };
    };
    const { dom, app } = await boot(fetchImpl);
    app.setFundamentalsConfig({ provider: 'alphavantage', key: 'AVK' });
    app.setFundamentalsConfig({ provider: 'fmp', key: 'FMPK' }); // active FMP, but AV saved
    dom.window.document.getElementById('ticker-input').value = 'AAPL';
    await app.analyze();
    assert.ok(calls.some((u) => u.includes('alphavantage.co')), 'should call Alpha Vantage');
    assert.ok(!calls.some((u) => u.includes('financialmodelingprep.com')), 'should NOT call FMP in the browser');
  });
});

// ===== Live refresh uses on-screen provider + verdicts persist (appended, TDD) =====
describe('live watchlist refresh + verdict persistence (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot(fetchImpl) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') })),
      notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('Refresh uses the provider currently selected on screen (unsaved)', async () => {
    const calls = [];
    const av = { quarterlyEarnings: [{ fiscalDateEnding: '2026-03-31', reportedEPS: '2.01' }] };
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes('function=EARNINGS')) return { ok: true, status: 200, json: async () => av };
      if (url.includes('function=INCOME_STATEMENT')) return { ok: true, status: 200, json: async () => ({ quarterlyReports: [] }) };
      if (url.includes('%5EGSPC')) return { ok: true, status: 200, json: async () => fx('chart_GSPC.json') };
      return { ok: true, status: 200, json: async () => fx('chart_AAPL.json') };
    };
    const { dom, app } = await boot(fetchImpl);
    app.setWatchlist([{ symbol: 'AAPL' }]);
    // select Alpha Vantage on screen WITHOUT saving it as active
    dom.window.document.getElementById('fund-provider').value = 'alphavantage';
    dom.window.document.getElementById('fund-key').value = 'AVK';
    await app.refreshWatchlist();
    assert.ok(calls.some((u) => u.includes('alphavantage.co') && u.includes('apikey=AVK')), 'refresh should use the on-screen Alpha Vantage key');
  });
  test('verdicts persist across a config re-render (no reset to "not checked yet")', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.setWatchlist([{ symbol: 'AAPL' }]);
    await app.refreshWatchlist();
    assert.ok(!doc.getElementById('watchlist').textContent.includes('not checked yet'));
    app.addSubscriberToActive('a@b.com'); // triggers renderAll
    assert.ok(!doc.getElementById('watchlist').textContent.includes('not checked yet'), 'verdicts should survive re-render');
    assert.match(doc.getElementById('watchlist').textContent, /@\d/); // price badge still shown
  });
});

// ===== Clickable watchlist symbols load the analyzer (appended, TDD) =====
describe('clickable watchlist symbols (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const fetchImpl = async (url) => {
      if (url.includes('%5EGSPC')) return { ok: true, status: 200, json: async () => fx('chart_GSPC.json') };
      if (url.includes('fundamentals-timeseries')) return { ok: true, status: 200, json: async () => fx('fundamentals_AAPL.json') };
      return { ok: true, status: 200, json: async () => fx('chart_AAPL.json') };
    };
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage, fetchImpl, notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('watchlist renders clickable symbol links', async () => {
    const { dom, app } = await boot();
    app.setWatchlist([{ symbol: 'AAPL', entryPrice: 150 }]);
    const link = dom.window.document.querySelector('#watchlist .link-symbol');
    assert.ok(link, 'symbol should be a .link-symbol button');
    assert.equal(link.getAttribute('data-symbol'), 'AAPL');
  });
  test('clicking a symbol loads it into the top inputs and runs analysis', async () => {
    const { dom, app } = await boot();
    const doc = dom.window.document;
    app.setWatchlist([{ symbol: 'AAPL', entryPrice: 150 }]);
    doc.querySelector('#watchlist .link-symbol').dispatchEvent(new dom.window.Event('click'));
    await new Promise((r) => setTimeout(r, 0)); // let the async analyze settle
    assert.equal(doc.getElementById('ticker-input').value, 'AAPL');
    assert.equal(doc.getElementById('entry-price-input').value, '150');
    assert.match(doc.getElementById('report-title').textContent, /AAPL/);
    assert.ok(doc.getElementById('verdict-entry').textContent.length > 2);
  });
});

// ===== Add-to-watchlist feedback toast (appended, TDD) =====
describe('add-to-watchlist toast (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') }), notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html declares a #toast element', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('id="toast"'));
  });
  test('adding a ticker shows a success toast naming the symbol', async () => {
    const { dom, app } = await boot();
    dom.window.document.getElementById('ticker-input').value = 'AAPL';
    const ok = await app.addCurrentToWatchlist();
    assert.equal(ok, true);
    const t = dom.window.document.getElementById('toast');
    assert.match(t.textContent, /AAPL/);
    assert.match(t.textContent, /added|updated/i);
    assert.ok(t.className.includes('show') && t.className.includes('ok'));
  });
  test('adding with no ticker shows an error toast and returns false', async () => {
    const { dom, app } = await boot();
    dom.window.document.getElementById('ticker-input').value = '';
    const ok = await app.addCurrentToWatchlist();
    assert.equal(ok, false);
    const t = dom.window.document.getElementById('toast');
    assert.ok(t.className.includes('err'));
    assert.match(t.textContent, /ticker/i);
  });
});

// ===== Mkt Phase 1: market config + ticker normalization (appended, TDD) =====
describe('market config + ticker normalization', async () => {
  const core = await import('../js/app-core.js');
  test('MARKETS defines US and India with correct benchmark/suffix', () => {
    assert.equal(core.MARKETS.US.benchmark, '^GSPC');
    assert.equal(core.MARKETS.US.suffix, '');
    assert.equal(core.MARKETS.IN.benchmark, '^NSEI');
    assert.equal(core.MARKETS.IN.benchmarkName, 'NIFTY 50');
    assert.equal(core.MARKETS.IN.suffix, '.NS');
  });
  test('normalizeMarket falls back to US for unknown values', () => {
    assert.equal(core.normalizeMarket('IN'), 'IN');
    assert.equal(core.normalizeMarket('US'), 'US');
    assert.equal(core.normalizeMarket('zz'), 'US');
    assert.equal(core.normalizeMarket(undefined), 'US');
  });
  test('normalizeTicker appends .NS only for bare India symbols', () => {
    assert.equal(core.normalizeTicker('IN', 'reliance'), 'RELIANCE.NS');
    assert.equal(core.normalizeTicker('IN', 'RELIANCE.NS'), 'RELIANCE.NS');
    assert.equal(core.normalizeTicker('IN', 'tcs.bo'), 'TCS.BO');
    assert.equal(core.normalizeTicker('IN', '^NSEI'), '^NSEI');
    assert.equal(core.normalizeTicker('US', 'aapl'), 'AAPL');
    assert.equal(core.normalizeTicker('IN', ''), '');
  });
})

// ===== Mkt Phase 3: market toggle + per-market storage + market-aware analyze (appended, TDD) =====
describe('US/India market toggle (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot(fetchImpl) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') })), notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html declares the market toggle and indianapi provider option', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('id="market-toggle"'));
    assert.ok(html.includes('data-market="US"') && html.includes('data-market="IN"'));
    assert.ok(html.includes('value="indianapi"'));
  });
  test('watchlists are separate per market and the choice persists', async () => {
    const { dom, app } = await boot();
    app.setMarket('US'); app.setWatchlist([{ symbol: 'AAPL' }]);
    app.setMarket('IN');
    assert.equal(app.getWatchlist().length, 0, 'India starts empty');
    app.setWatchlist([{ symbol: 'RELIANCE.NS' }]);
    assert.equal(app.getWatchlist()[0].symbol, 'RELIANCE.NS');
    app.setMarket('US');
    assert.equal(app.getWatchlist()[0].symbol, 'AAPL', 'US list intact');
    assert.equal(dom.window.localStorage.getItem('minervini_market'), 'US');
    assert.ok(JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_IN')).lists.length >= 1);
  });
  test('India analyze appends .NS and uses the NIFTY benchmark', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(typeof url === 'string' ? url : url.url);
      if (url.includes && url.includes('%5ENSEI')) return { ok: true, status: 200, json: async () => fx('chart_GSPC.json') };
      return { ok: true, status: 200, json: async () => fx('chart_AAPL.json') };
    };
    const { dom, app } = await boot(fetchImpl);
    app.setMarket('IN');
    dom.window.document.getElementById('ticker-input').value = 'reliance';
    await app.analyze();
    assert.equal(dom.window.document.getElementById('ticker-input').value, 'RELIANCE.NS');
    assert.ok(calls.some((u) => u.includes('RELIANCE.NS')), 'fetches the .NS symbol');
    assert.ok(calls.some((u) => u.includes('%5ENSEI')), 'fetches the NIFTY benchmark');
  });
  test('pre-market watchlists migrate into US', async () => {
    const { dom, app } = await boot();
    dom.window.localStorage.setItem('minervini_watchlists', JSON.stringify({ version: 3, activeName: 'Default', lists: [{ name: 'Default', items: [{ symbol: 'AAPL' }], subscribers: [] }] }));
    assert.equal(app.getMarket(), 'US');
    assert.equal(app.getWatchlist()[0].symbol, 'AAPL');
  });
});

// ===== MF Phase 3: India mutual fund panel (appended, TDD) =====
describe('India mutual fund panel (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function boot(fetchImpl) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') })), notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  const ok = (b) => ({ ok: true, status: 200, json: async () => b });
  test('index.html declares the MF panel controls', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of ['mf-panel', 'mf-search', 'mf-search-btn', 'mf-results', 'mf-detail']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
  });
  test('MF panel is hidden in US and shown in India', async () => {
    const { dom, app } = await boot();
    const mfp = dom.window.document.getElementById('mf-panel');
    app.setMarket('US');
    assert.equal(mfp.style.display, 'none');
    app.setMarket('IN');
    assert.equal(mfp.style.display, 'block');
  });
  test('search renders fund results; selecting one renders NAV detail + returns', async () => {
    const search = [{ schemeCode: 120716, schemeName: 'UTI Nifty 50 Index Fund - Direct Growth' }];
    const hist = { meta: { scheme_name: 'UTI Nifty 50 Index Fund', fund_house: 'UTI', scheme_category: 'Index' },
      data: [{ date: '11-06-2025', nav: '100' }, { date: '11-06-2026', nav: '120' }] };
    const fetchImpl = async (url) => {
      if (url.includes('/mf/search')) return ok(search);
      if (url.includes('api.mfapi.in/mf/')) return ok(hist);
      return ok(fx('chart_AAPL.json'));
    };
    const { dom, app } = await boot(fetchImpl);
    app.setMarket('IN');
    dom.window.document.getElementById('mf-search').value = 'nifty 50';
    const list = await app.mfSearch();
    assert.equal(list.length, 1);
    assert.match(dom.window.document.getElementById('mf-results').textContent, /UTI Nifty 50/);
    await app.mfSelect(120716, 'UTI Nifty 50 Index Fund');
    const detail = dom.window.document.getElementById('mf-detail').textContent;
    assert.match(detail, /UTI Nifty 50 Index Fund/);
    assert.match(detail, /1Y return/);
    assert.match(detail, /20%/);          // (120-100)/100 over ~1y
    assert.match(detail, /not.*a SEPA buy\/sell signal/i);
  });
  test('empty search shows a no-funds message', async () => {
    const fetchImpl = async (url) => (url.includes('/mf/search') ? ok([]) : ok(fx('chart_AAPL.json')));
    const { dom, app } = await boot(fetchImpl);
    app.setMarket('IN');
    dom.window.document.getElementById('mf-search').value = 'zzzzzz';
    await app.mfSearch();
    assert.match(dom.window.document.getElementById('mf-results').textContent, /No funds found/i);
  });
});

// ===== Sym Phase 1: symbol-search parser (appended, TDD) =====
describe('parseSymbolSearch (ticker type-ahead)', async () => {
  const core = await import('../js/app-core.js');
  const json = { quotes: [
    { symbol: 'AAPL', longname: 'Apple Inc.', exchDisp: 'NASDAQ', quoteType: 'EQUITY' },
    { symbol: 'APLE', shortname: 'Apple Hospitality REIT', exchDisp: 'NYSE', quoteType: 'EQUITY' },
    { symbol: 'RELIANCE.NS', longname: 'Reliance Industries Limited', exchDisp: 'NSE', quoteType: 'EQUITY' },
    { symbol: 'TCS.BO', longname: 'Tata Consultancy Services', exchDisp: 'BSE', quoteType: 'EQUITY' },
    { symbol: 'NIFTYBEES.NS', longname: 'Nippon India ETF Nifty 50 BeES', exchDisp: 'NSE', quoteType: 'ETF' },
    { symbol: 'BTC-USD', shortname: 'Bitcoin USD', quoteType: 'CRYPTOCURRENCY' },
  ] };
  test('US market keeps plain equity/ETF symbols with name + exchange', () => {
    const r = core.parseSymbolSearch(json, 'US');
    assert.deepEqual(r.map((x) => x.symbol), ['AAPL', 'APLE']);
    assert.deepEqual(r[0], { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ' });
  });
  test('India market keeps .NS/.BO equity + ETF symbols', () => {
    const r = core.parseSymbolSearch(json, 'IN');
    assert.deepEqual(r.map((x) => x.symbol).sort(), ['NIFTYBEES.NS', 'RELIANCE.NS', 'TCS.BO']);
  });
  test('non-equity/fund quote types (crypto) are excluded; empty input safe', () => {
    assert.ok(!core.parseSymbolSearch(json, 'US').some((x) => x.symbol === 'BTC-USD'));
    assert.deepEqual(core.parseSymbolSearch(null, 'US'), []);
    assert.deepEqual(core.parseSymbolSearch({ quotes: [] }, 'IN'), []);
  });
})

// ===== Sym Phase 3: ticker type-ahead UI (appended, TDD) =====
describe('ticker type-ahead UI (jsdom)', async () => {
  const { JSDOM } = await import('jsdom');
  const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  const quotes = { quotes: [
    { symbol: 'AAPL', longname: 'Apple Inc.', exchDisp: 'NASDAQ', quoteType: 'EQUITY' },
    { symbol: 'APLE', shortname: 'Apple Hospitality REIT', exchDisp: 'NYSE', quoteType: 'EQUITY' },
  ] };
  async function boot(fetchImpl) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage,
      fetchImpl: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => fx('chart_AAPL.json') })), notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  const ok = (b) => ({ ok: true, status: 200, json: async () => b });
  test('index.html declares the suggestions container', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('id="ticker-suggestions"'));
  });
  test('typing a name shows matching symbols; clicking one fills the ticker box', async () => {
    const fetchImpl = async (url) => (url.includes('/finance/search') ? ok(quotes) : ok(fx('chart_AAPL.json')));
    const { dom, app } = await boot(fetchImpl);
    const doc = dom.window.document;
    const list = await app.searchTickers('apple');
    assert.equal(list.length, 2);
    const box = doc.getElementById('ticker-suggestions');
    assert.match(box.textContent, /AAPL/);
    assert.match(box.textContent, /Apple Inc\./);
    box.querySelector('.ac-item').dispatchEvent(new dom.window.Event('click'));
    assert.equal(doc.getElementById('ticker-input').value, 'AAPL');
  });
  test('no matches shows the valid-ticker error', async () => {
    const fetchImpl = async (url) => (url.includes('/finance/search') ? ok({ quotes: [] }) : ok(fx('chart_AAPL.json')));
    const { dom, app } = await boot(fetchImpl);
    await app.searchTickers('zzzzqqq');
    assert.match(dom.window.document.getElementById('ticker-suggestions').textContent, /Please enter a valid ticker symbol/i);
  });
  test('analyze on an unknown ticker shows the valid-ticker error', async () => {
    const fetchImpl = async (url) => ok(fx('chart_INVALID.json')); // engine throws "not found"
    const { dom, app } = await boot(fetchImpl);
    dom.window.document.getElementById('ticker-input').value = 'NOPElol';
    await app.analyze();
    assert.match(dom.window.document.getElementById('alerts').textContent, /Please enter a valid ticker symbol/i);
  });
})

// ===== Auto-sync to a secret GitHub gist (publish side) =====
describe('auto-sync to GitHub gist (publish side)', async () => {
  const { JSDOM } = await import('jsdom');
  const fxg = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function bootSync() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const calls = [];
    let gistId = null;
    const fetchImpl = async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      if (String(url).startsWith('https://api.github.com/gists')) {
        if (opts.method === 'POST') { gistId = 'GID123'; return { ok: true, status: 201, json: async () => ({ id: gistId, html_url: 'https://gist.github.com/GID123' }) }; }
        return { ok: true, status: 200, json: async () => ({ id: gistId || 'GID123', html_url: 'x' }) };
      }
      let body;
      if (String(url).includes('%5EGSPC')) body = fxg('chart_GSPC.json');
      else if (String(url).includes('fundamentals-timeseries')) body = fxg('fundamentals_AAPL.json');
      else if (String(url).includes('/SPY')) body = fxg('chart_SPY.json');
      else body = fxg('chart_AAPL.json');
      return { ok: true, status: 200, json: async () => body };
    };
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage, fetchImpl, notify: () => {}, autoRefreshMs: 0, syncDebounceMs: 0 });
    const gistCalls = () => calls.filter((c) => c.url.startsWith('https://api.github.com/gists'));
    const flush = () => new Promise((r) => dom.window.setTimeout(r, 8));
    return { dom, app, gistCalls, flush };
  }

  test('index.html exposes the token + sync controls', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of ['gh-token', 'save-gh-token-btn', 'sync-now-btn', 'sync-status']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
  });

  test('no token -> publishSync skips, makes no gist network call', async () => {
    const { app, gistCalls } = await bootSync();
    const r = await app.publishSync();
    assert.equal(r.skipped, true);
    assert.equal(gistCalls().length, 0);
  });

  test('with a token, publishSync creates a secret gist and stores its id', async () => {
    const { dom, app, gistCalls } = await bootSync();
    dom.window.localStorage.setItem('minervini_watchlists_US', JSON.stringify(
      { version: 3, activeName: 'Default', lists: [{ name: 'Default', items: [{ symbol: 'AAPL' }], subscribers: [] }] }));
    app.saveGhToken('ghp_test');
    await app.publishSync();
    const calls = gistCalls();
    assert.ok(calls.length >= 1);
    const last = calls[calls.length - 1];
    assert.equal(last.opts.method, 'POST');
    const body = JSON.parse(last.opts.body);
    assert.equal(body.public, false);                       // secret gist
    assert.ok(body.files['watchlist.us.json']);
    assert.equal(app.getSyncStore().gistId, 'GID123');
  });

  test('once a gist exists, later publishes PATCH the same gist', async () => {
    const { dom, app, gistCalls } = await bootSync();
    dom.window.localStorage.setItem('minervini_watchlists_US', JSON.stringify(
      { version: 3, activeName: 'Default', lists: [{ name: 'Default', items: [{ symbol: 'AAPL' }], subscribers: [] }] }));
    app.saveGhToken('ghp_test');
    await app.publishSync();   // create
    await app.publishSync();   // update
    const methods = gistCalls().map((c) => c.opts.method);
    assert.ok(methods.includes('POST') && methods.includes('PATCH'));
  });

  test('mailing-list emails are published to the gist (PII to secret gist, never the repo)', async () => {
    const { dom, app, gistCalls } = await bootSync();
    dom.window.localStorage.setItem('minervini_watchlists_US', JSON.stringify(
      { version: 3, activeName: 'Default', lists: [{ name: 'Default', items: [{ symbol: 'AAPL' }], subscribers: ['me@x.com'] }] }));
    app.saveGhToken('ghp_test');
    await app.publishSync();
    const body = JSON.parse(gistCalls().pop().opts.body);
    assert.deepEqual(JSON.parse(body.files['mailing.us.json'].content), { Default: ['me@x.com'] });
  });

  test('editing the watchlist with a token configured auto-publishes (no copy/paste)', async () => {
    const { dom, app, gistCalls, flush } = await bootSync();
    app.saveGhToken('ghp_test');
    await flush();
    const before = gistCalls().length;
    dom.window.document.getElementById('ticker-input').value = 'AAPL';
    await app.analyze();
    await app.addCurrentToWatchlist();   // saveCollection -> schedulePublish
    await flush();
    assert.ok(gistCalls().length > before, 'a watchlist edit should trigger an auto-publish');
  });
});

// ===== Market toggle clears analysis + alerts (US/India separation) =====
describe('market toggle clears the dashboard', async () => {
  const { JSDOM } = await import('jsdom');
  const fxm = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  async function bootMkt() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const fetchImpl = async (url) => {
      let body;
      if (String(url).includes('%5EGSPC') || String(url).includes('%5ENSEI')) body = fxm('chart_GSPC.json');
      else if (String(url).includes('fundamentals-timeseries')) body = fxm('fundamentals_AAPL.json');
      else if (String(url).includes('/SPY')) body = fxm('chart_SPY.json');
      else body = fxm('chart_AAPL.json');
      return { ok: true, status: 200, json: async () => body };
    };
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage, fetchImpl, notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }

  test('toggling market clears the analyzed report, inputs, and alert banners', async () => {
    const { dom, app } = await bootMkt();
    const doc = dom.window.document;
    doc.getElementById('ticker-input').value = 'AAPL';
    await app.analyze();
    assert.match(doc.getElementById('report-title').textContent, /AAPL/);
    app.setWatchlist([{ symbol: 'SPY', entryPrice: 1 }]);
    await app.refreshWatchlist();
    assert.match(doc.getElementById('alerts').textContent, /SPY/);

    app.setMarket('IN');   // toggle

    assert.doesNotMatch(doc.getElementById('report-title').textContent, /AAPL/);
    assert.match(doc.getElementById('verdict-entry').textContent, /No analysis yet/i);
    assert.equal(doc.getElementById('ticker-input').value, '');
    assert.equal(doc.getElementById('alerts').textContent.trim(), '');
  });

  test('toggling to the SAME market does not wipe an in-progress analysis', async () => {
    const { dom, app } = await bootMkt();
    const doc = dom.window.document;
    doc.getElementById('ticker-input').value = 'AAPL';
    await app.analyze();
    app.setMarket('US');   // already US -> no-op clear
    assert.match(doc.getElementById('report-title').textContent, /AAPL/);
  });
});

// ===== Data proxy (advanced) setting =====
describe('data proxy setting', async () => {
  const { JSDOM } = await import('jsdom');
  const { getCustomProxy } = await import('../js/data.js');
  async function bootP() {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage, fetchImpl: async () => ({ ok: true, json: async () => ({}) }), notify: () => {}, autoRefreshMs: 0 });
    return { dom, app };
  }
  test('index.html exposes the proxy controls', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of ['data-proxy', 'save-proxy-btn', 'clear-proxy-btn', 'proxy-status']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
  });
  test('saving a proxy persists it and activates it in the data layer; clearing restores defaults', async () => {
    const { app } = await bootP();
    app.saveDataProxy('https://w.dev/?url={url}');
    assert.equal(app.getDataProxy(), 'https://w.dev/?url={url}');
    assert.equal(getCustomProxy(), 'https://w.dev/?url={url}');
    app.saveDataProxy('');
    assert.equal(app.getDataProxy(), '');
    assert.equal(getCustomProxy(), null);
  });
  test('a saved proxy is applied automatically on app start', async () => {
    const { JSDOM } = await import('jsdom');
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    dom.window.localStorage.setItem('minervini_proxy', 'https://mine.dev/?url={url}');
    const { initApp } = await import('../js/app.js');
    initApp({ document: dom.window.document, storage: dom.window.localStorage, fetchImpl: async () => ({ ok: true, json: async () => ({}) }), notify: () => {}, autoRefreshMs: 0 });
    assert.equal(getCustomProxy(), 'https://mine.dev/?url={url}');
    // cleanup global
    const { setCustomProxy } = await import('../js/data.js');
    setCustomProxy(null);
  });
});

// ===== Restore watchlists from the secret gist (persistence across local wipes) =====
describe('restore from GitHub gist', async () => {
  const { JSDOM } = await import('jsdom');
  const { GIST_DESCRIPTION } = await import('../js/sync.js');
  const fxr = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  const GID = 'GID777';
  const usWatchlist = { version: 3, activeName: 'Growth', lists: [
    { name: 'Growth', items: [{ symbol: 'AAPL' }, { symbol: 'NVDA' }], schedule: { mode: 'default' } },
  ] };
  const usMailing = { Growth: ['me@x.com'] };
  function gistBody() {
    return { id: GID, description: GIST_DESCRIPTION, files: {
      'watchlist.us.json': { content: JSON.stringify(usWatchlist) },
      'mailing.us.json': { content: JSON.stringify(usMailing) },
    } };
  }
  async function bootR({ withToken = true, withGistId = true } = {}) {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dom = new JSDOM(html, { url: 'https://example.test/', pretendToBeVisual: true });
    if (withToken) dom.window.localStorage.setItem('minervini_gh_token', 'ghp_x');
    if (withGistId) dom.window.localStorage.setItem('minervini_sync', JSON.stringify({ gistId: GID }));
    const fetchImpl = async (url, opts = {}) => {
      const u = String(url);
      if (u === 'https://api.github.com/gists?per_page=100') return { ok: true, status: 200, json: async () => [gistBody()] };
      if (u.startsWith('https://api.github.com/gists/')) return { ok: true, status: 200, json: async () => gistBody() };
      if (u.startsWith('https://api.github.com/gists')) return { ok: true, status: 200, json: async () => ({ id: GID }) }; // POST/PATCH
      let body; if (u.includes('%5EGSPC')) body = fxr('chart_GSPC.json'); else if (u.includes('fundamentals-timeseries')) body = fxr('fundamentals_AAPL.json'); else body = fxr('chart_AAPL.json');
      return { ok: true, status: 200, json: async () => body };
    };
    const { initApp } = await import('../js/app.js');
    const app = initApp({ document: dom.window.document, storage: dom.window.localStorage, fetchImpl, notify: () => {}, autoRefreshMs: 0, syncDebounceMs: 0 });
    return { dom, app };
  }

  test('index.html exposes a Restore button', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('id="restore-sync-btn"'), 'missing #restore-sync-btn');
  });

  test('restoreFromGist rebuilds the US collection (items + subscribers + schedule) into localStorage', async () => {
    const { dom, app } = await bootR();
    const r = await app.restoreFromGist();
    assert.ok(r.restored >= 1, JSON.stringify(r));
    const col = JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_US'));
    assert.equal(col.activeName, 'Growth');
    assert.deepEqual(col.lists[0].items.map((i) => i.symbol), ['AAPL', 'NVDA']);
    assert.deepEqual(col.lists[0].subscribers, ['me@x.com']);
    assert.deepEqual(col.lists[0].schedule, { mode: 'default' });
  });

  test('restoreFromGist discovers the gist id by token when none is stored', async () => {
    const { dom, app } = await bootR({ withToken: true, withGistId: false });
    const r = await app.restoreFromGist();
    assert.ok(r.restored >= 1, JSON.stringify(r));
    assert.equal(JSON.parse(dom.window.localStorage.getItem('minervini_sync')).gistId, GID);
  });

  test('restoreFromGist without a token reports no-token and writes nothing', async () => {
    const { dom, app } = await bootR({ withToken: false, withGistId: false });
    const r = await app.restoreFromGist({ silent: true });
    assert.equal(r.error, 'no-token');
    assert.equal(dom.window.localStorage.getItem('minervini_watchlists_US'), null);
  });

  test('hasAnyLocalData is false on a fresh store, true once a list has items', async () => {
    const { app } = await bootR({ withToken: false, withGistId: false });
    assert.equal(app.hasAnyLocalData(), false);
    app.setWatchlist([{ symbol: 'AAPL' }]);
    assert.equal(app.hasAnyLocalData(), true);
  });

  test('auto-restore: pasting a token when local is empty pulls the gist (no manual click)', async () => {
    const { dom, app } = await bootR({ withToken: false, withGistId: true });
    assert.equal(app.hasAnyLocalData(), false);
    dom.window.document.getElementById('gh-token').value = 'ghp_fresh';
    dom.window.document.getElementById('save-gh-token-btn').dispatchEvent(new dom.window.Event('click'));
    await new Promise((r) => dom.window.setTimeout(r, 15));
    const col = JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_US'));
    assert.ok(col && col.lists[0].items.length === 2, 'expected auto-restore to populate the US list');
  });

  test('does NOT auto-restore (overwrite) when local already has data', async () => {
    const { dom, app } = await bootR({ withToken: false, withGistId: true });
    app.setWatchlist([{ symbol: 'TSLA' }]); // local data present (list name Default)
    dom.window.document.getElementById('gh-token').value = 'ghp_fresh';
    dom.window.document.getElementById('save-gh-token-btn').dispatchEvent(new dom.window.Event('click'));
    await new Promise((r) => dom.window.setTimeout(r, 15));
    const col = JSON.parse(dom.window.localStorage.getItem('minervini_watchlists_US'));
    assert.ok(col.lists.some((l) => l.items.some((i) => i.symbol === 'TSLA')), 'local TSLA must be preserved');
  });
});
