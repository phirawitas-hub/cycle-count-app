'use strict';
// What a menu shows must not depend on the menus opened before it, on an earlier language or on another user of the device.
// The page's own code runs here: every top-level name is taken from index.html on first use. Only the screen and the server are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { IDBFactory } = require('fake-indexeddb');
const { inlineScripts } = require('./production-harness.cjs');
const { packet } = require('./fixtures/packed-answer-v292.cjs');

const defined = new Map();
for (const { source } of inlineScripts()) {
  for (const m of source.matchAll(/^(?:(?:async )?function ([\w$]+)\(|(?:const|let|var) ([\w$]+)\s*([=;,]))/gm)) defined.set(m[1] || m[2], { source, at: m.index, fn: Boolean(m[1]), empty: m[3] === ';' });
}
function codeOf(entry) {
  if (entry.code) return entry.code;
  const { source, at, fn } = entry, ends = fn ? /(?:^\}|\})[;\t ]*\r?$/gm : /;/g; ends.lastIndex = at;
  for (let end; (end = ends.exec(source));) {
    const code = source.slice(at, end.index + 1);
    try { new vm.Script(fn ? `(${code})` : code); return (entry.code = code); } catch (error) { if (error.name !== 'SyntaxError') throw error; }
  }
  throw new Error('cannot isolate a page function');
}

const SESSION = 'session-1', at = (day, hour) => `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00+00:00`;
const work = (n, status) => ({ id: `w${n}`, session_id: SESSION, location_id: `l${n}`, assigned_to: 'user', status, assigned_at: at(1, 1), created_at: at(1, 1), counter_r2_id: null, counter_r3_id: null, wms_closed_at: null, wms_closed_by: null });
const stock = (n, oh) => ({ id: `s${n}`, session_id: SESSION, created_at: at(1, 0), location_id: `l${n}`, item_id: `i${n}`, onhand_qty: oh, al_qty: null });
const count = (n, round, qty, time) => ({ id: `c${n}${round}`, assignment_id: `w${n}`, item_id: `i${n}`, round, count_qty: qty, counted_by: 'user', counted_at: time, actual_counter_name: 'สมชาย', type_issue: null, remark: null, photo_url: null });
const lpn = (n, qty) => ({ id: `d${n}`, session_id: SESSION, location_id: `l${n}`, item_id: `i${n}`, license_plate: `LP-${n}`, lot: `LOT-${n}`, inventory_status: 'Good', qty, uom: 'EA' });
// Job 2 was recounted on 20 December, which is 21 December in Bangkok; job 3 has no OH in stock but does have an LPN.
const ROWS = {
  assignments: [work(1, 'completed'), work(2, 'round2_done'), work(3, 'pending')], snapshots: [stock(1, 5), stock(2, 10), stock(3, 0)],
  counts: [count(1, 1, 5, at(18, 3)), count(2, 1, 8, at(18, 4)), count(2, 2, 9, at(20, 20))], approvals: [], audit: [], details: [lpn(1, 5), lpn(2, 10), lpn(3, 4)],
  jobs: [{ id: 'j', session_id: SESSION, job_code: 'JOB-1', assigned_to: 'user', status: 'pending', job_no: 1 }], job_items: [1, 2, 3].map(n => ({ id: `ji${n}`, session_id: SESSION, job_id: 'j', location_id: `l${n}`, item_id: `i${n}`, sort_order: n })),
  found: [], paper: [], items: [1, 2, 3].map(n => ({ id: `i${n}`, code: `ITEM-${n}`, description: 'd', uom: 'EA', category: 'FG' })), locations: [1, 2, 3].map(n => ({ id: `l${n}`, code: `A-${n}`, zone: 'A', area: null, row_no: '1', level: 'A' })),
  profiles: [{ id: 'user', name: 'ผู้ใช้' }], remarks: [], master: [], settings: [['plan_location_v1', { zones: [{ id: 'A', plan: 3 }] }], ['warehouse_layout_v1', { version: 1 }]].map(([key, value]) => ({ id: key, key, value })),
};
const JOBS_FOR = ['layout', 'tracker', 'detail'];
// Whoever saves after revision 30 corrects the recount of job 2 to the OH.
const rowsAt = revision => ({ ...ROWS, counts: ROWS.counts.map(row => row.id === 'c22' && revision > 30 ? { ...row, count_qty: 10 } : row) });

