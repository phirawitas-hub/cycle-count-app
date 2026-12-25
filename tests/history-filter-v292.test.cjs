'use strict';
// The History menu must search all of the chosen work, not only the API's first rows,
// and must find people who counted together with somebody else.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { productionContext } = require('./production-harness.cjs');

const SESSION = 'session-1', ROWS = 3200;
const code = n => `B-${String(n).padStart(5, '0')}`;
const assignments = Array.from({ length: ROWS }, (_, n) => ({
  id: `w${String((n * 1013) % ROWS).padStart(5, '0')}`, session_id: n % 9 === 8 ? 'session-2' : SESSION, location_id: `l${n}`, status: n % 4 ? 'completed' : 'pending',
  created_at: `2026-12-${String(1 + (n % 5)).padStart(2, '0')}T00:00:00+00:00`, locations: { code: code(n), zone: 'B' }, count_sessions: { name: 'รอบ' },
}));
// One text per Count, exactly as the page saves it: several people are joined with a comma.
const NAMES = ['สมชาย', 'สมหญิง, สมชาย', 'สมหญิง', 'สมชายน้อย', 'สมชาย ,A+B (กะ 1)', 'AAB กะ 1'];
const counts = assignments.flatMap((row, n) => Array.from({ length: 1 + (n % 3 === 0) }, (_, round) => ({
  id: `c${n}-${round}`, assignment_id: row.id, actual_counter_name: NAMES[n % NAMES.length], round: round + 1,
  counted_at: `2026-12-${String(6 + ((n * 7) % 19)).padStart(2, '0')}T${String((n * 5) % 24).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}:0${round}+00:00`,
})));
const people = text => text.split(',').map(name => name.trim());
const byId = new Map(assignments.map(row => [row.id, row]));
const order = (rows, at) => [...rows].sort((a, b) => at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : a.id < b.id ? -1 : 1).slice(0, 100).map(r => r.id);
const inSession = row => row.session_id === SESSION;
// What the page should show for one person: their newest Counts first.
function newestOf(name, wanted = () => true) {
  const last = new Map();
  for (const c of counts) if (people(c.actual_counter_name).includes(name)) last.set(c.assignment_id, [last.get(c.assignment_id) || '', c.counted_at].sort()[1]);
  return order([...last.keys()].map(id => byId.get(id)).filter(row => inSession(row) && wanted(row)), row => last.get(row.id));
}

// Answers like PostgREST: a filter on an embedded table drops the row only with "!inner"; at most 1,000 rows come back.
function api(requests, extra) {
  return { from(table) {
    const request = { table, columns: '', filters: [], orders: [], range: null }; requests.push(request);
    const query = {
      select(columns) { request.columns = columns; return query; }, abortSignal() { return query; }, limit(n) { request.range = [0, n - 1]; return query; },
      order(column, options = {}) { request.orders.push([column, options.ascending !== false]); return query; }, range(from, to) { request.range = [from, to]; return query; },
      filter(column, operator, value) { request.filters.push([operator, column, value]); return query; },
      then(done, fail) { return Promise.resolve().then(() => ({ data: answer(request, extra), error: null })).then(done, fail); },
    };
    for (const name of ['eq', 'in', 'ilike']) query[name] = (column, value) => query.filter(column, name, value);
    return query;
  } };
}
function answer({ table, columns, filters, orders, range }, extra = {}) {
  if (table === 'count_sessions') return [{ id: SESSION, name: 'รอบ', status: 'active' }];
  if (table === 'counter_names') return [{ id: 'c', name: 'สมชาย' }];
  const source = { assignments, count_records: counts.map(row => ({ ...row, assignments: byId.get(row.assignment_id) })) }[table] || extra[table] || [];
  const rows = source.filter(row => filters.every(([operator, path, value]) => {
    let actual = row; const steps = path.split('.');
    steps.slice(0, -1).forEach(step => assert.ok(columns.includes(`${step}!inner(`), `${step} needs !inner, or its filter removes nothing`));
    for (const step of steps) actual = actual?.[step];
    if (operator === 'in') return value.includes(actual);
    if (operator === 'ilike') return actual.toLowerCase().includes(value.slice(1, -1).toLowerCase());
    if (operator === 'match') return new RegExp(value, 'u').test(actual);
    return actual === value;
  }));
  rows.sort((a, b) => { for (const [column, up] of orders) if (a[column] !== b[column]) return (a[column] < b[column] ? -1 : 1) * (up ? 1 : -1); return 0; });
  const [from, to] = range || [0, 999];
  return rows.slice(from, Math.min(to + 1, from + 1000));
}

