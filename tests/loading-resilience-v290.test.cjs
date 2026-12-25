'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { productionContext, extractFunction, deferred } = require('./production-harness.cjs');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const SW = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

function validManagementPayload(overrides = {}) {
  const arrays = ['assignments', 'snapshots', 'counts', 'approvals', 'audit', 'details', 'jobs', 'job_items',
    'found', 'paper', 'items', 'locations', 'profiles', 'remarks', 'master', 'settings'];
  return {
    schema_version: 1, actor_id: 'user-a', session_id: 'session-a', tab: 'summary',
    revision: 10, catalog_revision: 4, unchanged: false, delta: false, location_ids: [],
    rules: { max_rounds: 3, repeat_match_action: 'recount' },
    generated_at: '2026-12-25T08:00:00Z',
    ...Object.fromEntries(arrays.map(key => [key, []])),
    row_counts: Object.fromEntries(arrays.map(key => [key, 0])),
    ...overrides,
  };
}

test('supabaseFetchWithTimeout times out stalled response bodies and aborts mid-body on menu switch', async () => {
  // 1. Stalled body hits SUPABASE_BODY_TIMEOUT_MS -> REQUEST_TIMEOUT
  const ctxTimeout = productionContext(['supabaseFetchWithTimeout'], {
    SUPA_URL: 'https://example.invalid',
    SUPABASE_REQUEST_TIMEOUT_MS: 2000,
    SUPABASE_BODY_TIMEOUT_MS: 40,
    _activePageRequestController: new AbortController(),
    navigator: { onLine: true },
    Request,
    fetch: async () => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: { cancel: async () => {} },
      text: () => new Promise(() => {}),
      json: () => new Promise(() => {}),
    }),
  });
  const resTimeout = await ctxTimeout.supabaseFetchWithTimeout(
    'https://example.invalid/rest/v1/rpc/get_management_read_bundle_v273',
    { method: 'POST' },
  );
  await assert.rejects(resTimeout.text(), err => err?.code === 'REQUEST_TIMEOUT');

  // 2. Mid-body menu switch aborts immediately with AbortError
  const scope = new AbortController();
  const ctxAbort = productionContext(['supabaseFetchWithTimeout'], {
    SUPA_URL: 'https://example.invalid',
    SUPABASE_REQUEST_TIMEOUT_MS: 5000,
    SUPABASE_BODY_TIMEOUT_MS: 5000,
    _activePageRequestController: scope,
    navigator: { onLine: true },
    Request,
    fetch: async () => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: { cancel: async () => {} },
      text: () => new Promise(() => {}),
    }),
  });
  const resAbort = await ctxAbort.supabaseFetchWithTimeout(
    'https://example.invalid/rest/v1/rpc/get_management_read_bundle_v273',
    { method: 'POST' },
  );
  const reading = resAbort.text();
  scope.abort();
  await assert.rejects(reading, err => err?.name === 'AbortError');
});

test('supabaseFetchWithTimeout retries expanded read RPCs on 503 and never retries write RPCs', async () => {
  const reads = [
    'get_management_view_version_v271',
    'get_my_tasks_workspace',
    'get_assignment_workspace_v286',
    'get_count_offline_bundle_v279',
  ];
  for (const name of [...reads, 'submit_count_operation_v279']) {
    let calls = 0;
    const ctx = productionContext(['supabaseFetchWithTimeout'], {
      SUPA_URL: 'https://example.invalid',
      SUPABASE_REQUEST_TIMEOUT_MS: 2000,
      SUPABASE_BODY_TIMEOUT_MS: 2000,
      _activePageRequestController: new AbortController(),
      navigator: { onLine: true },
      Request,
      fetch: async () => {
        calls++;
        return new Response('', { status: calls === 1 ? 503 : 200 });
      },
    });
    const res = await ctx.supabaseFetchWithTimeout(
      `https://example.invalid/rest/v1/rpc/${name}`,
      { method: 'POST' },
    );
    assert.equal(calls, reads.includes(name) ? 2 : 1, name);
    assert.equal(res.status, reads.includes(name) ? 200 : 503, name);
  }
});

