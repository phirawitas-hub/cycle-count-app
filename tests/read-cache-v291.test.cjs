'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { indexedDB } = require('fake-indexeddb');
const { productionContext } = require('./production-harness.cjs');
const columns = require('./fixtures/management-columns-v273.json');

const ARRAYS = Object.keys(columns);
const plain = v => JSON.parse(JSON.stringify(v));

function mgmtPayload(overrides = {}) {
  return {
    schema_version: 1, actor_id: 'user-a', session_id: 'session-a', tab: 'summary',
    revision: 10, catalog_revision: 4, unchanged: false, delta: false, location_ids: [],
    rules: { max_rounds: 3, repeat_match_action: 'recount' },
    generated_at: '2026-12-25T08:00:00Z',
    ...Object.fromEntries(ARRAYS.map(k => [k, []])),
    row_counts: Object.fromEntries(ARRAYS.map(k => [k, 0])),
    ...overrides,
  };
}

function packWire(raw) {
  const packed = {
    schema_version: raw.schema_version, actor_id: raw.actor_id, session_id: raw.session_id,
    tab: raw.tab, revision: raw.revision, catalog_revision: raw.catalog_revision,
    unchanged: false, delta: false, location_ids: [], rules: raw.rules,
    generated_at: raw.generated_at, wire_format: 'columns-v1',
    columns: plain(columns), row_counts: { ...raw.row_counts },
  };
  if (raw.read_contract) packed.read_contract = raw.read_contract;
  for (const k of ARRAYS) {
    packed[k] = raw[k].map(row => columns[k].map(c => (row[c] === undefined ? null : row[c])));
  }
  return packed;
}

function makeCacheCtx(extra = {}) {
  const dbName = `cc_read_cache_test_${Math.random().toString(36).slice(2)}`;
  const ctx = productionContext(
    ['dashboardReadErrorV252', 'validateDashboardRulesV252', 'managementErrorV263',
      'validateManagementBundleV263', 'decodeManagementWireV273', 'encodeManagementWireV291',
      'fastDeepCloneV291', 'cloneManagementBundleV263', 'mergeManagementBundleV263',
      'managementCacheKeyV263', 'isStatementTimeoutErrorV264', 'readManagementWireV273',
      'readWmsWireV275', 'createReadCacheV291', 'loadManagementBundleV263',
      'filterRecoveryDetailsForSupersetV291', 'deriveSupersetBundleV291', 'findVerifiedSupersetBundleV290'],
    {
      APP_BUILD_ID: 'v2-91', me: { id: 'user-a' }, prof: { role: 'admin' },
      queueMicrotask, requestIdleCallback: fn => queueMicrotask(fn), TextEncoder, TextDecoder, Response, structuredClone,
      MANAGEMENT_ARRAYS_V263: ARRAYS,
      WMS_COUNT_BASELINE_ACTION: 'wms_import_count_baseline',
      _activePageRequestController: new AbortController(),
      _managementRawCacheV263: new Map(), _managementMetricsV263: [],
      _managementRpcMissingV263: false, _lastManagementCallOutcomeV291: { key: '', outcome: '' },
      updateDashboardTimeoutLoadingV264() {},
      sb: { rpc: async () => ({ data: mgmtPayload(), error: null }) },
      ...extra,
    },
    ['MANAGEMENT_COLUMNS_V273', 'READ_CACHE_DB_NAME_V291', 'READ_CACHE_MAX_ENTRIES_V291',
      'READ_CACHE_TTL_MS_V291', 'MANAGEMENT_SUPERSET_TABS_V290'],
  );
  return { ctx, dbName };
}

