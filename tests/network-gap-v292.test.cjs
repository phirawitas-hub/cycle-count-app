'use strict';
// A short network gap must not end a read, and a read that did fail must never pass as "no data" or "default rules".
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { productionContext, html } = require('./production-harness.cjs');

// Time that only moves when the page waits, so 15 seconds are tested in a moment.
function virtualClock() {
  let now = 0, serial = 0; const timers = new Map();
  return { now: () => now, setTimeout: (fn, ms) => { timers.set(++serial, [now + ms, serial, fn]); return serial; }, clearTimeout: id => timers.delete(id),
    async settle(promise) {
      let result = null; promise.then(value => { result = { value }; }, error => { result = { error }; });
      for (;;) {
        await new Promise(setImmediate);
        if (result) return { ...result, at: now };
        const next = [...timers.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])[0];
        if (!next) throw new Error('the page waits for nothing');
        timers.delete(next[1]); now = next[0]; next[2]();
      }
    } };
}
async function request(path, { method = 'GET', gap = 0, online = true, statuses = [], hang = false } = {}) {
  const clock = virtualClock(); let calls = 0;
  const context = productionContext(['supabaseFetchWithTimeout'], {
    SUPA_URL: 'https://example.invalid', SUPABASE_REQUEST_TIMEOUT_MS: 15000, SUPABASE_BODY_TIMEOUT_MS: 35000, _activePageRequestController: new AbortController(), Request,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, navigator: { get onLine() { return online || clock.now() >= gap; } },
    fetch: (_url, { signal }) => {
      calls++;
      if (hang) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      if (clock.now() < gap) return Promise.reject(new TypeError('Failed to fetch'));
      return Promise.resolve(new Response('[]', { status: statuses[calls - 1] || 200 }));
    },
  });
  const result = await clock.settle(context.supabaseFetchWithTimeout(`https://example.invalid/rest/v1/${path}`, { method }));
  return { ...result, calls, status: result.value?.status };
}

test('a table read outlasts a network gap of up to 6 seconds, whether or not the device reports being offline', async () => {
  for (const online of [true, false]) for (const gap of [200, 1300, 2500, 4000, 6000]) {
    const result = await request('profiles?select=*', { gap, online });
    assert.equal(result.status, 200, `gap ${gap}, online ${online}`); assert.ok(result.at < gap + 4200);
  }
  const never = await request('profiles?select=*', { gap: Infinity });
  assert.equal(never.error.name, 'TypeError'); assert.equal(never.calls, 5); assert.ok(never.at < 8000); // then it says so
});

test('a read function stops soon, so the counting pages reach their offline copy; a write is sent once', async () => {
  const rpc = await request('rpc/get_my_tasks_workspace', { method: 'POST', gap: 4000 });
  assert.equal(rpc.error.name, 'TypeError'); assert.equal(rpc.calls, 3); assert.ok(rpc.at < 1500);
  assert.equal((await request('rpc/get_my_tasks_workspace', { method: 'POST', gap: 4000, online: false })).calls, 1);
  const busy = await request('rpc/get_management_read_bundle_v292', { method: 'POST', statuses: [503] }); assert.deepEqual([busy.status, busy.calls], [200, 2]);
  for (const [path, method] of [['count_records', 'POST'], ['assignments?id=eq.1', 'PATCH'], ['rpc/submit_count_operation_v279', 'POST']]) {
    const write = await request(path, { method, gap: 100 }); assert.equal(write.error.name, 'TypeError'); assert.equal(write.calls, 1, path);
  }
});

test('temporary server answers are repeated for reads, others are not; one deadline covers everything', async () => {
  for (const status of [429, 502, 503, 504, 520]) assert.deepEqual([(await request('items', { statuses: [status, status] })).status, status], [200, status]);
  for (const status of [400, 401, 403, 404, 500]) { const result = await request('items', { statuses: [status] }); assert.equal(result.status, status); assert.equal(result.calls, 1); }
  const silent = await request('items', { hang: true });
  assert.equal(silent.error.code, 'REQUEST_TIMEOUT'); assert.equal(silent.calls, 1); assert.equal(silent.at, 15000);
});

test('counting rules that could not be read are reported; only a Session without its own rules gets the defaults', async () => {
  const read = async answer => { const query = { select: () => query, eq: () => query, maybeSingle: answer };
    return productionContext(['getSessionRules'], { sb: { from: () => query } }).getSessionRules('s'); };
  const denied = { message: 'Failed to fetch' }, thrown = new TypeError('offline');
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(await read(async () => ({ data: { max_rounds: 2, repeat_match_action: 'send_variance' }, error: null }))), { maxRounds: 2, repeatMatchAction: 'send_variance', error: null });
  assert.deepEqual(plain(await read(async () => ({ data: null, error: null }))), { maxRounds: 3, repeatMatchAction: 'recount', error: null });
  assert.equal((await read(async () => ({ data: null, error: denied }))).error, denied);
  assert.equal((await read(async () => { throw thrown; })).error, thrown);
});