test('sv-dash watchdogs arm real timeout, extend on progress, and enforce hard ceiling', async () => {
  const events = [];
  const ctx = productionContext(
    ['pageLoadTimeoutForCurrentRoute', 'clearPageLoadingSafetyTimer', 'touchPageLoadingProgressV290',
      'armPageLoadingSafetyTimer', 'runPageLoaderWithTimeout'],
    {
      S: { page: 'sv-dash', _dashTab: 'summary' },
      _dashTab: 'summary',
      PAGE_LOAD_TIMEOUT_MS: 45000,
      _pageLoadingVisualToken: 1,
      _pageLoadingVisualStartedAt: Date.now(),
      _pageLoadingSafetyTimer: null,
      _pageLoadingSafetyDeadline: 0,
      _activePageRequestController: new AbortController(),
      expirePageLoadingVisual: () => events.push('expired'),
      markCurrentPageViewReady: () => events.push('ready'),
      finishPageLoadingVisual: () => events.push('finish'),
      failPageLoadingVisual: () => events.push('fail'),
    },
  );
  assert.equal(ctx.pageLoadTimeoutForCurrentRoute(), 60000);
  ctx.S._dashTab = 'layout';
  assert.equal(ctx.pageLoadTimeoutForCurrentRoute(), 90000);
  ctx.S._dashTab = 'summary';

  // armPageLoadingSafetyTimer must no longer disable watchdog on sv-dash
  ctx.armPageLoadingSafetyTimer(1, { safetyMs: 5000 });
  assert.ok(ctx._pageLoadingSafetyDeadline > Date.now());
  ctx.clearPageLoadingSafetyTimer();

  // touchPageLoadingProgressV290 extends deadline, capped at startedAt + 120000
  const started = Date.now() - 110000;
  ctx._pageLoadingVisualStartedAt = started;
  ctx._pageLoadingSafetyDeadline = Date.now() + 2000;
  ctx.touchPageLoadingProgressV290(50000);
  assert.equal(ctx._pageLoadingSafetyDeadline, started + 120000);
  ctx.clearPageLoadingSafetyTimer();

  // runPageLoaderWithTimeout aborts stalled sv-dash loader cleanly
  const stalledCtx = productionContext(['runPageLoaderWithTimeout'], {
    S: { page: 'sv-dash', _dashTab: 'summary' },
    _activePageRequestController: new AbortController(),
    _pageLoadingSafetyDeadline: 0,
    pageLoadTimeoutForCurrentRoute: () => 40,
    markCurrentPageViewReady: () => events.push('ready'),
    finishPageLoadingVisual: () => events.push('finish'),
    failPageLoadingVisual: () => events.push('fail'),
  });
  await assert.rejects(
    stalledCtx.runPageLoaderWithTimeout(() => new Promise(() => {}), stalledCtx._activePageRequestController),
    err => err?.code === 'PAGE_LOAD_TIMEOUT',
  );
  assert.equal(stalledCtx._activePageRequestController.signal.aborted, true);
});