test('read cache persists separately from cycle_count_work_v279 and supports raw + gzip roundtrip', async () => {
  const { ctx, dbName } = makeCacheCtx();
  const dbConst = vm.runInContext('READ_CACHE_DB_NAME_V291', ctx);
  assert.equal(dbConst, 'cycle_count_read_cache_v291');
  assert.notEqual(dbConst, 'cycle_count_work_v279');

  const sample = packWire(mgmtPayload({
    items: [{ id: 'it-1', code: 'SKU-1', description: 'ไทย', uom: 'EA', category: 'C' }],
    row_counts: { ...mgmtPayload().row_counts, items: 1 },
  }));
  for (const useGzip of [false, true]) {
    const cache = ctx.createReadCacheV291({
      indexedDB, databaseName: `${dbName}_${useGzip}`, preferGzip: useGzip,
      CompressionStream: useGzip ? globalThis.CompressionStream : undefined,
      DecompressionStream: useGzip ? globalThis.DecompressionStream : undefined,
      buildId: () => 'v2-91',
    });
    const key = 'v2-91|user-a|admin|session-a|summary';
    await cache.put({
      key, kind: 'mgmt', buildId: 'v2-91', actorId: 'user-a', role: 'admin',
      sessionId: 'session-a', tab: 'summary', readContract: '', revision: 10, catalogRevision: 4,
    }, sample);
    const hit = await cache.getCandidate(key, {
      kind: 'mgmt', buildId: 'v2-91', actorId: 'user-a', role: 'admin', sessionId: 'session-a', tab: 'summary',
    });
    assert.ok(hit);
    assert.equal(hit.meta.encoding, useGzip && typeof globalThis.CompressionStream === 'function' ? 'gzip-columns-v1' : 'columns-v1');
    assert.equal(hit.raw.items[0].description, 'ไทย');
    await cache.close();
  }
});

test('read cache enforces LRU max 6, TTL 24h, buildId pruning, and actor-only clear', async () => {
  let clock = 1_000_000;
  const { ctx, dbName } = makeCacheCtx();
  const cache = ctx.createReadCacheV291({ indexedDB, databaseName: dbName, now: () => clock, buildId: () => 'v2-91' });
  const putEntry = async (tab, actorId = 'user-a', buildId = 'v2-91') => {
    const key = `${buildId}|${actorId}|admin|s1|${tab}`;
    await cache.put({
      key, kind: 'mgmt', buildId, actorId, role: 'admin', sessionId: 's1', tab,
      readContract: tab === 'wms' ? 'wms-candidates-v1' : '', revision: 1, catalogRevision: 1,
    }, packWire(mgmtPayload({ tab, actor_id: actorId, session_id: 's1', revision: 1, catalog_revision: 1,
      ...(tab === 'wms' ? { read_contract: 'wms-candidates-v1' } : {}) })));
    clock += 10;
    return key;
  };
  const keys = [];
  for (let i = 0; i < 7; i++) keys.push(await putEntry(`tab-${i}`));
  // Entry 0 must be evicted (max 6)
  assert.equal(await cache.getCandidate(keys[0], { kind: 'mgmt', buildId: 'v2-91', actorId: 'user-a', role: 'admin', sessionId: 's1', tab: 'tab-0' }), null);
  assert.ok(await cache.getCandidate(keys[6], { kind: 'mgmt', buildId: 'v2-91', actorId: 'user-a', role: 'admin', sessionId: 's1', tab: 'tab-6' }));

  // Actor-scoped clear leaves other actor intact
  const otherKey = await putEntry('summary', 'user-b');
  await cache.clear({ actorId: 'user-a' });
  assert.equal(await cache.getCandidate(keys[6], { kind: 'mgmt', buildId: 'v2-91', actorId: 'user-a', role: 'admin', sessionId: 's1', tab: 'tab-6' }), null);
  assert.ok(await cache.getCandidate(otherKey, { kind: 'mgmt', buildId: 'v2-91', actorId: 'user-b', role: 'admin', sessionId: 's1', tab: 'summary' }));

  // TTL expiration (> 24h)
  clock += 24 * 60 * 60 * 1000 + 1;
  assert.equal(await cache.getCandidate(otherKey, { kind: 'mgmt', buildId: 'v2-91', actorId: 'user-b', role: 'admin', sessionId: 's1', tab: 'summary' }), null);
  await cache.close();
});

