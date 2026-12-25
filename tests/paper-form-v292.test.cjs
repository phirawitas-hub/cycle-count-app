'use strict';
// Paper form: rows of one Session never appear under another, a slow database does not close it, typed counts are not lost silently.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { productionContext, deferred } = require('./production-harness.cjs');

const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' };
const rowsOf = sid => ({ assignments: [{ id: `work-${sid}`, session_id: sid, location_id: `loc-${sid}`, status: 'pending' }],
  stock_snapshot: [{ id: `snap-${sid}`, session_id: sid, location_id: `loc-${sid}`, item_id: 'item', onhand_qty: 5, locations: { code: `LOC-${sid}`, zone: 'Z', row_no: '1', level: 'A' }, items: { code: 'ITEM', description: 'd', inventory_type: 'Good', uom: 'EA' } }],
  stock_snapshot_detail: [], paper_form_counts: [], items: [] });
const bundleOf = sid => ({ assignments: rowsOf(sid).assignments, snapshots: rowsOf(sid).stock_snapshot, details: [], counts: [], items: [] });
const same = value => value;

function form({ sessionId = 'A', bundle, dirty = [], confirm = () => true, failing = null, saving = false, types = { data: [], error: null }, tables = null } = {}) {
  const log = { pages: [], painted: 0, asked: 0, notices: [], shells: 0 }, panel = { innerHTML: '' }, select = { value: 'chosen' };
  const context = productionContext(['paperFormMayDiscardV292', 'refreshPaperFormV292', 'paperFormSessionChanged', 'readPaperFormBundleV292', 'loadPaperFormSessionRows', 'managementRowsV263', 'isStatementTimeoutErrorV264'], {
    S: { page: 'ad-form-count' }, paperFormIsAdmin: () => true, home: () => '', go() {}, Q: id => id === 'afc-v11-panel' ? panel : id === 'afc-session' ? select : null, uiCopy: same, uiLocale: () => 'en-US', escapeWmsText: same,
    confirm: text => { log.asked++; log.text = text; return confirm(); }, showActionSuccessToast: text => log.notices.push(text), renderPaperFormShell() { log.shells++; }, refreshPaperFormCounterBar() {}, paperFormRefreshFilterOptions() {}, renderPaperFormGrid() { log.painted++; },
    paperFormNumber: value => value == null ? null : Number(value), paperFormRowKeyForSnapshot: (sid, snapshot) => `${sid}:${snapshot.id}`, paperFormLocationParts: () => ({}), paperFormFillLocationParts: same, paperFormSortRows: same,
    fetchPaperFormInventoryTypesV292: async () => types, fetchBackupRowsByValues: async () => { log.pages.push('count_records'); return tables?.count_records || []; }, loadManagementBundleV263: bundle,
    fetchPagedSupabaseRows: async (table, _columns, build) => { let sid = null; const query = { eq: (_c, value) => { sid = value; return query; }, order: () => query }; build(query); if (table !== 'paper_form_counts') log.pages.push(table);
      return failing === table ? { data: null, error: TIMEOUT } : { data: tables?.[table] || rowsOf(sid)[table], error: null }; },
    _paperFormState: { sessions: [], locations: [], counters: [], remarks: [], rows: [], systemCounts: new Map(), sessionId, filters: {}, selectedCounters: { 1: [], 2: [], 3: [] }, dirty: new Set(dirty), dirtyFields: new Map(), page: 1, pageSize: 200, busy: false, saving, loadError: '' },
  });
  return { context, log, panel, select, shown: () => context._paperFormState.rows.map(row => `${row.session_id}/${row.location_code}/${row.source_assignment_id}`) };
}