function browser() {
  const store = () => { const m = new Map(); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), key: i => [...m.keys()][i] ?? null, get length() { return m.size; } }; };
  return { indexedDB: new IDBFactory(), localStorage: store(), sessionStorage: store() };
}
function openPage({ device = browser(), language = 'th', from = '', to = '', server = { revision: 30 }, signOut = async () => ({}) } = {}) {
  const idle = [], painted = [], reads = [], nothing = () => {}, screen = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const node = () => ({ classList: { add: nothing, remove: nothing, toggle: nothing, contains: () => false }, style: { setProperty: nothing, removeProperty: nothing }, dataset: {}, querySelector: () => null, querySelectorAll: () => [], appendChild: nothing, setAttribute: nothing, getAttribute: () => null, removeAttribute: nothing, addEventListener: nothing, remove: nothing });
  const version = tab => ({ schema_version: 1, read_contract: tab === 'wms' ? 'wms-candidates-v1' : null, actor_id: 'user', actor_role: 'admin', session_id: SESSION, tab, revision: server.revision, catalog_revision: 4, generated_at: at(25, 0) });
  const rpc = async (name, p) => {
    await server.gate;
    const since = p.p_since_revision, same = since === server.revision && p.p_since_catalog === 4, delta = !same && since !== null && !server.many;
    if (name === 'get_management_view_version_v271') return { ...version(p.p_tab), unchanged: true };
    if (name !== 'get_management_read_bundle_v292') throw new Error(`unexpected read ${name}`);
    reads.push(`${p.p_tab} ${same ? 'same' : delta ? 'changes' : 'all'}`);
    if (same) return { ...version(p.p_tab), unchanged: true, delta: false, location_ids: [] };
    if (server.packed) return packet({ actor_id: 'user', session_id: SESSION, tab: p.p_tab });
    const all = rowsAt(server.revision);
    // As the database function does: every LPN only for "all work"; elsewhere only where stock has to be recovered.
    const rows = { ...all, details: ROWS.details.filter(row => p.p_tab === 'tracker' || row.location_id === 'l1'), jobs: JOBS_FOR.includes(p.p_tab) ? ROWS.jobs : [], job_items: JOBS_FOR.includes(p.p_tab) ? ROWS.job_items : [],
      settings: ROWS.settings.filter(row => p.p_tab === 'layout' || (p.p_tab === 'summary' && row.key === 'plan_location_v1')) };
    if (delta) for (const [key, list] of Object.entries(rows)) rows[key] = list.filter(row => row.assignment_id ? row.assignment_id === 'w2' : !['assignments', 'snapshots', 'details', 'job_items'].includes(key) || row.location_id === 'l2');
    return { ...version(p.p_tab), unchanged: false, delta, location_ids: delta ? ['l2'] : [], rules: { max_rounds: 3, repeat_match_action: 'recount' }, ...rows, row_counts: Object.fromEntries(Object.entries(rows).map(([name, list]) => [name, list.length])) };
  };
  const table = name => { const q = {}; for (const f of ['select', 'order', 'eq', 'in', 'or', 'range', 'limit', 'abortSignal']) q[f] = () => q; let one = false; q.maybeSingle = () => { one = true; return q; };
    q.then = (ok, bad) => Promise.resolve().then(() => { const rows = { count_sessions: [{ id: SESSION, name: 'รอบ', status: 'active', max_rounds: 3, repeat_match_action: 'recount' }], app_settings: ROWS.settings }[name] || []; return { data: one ? rows[0] || null : rows, error: null }; }).then(ok, bad); return q; };
  const page = Object.assign(Object.create(null), device, {
    console: { log: nothing, info: nothing, warn: nothing, error: nothing }, document: { ...node(), body: node(), documentElement: node(), getElementById: () => null, createElement: node, hidden: false },
    navigator: { onLine: true, userAgent: 'test' }, location: { href: 'https://x.test/', hostname: 'x.test' }, requestAnimationFrame: () => 0, cancelAnimationFrame: nothing, requestIdleCallback: fn => idle.push(fn),
    setInterval: () => 0, clearInterval: nothing, addEventListener: nothing, matchMedia: () => ({ matches: false }), alert: text => { throw new Error(text); }, Q: () => null, cnt: () => screen,
    S: { page: 'sv-dash', _dashTab: 'summary', _dashSid: SESSION }, _dashTab: 'summary', _navStack: [], me: { id: 'user' }, prof: { role: 'admin', name: 'ผู้ใช้' }, selectedDateFrom: from, selectedDateTo: to, _activeUiLanguage: language,
    sb: { from: table, auth: { signOut }, rpc: (name, p) => { const run = rpc(name, JSON.parse(JSON.stringify(p))).then(data => ({ data: JSON.parse(JSON.stringify(data)), error: null })); run.abortSignal = () => run; return run; } },
    paintDashboardView: (tab, cache) => { painted.push(cache); return true; }, startPageLoadingVisual: () => 1, renderPageLoadError: error => { throw error; }, renderDashboardDeferredV265: () => { throw new Error('gave up'); },
  });
  for (const name of ['finishPageLoadingVisual', 'failPageLoadingVisual', 'updateDashboardNavigationUi', 'stopWarehouseLayoutLiveSync', 'startWarehouseLayoutLiveSync', 'refreshWarehouseLayoutRuntime', 'scheduleTabletViewportLayout',
    'disconnectTabletAccuracyLayoutGuard', 'touchPageLoadingProgressV290', 'stopWarehouseLayoutRealtimeSync', 'stopLoginSessionGuard', 'closeCountOfflineV279']) page[name] = nothing;
  const scope = new Proxy(page, {
    has: (_t, name) => typeof name === 'string' && name !== '__scope', set: (t, name, value) => { t[name] = value; return true; },
    get(t, name) {
      if (name in t || typeof name !== 'string') return t[name];
      const entry = defined.get(name); if (!entry) return globalThis[name];
      t[name] = undefined; if (entry.empty) return undefined;
      const code = codeOf(entry);
      return (t[name] = new Function('__scope', entry.fn ? `with(__scope){return (${code}\n)}` : `with(__scope){return (function(){${code.replace(/^\w+/, 'var')}\nreturn ${name}})()}`)(scope));
    },
  });
  page.window = scope;
  const ready = async () => { while (idle.length) idle.shift()({}); await new Promise(done => setTimeout(done, 15)); };
  return { scope, device, ready, reads, async open(tab) {
    painted.length = 0; scope.openDashboardMenu(tab); await scope._dashboardLoadInFlight; await new Promise(setImmediate);
    const shown = painted.at(-1); assert.ok(shown, `${tab} painted nothing`);
    return JSON.parse(JSON.stringify({ html: shown.views[tab], rows: tab === 'tracker' ? scope._workTrackerRows : null, layout: tab === 'layout' ? scope._warehouseLayoutSessionData : null, executive: shown.executiveData || null },
      (key, value) => value instanceof Map ? [...value] : value instanceof Set ? [...value] : ['loadedAt', 'generated_at', 'generatedAt'].includes(key) ? undefined : value));
  } };
}