test('corrupt or mismatched IDB cache is purged before sending revision; failed server read never promotes candidate', async () => {
  const { ctx, dbName } = makeCacheCtx();
  const cache = ctx.createReadCacheV291({ indexedDB, databaseName: dbName, buildId: () => 'v2-91' });
  ctx._readCacheV291 = cache;
  const key = 'v2-91|user-a|admin|session-a|summary';

  // Corrupt payload stored -> discarded, sends null revisions
  await cache.put({
    key, kind: 'mgmt', buildId: 'v2-91', actorId: 'user-a', role: 'admin',
    sessionId: 'session-a', tab: 'summary', readContract: '', revision: 10, catalogRevision: 4,
  }, { broken: true });
  const calls = [];
  ctx.sb.rpc = async (_n, params) => { calls.push(params); return { data: packWire(mgmtPayload()), error: null }; };
  await ctx.loadManagementBundleV263('session-a', 'summary');
  assert.equal(calls[0].p_since_revision, null);
  assert.equal(calls[0].p_since_catalog, null);
  await new Promise(r => setImmediate(r));

  // Clear in-memory cache; simulate server 42501 / 57014 -> IDB candidate MUST NOT promote into _managementRawCacheV263
  ctx._managementRawCacheV263.clear();
  for (const err of [{ code: '42501', message: 'denied' }, { code: '57014', message: 'timeout' }]) {
    ctx.sb.rpc = async () => ({ data: null, error: err });
    if (err.code === '42501') {
      await assert.rejects(ctx.loadManagementBundleV263('session-a', 'summary'), e => e.code === '42501');
    } else {
      assert.equal(await ctx.loadManagementBundleV263('session-a', 'summary'), null);
      assert.equal(ctx._lastManagementCallOutcomeV291.outcome, 'timeout-fallback');
    }
    assert.equal(ctx._managementRawCacheV263.size, 0);
  }
  // Server confirms unchanged:true -> NOW promotes IDB candidate!
  ctx.sb.rpc = async (_n, params) => {
    assert.equal(params.p_since_revision, 10);
    return { data: { schema_version: 1, actor_id: 'user-a', session_id: 'session-a', tab: 'summary', revision: 10, catalog_revision: 4, unchanged: true }, error: null };
  };
  const verified = await ctx.loadManagementBundleV263('session-a', 'summary');
  assert.equal(verified._unchangedV263, true);
  assert.equal(ctx._managementRawCacheV263.size, 1);
  await cache.close();
});

