// Tests for js/sync.js — written BEFORE the module (TDD).
// Covers gist payload building, API URL/headers, publish (create vs update),
// reading/parsing gist files, and the email-job source-preference helpers.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  GIST_FILE, buildGistFiles, gistApiUrl, publishGist, parseGistFiles,
  readGistFiles, selectWatchlistSource, selectMailingSource,
} from '../js/sync.js';
import { emptyCollection, createWatchlist, setActiveItems, addSubscriber } from '../js/app-core.js';

function colWith(items, subs = []) {
  let c = emptyCollection();                 // has a "Default" list
  c = setActiveItems(c, items);
  for (const e of subs) c = addSubscriber(c, c.activeName, e);
  return c;
}

describe('buildGistFiles', () => {
  test('emits watchlist + mailing files per provided market, content is valid JSON', () => {
    const US = colWith([{ symbol: 'AAPL' }, { symbol: 'MSFT', entryPrice: 100 }], ['a@x.com']);
    const files = buildGistFiles({ US });
    assert.ok(files[GIST_FILE.watchlistUS] && files[GIST_FILE.mailingUS]);
    const wl = JSON.parse(files[GIST_FILE.watchlistUS].content);
    assert.equal(wl.version, 3);
    assert.equal(wl.lists[0].items.length, 2);
    const ml = JSON.parse(files[GIST_FILE.mailingUS].content);
    assert.deepEqual(ml[US.activeName], ['a@x.com']);
  });
  test('only includes markets that are supplied', () => {
    const files = buildGistFiles({ US: colWith([{ symbol: 'AAPL' }]) });
    assert.ok(!(GIST_FILE.watchlistIN in files));
    assert.ok(!(GIST_FILE.mailingIN in files));
  });
  test('mailing file is an empty object when there are no subscribers (respected, not omitted-to-undefined)', () => {
    const files = buildGistFiles({ US: colWith([{ symbol: 'AAPL' }]) });
    assert.deepEqual(JSON.parse(files[GIST_FILE.mailingUS].content), {});
  });
});

describe('gistApiUrl', () => {
  test('collection vs single-gist endpoints', () => {
    assert.equal(gistApiUrl(), 'https://api.github.com/gists');
    assert.equal(gistApiUrl('abc123'), 'https://api.github.com/gists/abc123');
  });
});

describe('publishGist', () => {
  function fakeFetch(captured, { ok = true, status = 200, id = 'gist1' } = {}) {
    return async (url, opts) => {
      captured.url = url; captured.opts = opts;
      return { ok, status, json: async () => (ok ? { id, html_url: `https://gist.github.com/${id}` } : { message: 'bad' }) };
    };
  }
  test('no gistId -> POST create with public:false and auth header; returns id', async () => {
    const cap = {};
    const files = buildGistFiles({ US: colWith([{ symbol: 'AAPL' }]) });
    const out = await publishGist({ token: 'tok', files, fetchImpl: fakeFetch(cap) });
    assert.equal(out.id, 'gist1');
    assert.equal(cap.url, 'https://api.github.com/gists');
    assert.equal(cap.opts.method, 'POST');
    assert.match(cap.opts.headers.Authorization, /tok/);
    const body = JSON.parse(cap.opts.body);
    assert.equal(body.public, false);
    assert.ok(body.files[GIST_FILE.watchlistUS]);
  });
  test('with gistId -> PATCH update to /gists/{id}, no public flag needed', async () => {
    const cap = {};
    const files = buildGistFiles({ US: colWith([{ symbol: 'AAPL' }]) });
    await publishGist({ token: 'tok', gistId: 'abc', files, fetchImpl: fakeFetch(cap, { id: 'abc' }) });
    assert.equal(cap.url, 'https://api.github.com/gists/abc');
    assert.equal(cap.opts.method, 'PATCH');
  });
  test('missing token throws (never silently no-ops)', async () => {
    await assert.rejects(() => publishGist({ files: {}, fetchImpl: async () => ({}) }), /token/i);
  });
  test('API error surfaces the GitHub message', async () => {
    const cap = {};
    await assert.rejects(
      () => publishGist({ token: 't', files: {}, fetchImpl: fakeFetch(cap, { ok: false, status: 403 }) }),
      /403|bad/
    );
  });
});

describe('parseGistFiles / readGistFiles', () => {
  const gistJson = {
    files: {
      'watchlist.us.json': { content: JSON.stringify({ version: 3, activeName: 'Default', lists: [{ name: 'Default', items: [{ symbol: 'AAPL' }] }] }) },
      'mailing.us.json': { content: JSON.stringify({ Default: ['a@x.com'] }) },
      'notes.txt': { content: 'not json' },
    },
  };
  test('parseGistFiles parses JSON files, skips non-JSON', () => {
    const m = parseGistFiles(gistJson);
    assert.ok(m['watchlist.us.json'].lists);
    assert.deepEqual(m['mailing.us.json'], { Default: ['a@x.com'] });
    assert.ok(!('notes.txt' in m));
  });
  test('readGistFiles GETs /gists/{id} and returns the parsed map', async () => {
    let calledUrl = null;
    const fetchImpl = async (url) => { calledUrl = url; return { ok: true, status: 200, json: async () => gistJson }; };
    const m = await readGistFiles('gid', { fetchImpl });
    assert.equal(calledUrl, 'https://api.github.com/gists/gid');
    assert.ok(m['watchlist.us.json']);
  });
  test('readGistFiles throws a clear error on 404', async () => {
    const fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await assert.rejects(() => readGistFiles('missing', { fetchImpl }), /404/);
  });
});

