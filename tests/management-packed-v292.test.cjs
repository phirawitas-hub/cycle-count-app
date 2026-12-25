'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { productionContext, extractFunction } = require('./production-harness.cjs');
const { id, pack, packet, ITEM, LOC, PERSON, WORK, GHOST, SECOND, NOON } = require('./fixtures/packed-answer-v292.cjs');

const plain = value => JSON.parse(JSON.stringify(value));
const ARRAYS = ['assignments', 'snapshots', 'counts', 'approvals', 'audit', 'details', 'jobs', 'job_items', 'found', 'paper',
  'items', 'locations', 'profiles', 'remarks', 'master', 'settings'];
const DECODER = ['managementErrorV263', 'decodeManagementWireV273', 'unpackUuidsV292', 'unpackFarTimeV292', 'unpackTimesV292', 'decodeManagementWireV292'];
const CONSTANTS = ['MANAGEMENT_ARRAYS_V263', 'MANAGEMENT_COLUMNS_V273', 'MANAGEMENT_PACKED_COLUMNS_V292', 'MANAGEMENT_PACKED_ROWS_V292'];
const decoder = () => productionContext([...DECODER, 'validateDashboardRulesV252', 'dashboardReadErrorV252', 'validateManagementBundleV263'],
  { atob, TextDecoder }, CONSTANTS);

test('the packed packet becomes ordinary rows with full IDs, times and Session', () => {
  const page = decoder(), data = plain(page.decodeManagementWireV292(packet()));
  assert.deepEqual(data.assignments, [
    { id: WORK[0], session_id: 'session', location_id: LOC[0], assigned_to: PERSON[0], status: 'completed', assigned_at: '2026-12-25T12:00:00+00:00',
      created_at: '2026-12-25T12:00:00.000001+00:00', counter_r2_id: null, counter_r3_id: null, wms_closed_at: null, wms_closed_by: null },
    { id: WORK[1], session_id: 'session', location_id: LOC[1], assigned_to: null, status: 'pending', assigned_at: null,
      created_at: '2026-12-25T12:00:00.12+00:00', counter_r2_id: null, counter_r3_id: null, wms_closed_at: null, wms_closed_by: null }]);
  assert.equal(data.snapshots[0].onhand_qty, 0); // a real zero is not a missing value
  assert.deepEqual([data.counts[0].assignment_id, data.counts[0].counted_by, data.counts[0].count_qty, data.counts[0].counted_at],
    [WORK[0], GHOST, 0, '2026-12-25T12:00:59+00:00']);
  assert.deepEqual(data.audit.map(r => [r.session_id, r.location_id]), [['session', LOC[0]], [null, null], ['elsewhere', LOC[1]]]);
  assert.deepEqual(data.items.map(r => [r.id, r.code, r.description]), [[ITEM[0], 'ITEM-1', null], [ITEM[1], 'ITEM-2', null]]);
  assert.equal(new Set([...data.details, ...data.audit, ...data.job_items].map(r => r.id)).size, 6);
  assert.deepEqual(data.row_counts, Object.fromEntries(ARRAYS.map(name => [name, data[name].length])));
  assert.equal('read_contract' in data || 'keys' in data || 'wire_format' in data, false);
  page.validateManagementBundleV263(page.decodeManagementWireV292(packet()), 'session', 'tracker', 'actor');
});

test('times match PostgreSQL text for whole, short and full fractions', () => {
  const { unpackTimesV292 } = decoder();
  const at = Date.UTC(2026, 0, 2, 3, 4, 5) * 1000;
  assert.deepEqual(plain(unpackTimesV292([at, at + 100000, at + 123456, at + 7, null, at + 54999999, 0, -1])),
    ['2026-01-02T03:04:05+00:00', '2026-01-02T03:04:05.1+00:00', '2026-01-02T03:04:05.123456+00:00', '2026-01-02T03:04:05.000007+00:00', null,
      '2026-01-02T03:04:59.999999+00:00', '1970-01-01T00:00:00+00:00', '1969-12-31T23:59:59.999999+00:00']);
  // A Buddhist year typed as a Christian one is past the exact range; it must not close every menu that holds it.
  assert.deepEqual(plain(unpackTimesV292([Date.UTC(2569, 0, 2, 3, 4, 5) * 1000])).map(text => new Date(text).toISOString()), ['2569-01-02T03:04:05.000Z']);
  assert.throws(() => unpackTimesV292([1.5]), { code: 'MANAGEMENT_READ_INVALID' });
  assert.throws(() => unpackTimesV292(['2026-01-02']), { code: 'MANAGEMENT_READ_INVALID' });
});