test('filterRecoveryDetailsForSupersetV291 replicates POSIX zero/blank/NULL/multi-assignment SQL semantics', () => {
  const { ctx } = makeCacheCtx();
  const bundle = mgmtPayload({
    tab: 'tracker',
    assignments: [
      { id: 'a1', session_id: 'session-a', location_id: 'l-zero-oh' },
      { id: 'a2', session_id: 'session-a', location_id: 'l-zero-base' },
      { id: 'a3', session_id: 'session-a', location_id: 'l-uncounted-zero' },
      { id: 'a4', session_id: 'session-a', location_id: 'l-nbsp-base' },
      { id: 'a5', session_id: 'session-a', location_id: 'l-multi' },
      { id: 'a6', session_id: 'session-a', location_id: 'l-multi' },
      { id: 'a7', session_id: 'session-a', location_id: 'l-normal' },
    ],
    snapshots: [
      { id: 's1', session_id: 'session-a', location_id: 'l-zero-oh', item_id: 'i1', onhand_qty: 0 },
      { id: 's2', session_id: 'session-a', location_id: 'l-zero-base', item_id: 'i1', onhand_qty: 5 },
      { id: 's3', session_id: 'session-a', location_id: 'l-uncounted-zero', item_id: 'i1', onhand_qty: 0 },
      { id: 's4', session_id: 'session-a', location_id: 'l-nbsp-base', item_id: 'i1', onhand_qty: 5 },
      { id: 's5', session_id: 'session-a', location_id: 'l-multi', item_id: 'i1', onhand_qty: 0 },
      { id: 's6', session_id: 'session-a', location_id: 'l-normal', item_id: 'i1', onhand_qty: 9 },
    ],
    counts: [
      { id: 'c1', assignment_id: 'a1', item_id: 'i1', round: 1, count_qty: 0 },
      { id: 'c2', assignment_id: 'a2', item_id: 'i1', round: 1, count_qty: 5 },
      { id: 'c4', assignment_id: 'a4', item_id: 'i1', round: 1, count_qty: 5 },
      { id: 'c6', assignment_id: 'a6', item_id: 'i1', round: 1, count_qty: 0 },
      { id: 'c7', assignment_id: 'a7', item_id: 'i1', round: 1, count_qty: 9 },
    ],
    audit: [
      { id: 'b1', session_id: 'session-a', assignment_id: 'a2', item_id: 'i1', action: 'wms_import_count_baseline', old_value: ' +0.00e+2 ' },
      { id: 'b2', session_id: 'session-a', assignment_id: 'a4', item_id: 'i1', action: 'wms_import_count_baseline', old_value: '\u00a00\u00a0' },
    ],
    details: [
      { id: 'd1', location_id: 'l-zero-oh' },
      { id: 'd2', location_id: 'l-zero-base' },
      { id: 'd3', location_id: 'l-uncounted-zero' },
      { id: 'd4', location_id: 'l-nbsp-base' },
      { id: 'd5', location_id: 'l-multi' },
      { id: 'd6', location_id: 'l-normal' },
    ],
  });
  const kept = ctx.filterRecoveryDetailsForSupersetV291(bundle).map(r => r.id);
  // l-uncounted-zero excluded (not counted); l-nbsp-base excluded (NBSP != POSIX [[:space:]]); l-multi kept (2nd assignment a6 counted!)
  assert.deepStrictEqual(plain(kept), ['d1', 'd2', 'd5']);

  // deriveSupersetBundleV291 executive -> summary filters found to pending_review and clears photo_url/paper/master
  const exec = mgmtPayload({
    tab: 'executive',
    counts: [{ id: 'c1', assignment_id: 'a1', item_id: 'i1', round: 1, count_qty: 1, photo_url: 'https://x/p.jpg' }],
    found: [
      { id: 'f1', session_id: 'session-a', status: 'pending_review', discovered_by: 'u-f', photo_url: 'https://x/f.jpg' },
      { id: 'f2', session_id: 'session-a', status: 'approved', discovered_by: 'u-old', photo_url: 'https://x/f2.jpg' },
    ],
    paper: [{ id: 'p1', session_id: 'session-a' }],
    items: [{ id: 'i1', code: 'A' }, { id: 'i-found-only', code: 'F' }],
    profiles: [{ id: 'u-f', name: 'Finder' }, { id: 'u-old', name: 'Old' }],
    master: [{ id: 'm1', item_code: 'A' }],
  });
  const sum = ctx.deriveSupersetBundleV291(exec, 'summary', [{ id: 'plan_location_v1', key: 'plan_location_v1', value: { zones: [] } }]);
  assert.equal(sum.tab, 'summary');
  assert.equal(sum.counts[0].photo_url, null);
  assert.equal(sum.found.length, 1);
  assert.equal(sum.found[0].photo_url, null);
  assert.equal(sum.paper.length, 0);
  assert.equal(sum.master.length, 0);
  assert.deepStrictEqual(plain(sum.items.map(i => i.id)), ['i1']);
  assert.deepStrictEqual(plain(sum.profiles.map(p => p.id)), ['u-f']);
  assert.equal(sum.settings[0].key, 'plan_location_v1');
});

test('explicitLogout clears actor read cache while auto-expiry keeps it and neither touches cycle_count_work_v279', async () => {
  const clears = [];
  const ctx = productionContext(['clearLocalAuthSession'], {
    me: { id: 'actor-a' }, prof: { role: 'admin' }, AUTH_STORAGE_KEY: 'auth',
    _countOfflineDraftChainV279: Promise.resolve(), _countNormalDraftChainV280: Promise.resolve(),
    _readCacheV291: { clear: async opts => { clears.push({ ...opts, signedOut: !ctx.me }); } },
    closeCountOfflineV279() {}, stopWarehouseLayoutRealtimeSync() {}, stopWarehouseLayoutLiveSync() {},
    stopLoginSessionGuard() {}, invalidatePageViewCache() {}, invalidateDashboardCache() {},
    clearSensitiveClientData() {}, sb: { auth: { signOut: async () => ({}) } },
  });
  await ctx.clearLocalAuthSession();
  assert.equal(clears.length, 0);
  ctx.me = { id: 'actor-a' };
  await ctx.clearLocalAuthSession({ explicitLogout: true });
  // Once at once, and once more when no menu that was still loading can save its rows any longer.
  assert.deepStrictEqual(plain(clears), [{ actorId: 'actor-a', signedOut: false }, { actorId: 'actor-a', signedOut: true }]);
});