describe('email-job source preference (gist first, committed/env as backup)', () => {
  const gistWl = { version: 3, activeName: 'Default', lists: [{ name: 'Default', items: [{ symbol: 'NVDA' }] }] };
  const committedWl = { version: 3, activeName: 'Default', lists: [{ name: 'Default', items: [{ symbol: 'AAPL' }] }] };
  test('watchlist: prefer gist when it has a lists array', () => {
    assert.equal(selectWatchlistSource(gistWl, committedWl), gistWl);
  });
  test('watchlist: fall back to committed when gist file absent/garbage', () => {
    assert.equal(selectWatchlistSource(undefined, committedWl), committedWl);
    assert.equal(selectWatchlistSource({ nope: 1 }, committedWl), committedWl);
  });
  test('watchlist: an intentionally-empty gist list (lists:[]) is respected over committed', () => {
    const emptyGist = { version: 3, activeName: 'Default', lists: [] };
    assert.equal(selectWatchlistSource(emptyGist, committedWl), emptyGist);
  });
  test('mailing: prefer gist object including an empty {} (means no subscribers)', () => {
    assert.deepEqual(selectMailingSource({}, { Default: ['old@x.com'] }), {});
    assert.deepEqual(selectMailingSource({ A: ['n@x.com'] }, {}), { A: ['n@x.com'] });
  });
  test('mailing: fall back to env when gist file absent', () => {
    assert.deepEqual(selectMailingSource(undefined, { Default: ['e@x.com'] }), { Default: ['e@x.com'] });
  });
});

// ===== Restore-from-gist helpers (persistence across local wipes) — TDD =====
import { findSyncGist, mergeGistToCollection, listGists, discoverGistId, GIST_DESCRIPTION } from '../js/sync.js';

describe('findSyncGist', () => {
  test('matches our gist by description', () => {
    const gists = [{ id: 'x', description: 'other', files: {} }, { id: 'ours', description: GIST_DESCRIPTION, files: {} }];
    assert.equal(findSyncGist(gists), 'ours');
  });
  test('matches by our known filenames when description differs', () => {
    const gists = [{ id: 'nope', description: 'random', files: { 'a.txt': {} } },
                   { id: 'byfile', description: 'edited', files: { 'watchlist.us.json': {}, 'mailing.us.json': {} } }];
    assert.equal(findSyncGist(gists), 'byfile');
  });
  test('returns null when no gist matches / bad input', () => {
    assert.equal(findSyncGist([{ id: 'z', description: 'x', files: { 'readme.md': {} } }]), null);
    assert.equal(findSyncGist(null), null);
  });
});

describe('mergeGistToCollection', () => {
  test('merges public watchlist (items+schedule) with mailing subscribers into a full collection', () => {
    const wl = { version: 3, activeName: 'Growth', lists: [
      { name: 'Growth', items: [{ symbol: 'AAPL' }, { symbol: 'MSFT', entryPrice: 100 }], schedule: { mode: 'default' } },
      { name: 'Income', items: [{ symbol: 'SCHD' }] },
    ] };
    const mail = { Growth: ['me@x.com', 'you@x.com'] };
    const col = mergeGistToCollection(wl, mail);
    assert.equal(col.activeName, 'Growth');
    assert.equal(col.lists.length, 2);
    assert.deepEqual(col.lists[0].subscribers, ['me@x.com', 'you@x.com']);
    assert.deepEqual(col.lists[0].items.map((i) => i.symbol), ['AAPL', 'MSFT']);
    assert.deepEqual(col.lists[0].schedule, { mode: 'default' });
    assert.deepEqual(col.lists[1].subscribers, []); // no mailing entry -> empty
  });
  test('returns null for a non-collection input', () => {
    assert.equal(mergeGistToCollection(null, {}), null);
    assert.equal(mergeGistToCollection({ nope: 1 }, {}), null);
  });
});

describe('listGists / discoverGistId', () => {
  test('listGists GETs the authenticated gists endpoint with the token', async () => {
    let seen = null;
    const fetchImpl = async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200, json: async () => [{ id: 'g1' }] }; };
    const out = await listGists('tok', { fetchImpl });
    assert.match(seen.url, /api\.github\.com\/gists/);
    assert.match(seen.opts.headers.Authorization, /tok/);
    assert.deepEqual(out, [{ id: 'g1' }]);
  });
  test('discoverGistId finds our gist id from the list', async () => {
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => [
      { id: 'a', description: 'x', files: {} },
      { id: 'ours', description: GIST_DESCRIPTION, files: {} },
    ] });
    assert.equal(await discoverGistId('tok', { fetchImpl }), 'ours');
  });
  test('discoverGistId returns null when none found', async () => {
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => [] });
    assert.equal(await discoverGistId('tok', { fetchImpl }), null);
  });
  test('listGists requires a token', async () => {
    await assert.rejects(() => listGists('', { fetchImpl: async () => ({}) }), /token/i);
  });
});