test('every place that asks for the counting rules looks at their error', () => {
  const script = html.replace(/\r\n/g, '\n');
  const calls = [...script.matchAll(/getSessionRules\((?!sessionId\) \{)/g)].map(match => script.slice(match.index, match.index + 1900));
  assert.equal(calls.length, 7);
  for (const after of calls) assert.match(after, /[rR]ules\.error|\(sessionRules \|\| \[\]\)\.map\(entry => entry\[1\]\?\.error\)/, after.slice(0, 80));
});

test('the count history stops when one of its reads fails: it also saves repaired statuses', async () => {
  const good = { assignments: { id: 'a', session_id: 's', location_id: 'l', status: 'round1_done', locations: {}, count_sessions: {} } };
  for (const failing of ['count_records', 'stock_snapshot', 'variance_approvals', 'audit_log', 'count_sessions', null]) {
    const page = { innerHTML: '' }, saved = [];
    const from = table => { const query = {}; for (const name of ['select', 'eq', 'order', 'single', 'maybeSingle']) query[name] = () => query;
      query.then = done => done(table === failing ? { data: null, error: { message: `cannot read ${table}` } } : { data: good[table] || (table === 'count_sessions' ? null : []), error: null }); return query; };
    const stop = new Error('went on');
    const context = productionContext(['getSessionRules', 'loadAdTxLog'], { S: { aid: 'a' }, sb: { from }, cnt: () => page, errBox: text => `ERROR ${text}`, go() {},
      applyWmsCountBaselines() { throw stop; }, persistRecoveredAssignmentStatusesInBackground: rows => saved.push(rows), persistRecoveredHistoricalOhInBackground: rows => saved.push(rows) });
    if (failing) { await context.loadAdTxLog(); assert.equal(page.innerHTML, `ERROR cannot read ${failing}`); }
    else await assert.rejects(context.loadAdTxLog(), error => error === stop);
    assert.equal(saved.length, 0);
  }
});

test('a profile that cannot be read ends the sign-in with a message and a free login lock, not on an empty page', async () => {
  for (const [answer, signedIn] of [[{ data: { id: 'u', role: 'counter' }, error: null }, true], [{ data: null, error: { message: 'Failed to fetch' } }, false], [{ data: null, error: null }, false]]) {
    const released = [], pages = [], fields = { le: { value: 'count01' }, lp: { value: 'secret' }, la: { innerHTML: '' }, lb: {} }, query = { select: () => query, eq: () => query, maybeSingle: async () => answer };
    const context = productionContext(['loadProf', 'doLogin', 'doLogout', 'home'], { S: { page: 'login' }, me: null, prof: null, Q: id => fields[id] || null, navigator: { userAgent: 'x' }, createSecureUuid: () => 'token', getOrCreateLoginDeviceId: () => 'device', loginDeviceName: () => 'name',
      beginVespaLoginMotion() {}, setVespaLoginButtonState() {}, stopVespaLoginMotion() {}, rememberSuccessfulLogin: async () => {}, startLoginSessionGuard: token => pages.push('guard ' + token), scheduleUiSettingsSyncAfterLogin() {}, rememberLoginSessionToken() {}, activeLoginSessionToken: () => 'token',
      deferNavigationDuringSaveV251: () => false, invalidateDashboardCache() {}, invalidatePageViewCache() {}, clearLocalAuthSession: async () => { context.me = null; context.prof = null; }, go: page => { pages.push(page); fields.la = { innerHTML: '' }; },
      sb: { from: () => query, rpc: async (name, p) => { released.push([name, p.p_session_token]); return {}; }, functions: { invoke: async () => ({ data: { ok: true, session: { access_token: 'a', refresh_token: 'r' } } }) }, auth: { setSession: async () => ({}), getUser: async () => ({ data: { user: { id: 'u' } } }) } } });
    await context.doLogin();
    assert.deepEqual(pages, signedIn ? ['guard token', 'c-tasks'] : ['login']); assert.deepEqual(released, signedIn ? [] : [['release_user_login', 'token']]);
    assert.equal(/โหลดข้อมูลผู้ใช้ไม่สำเร็จ/.test(fields.la.innerHTML), !signedIn);
  }
});

test('re-reading the profile keeps the signed-in role when the read fails, and never takes over another user', async () => {
  const read = async (me, prof, answer) => { const query = { select: () => query, eq: () => query, maybeSingle: answer }, context = productionContext(['loadProf'], { me, prof, sb: { from: () => query } }); await context.loadProf(); return context.prof; };
  const failed = async () => ({ data: null, error: { message: 'Failed to fetch' } }), known = { id: 'u', role: 'admin' };
  assert.equal(await read({ id: 'u' }, known, failed), known); assert.equal((await read({ id: 'other' }, known, failed)).role, undefined);
  assert.equal((await read({ id: 'u' }, known, async () => ({ data: { id: 'u', role: 'supervisor' }, error: null }))).role, 'supervisor');
});