test('invokeProtectedEdge enforces timeout and aborts only read actions on navigation', async () => {
  const base = {
    SUPA_URL: 'https://example.invalid',
    EDGE_REQUEST_TIMEOUT_MS: 40,
    protectedFunctionHeaders: async () => ({ Authorization: 'Bearer t' }),
  };

  // Read action times out
  const readTimeoutCtx = productionContext(['invokeProtectedEdge'], {
    ...base,
    _activePageRequestController: new AbortController(),
    fetch: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  await assert.rejects(readTimeoutCtx.invokeProtectedEdge('admin-settings-v65', 'user_list'), err => err?.code === 'REQUEST_TIMEOUT');

  // Read action aborts immediately on menu switch
  const readScope = new AbortController();
  const readAbortCtx = productionContext(['invokeProtectedEdge'], {
    ...base,
    EDGE_REQUEST_TIMEOUT_MS: 5000,
    _activePageRequestController: readScope,
    fetch: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  const readPending = readAbortCtx.invokeProtectedEdge('admin-settings-v65', 'user_list');
  await new Promise(resolve => setImmediate(resolve));
  readScope.abort();
  await assert.rejects(readPending, err => err?.name === 'AbortError');

  // Write action is NOT aborted by menu switch
  const writeScope = new AbortController();
  const writeGate = deferred();
  const writeCtx = productionContext(['invokeProtectedEdge'], {
    ...base,
    EDGE_REQUEST_TIMEOUT_MS: 5000,
    _activePageRequestController: writeScope,
    fetch: async () => writeGate.promise,
  });
  const writePending = writeCtx.invokeProtectedEdge('admin-settings-v65', 'user_save', { id: '1' });
  await new Promise(resolve => setImmediate(resolve));
  writeScope.abort();
  writeGate.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) });
  assert.equal((await writePending).ok, true);
});

test('findVerifiedSupersetBundleV290 enforces exact lossless superset rules and rejects unsafe caches', () => {
  const arrays = ['assignments', 'snapshots', 'counts', 'approvals', 'audit', 'details', 'jobs', 'job_items',
    'found', 'paper', 'items', 'locations', 'profiles', 'remarks', 'master', 'settings'];
  const cache = new Map();
  const ctx = productionContext(
    ['dashboardReadErrorV252', 'validateDashboardRulesV252', 'managementErrorV263',
      'validateManagementBundleV263', 'findVerifiedSupersetBundleV290'],
    {
      APP_BUILD_ID: 'v2-90',
      me: { id: 'user-a' },
      prof: { role: 'admin' },
      MANAGEMENT_ARRAYS_V263: arrays,
      _managementRawCacheV263: cache,
    },
    ['MANAGEMENT_SUPERSET_TABS_V290'],
  );

  // WMS candidate bundle must NEVER be reused
  cache.set('v2-90|user-a|admin|session-a|wms', validManagementPayload({ tab: 'wms', read_contract: 'wms-candidates-v1' }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team'), null);

  // tracker/layout now losslessly serve team/log via filterRecoveryDetailsForSupersetV291.
  cache.set('v2-90|user-a|admin|session-a|tracker', validManagementPayload({ tab: 'tracker' }));
  cache.set('v2-90|user-a|admin|session-a|layout', validManagementPayload({ tab: 'layout' }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team').tab, 'tracker');
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'log').tab, 'tracker');
  // Rows as new as the menu's own are not worth another menu's; newer ones are.
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'layout'), null);
  cache.set('v2-90|user-a|admin|session-a|tracker', validManagementPayload({ tab: 'tracker', catalog_revision: 5 }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'layout').tab, 'tracker');
  cache.delete('v2-90|user-a|admin|session-a|tracker');
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team').tab, 'layout');
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'log').tab, 'layout');
  cache.delete('v2-90|user-a|admin|session-a|layout');
  // executive serves summary (with plan_location_v1 fetched separately).
  cache.set('v2-90|user-a|admin|session-a|executive', validManagementPayload({ tab: 'executive' }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'summary').tab, 'executive');
  cache.delete('v2-90|user-a|admin|session-a|executive');

  // Of several menus the newest rows are taken, whatever the listed order, unless this menu's own are as new.
  for (const [tab, revision] of [['summary', 10], ['tracker', 12], ['layout', 11]]) cache.set(`v2-90|user-a|admin|session-a|${tab}`, validManagementPayload({ tab, revision }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team').tab, 'tracker');
  cache.set('v2-90|user-a|admin|session-a|team', validManagementPayload({ tab: 'team', revision: 11 }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team').tab, 'tracker');
  cache.set('v2-90|user-a|admin|session-a|team', validManagementPayload({ tab: 'team', revision: 12 }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team'), null);
  for (const tab of ['summary', 'tracker', 'layout', 'team']) cache.delete(`v2-90|user-a|admin|session-a|${tab}`);

  // Delta or mismatched actor/session bundles must be rejected
  cache.set('v2-90|user-a|admin|session-a|summary', validManagementPayload({ tab: 'summary', actor_id: 'user-b' }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team'), null);
  cache.set('v2-90|user-a|admin|session-a|summary', validManagementPayload({ tab: 'summary', delta: true, location_ids: ['loc-1'], revision: 11 }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team'), null);

  // Valid summary bundle satisfies both team and log
  cache.set('v2-90|user-a|admin|session-a|summary', validManagementPayload({ tab: 'summary' }));
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team').tab, 'summary');
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'log').tab, 'summary');
  // Other role/session/user must miss
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team', 'user-b', 'admin'), null);
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-a', 'team', 'user-a', 'supervisor'), null);
  assert.equal(ctx.findVerifiedSupersetBundleV290('session-b', 'team', 'user-a', 'admin'), null);
});

test('loadSvDashCoreV262 reuses a verified superset bundle only at the server revision, refreshing it when it is behind', async () => {
  const arrays = ['assignments', 'snapshots', 'counts', 'approvals', 'audit', 'details', 'jobs', 'job_items',
    'found', 'paper', 'items', 'locations', 'profiles', 'remarks', 'master', 'settings'];
  for (const scenario of ['match', 'mismatch', 'refresh-failed', 'refresh-timed-out', 'refresh-aborted', 'catalog-changed', 'cold']) {
    const events = [];
    const cache = new Map();
    if (scenario !== 'cold') {
      cache.set('v2-90|user-a|admin|session-a|summary', validManagementPayload({ tab: 'summary', revision: 10, catalog_revision: 4 }));
    }
    const query = { select() { return this; }, order() { return this; }, eq() { return this; },
      then(resolve) { resolve({ data: [{ id: 'session-a', name: 'Session A', status: 'active' }], error: null }); } };
    const stop = new Error('boundary');
    const ctx = productionContext(
      ['dashboardReadErrorV252', 'validateDashboardRulesV252', 'managementErrorV263',
        'validateManagementBundleV263', 'cloneManagementBundleV263', 'findVerifiedSupersetBundleV290',
        'managementCacheKeyV263', 'refreshSupersetSourceV292', 'loadSvDashCoreV262'],
      {
        APP_BUILD_ID: 'v2-90',
        prof: { role: 'admin' },
        me: { id: 'user-a' },
        S: { page: 'sv-dash', _dashTab: 'team', _dashSid: 'session-a' },
        _dashTab: 'team',
        _activePageRequestController: new AbortController(),
        MANAGEMENT_ARRAYS_V263: arrays,
        _managementRawCacheV263: cache,
        sb: { from: () => query },
        readRememberedDashboardSession: () => 'session-a',
        resolveDashboardSessionId: () => 'session-a',
        rememberDashboardSession() {},
        sessionOptionLabel: () => 'Session A',
        escapeWmsText: x => x,
        uiCopy: x => x,
        hasManagementViewCandidateV274: () => false,
        paintVerifiedManagementCacheV263: () => false,
        readManagementViewVersionV271: async () => {
          events.push('metadata');
          return {
            schema_version: 1, actor_id: 'user-a', actor_role: 'admin', session_id: 'session-a', tab: 'team',
            revision: ['mismatch', 'refresh-failed', 'refresh-timed-out', 'refresh-aborted'].includes(scenario) ? 11 : 10,
            catalog_revision: scenario === 'catalog-changed' ? 5 : 4,
            unchanged: true, _unchangedV263: true, generated_at: '2026-12-25T08:05:00Z',
          };
        },
        loadManagementBundleV263: async (sessionId, tab, options = {}) => {
          events.push(`bundle:${tab}`);
          if (tab === 'team') return validManagementPayload({ tab, revision: 99 });
          // The real function merges the changed Locations into its cache first.
          assert.equal(options.metadataOnly, true);
          if (scenario === 'refresh-failed') return null;
          if (scenario === 'refresh-timed-out') throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
          if (scenario === 'refresh-aborted') throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
          cache.set('v2-90|user-a|admin|session-a|summary', validManagementPayload({ tab, revision: 12, catalog_revision: 4 }));
          return { revision: 12, catalog_revision: 4, generated_at: '2026-12-25T08:06:00Z', _unchangedV263: false };
        },
        applyManagementSettingsV263() {},
        managementRowsV263: bundle => { events.push(`rows:${bundle.revision}`); throw stop; },
      },
      ['MANAGEMENT_SUPERSET_TABS_V290'],
    );
    await assert.rejects(ctx.loadSvDashCoreV262(), err => scenario === 'refresh-aborted' ? err.name === 'AbortError' : err === stop);
    if (scenario === 'refresh-aborted') assert.deepEqual(events, ['metadata', 'bundle:summary']); // the user left: nothing more is read
    // The refresh is only a shortcut: when it runs out of time, the requested menu is read itself.
    if (scenario === 'refresh-timed-out') assert.deepEqual(events, ['metadata', 'bundle:summary', 'bundle:team', 'rows:99']);
    if (scenario === 'match') assert.deepEqual(events, ['metadata', 'rows:10']);
    // Behind the server: fetch the change for the loaded menu, not a second full read.
    if (scenario === 'mismatch') assert.deepEqual(events, ['metadata', 'bundle:summary', 'rows:12']);
    if (scenario === 'refresh-failed') assert.deepEqual(events, ['metadata', 'bundle:summary', 'bundle:team', 'rows:99']);
    if (scenario === 'catalog-changed') assert.deepEqual(events, ['metadata', 'bundle:team', 'rows:99']);
    if (scenario === 'cold') assert.deepEqual(events, ['bundle:team', 'rows:99']);
  }
});

test('fetchDashboardPagedRowsV266 probes page 0, runs parallel waves of 3, drops to 1 and halves on 57014 retaining prefix', async () => {
  // 1. Healthy DB probes page 0 alone, then fetches offsets [1000,2000,3000] in parallel wave.
  const waveStarts = [];
  let inFlight = 0, maxInFlight = 0;
  const ctxOk = productionContext(['isStatementTimeoutErrorV264', 'fetchDashboardPagedRowsV266'], {
    S: { page: 'sv-dash' }, me: { id: 'user-a' }, prof: { role: 'admin' },
    SUPABASE_READ_PAGE_SIZE: 1000, _dashboardLegacyPageSizeV264: 1000,
    _activePageRequestController: new AbortController(),
    updateDashboardTimeoutLoadingV264() {}, waitForDashboardRetryV265: async () => {},
    touchPageLoadingProgressV290() {},
    sb: {
      from: () => ({
        select() { return this; },
        range(from, to) {
          const size = to - from + 1;
          waveStarts.push(from);
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          return Promise.resolve().then(() => {
            inFlight--;
            if (from === 2000) return { data: Array.from({ length: 120 }, (_, i) => ({ id: from + i })), error: null };
            if (from >= 3000) return { data: [], error: null };
            return { data: Array.from({ length: size }, (_, i) => ({ id: from + i })), error: null };
          });
        },
      }),
    },
  });
  const okRes = await ctxOk.fetchDashboardPagedRowsV266('stock_snapshot', 'id', q => q);
  assert.equal(okRes.error, null);
  assert.equal(okRes.data.length, 2120);
  assert.equal(okRes.data[0].id, 0);
  assert.equal(okRes.data[2119].id, 2119);
  assert.deepEqual(waveStarts, [0, 1000, 2000, 3000]);
  assert.equal(maxInFlight, 3);

  // 2. Timeout at page 0 halves 1000 -> 500 -> 250 -> 125 sequentially (concurrency = 1).
  const ranges = [];
  let progressCalls = 0;
  let attempt = 0;
  const ctx = productionContext(['isStatementTimeoutErrorV264', 'fetchDashboardPagedRowsV266'], {
    S: { page: 'sv-dash' }, me: { id: 'user-a' }, prof: { role: 'admin' },
    SUPABASE_READ_PAGE_SIZE: 1000, _dashboardLegacyPageSizeV264: 1000,
    _activePageRequestController: new AbortController(),
    updateDashboardTimeoutLoadingV264() {}, waitForDashboardRetryV265: async () => {},
    touchPageLoadingProgressV290: () => { progressCalls++; },
    sb: {
      from: () => ({
        select() { return this; },
        range(from, to) {
          ranges.push(to - from + 1);
          attempt++;
          if (attempt <= 3) return { then: resolve => resolve({ data: null, error: { code: '57014', message: 'statement timeout' } }) };
          return { then: resolve => resolve({ data: [{ id: 1 }], error: null }) };
        },
      }),
    },
  });
  const res = await ctx.fetchDashboardPagedRowsV266('stock_snapshot', 'id', q => q);
  assert.deepEqual(ranges, [1000, 500, 250, 125]);
  assert.equal(res.data.length, 1);
  assert.equal(progressCalls, 1);
});

test('loadAdHistory defaults to active Session and fetches child records only for displayed assignments', async () => {
  const queries = [];
  const childCalls = [];
  const dom = { innerHTML: '' };
  const makeQuery = (table, rows) => {
    const state = { table, filters: [], range: null };
    queries.push(state);
    const q = {
      select() { return q; },
      order() { return q; },
      eq(col, val) { state.filters.push([col, val]); return q; },
      in(col, vals) { state.filters.push([col, vals]); return q; },
      limit(n) { state.limit = n; return q; },
      range(from, to) { state.range = [from, to]; return q; },
      abortSignal() { return q; },
      then(resolve) { resolve({ data: rows, error: null }); },
    };
    return q;
  };
  const ctx = productionContext(['loadAdHistory'], {
    prof: { role: 'admin' },
    S: { page: 'ad-history' },
    _historyLoadRequestId: 0,
    _activePageRequestController: new AbortController(),
    cnt: () => dom,
    Q: () => null,
    errBox: msg => `err:${msg}`,
    uiCopy: th => th,
    uiLocale: () => 'en-US',
    escapeWmsText: x => String(x),
    sessionOptionLabel: s => s.name,
    locationSortControlHtml: () => '',
    tagInfo: st => ({ cls: 'tag-gray', lbl: st }),
    readRememberedDashboardSession: () => '',
    buildActualCounterMap: () => ({ a1: ['Alice'] }),
    sortRowsByLocation: rows => rows,
    fetchSupabaseRowsByValues: async (table, _cols, _col, ids) => {
      childCalls.push({ table, ids: [...ids] });
      return { data: [], error: null };
    },
    sb: {
      from: table => {
        if (table === 'count_sessions') {
          return makeQuery(table, [
            { id: 'sess-active', name: 'Active', status: 'active' },
            { id: 'sess-old', name: 'Old', status: 'closed' },
          ]);
        }
        if (table === 'counter_names') return makeQuery(table, [{ id: 'c1', name: 'Alice' }]);
        if (table === 'assignments') {
          return makeQuery(table, [{ id: 'a1', status: 'completed', created_at: '2026-12-25T00:00:00Z',
            location_id: 'l1', session_id: 'sess-active', locations: { code: 'A-1' }, count_sessions: { name: 'Active' } }]);
        }
        return makeQuery(table, []);
      },
    },
  });
  await ctx.loadAdHistory();
  assert.equal(ctx.S._histSid, 'sess-active');
  const assignQuery = queries.find(q => q.table === 'assignments');
  assert.deepEqual(assignQuery.filters, [['session_id', 'sess-active']]);
  assert.deepEqual(assignQuery.range, [0, 100]); // one more than is shown, to know whether older ones exist
  assert.deepEqual(childCalls, [
    { table: 'count_records', ids: ['a1'] },
    { table: 'audit_log', ids: ['a1'] },
  ]);
});

test('sw.js times out stalled navigate fetches and never caches non-OK responses', async () => {
  const listeners = {};
  const cachedPut = [];
  let fetchMode = 'hang';
  const sandbox = {
    URL,
    AbortController,
    setTimeout: fn => setTimeout(fn, 25),
    clearTimeout,
    location: { origin: 'https://example.test' },
    self: { addEventListener: (name, fn) => { listeners[name] = fn; } },
    caches: {
      match: async key => (key === './index.html' ? { ok: true, fromCache: true } : undefined),
      open: async () => ({ put: async (req, res) => { cachedPut.push({ req, res }); } }),
    },
    fetch: (_req, opts) => {
      if (fetchMode === 'hang') {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'AbortError' })));
        });
      }
      return Promise.resolve({ ok: fetchMode === 'ok', status: fetchMode === 'ok' ? 200 : 503, clone() { return this; } });
    },
  };
  vm.runInNewContext(SW, sandbox);
  assert.match(SW, /const CACHE_NAME = 'cycle-count-pwa-v292';/);
  assert.doesNotMatch(SW, /skipWaiting\(|clients\.claim\(/);

  const runNav = async () => {
    let resultPromise;
    listeners.fetch({
      request: { method: 'GET', url: 'https://example.test/', mode: 'navigate' },
      respondWith: p => { resultPromise = p; },
    });
    return resultPromise;
  };

  const fallback = await runNav();
  assert.equal(fallback.fromCache, true);

  fetchMode = 'error';
  await runNav();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cachedPut.length, 0);

  fetchMode = 'ok';
  await runNav();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cachedPut.length, 1);
});

test('index.html V2.90 metadata, dead-code removal, and deferral invariants hold', () => {
  assert.match(HTML, /const APP_VERSION = '2\.92';/);
  assert.match(HTML, /<title>Cycle Count V2\.92<\/title>/);
  assert.match(HTML, /<body data-build="v2-92">/);
  assert.doesNotMatch(HTML, /function vespaLoaderSvg\(/);
  assert.equal((HTML.match(/^function renderExecutiveDashboard\(/gm) || []).length, 1);
  assert.equal((HTML.match(/^function executivePresentationSlidesHtml\(/gm) || []).length, 1);
  assert.equal((HTML.match(/^function renderExecutivePresentation\(/gm) || []).length, 1);
  const manageImport = extractFunction('renderManageImport').code;
  assert.match(manageImport, /id="import-delete-details"/);
  assert.match(manageImport, /addEventListener\('toggle'/);
  assert.doesNotMatch(manageImport, /if \(canImportWms\(\)\) loadDeleteZoneFilters\(\);/);
  const manageAssign = extractFunction('renderManageAssign').code;
  assert.doesNotMatch(manageAssign, /annual_form_logo_data_url/);
  const tasksCore = extractFunction('loadCTasksCoreV270').code;
  assert.match(tasksCore, /get_my_tasks_workspace[\s\S]{0,160}abortSignal\(loadScope\.signal\)/);
  const boot = extractFunction('boot').code;
  assert.ok(boot.indexOf('onAuthStateChange') > 0);
  assert.ok(boot.indexOf('onAuthStateChange') < boot.indexOf('await brandingPromise'));
});