test('quota / unavailable IndexedDB fails silently without breaking reads', async () => {
  const { ctx } = makeCacheCtx();
  const cache = ctx.createReadCacheV291({
    indexedDB: { open() { throw new Error('SecurityError'); } },
  });
  assert.equal(await cache.getCandidate('k'), null);
  await assert.doesNotReject(() => cache.put({ key: 'k', kind: 'mgmt' }, mgmtPayload()));
  await assert.doesNotReject(() => cache.touch('k'));
  await assert.doesNotReject(() => cache.clear({ actorId: 'u1' }));
});

test('tracker -> layout derives exact recovery details and keeps photos/jobs/settings', () => {
  const { ctx } = makeCacheCtx();
  const tracker = mgmtPayload({
    tab: 'tracker',
    assignments: [
      { id: 'a1', session_id: 'session-a', location_id: 'l-zero' },
      { id: 'a2', session_id: 'session-a', location_id: 'l-norm' },
    ],
    snapshots: [
      { id: 's1', session_id: 'session-a', location_id: 'l-zero', item_id: 'i1', onhand_qty: 0 },
      { id: 's2', session_id: 'session-a', location_id: 'l-norm', item_id: 'i1', onhand_qty: 5 },
    ],
    counts: [{ id: 'c1', assignment_id: 'a1', item_id: 'i1', round: 1, count_qty: 0, photo_url: 'https://x/p.jpg' }],
    details: [{ id: 'd1', location_id: 'l-zero' }, { id: 'd2', location_id: 'l-norm' }],
    jobs: [{ id: 'j1', session_id: 'session-a', job_code: 'JOB-1' }],
    job_items: [{ id: 'ji1', session_id: 'session-a', location_id: 'l-zero', job_id: 'j1' }],
  });
  const settings = [
    { id: 'warehouse_layout_v1', key: 'warehouse_layout_v1', value: { zones: [] } },
    { id: 'plan_location_v1', key: 'plan_location_v1', value: { zones: [] } },
  ];
  const layout = ctx.deriveSupersetBundleV291(tracker, 'layout', settings);
  assert.equal(layout.tab, 'layout');
  assert.deepStrictEqual(plain(layout.details.map(d => d.id)), ['d1']);
  assert.equal(layout.counts[0].photo_url, 'https://x/p.jpg');
  assert.equal(layout.jobs.length, 1);
  assert.equal(layout.job_items.length, 1);
  assert.equal(layout.settings.length, 2);
});