test('an incomplete or inconsistent packet is refused, never shown as partial data', () => {
  const page = decoder(), base = packet();
  const without = (name, column) => { const copy = plain(base); delete copy[name][column]; return copy; };
  const broken = {
    'missing collection': { ...base, counts: undefined }, 'missing column': without('counts', 'count_qty'), 'missing key list': { ...base, keys: undefined },
    'short column': packet({ details: { ...base.details, qty: [1] } }), 'wrong row count': packet({ counts: { ...base.counts, n: 2 } }),
    'short ID list': packet({ snapshots: { ...base.snapshots, id: pack([id(5, 1)]) } }), 'cut ID list': packet({ keys: { ...base.keys, i: pack(ITEM).slice(0, 20) } }),
    'reference outside the list': packet({ snapshots: { ...base.snapshots, item_id: [0, 7] } }), 'full ID missing': packet({ counts: { ...base.counts, counted_by_x: null } }),
    'full ID left over': packet({ counts: { ...base.counts, counted_by: [0] } }), 'dictionary shorter than its keys': packet({ items: { ...base.items, n: 1 } }),
    'no contract field': { ...base, read_contract: undefined }, 'unknown format': { ...base, wire_format: 'columns-v3' },
  };
  for (const [name, value] of Object.entries(broken)) assert.throws(() => page.decodeManagementWireV292(value), { code: 'MANAGEMENT_READ_INVALID' }, name);
  const unchanged = { schema_version: 1, unchanged: true };
  assert.equal(page.decodeManagementWireV292(unchanged), unchanged); // metadata answers and older formats pass through
});

test('duplicate rows are still found when IDs are in order, out of order or repeated at the end', () => {
  const page = decoder();
  const bundle = ids => { const data = page.decodeManagementWireV292(packet()); data.items = ids.map(x => ({ id: x, code: x })); data.row_counts = { ...data.row_counts, items: ids.length }; return data; };
  const check = ids => page.validateManagementBundleV263(bundle(ids), 'session', 'tracker', 'actor');
  check(['a', 'b', 'c']); check(['c', 'a', 'b']); check(['b', 'c', 'a', 'd']);
  for (const ids of [['a', 'a'], ['a', 'b', 'a'], ['c', 'a', 'b', 'c'], ['a', 'c', 'b', 'c'], ['b', 'a', 'a'], ['a', '']]) assert.throws(() => check(ids), { code: 'MANAGEMENT_READ_INVALID' }, ids.join());
});