test('a menu shows the same as when it is opened first, after any other menus and after a reload', async () => {
  const direct = {};
  for (const tab of ['tracker', 'layout', 'executive', 'log', 'team', 'summary']) direct[tab] = await openPage().open(tab);
  assert.deepEqual(direct.tracker.rows.map(row => row.lpnList), ['LP-1', 'LP-2', 'LP-3']);
  for (const order of ['tracker layout tracker', 'tracker executive layout tracker', 'tracker log layout tracker', 'executive layout tracker layout', 'tracker RELOAD layout tracker', 'summary tracker team layout log tracker', 'layout RELOAD tracker layout']) {
    let page = openPage(), before = '';
    for (const step of order.split(' ')) {
      if (step === 'RELOAD') { await page.ready(); page = openPage({ device: page.device }); } else assert.deepEqual(await page.open(step), direct[step], `${before}> ${step}`);
      before += step + ' ';
    }
  }
});

test('after someone saves, a menu reads only the change, and nothing that another menu already holds', async () => {
  const sorted = value => Array.isArray(value) ? value.map(sorted).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sorted(item)])) : value;
  const before = {}, after = {};
  for (const tab of ['tracker', 'layout', 'team', 'summary']) { before[tab] = sorted(await openPage().open(tab)); after[tab] = sorted(await openPage({ server: { revision: 31 } }).open(tab)); }
  assert.notDeepEqual(before.tracker, after.tracker);
  for (const [order, reads] of [
    ['summary team SAVE summary team', 'summary all, summary changes'], ['summary team SAVE team', 'summary all, summary changes'],
    ['tracker SAVE layout CHECK', 'tracker all, tracker changes, layout same'], ['tracker layout SAVE CHECK', 'tracker all, tracker same, layout changes'],
    // So many saves that the server can only send everything: the menu with the newest rows is asked, not the first one listed.
    ['summary MANY tracker team', 'summary all, tracker all'], ['team summary MANY team FILTER team', 'team all, summary all, team all, team same']]) {
    const server = { revision: 30 }, page = openPage({ server }); let shown = before;
    for (const step of order.split(' ')) {
      if (step === 'SAVE' || step === 'MANY') { server.revision = 31; server.many = step === 'MANY'; shown = after; }
      else if (step === 'FILTER') page.scope.invalidateDashboardCache();
      else if (step === 'CHECK') assert.equal((await page.scope.fetchWarehouseLayoutLiveSessionData(SESSION, 'รอบ'))._revisionV263, 31);
      else assert.deepEqual(sorted(await page.open(step)), shown[step], `${order}: ${step}`);
    }
    assert.equal(page.reads.join(', '), reads, order);
  }
});