test('loadSvDashCoreV262 skips v252 RPC after v273 hits 57014 and runs session-scoped baseline_audit in Wave 1', async () => {
  let v252Calls = 0;
  const fromTables = [];
  const makeQuery = table => {
    fromTables.push(table);
    const q = {
      select() { return q; }, order() { return q; }, eq() { return q; }, in() { return q; }, range() { return q; },
      abortSignal() { return q; },
      then(resolve) {
        if (table === 'count_sessions') return resolve({ data: [{ id: 'session-a', name: 'S', status: 'active' }], error: null });
        if (table === 'assignments') return resolve({ data: [{ id: 'a1', session_id: 'session-a', location_id: 'l1', status: 'pending' }], error: null });
        return resolve({ data: [], error: null });
      },
    };
    return q;
  };
  const ctx = productionContext(
    ['managementErrorV263', 'requireManagementRowsV271', 'loadSvDashCoreV262'],
    {
      APP_BUILD_ID: 'v2-91', me: { id: 'user-a' }, prof: { role: 'admin' },
      S: { page: 'sv-dash', _dashTab: 'team', _dashSid: 'session-a' }, _dashTab: 'team',
      _activePageRequestController: new AbortController(),
      _lastManagementCallOutcomeV291: { key: 'k', outcome: 'timeout-fallback' },
      WMS_COUNT_BASELINE_ACTION: 'wms_import_count_baseline',
      sb: { from: makeQuery },
      readRememberedDashboardSession: () => 'session-a',
      resolveDashboardSessionId: () => 'session-a',
      rememberDashboardSession() {}, sessionOptionLabel: () => 'S', escapeWmsText: x => x, uiCopy: x => x,
      hasManagementViewCandidateV274: () => false, findVerifiedSupersetBundleV290: () => null,
      paintVerifiedManagementCacheV263: () => false,
      loadManagementBundleV263: async () => null,
      readManagementViewVersionV271: async () => null,
      applyManagementSettingsV263() {},
      managementRowsV263: (_b, _k, fn) => fn(),
      fetchPagedSupabaseRows: async (t) => { fromTables.push(`paged:${t}`); return { data: t === 'assignments' ? [{ id: 'a1', session_id: 'session-a', location_id: 'l1', status: 'pending' }] : [], error: null }; },
      fetchSupabaseRowsByValues: async (t) => { fromTables.push(`byVal:${t}`); return { data: [], error: null }; },
      loadDashboardRulesV252: async () => ({ maxRounds: 3, repeatMatchAction: 'recount' }),
      loadDashboardReadBundleV252: async () => { v252Calls++; return null; },
      dashboardBundleRowsV252: (_p, _k, fn) => fn(),
      assignmentPhysicalCountFinished: () => false, assignmentPendingVarianceReview: () => false,
      dashboardDateRange: () => null, filterRowsByDashboardDate: r => r,
      applyWmsCountBaselines() {}, recoverHistoricalOhInMemory: () => [],
      recoverHistoricalOhFromCompletedCountsInMemory: () => [],
      recoverHistoricalOhFromAuditInMemory: () => [],
      historicalAssignmentStatusByAudit: () => new Map(),
      recoverHistoricalOhFromStockDetailsInMemory: () => [],
      recoverCompletedAssignmentStatusesInMemory: () => [],
      deriveAssignmentWorkflowStatus: () => ({ effectiveStatus: 'pending', hasDiff: false }),
      verifyManagementFallbackV271: async () => null,
      buildTeamProgressViewV274: () => ({ html: '<div/>', teamDetailGroupsV272: [] }),
      paintManagementTabV263() {},
      window: {},
    },
  );
  await ctx.loadSvDashCoreV262();
  assert.equal(v252Calls, 0);
  assert.ok(fromTables.includes('paged:audit_log'));
  assert.ok(!fromTables.includes('byVal:audit_log'));
});

test('fetchDashboardPagedRowsV266 drops to sequential concurrency=1 and retains contiguous prefix on mid-wave 57014', async () => {
  const calls = [];
  let failOnce = true;
  const ctx = productionContext(['isStatementTimeoutErrorV264', 'fetchDashboardPagedRowsV266'], {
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
          calls.push({ from, size });
          if (from === 2000 && failOnce) {
            failOnce = false;
            return Promise.resolve({ data: null, error: { code: '57014', message: 'statement timeout' } });
          }
          const remain = Math.max(0, 2600 - from);
          const count = Math.min(size, remain);
          return Promise.resolve({ data: Array.from({ length: count }, (_, i) => ({ id: from + i })), error: null });
        },
      }),
    },
  });
  const res = await ctx.fetchDashboardPagedRowsV266('stock_snapshot', 'id', q => q);
  assert.equal(res.error, null);
  assert.equal(res.data.length, 2600);
  assert.equal(res.data[0].id, 0);
  assert.equal(res.data[2599].id, 2599);
  // Ensure contiguous unique IDs (zero dupes, zero gaps)
  for (let i = 0; i < 2600; i++) assert.equal(res.data[i].id, i);
  // After timeout at 2000, next fetch must halve to 500 starting right at 2000
  const postTimeout = calls.slice(calls.findIndex(c => c.from === 2000 && c.size === 1000) + 2);
  assert.deepStrictEqual(postTimeout.slice(0, 2), [{ from: 2000, size: 500 }, { from: 2500, size: 500 }]);
});