test('choosing another Session during a load shows only the rows of the chosen one, in either order', async () => {
  for (const finish of [['A', 'B'], ['B', 'A'], ['A fails', 'B'], ['B', 'A fails']]) {
    const waiting = { A: deferred(), B: deferred() };
    const { context, log, panel, shown } = form({ bundle: sid => waiting[sid].promise });
    const first = context.loadPaperFormSessionRows(), second = context.paperFormSessionChanged('B');
    for (const step of finish) {
      if (step === 'A fails') waiting.A.reject(Object.assign(new Error('denied'), { code: '42501' })); else waiting[step].resolve(bundleOf(step));
      await new Promise(setImmediate);
    }
    await Promise.all([first, second]);
    assert.equal(context._paperFormState.sessionId, 'B'); assert.deepEqual(shown(), ['B/LOC-B/work-B'], finish.join()); assert.equal(log.painted, 1);
    assert.equal(context._paperFormState.busy, false); assert.doesNotMatch(panel.innerHTML, /❌/);
  }
});

test('a database time-out is tried once more, then the form is read page by page', async () => {
  let calls = 0;
  const once = form({ bundle: async sid => { if (++calls === 1) throw Object.assign(new Error(TIMEOUT.message), TIMEOUT); return bundleOf(sid); } });
  await once.context.loadPaperFormSessionRows();
  assert.equal(calls, 2); assert.deepEqual(once.shown(), ['A/LOC-A/work-A']); assert.deepEqual(once.log.pages, []);
  calls = 0;
  const always = form({ bundle: async () => { calls++; throw Object.assign(new Error(TIMEOUT.message), TIMEOUT); } });
  await always.context.loadPaperFormSessionRows();
  assert.equal(calls, 2); assert.deepEqual(always.shown(), ['A/LOC-A/work-A']); assert.deepEqual(always.log.pages.sort(), ['assignments', 'count_records', 'stock_snapshot', 'stock_snapshot_detail']);
  calls = 0;
  const invalid = form({ bundle: async () => { calls++; throw Object.assign(new Error('incomplete'), { code: 'MANAGEMENT_READ_INVALID' }); } });
  await invalid.context.loadPaperFormSessionRows();
  assert.equal(calls, 1); assert.deepEqual(invalid.shown(), ['A/LOC-A/work-A']);
});

test('the single read and the page reads build the same form: item type, counts in the system, LPN and lot', async () => {
  const base = rowsOf('A'), stock = type => [{ ...base.stock_snapshot[0], items: { ...base.stock_snapshot[0].items, inventory_type: type } }];
  const counts = [{ id: 'c', assignment_id: 'work-A', item_id: 'item', round: 1, count_qty: 7, counted_at: '2026-12-25T00:00:00+00:00' }];
  const details = [{ id: 'd', session_id: 'A', location_id: 'loc-A', item_id: 'item', license_plate: 'LP-1', lot: 'LOT-1', inventory_status: null, uom: 'EA', qty: 5 }];
  for (const type of ['Damaged', null, 'Good']) {
    // The single read has no item types; only those that are not "Good" are read beside it.
    const snapshots = stock(undefined), item = Object.assign(snapshots[0].items, { id: 'item' }); delete item.inventory_type;
    const types = { data: type === 'Good' ? [] : [{ id: 'item', inventory_type: type }], error: null };
    const single = form({ types, bundle: async () => ({ assignments: base.assignments, snapshots, details, counts, items: [item] }) });
    const paged = form({ types, bundle: async () => null, tables: { stock_snapshot: stock(type), stock_snapshot_detail: details, count_records: counts } });
    for (const { context } of [single, paged]) {
      await context.loadPaperFormSessionRows(); const state = context._paperFormState, [row] = state.rows; assert.equal(state.rows.length, 1, state.loadError);
      assert.deepEqual([row.inventory_status, row.lpn, row.lot, row.original_oh, row.source_assignment_id], [type || '', 'LP-1', 'LOT-1', 5, 'work-A']);
      assert.deepEqual(JSON.parse(JSON.stringify([...state.systemCounts])), [['work-A|item', { 1: 7 }]]);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(single.context._paperFormState.rows)), JSON.parse(JSON.stringify(paged.context._paperFormState.rows)));
    assert.deepEqual(single.log.pages, []);
  }
  const failed = form({ types: { data: null, error: { message: 'types unreadable' } }, bundle: async sid => bundleOf(sid) });
  await failed.context.loadPaperFormSessionRows(); assert.match(failed.panel.innerHTML, /types unreadable/); assert.equal(failed.log.painted, 0);
});