function reader(answer, extra = {}) {
  const calls = [];
  const context = productionContext(['managementErrorV263', 'readWmsWireV275', 'readManagementWireV273', 'readManagementWireV292', ...(extra.names || [])], {
    me: { id: 'actor' }, prof: { role: 'admin' }, _managementRpcMissingV263: false, _activePageRequestController: new AbortController(), ...extra.globals,
    sb: { rpc(name, params) { calls.push([name, plain(params)]); return Promise.resolve(answer(name, params)); } },
  }, ['_packedReadMissingUntilV292', ...(extra.constants || [])]);
  return { context, calls };
}
const missing = name => ({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name} in the schema cache` } });

test('the new read comes first; the older reads are used only while it is really absent', async () => {
  const answer = name => name.endsWith('v292') ? missing(name) : { data: name.endsWith('v275') ? { read_contract: 'wms-candidates-v1' } : { ok: name }, error: null };
  const { context, calls } = reader(answer);
  const scope = context._activePageRequestController;
  await context.readManagementWireV292('summary', { p_tab: 'summary' }, scope);
  await context.readManagementWireV292('wms', { p_tab: 'wms' }, scope);
  assert.deepEqual(calls.map(c => c[0]), ['get_management_read_bundle_v292', 'get_management_read_bundle_v273', 'get_wms_read_bundle_v275']);
  vm.runInContext('_packedReadMissingUntilV292 = Date.now() - 1', context); // a minute later it is tried again
  await context.readManagementWireV292('team', { p_tab: 'team' }, scope);
  assert.equal(calls[3][0], 'get_management_read_bundle_v292');
});

test('a denial, a timeout, another missing function or a bad WMS answer never falls back to an older read', async () => {
  for (const error of [{ code: '42501', message: 'no' }, { code: '57014', message: 'canceling statement due to statement timeout' },
    { code: '42883', message: 'function private.my_role() does not exist' }, { code: 'PGRST301', message: 'JWT expired' }]) {
    const { context, calls } = reader(() => ({ data: null, error }));
    const result = await context.readManagementWireV292('summary', {}, context._activePageRequestController);
    assert.equal(result.error, error); assert.equal(result.packedReadV292, true); assert.equal(calls.length, 1);
  }
  const { context, calls } = reader(() => ({ data: { read_contract: null }, error: null }));
  await assert.rejects(context.readManagementWireV292('wms', {}, context._activePageRequestController), /WMS read contract/);
  assert.equal(calls.length, 1);
});

test('leaving the menu or changing user while the read is running discards its answer', async () => {
  for (const change of [c => { c._activePageRequestController = new AbortController(); }, c => { c.me = { id: 'other' }; }, c => { c.prof = { role: 'supervisor' }; }]) {
    let finish; const { context } = reader(() => new Promise(resolve => { finish = resolve; }));
    const pending = context.readManagementWireV292('summary', {}, context._activePageRequestController);
    change(context); finish({ data: {}, error: null });
    await assert.rejects(pending, { name: 'AbortError' });
  }
});

const LOADER = {
  names: [...DECODER, 'validateDashboardRulesV252', 'dashboardReadErrorV252', 'validateManagementBundleV263', 'mergeManagementBundleV263', 'managementCacheKeyV263',
    'cloneManagementBundleV263', 'isStatementTimeoutErrorV264', 'loadManagementBundleV263'],
  constants: CONSTANTS,
  globals: { atob, TextDecoder, APP_BUILD_ID: 'v2-92', _managementRawCacheV263: new Map(), _managementMetricsV263: [] },
};
const loader = (answer, globals = {}) => reader(answer, { ...LOADER, globals: { ...LOADER.globals, _managementRawCacheV263: new Map(), _managementMetricsV263: [], ...globals } });

test('a timeout of the new read is reported at once instead of starting hundreds of page reads', async () => {
  const error = { code: '57014', message: 'canceling statement due to statement timeout' };
  const { context, calls } = loader(() => ({ data: null, error }));
  await assert.rejects(context.loadManagementBundleV263('session', 'tracker'), { code: '57014' });
  assert.equal(calls.length, 1); assert.equal(context._managementMetricsV263[0].outcome, 'timeout');
  // The older read keeps its complete page-by-page path during a rolling deployment.
  let warned = 0; const old = loader(name => name.endsWith('v292') ? missing(name) : { data: null, error }, { updateDashboardTimeoutLoadingV264() { warned++; } });
  assert.equal(await old.context.loadManagementBundleV263('session', 'tracker'), null); assert.equal(warned, 1);
});

test('one Location is still read page by page when its single read runs out of time', async () => {
  let warned = 0; const { context, calls } = loader(() => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }), { updateDashboardTimeoutLoadingV264() { warned++; } });
  assert.equal(await context.loadManagementBundleV263('session', 'detail', { locationId: LOC[0] }), null);
  assert.equal(calls.length, 1); assert.equal(warned, 1); assert.equal(context._managementMetricsV263[0].outcome, 'timeout-fallback');
});

test('while the new function is not installed, the paper form asks the older one only for changes to rows it already has', async () => {
  let installed = false;
  const { context, calls } = loader((name, params) => !installed && name.endsWith('v292') ? missing(name)
    : { error: null, data: params.p_since_revision === null ? packet() : { schema_version: 1, actor_id: 'actor', session_id: 'session', tab: 'tracker', revision: 30, catalog_revision: 4, unchanged: true, generated_at: '2026-12-25T12:00:00+00:00' } });
  const read = () => context.loadManagementBundleV263('session', 'tracker', { packedOnly: true });
  assert.equal(await read(), null); assert.equal(await read(), null); // its page reads start at once
  assert.deepEqual(calls.map(c => c[0]), ['get_management_read_bundle_v292']);
  installed = true; vm.runInContext('_packedReadMissingUntilV292 = 0', context); assert.equal((await read()).assignments.length, 2);
  installed = false; assert.equal((await read()).assignments.length, 2);
  assert.deepEqual(calls.slice(2).map(c => [c[0].slice(-4), c[1].p_since_revision]), [['v292', 30], ['v273', 30]]);
});

test('only the change is read next time, and metadata-only refreshes the stored rows without copying them', async () => {
  const { context, calls } = loader((name, params) => ({ error: null, data: params.p_since_revision === null ? packet()
    : packet({ revision: 31, delta: true, location_ids: [LOC[1]], assignments: { ...packet().assignments, n: 1, id: pack([WORK[1]]), location_id: [1], assigned_to: null, status: ['completed'], assigned_at: null, created_at: [NOON] },
      snapshots: { ...packet().snapshots, n: 1, id: pack([id(5, 2)]), created_at: [NOON], location_id: [1], item_id: [1], onhand_qty: [7] },
      counts: { n: 1, id: pack([id(6, 2)]), assignment_id: [0], item_id: [1], round: [1], count_qty: [7], counted_by: null, counted_at: [NOON], actual_counter_name: null, type_issue: null, remark: null, photo_url: null },
      audit: { ...packet().audit, n: 0, session_id: null, location_id: null, assignment_id: null, action: null, new_value: null, created_at: null },
      details: { ...packet().details, n: 0, location_id: null, item_id: null, license_plate: null, inventory_status: null, qty: null },
      jobs: packet().jobs, job_items: packet().job_items }) }));
  const first = await context.loadManagementBundleV263('session', 'tracker');
  assert.equal(first.assignments[1].status, 'pending'); assert.equal(first.snapshots[0].items.code, 'ITEM-1');
  const info = plain(await context.loadManagementBundleV263('session', 'tracker', { metadataOnly: true }));
  assert.deepEqual(info, { revision: 31, catalog_revision: 4, generated_at: '2026-12-25T12:00:00+00:00', _unchangedV263: false });
  assert.deepEqual(calls.map(c => c[1].p_since_revision), [null, 30]);
  const stored = plain([...context._managementRawCacheV263.values()][0]);
  assert.deepEqual(stored.assignments.map(r => r.status).sort(), ['completed', 'completed']);
  assert.deepEqual(stored.counts.map(r => [r.assignment_id, r.count_qty]).sort(), [[WORK[0], 0], [WORK[1], 7]]);
  assert.equal(stored.details.length, 2); assert.equal(new Set(stored.details.map(r => r.id)).size, 2);
});

test('the paper form reads the whole Session at once and keeps Item types that are not Good', async () => {
  assert.match(extractFunction('loadPaperFormSessionRows').code, /readPaperFormBundleV292\(/);
  assert.match(extractFunction('readPaperFormBundleV292').code, /loadManagementBundleV263\(sessionId,'tracker',\{ packedOnly:true \}\)/);
  const read = table => { const q = { filters: [], or(f) { q.filters.push(f); return q; }, order(c) { q.filters.push(c); return q; }, eq(a, b) { q.filters.push([a, b]); return q; } }; q.table = table; return q; };
  const calls = [];
  const context = productionContext(['fetchPaperFormInventoryTypesV292'], { fetchPagedSupabaseRows: async (table, columns, build) => { calls.push([table, columns, build(read(table)).filters]); return { data: [], error: null }; } });
  await context.fetchPaperFormInventoryTypesV292();
  assert.deepEqual(plain(calls), [['items', 'id,inventory_type', ['inventory_type.is.null,inventory_type.neq.Good', 'id']]]);
});

test('sorting the paper form with shared rules keeps the previous order', () => {
  const context = productionContext(['paperFormSortRows', 'compareLocationCodes'], { locationSortDirection: 'asc', locationCodeOf: v => String(v || '') });
  const options = { numeric: true, sensitivity: 'base' };
  const before = rows => [...rows].sort((a, b) => String(a.zone || '').localeCompare(String(b.zone || ''), 'en', options)
    || String(a.row_no || '').localeCompare(String(b.row_no || ''), 'en', options) || String(a.level || '').localeCompare(String(b.level || ''), 'en', options)
    || context.compareLocationCodes(a.location_code || '', b.location_code || '') || String(a.item_code || '').localeCompare(String(b.item_code || ''), 'en', options)
    || String(a.row_key || '').localeCompare(String(b.row_key || '')));
  let seed = 7; const pick = list => list[(seed = (seed * 1103515245 + 12345) % 2147483648) % list.length];
  const rows = Array.from({ length: 700 }, (_, n) => ({ zone: pick(['A', 'a', 'B', null, 'โซน 2', 'โซน 10', '']), row_no: pick(['1', '01', '10', 2, null]), level: pick(['A', 'b', 'B', undefined]),
    location_code: pick(['B-1-A', 'B-01-A', 'b-1-a', 'B-10-A', null]), item_code: pick(['X1', 'x1', 'X10', 'X2', null]), row_key: `k${n * 37 % 700}` }));
  assert.deepEqual(plain(context.paperFormSortRows(rows)), plain(before(rows)));
});