test('scheduleIdleReadCacheWriteV291 defers persistence off microtask queue and _derivedMgmtStateCacheV291 enforces LRU=2 + logout clear', async () => {
  const scheduled = [];
  const ctxIdle = productionContext(['scheduleIdleReadCacheWriteV291'], {
    requestIdleCallback(fn, opts) { scheduled.push({ kind: 'ric', opts, fn }); },
  });
  let ran = false;
  ctxIdle.scheduleIdleReadCacheWriteV291(() => { ran = true; });
  assert.equal(ran, false);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].kind, 'ric');
  scheduled[0].fn();
  assert.equal(ran, true);

  const ctx = productionContext(
    ['derivedMgmtStateKeyV291', 'storeDerivedMgmtStateV291', 'clearLocalAuthSession'],
    {
      APP_BUILD_ID: 'v2-91', me: { id: 'actor-a' }, prof: { role: 'admin' }, AUTH_STORAGE_KEY: 'auth',
      _countOfflineDraftChainV279: Promise.resolve(), _countNormalDraftChainV280: Promise.resolve(),
      _derivedMgmtStateCacheV291: new Map(),
      _readCacheV291: { clear: async () => {} },
      closeCountOfflineV279() {}, stopWarehouseLayoutRealtimeSync() {}, stopWarehouseLayoutLiveSync() {},
      stopLoginSessionGuard() {}, invalidatePageViewCache() {}, invalidateDashboardCache() {},
      clearSensitiveClientData() {}, sb: { auth: { signOut: async () => ({}) } },
    },
  );
  ctx.storeDerivedMgmtStateV291('s1', 1, 1, { diffReady: true, tag: 1 });
  ctx.storeDerivedMgmtStateV291('s1', 2, 1, { diffReady: true, tag: 2 });
  ctx.storeDerivedMgmtStateV291('s1', 3, 1, { diffReady: true, tag: 3 });
  assert.equal(ctx._derivedMgmtStateCacheV291.size, 2);
  assert.equal(ctx._derivedMgmtStateCacheV291.has(ctx.derivedMgmtStateKeyV291('s1', 1, 1)), false);
  assert.equal(ctx._derivedMgmtStateCacheV291.has(ctx.derivedMgmtStateKeyV291('s1', 3, 1)), true);
  // Lesser diffReady:false entry must not overwrite richer diffReady:true entry
  ctx.storeDerivedMgmtStateV291('s1', 3, 1, { diffReady: false, tag: 99 });
  assert.equal(ctx._derivedMgmtStateCacheV291.get(ctx.derivedMgmtStateKeyV291('s1', 3, 1)).tag, 3);
  await ctx.clearLocalAuthSession();
  assert.equal(ctx._derivedMgmtStateCacheV291.size, 0);
});