test('labels follow the language that is chosen now', async () => {
  for (const [first, then] of [['th', 'en'], ['en', 'th']]) {
    const page = openPage({ language: first }); await page.open('tracker'); page.scope._activeUiLanguage = then;
    assert.deepEqual((await page.open('tracker')).rows.map(row => row.statusLabel), (await openPage({ language: then }).open('tracker')).rows.map(row => row.statusLabel));
  }
});

test('a day with only a recount opens the executive view, and "all work" lists the work of that day in Bangkok', async () => {
  const day = { from: '2026-12-21', to: '2026-12-21' };
  assert.ok((await openPage(day).open('executive')).html);
  const listed = async range => { const page = openPage(range); await page.open('tracker'); return page.scope.getFilteredWorkTrackerRows().map(row => row.location); };
  assert.deepEqual(await listed(day), ['A-2']);
  assert.deepEqual(await listed({ from: '2026-12-18', to: '2026-12-20' }), ['A-1']);
  assert.deepEqual(await listed({ from: '2026-12-18', to: '2026-12-21' }), ['A-1', 'A-2']);
  assert.deepEqual(await listed({}), ['A-1', 'A-2', 'A-3']);
});

const savedRows = async device => { const request = device.indexedDB.open('cycle_count_read_cache_v291', 1); await new Promise(done => { request.onsuccess = done; request.onupgradeneeded = () => request.result.createObjectStore('blobs', { keyPath: 'key' }); });
    const all = request.result.transaction('blobs').objectStore('blobs').getAll(); await new Promise(done => { all.onsuccess = done; }); return all.result; };

test('rows are not saved on the device after their user signed out', async () => {
  const saved = async device => (await savedRows(device)).length;
  const stayed = openPage(); await stayed.open('tracker'); await stayed.ready(); assert.equal(await saved(stayed.device), 1);
  const left = openPage(); await left.open('tracker'); await left.scope.clearLocalAuthSession({ explicitLogout: true }); await left.ready(); assert.equal(await saved(left.device), 0);
  assert.equal(left.scope._managementRawCacheV263.size, 0); // nor kept in memory
  // The menu is still loading: its rows arrive, and would be saved, while the sign-in is being closed.
  let arrive; const server = { revision: 30, gate: new Promise(done => { arrive = done; }) };
  const late = openPage({ server, signOut: async () => { arrive(); await late.ready(); await late.ready(); return {}; } });
  late.scope.openDashboardMenu('tracker'); late.scope._dashboardLoadInFlight?.catch(() => {});
  await late.scope.clearLocalAuthSession({ explicitLogout: true }); await late.ready();
  assert.deepEqual(late.reads, ['tracker all']); assert.equal(await saved(late.device), 0); assert.equal(late.scope._managementRawCacheV263.size, 0);
});

test('a packed answer is kept on the device and gives the same rows after a reload', async () => {
  const first = openPage({ server: { revision: 30, packed: true } }), shown = await first.open('tracker'); await first.ready();
  assert.equal(shown.rows.length, 2); assert.deepEqual((await savedRows(first.device)).map(row => row.payload.wire_format), ['columns-v2']); // as it was sent
  const again = openPage({ device: first.device, server: { revision: 30, packed: true } });
  assert.deepEqual(await again.open('tracker'), shown); assert.deepEqual(again.reads, ['tracker same']);
});