test('when the pages time out as well, the message is in plain words and the form can be refreshed', async () => {
  const { context, panel } = form({ bundle: async () => null, failing: 'stock_snapshot' });
  await context.loadPaperFormSessionRows();
  assert.match(panel.innerHTML, /ฐานข้อมูลตอบช้ากว่าปกติ/); assert.doesNotMatch(panel.innerHTML, /canceling statement/); assert.equal(context._paperFormState.busy, false);
});

test('leaving the menu ends the load without an error message or page reads', async () => {
  const { context, log } = form({ bundle: async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }); } });
  await context.loadPaperFormSessionRows(); assert.deepEqual(log.pages, []); assert.equal(log.painted, 0);
});

test('typed counts that are not saved are dropped only on the user\'s word', async () => {
  const bundle = async sid => bundleOf(sid);
  const no = form({ bundle, dirty: ['r1', 'r2'], confirm: () => false });
  no.context.refreshPaperFormV292(); await no.context.paperFormSessionChanged('B');
  assert.equal(no.log.asked, 2); assert.match(no.log.text, /มี 2 แถว/); assert.equal(no.context._paperFormState.dirty.size, 2);
  assert.equal(no.context._paperFormState.sessionId, 'A'); assert.equal(no.select.value, 'A'); assert.equal(no.log.shells, 0);
  const yes = form({ bundle, dirty: ['r1'] });
  await yes.context.paperFormSessionChanged('B'); assert.deepEqual(yes.shown(), ['B/LOC-B/work-B']); assert.equal(yes.context._paperFormState.dirty.size, 0);
  const clean = form({ bundle }); await clean.context.paperFormSessionChanged('B'); assert.equal(clean.log.asked, 0);
  const saving = form({ bundle, dirty: ['r1'], saving: true }); await saving.context.paperFormSessionChanged('B');
  assert.equal(saving.log.asked, 0); assert.equal(saving.log.notices.length, 1); assert.equal(saving.context._paperFormState.sessionId, 'A');
});

test('leaving the form or signing out by hand asks as well, but an expired sign-in does not wait', async () => {
  const wentOn = new Error('went on');
  for (const [page, dirty, answer, asked, leaves] of [['ad-history', 2, false, 1, false], ['ad-history', 2, true, 1, true], ['ad-history', 0, false, 0, true], ['ad-form-count', 2, false, 0, true], ['login', 2, false, 0, true]]) {
    let questions = 0;
    const context = productionContext(['go', 'doLogout', 'paperFormMayDiscardV292'], { S: { page: 'ad-form-count' }, _paperFormState: { dirty: new Set(Array(dirty).keys()), saving: false }, uiCopy: same, uiLocale: () => 'en-US',
      deferNavigationDuringSaveV251: () => false, confirm: () => { questions++; return answer; }, document: { body: { classList: { remove() { throw wentOn; } } } } });
    if (leaves) assert.throws(() => context.go(page), error => error === wentOn); else context.go(page);
    if (page === 'ad-history') { questions = 0; const signedOut = []; Object.assign(context, { activeLoginSessionToken: () => '', sb: null, me: null, invalidateDashboardCache() {}, invalidatePageViewCache() {}, clearLocalAuthSession: async () => signedOut.push(1), go() {} });
      context._paperFormState.dirty = new Set(Array(dirty).keys()); await context.doLogout(); assert.equal(signedOut.length, leaves ? 1 : 0); assert.equal(questions, asked); if (leaves) context._paperFormState.dirty.clear(); }
    assert.equal(questions, asked, `${page}, ${dirty} rows`); assert.equal(context._paperFormState.dirty.size, leaves && page === 'ad-history' ? 0 : dirty);
  }
});