test('loadSvDashCoreV262 summary executes cleanly on derivedSummaryV291 hit without ReferenceError', async () => {
  const derivedCache = new Map();
  let paintedHtml = '';
  const asgns = [{ id: 'a1', session_id: 's1', location_id: 'l1', status: 'completed', _storedStatus: 'completed', _progressDate: '2026-12-25T00:00:00Z', locations: { code: 'A-01', zone: 'A' }, profiles: { name: 'U1' } }];
  const snaps = [{ id: 'sn1', session_id: 's1', location_id: 'l1', item_id: 'i1', onhand_qty: 5, al_qty: 0, locations: { code: 'A-01', zone: 'A' }, items: { code: 'SKU1', description: 'D', category: 'C', uom: 'EA' } }];
  const counts = [{ id: 'c1', assignment_id: 'a1', item_id: 'i1', round: 1, count_qty: 4, counted_at: '2026-12-25T01:00:00Z', _countedAtMsV291: Date.parse('2026-12-25T01:00:00Z'), actual_counter_name: 'U1' }];
  const wmsBase = [{ id: 'va1', assignment_id: 'a1', item_id: 'i1', variance: -1, final_qty: 4, approved_by: 'u-sup', wms_fixed: false, released_to_wms: true }];
  const ctx = productionContext(
    ['derivedMgmtStateKeyV291', 'storeDerivedMgmtStateV291', 'tryPaintDerivedTabV291', 'loadSvDashCoreV262'],
    {
      APP_BUILD_ID: 'v2-91', me: { id: 'u-a' }, prof: { role: 'admin' },
      S: { page: 'sv-dash', _dashTab: 'summary', _dashSid: 's1' }, _dashTab: 'summary',
      selectedDateFrom: '', selectedDateTo: '',
      _activePageRequestController: new AbortController(),
      _derivedMgmtStateCacheV291: derivedCache,
      _dashboardViewCache: null, _dashboardViewCacheStore: new Map(),
      window: {},
      sb: {
        from: (tbl) => {
          const q = {
            select() { return q; }, order() { return q; }, eq() { return q; }, maybeSingle() { return Promise.resolve({ data: { key: 'plan_location_v1', value: { zones: [] } }, error: null }); },
            then(res) { return res({ data: tbl === 'count_sessions' ? [{ id: 's1', name: 'S1', status: 'active' }] : [], error: null }); },
          };
          return q;
        },
      },
      readRememberedDashboardSession: () => 's1', resolveDashboardSessionId: () => 's1',
      rememberDashboardSession() {}, sessionOptionLabel: () => 'S1', escapeWmsText: x => String(x ?? ''),
      uiCopy: th => th, uiLocale: () => 'en-US',
      hasManagementViewCandidateV274: () => false,
      findVerifiedSupersetBundleV290: () => ({ tab: 'executive', revision: 7, catalog_revision: 3 }),
      readManagementViewVersionV271: async () => ({ _unchangedV263: true, actor_id: 'u-a', actor_role: 'admin', session_id: 's1', tab: 'summary', revision: 7, catalog_revision: 3, generated_at: '2026-12-25T02:00:00Z' }),
      paintVerifiedManagementCacheV263: () => false,
      applyManagementSettingsV263() {},
      dashboardDateRange: () => null, filterRowsByDashboardDate: r => r,
      assignmentPhysicalCountFinished: () => true, assignmentPendingVarianceReview: () => false,
      isEmptyLocationItem: () => false, computeItemStatus: () => 'Diff', splitActualCounterNames: s => s ? [s] : [],
      operationalStockSnapshotRows: r => r, summaryZonePlanModeV276: () => 'location',
      buildSummaryZoneProgressV276: () => [], summaryZonePlanControlV276: () => '',
      sortRowsByLocation: r => r, formatDashboardMetricValue: n => ({ display: String(n), full: String(n) }),
      metricValueClass: () => '', navIconSvg: () => '', dashboardViewCacheKey: () => 'summary|s1',
      paintDashboardView: (_tab, cache) => { paintedHtml = cache.views.summary; },
    },
    ['PLAN_LOCATION_SETTING_KEY'],
  );
  ctx.storeDerivedMgmtStateV291('s1', 7, 3, {
    diffReady: true, wmsMetaLoaded: true, wmsStatusAuditLoaded: true, pendingFoundLoaded: false,
    allFoundRows: [{ id: 'f1', status: 'pending_review', photo_url: 'https://x/p.jpg' }],
    asgns, allSnapshots: snaps, rawCounts: counts, rules: { maxRounds: 3 },
    varianceApprovalRows: wmsBase, asgnInfoMap: { a1: asgns[0] }, ohMap: { 'l1|i1': 5 },
    sessionCountByAsgn: { a1: { i1: { 1: 4 } } }, snapshotsByLocation: { l1: snaps },
    diffAssignments: [], trackerApprovalRows: wmsBase, workTrackerApprovalRows: wmsBase,
    wmsRowsBase: wmsBase, pendingWmsRowsBase: [],
    wmsStatusAuditMap: {}, wmsItemsMap: { i1: { code: 'SKU1', description: 'D' } },
    wmsApproversMap: { 'u-sup': { name: 'Sup' } }, pendingItemsMap: {},
  });
  await ctx.loadSvDashCoreV262();
  assert.ok(paintedHtml.includes('Accuracy %'));
  assert.equal(ctx._dashboardViewCache._revisionV263, 7);
});