async function open(filters, extra) {
  const requests = [], children = [], list = { innerHTML: '' }, page = { innerHTML: '' };
  const context = productionContext(['loadAdHistory'], {
    prof: { role: 'admin' }, S: { page: 'ad-history', ...filters }, _historyLoadRequestId: 0, _activePageRequestController: new AbortController(),
    cnt: () => page, Q: name => name === 'hist-list' ? list : null, errBox: text => `ERROR ${text}`, uiCopy: th => th, uiLocale: () => 'en-US', escapeWmsText: String,
    sessionOptionLabel: s => s.name, locationSortControlHtml: () => '', tagInfo: s => ({ cls: '', lbl: s }), readRememberedDashboardSession: () => SESSION,
    buildActualCounterMap: () => ({}), sortRowsByLocation: rows => rows, sb: api(requests, extra),
    fetchSupabaseRowsByValues: async (table, _columns, _column, ids) => { children.push([table, [...ids]]); return { data: [], error: null }; },
  });
  await context.loadAdHistory();
  return { requests, children, shown: [...list.innerHTML.matchAll(/aid:'([^']+)'/g)].map(m => m[1]), html: list.innerHTML,
    of: table => requests.filter(r => r.table === table).length };
}

test('a counter sees the newest 100 of all their Counts, also those made with somebody else', async () => {
  for (const name of ['สมชาย', 'สมหญิง', 'สมชายน้อย', 'A+B (กะ 1)']) {
    const { children, shown, html } = await open({ _histCounterName: name });
    assert.deepEqual(shown, newestOf(name), name);
    assert.equal(shown.length, 100);
    assert.match(html, /data-history-limit/); // more than 100 exist, and the page says so
    assert.deepEqual(children.map(c => [c[0], c[1].length]), [['count_records', 100], ['audit_log', 100]]); // details only for the 100 shown
  }
  // The same letters inside another name, or a name read as a pattern, are not a match.
  assert.equal(newestOf('สมชาย').some(id => counts.find(c => c.assignment_id === id).actual_counter_name === 'สมชายน้อย'), false);
  assert.deepEqual((await open({ _histCounterName: 'A.*' })).shown, []);
});

test('counter, status and a search over more than 500 Locations still give the newest 100', async () => {
  const wanted = row => row.status === 'completed' && row.locations.code.includes('B-0');
  assert.ok(assignments.filter(row => row.locations.code.includes('B-0')).length > 500);
  const { shown, of } = await open({ _histCounterName: 'สมชาย', _histSt: 'completed', _histSearch: 'B-0' });
  assert.deepEqual(shown, newestOf('สมชาย', wanted));
  assert.equal(of('locations'), 0); // the code is matched in the search itself
  const plain = await open({ _histSearch: 'B-0' });
  assert.deepEqual(plain.shown, order(assignments.filter(row => inSession(row) && row.locations.code.includes('B-0')), row => row.created_at));
});

test('Locations found by Item or LPN are added once, and a search that was cut says so', async () => {
  const extra = {
    items: [{ id: 'i1', code: 'B-00012-ITEM' }], stock_snapshot: [{ id: 's1', item_id: 'i1', location_id: 'l12', session_id: SESSION }, { id: 's2', item_id: 'i1', location_id: 'l700', session_id: SESSION }],
    stock_snapshot_detail: [{ id: 'd1', license_plate: 'LP-B-00012', location_id: 'l702', session_id: SESSION }],
  };
  const { shown, html } = await open({ _histSearch: 'B-00012' }, extra);
  assert.deepEqual(new Set(shown), new Set([12, 700, 702].map(n => assignments[n].id)));
  assert.equal(shown.length, 3); assert.doesNotMatch(html, /data-history-limit/);
  const many = { ...extra, stock_snapshot_detail: Array.from({ length: 501 }, (_, n) => ({ id: `d${n}`, license_plate: `B-00012-${n}`, location_id: 'l702', session_id: SESSION })) };
  assert.match((await open({ _histSearch: 'B-00012' }, many)).html, /data-history-limit[^>]*>คำค้นนี้/);
});

test('without a counter one search is enough, and an unknown counter says there is no data', async () => {
  const all = await open({});
  assert.deepEqual(all.shown, order(assignments.filter(inSession), row => row.created_at));
  assert.equal(all.of('assignments'), 1); assert.equal(all.of('count_records'), 0);
  const none = await open({ _histCounterName: 'ไม่มีคนนี้' });
  assert.deepEqual(none.shown, []); assert.match(none.html, /ไม่พบข้อมูลตามตัวกรองที่เลือก/); assert.equal(none.children.length, 0);
  assert.doesNotMatch(none.html, /data-history-limit/);
});
