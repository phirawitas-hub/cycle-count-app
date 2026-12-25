'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { productionContext, extractFunction } = require('./production-harness.cjs');
const columns = require('./fixtures/management-columns-v273.json');

const ROOT = path.join(__dirname, '..');
const CUR_HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
// V2.91 itself, so that later commits keep comparing with it instead of with themselves.
const OLD_HTML = execFileSync('git', ['show', '0770741ced9494bad6b2bbac86609dd4af59b35e:index.html'], {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 25 * 1024 * 1024,
});

function extractFn(source, name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(source);
  if (!m) throw new Error(`Function not found: ${name}`);
  const start = m.index;
  // Advance past the parameter list (handling destructuring/default `{}` inside `(...)`).
  let p = source.indexOf('(', start);
  let pDepth = 0;
  for (; p < source.length; p++) {
    if (source[p] === '(') pDepth++;
    else if (source[p] === ')') { pDepth--; if (pDepth === 0) break; }
  }
  let i = source.indexOf('{', p);
  let depth = 0;
  let inStr = '';
  let inLineComment = false;
  let inBlockComment = false;
  for (; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function: ${name}`);
}

function extractDecl(source, name) {
  const re = new RegExp(`(?:const|let)\\s+${name}\\s*=`);
  const m = re.exec(source);
  if (!m) throw new Error(`Declaration not found: ${name}`);
  let i = m.index;
  let depth = 0;
  let inStr = '';
  let inLineComment = false;
  let inBlockComment = false;
  for (; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ';' && depth === 0) return source.slice(m.index, i + 1);
  }
  throw new Error(`Unclosed declaration: ${name}`);
}

function makeCtx(source, fnNames, extras = {}, decls = []) {
  const ctx = {
    console, Map, Set, Date, Math, Number, String, Array, Object, Boolean, RegExp, Error, JSON,
    Intl, encodeURIComponent, decodeURIComponent, isFinite, parseInt, parseFloat, structuredClone,
    ...extras,
  };
  vm.createContext(ctx);
  for (const decl of decls) vm.runInContext(extractDecl(source, decl), ctx);
  for (const name of fnNames) vm.runInContext(source === CUR_HTML ? extractFunction(name).code : extractFn(source, name), ctx);
  return ctx;
}

const plain = v => JSON.parse(JSON.stringify(v));

function sampleData() {
  const rules = { maxRounds: 3, repeatMatchAction: 'recount' };
  const locations = [
    { id: 'loc-1', code: 'B-GA-1-A', zone: 'Zone B', row_no: 'GA', level: 'A' },
    { id: 'loc-2', code: 'B-GA-02-A', zone: 'Zone B', row_no: 'GA', level: 'A' },
    { id: 'loc-3', code: 'B-GA-10-B', zone: 'Zone B', row_no: 'GA', level: 'B' },
    { id: 'loc-4', code: 'A-AA-1-C', zone: 'โซน A', row_no: 'AA', level: 'C' },
    { id: 'loc-5', code: 'C-CB-3-D', zone: 'โซน ก', row_no: 'CB', level: 'D' },
  ];
  const items = [
    { id: 'it-1', code: 'SKU-2', description: 'กล่อง A', uom: 'EA', category: 'Cat1' },
    { id: 'it-2', code: 'SKU-10', description: 'กล่อง B', uom: 'BOX', category: 'Cat2' },
    { id: 'it-3', code: '', description: '', uom: 'EA', category: '' },
  ];
  const assignments = [
    { id: 'as-1', session_id: 's1', location_id: 'loc-1', assigned_to: 'u1', status: 'completed', locations: locations[0], profiles: { name: 'สมชาย' } },
    { id: 'as-2', session_id: 's1', location_id: 'loc-2', assigned_to: 'u2', status: 'round3_done', locations: locations[1], profiles: { name: 'Alice' } },
    { id: 'as-3', session_id: 's1', location_id: 'loc-3', assigned_to: 'u1', status: 'in_progress', locations: locations[2], profiles: { name: 'สมชาย' } },
    { id: 'as-4', session_id: 's1', location_id: 'loc-4', assigned_to: 'u2', status: 'approved', locations: locations[3], profiles: { name: 'Alice' } },
  ];
  const snapshots = [
    { id: 'sn-1', session_id: 's1', location_id: 'loc-1', item_id: 'it-1', onhand_qty: 10, al_qty: 2, locations: locations[0], items: items[0] },
    { id: 'sn-2', session_id: 's1', location_id: 'loc-2', item_id: 'it-2', onhand_qty: 5, al_qty: 0, locations: locations[1], items: items[1] },
    { id: 'sn-3', session_id: 's1', location_id: 'loc-3', item_id: 'it-1', onhand_qty: 8, al_qty: 1, locations: locations[2], items: items[0] },
    { id: 'sn-4', session_id: 's1', location_id: 'loc-4', item_id: 'it-2', onhand_qty: 12, al_qty: 0, locations: locations[3], items: items[1] },
    { id: 'sn-5', session_id: 's1', location_id: 'loc-5', item_id: 'it-3', onhand_qty: 0, al_qty: 0, locations: locations[4], items: items[2] },
  ];
  const details = [
    { location_id: 'loc-1', item_id: 'it-1', license_plate: 'LPN1', lot: 'L1', inventory_status: 'AV', qty: 6, uom: 'EA' },
    { location_id: 'loc-1', item_id: 'it-1', license_plate: 'LPN2', lot: 'L1', inventory_status: 'QC', qty: 4, uom: 'EA' },
    { location_id: 'loc-2', item_id: 'it-2', license_plate: 'LPN3', lot: 'L2', inventory_status: 'AV', qty: 5, uom: 'BOX' },
  ];
  const counts = [
    { id: 'c-1', assignment_id: 'as-1', item_id: 'it-1', round: 1, count_qty: 10, counted_at: '2026-08-01T08:00:00Z', actual_counter_name: 'สมชาย, นิด', remark: 'OK', type_issue: '', photo_url: '' },
    { id: 'c-2', assignment_id: 'as-2', item_id: 'it-2', round: 1, count_qty: 7, counted_at: '2026-08-01T09:00:00Z', actual_counter_name: 'Alice', remark: 'เจอเพิ่ม', type_issue: 'damage', photo_url: 'https://example.invalid/p1.jpg' },
    { id: 'c-3', assignment_id: 'as-2', item_id: 'it-2', round: 2, count_qty: 8, counted_at: '2026-08-02T10:00:00Z', actual_counter_name: 'Alice', remark: 'นับซ้ำ', type_issue: 'qc', photo_url: 'https://example.invalid/p2.jpg' },
    { id: 'c-4', assignment_id: 'as-4', item_id: 'it-2', round: 1, count_qty: 10, counted_at: '2026-08-03T07:00:00Z', actual_counter_name: 'Alice', remark: 'หาย', type_issue: '', photo_url: '' },
  ];
  const approvals = [
    { id: 'ap-1', assignment_id: 'as-4', item_id: 'it-2', final_qty: 10, variance: -2, review_status: 'confirmed', wms_fixed: false, resolution: 'Lost', approved_at: '2026-08-03T11:00:00Z', _approvedByName: 'Sup A', _wmsFixedByName: '' },
  ];
  const jobs = [{ id: 'j-1', job_code: 'JOB-10', assigned_to: 'u1', status: 'in_progress', profiles: { name: 'สมชาย' } }];
  const jobItems = [{ job_id: 'j-1', location_id: 'loc-1', item_id: 'it-1', sort_order: 1 }];
  return { rules, locations, items, assignments, snapshots, details, counts, approvals, jobs, jobItems };
}

test('buildWorkTrackerRows, getFilteredWorkTrackerRows, refreshWorkTrackerFilterOptions, and renderWorkTrackerList KPIs match V2.90 exactly', () => {
  const data = sampleData();
  const makeTracker = src => {
    const elements = new Map();
    const getEl = id => {
      if (!elements.has(id)) elements.set(id, { innerHTML: '', value: '', textContent: '' });
      return elements.get(id);
    };
    const ctx = makeCtx(src, [
      'normalizeImportText', 'importCodeKey', 'splitActualCounterNames', 'computeItemStatus', 'stockSnapshotItemKind', 'isEmptyLocationItem', 'operationalStockSnapshotsByLocation',
      'operationalStockSnapshotRows', 'varianceReviewState', 'workTrackerUniqueNames', 'workTrackerStatusLabel',
      'workTrackerFinalLabel', 'workTrackerWmsLabel', 'workTrackerGainLostLabel',
      'buildWorkTrackerRows', 'getFilteredWorkTrackerRows', 'refreshWorkTrackerFilterOptions', 'renderWorkTrackerList',
    ], {
      S: { _trackerSearch: '', _trackerSort: 'location', _trackerZone: '', _trackerJob: '', _trackerRow: '', _trackerLevel: '', _trackerStatus: '', _trackerInventory: '', _trackerVarianceType: '' },
      window: {},
      _workTrackerPage: 1,
      dashboardDateRange: () => null,
      uiCopy: th => th,
      uiLocale: () => 'en-US',
      currentUiLanguage: () => 'en',
      escapeWmsText: x => String(x ?? ''),
      Q: getEl,
      renderWorkTrackerTableStructure() {},
      workTrackerColumnPrefs: () => ({ widths: { location: 120, item: 160 } }),
      _workTrackerHeaderSigV291: '',
      workTrackerOrderedColumns: () => [{ key: 'location', width: 120 }, { key: 'item', width: 160 }],
      workTrackerActionCellHtml: r => r.id,
      workTrackerColumnCellHtml: (k, r) => `${k}:${r[k] ?? ''}`,
    }, ['WORK_TRACKER_FILTERS']);
    return { ctx, elements };
  };

  const oldT = makeTracker(OLD_HTML);
  const newT = makeTracker(CUR_HTML);
  const oldRows = oldT.ctx.buildWorkTrackerRows(data);
  const newRows = newT.ctx.buildWorkTrackerRows(data);
  assert.deepStrictEqual(plain(newRows), plain(oldRows));

  oldT.ctx.window._workTrackerRows = oldRows;
  newT.ctx.window._workTrackerRows = newRows;

  for (const state of [
    { _trackerSort: 'location', _trackerZone: '', _trackerSearch: '' },
    { _trackerSort: 'job', _trackerZone: 'Zone B', _trackerSearch: '' },
    { _trackerSort: 'item', _trackerZone: '', _trackerSearch: 'lpn' },
    { _trackerSort: 'latest', _trackerZone: '', _trackerSearch: '' },
    { _trackerSort: 'location', _trackerZone: '', _trackerVarianceType: 'gain' },
  ]) {
    Object.assign(oldT.ctx.S, state);
    Object.assign(newT.ctx.S, state);
    assert.deepStrictEqual(
      plain(newT.ctx.getFilteredWorkTrackerRows().map(r => r.id)),
      plain(oldT.ctx.getFilteredWorkTrackerRows().map(r => r.id)),
    );
    oldT.ctx.refreshWorkTrackerFilterOptions();
    newT.ctx.refreshWorkTrackerFilterOptions();
    for (const key of ['job', 'zone', 'row', 'level', 'status', 'inventory', 'variance_type']) {
      assert.equal(newT.elements.get(`tracker-${key}`).innerHTML, oldT.elements.get(`tracker-${key}`).innerHTML, key);
    }
    oldT.ctx.renderWorkTrackerList();
    newT.ctx.renderWorkTrackerList();
    for (const id of ['total','unassigned','pending','counted','variance','supervisor','wms','completed','ok-items','ok-pcs','gain-items','gain-pcs','lost-items','lost-pcs']) {
      assert.equal(newT.elements.get(`tracker-kpi-${id}`).textContent, oldT.elements.get(`tracker-kpi-${id}`).textContent, id);
    }
  }
});

test('buildExecutiveDataset, buildExecutiveTrueDiffAnalytics, and executiveHeatmapHtml match V2.90 exactly', () => {
  const data = sampleData();
  const makeExec = src => makeCtx(src, [
    'normalizeImportText', 'importCodeKey', 'normalizeImportHeader', 'dataInfoAttributesObject', 'isEmptyLocationItem', 'dataInfoCategory', 'splitActualCounterNames', 'typeIssueDisplayLabel',
    'executiveFiniteNumber', 'executiveRecordTime', 'executiveReasonLabel', 'buildExecutiveDataset',
    'executiveFormatNumber', 'executiveFormatPercent', 'executiveAccuracyTone',
    'executiveMetrics', 'executiveMetricAccuracy', 'executiveGroupStats', 'executiveHeatmapHtml',
    'executiveTrueDiffItemKey', 'buildExecutiveTrueDiffAnalytics',
  ], {
    prof: { role: 'admin' },
    window: {},
    COUNT_TYPE_ISSUES: [],
    _executiveFilters: { zone: '', category: '', metric: 'quantity' },
    uiLocale: () => 'en-US',
    escapeWmsText: x => String(x ?? ''),
  }, ['EXECUTIVE_ACCURACY_TARGET']);

  const input = {
    sessionId: 's1', sessionName: 'S1', sessionStatus: 'active',
    counts: data.counts, snapshots: data.snapshots, assignments: data.assignments,
    approvals: data.approvals, wmsRows: data.approvals.map(a => ({ ...a, _isPending: false, wms_notes: [] })),
    paperRows: [], paperLoaded: true, pendingFoundRows: [], itemMasterRows: [],
    foundRows: [
      { id: 'f1', assignment_id: 'as-2', location_id: 'loc-2', item_code: 'SKU-2', qty: 1, type_issue: 'found', remark: 'r', photo_url: 'https://example.invalid/f1.jpg', discovered_at: '2026-08-03T12:00:00Z' },
    ],
  };
  const o = makeExec(OLD_HTML);
  const n = makeExec(CUR_HTML);
  const oldDs = o.buildExecutiveDataset(input);
  const newDs = n.buildExecutiveDataset(input);
  delete oldDs.generatedAt; delete newDs.generatedAt;
  assert.deepStrictEqual(plain(newDs), plain(oldDs));

  const oldAn = o.buildExecutiveTrueDiffAnalytics(oldDs, { zone: '', category: '', metric: 'quantity' });
  const newAn = n.buildExecutiveTrueDiffAnalytics(newDs, { zone: '', category: '', metric: 'quantity' });
  assert.deepStrictEqual(plain(newAn.zones), plain(oldAn.zones));
  assert.deepStrictEqual(plain(newAn.zoneCategories), plain(oldAn.zoneCategories));
  assert.deepStrictEqual(plain(newAn.issueZones), plain(oldAn.issueZones));
  assert.deepStrictEqual(plain(newAn.issueTypes), plain(oldAn.issueTypes));
  assert.deepStrictEqual(plain(newAn.evidence), plain(oldAn.evidence));
  assert.equal(n.executiveHeatmapHtml(newDs.rows), o.executiveHeatmapHtml(oldDs.rows));
});

test('formatWarehouseLocationCode, generateWarehouseLayoutLocations, warehouseCountHistoryV253, and buildWarehouseLayoutRuntime match V2.90', () => {
  const layoutConfig = {
    updatedAt: '2026-08-01T00:00:00.000Z',
    zones: [{
      id: 'z1', name: 'Zone B',
      elements: [{
        type: 'rack', id: 'r1', rackCode: 'GA', label: 'GA', row: 'GA', locationPrefix: 'B',
        bayStart: 1, bayCount: 2, bayPad: 2, levels: ['A', 'B'], skipBays: [], excludedCells: [],
        direction: 'ltr', codePattern: '{prefix}-{row}-{bay}-{level}',
      }],
    }],
  };
  const data = sampleData();
  const makeLayout = src => makeCtx(src, [
    'normalizeImportText', 'importCodeKey', 'warehouseLayoutString', 'warehouseLayoutUid', 'warehouseLayoutSafeId',
    'warehouseLayoutNumber', 'warehouseLocationCodeParts',
    'warehouseLocationKey', 'warehouseZoneIdentityKey', 'warehouseDefaultLocationPrefix',
    'normalizeWarehouseLayoutConfig', 'warehouseLayoutClone', 'parseWarehouseLocationMeta',
    'warehouseExcludedCellKey', 'warehouseLocationPrefixIndex', 'warehouseRackLocationIdentity',
    'warehouseNoLevelLocationIndex', 'repairWarehouseLegacyRackIdentities',
    'formatWarehouseLocationCode', 'generateWarehouseLayoutLocations',
    'isEmptyLocationItem', 'stockSnapshotItemKind', 'operationalStockSnapshotRows',
    'operationalStockSnapshotsByLocation', 'analyzeStockSnapshotHygiene',
    'splitActualCounterNames', 'warehouseCountHistoryV253',
    'warehouseLayoutApprovalTimestamp', 'warehouseLayoutEffectiveApprovals',
    'warehouseLayoutStatusForLocation', 'buildWarehouseLayoutRuntime',
  ], {
    WAREHOUSE_NO_LEVEL: 'NO_LEVEL',
    WAREHOUSE_DEFAULT_LEVELS: ['A', 'B', 'C', 'D', 'E'],
    normalizeWarehouseLayoutElement: el => ({ ...el }),
    wmsStoredBooleanTrue: v => v === true || v === 1 || ['true', 't', '1'].includes(String(v ?? '').toLowerCase()),
    window: { _workTrackerRows: [{ location: 'B-GA-01-A', jobCode: 'JOB-10' }], _warehouseLayoutSessionData: {} },
  });

  const o = makeLayout(OLD_HTML);
  const n = makeLayout(CUR_HTML);
  for (const pat of ['{prefix}-{row}-{bay}-{level}', '{zone}/{rack}/{bay}-{level}', '{layoutZone}-{ROW}-{BAY}']) {
    const ctxObj = { prefix: 'B', zone: 'Z1', layoutZone: 'LZ1', row: 'GA', rack: 'R1', bay: '01', level: 'A' };
    assert.equal(n.formatWarehouseLocationCode(pat, ctxObj), o.formatWarehouseLocationCode(pat, ctxObj));
  }
  const sessData = { sessionId: 's1', sessionName: 'S1', snapshots: data.snapshots, assignments: data.assignments, counts: data.counts, approvals: data.approvals, loadedAt: 't0' };
  assert.deepStrictEqual(plain(n.generateWarehouseLayoutLocations(layoutConfig, sessData)), plain(o.generateWarehouseLayoutLocations(layoutConfig, sessData)));
  assert.deepStrictEqual(
    plain(n.warehouseCountHistoryV253([data.snapshots[0]], [data.counts[0]], [])),
    plain(o.warehouseCountHistoryV253([data.snapshots[0]], [data.counts[0]], [])),
  );
  assert.deepStrictEqual(
    plain(n.warehouseCountHistoryV253([data.snapshots[0]], [data.counts[1]], [])),
    plain(o.warehouseCountHistoryV253([data.snapshots[0]], [data.counts[1]], [])),
  );
  const oldRt = o.buildWarehouseLayoutRuntime(layoutConfig, sessData);
  const newRt = n.buildWarehouseLayoutRuntime(layoutConfig, sessData);
  assert.deepStrictEqual(plain(newRt.statusCounts), plain(oldRt.statusCounts));
  assert.deepStrictEqual(plain([...newRt.detailsByCode.entries()]), plain([...oldRt.detailsByCode.entries()]));
});

test('filterRowsByDashboardDate, buildTeamProgressViewV274, sortRowsByLocation, decodeAssignmentWorkspaceV286, and decodeManagementWireV273 match V2.90', () => {
  // filterRowsByDashboardDate
  const rows = [
    { id: 1, counted_at: '2026-08-01T16:59:59Z' }, // 2026-08-01 23:59:59 BKK
    { id: 2, counted_at: '2026-08-01T17:00:00Z' }, // 2026-08-02 00:00:00 BKK
    { id: 3, counted_at: 'bad' },
  ];
  const makeDate = src => makeCtx(src, ['parseLocalDateKey', 'dashboardDateRange', 'filterRowsByDashboardDate'], {
    selectedDateFrom: '2026-08-01', selectedDateTo: '2026-08-01',
  });
  assert.deepStrictEqual(plain(makeDate(CUR_HTML).filterRowsByDashboardDate(rows)), plain(makeDate(OLD_HTML).filterRowsByDashboardDate(rows)));

  // sortRowsByLocation
  const locRows = [
    { id: '10', code: 'B-GA-1-A' }, { id: '2', code: 'B-GA-1-A' },
    { id: '1', code: 'B-GA-10-A' }, { id: '3', code: 'โล-2' }, { id: '4', code: 'โล-10' },
  ];
  const makeSort = src => makeCtx(src, ['locationCodeOf', 'compareLocationCodes', 'sortRowsByLocation'], { locationSortDirection: 'asc' });
  assert.deepStrictEqual(plain(makeSort(CUR_HTML).sortRowsByLocation(locRows)), plain(makeSort(OLD_HTML).sortRowsByLocation(locRows)));

  // buildTeamProgressViewV274
  const data = sampleData();
  const makeTeam = src => makeCtx(src, ['locationCodeOf', 'compareLocationCodes', 'sortRowsByLocation', 'assignmentPhysicalCountFinished', 'assignmentPendingVarianceReview', 'buildTeamProgressViewV274'], {
    locationSortDirection: 'asc', uiCopy: x => x, escapeWmsText: x => String(x),
  });
  assert.deepStrictEqual(plain(makeTeam(CUR_HTML).buildTeamProgressViewV274(data.assignments)), plain(makeTeam(OLD_HTML).buildTeamProgressViewV274(data.assignments)));

  // decodeAssignmentWorkspaceV286
  const assignWire = {
    schema_version: 1, session_id: 's1',
    snapshots: [['sn1', 's1', 'l1', 'i1', 0, 1]],
    assignments: [['a1', 's1', 'l1', 'p1', 'pending', '2026-08-02T00:00:00Z', null, null, null, null], ['a2', 's1', 'l2', 'p1', 'completed', '2026-08-01T00:00:00Z', null, null, null, null]],
    locations: [['l1', 'A-1', 'Z1', 'A', '1', 'AR']],
    profiles: [['p1', 'Bob']],
    jobs: [['j1', 's1', 2, 'JOB-2', 'p1', 'pending', null, null, null, null]],
    items: [['ji1', 'j1', 's1', 'sn1', 'l1', 'i1', 1]],
    transfers: [],
  };
  const makeAssign = src => makeCtx(src, ['decodeAssignmentWorkspaceV286'], {
    assignmentLocationWithDerivedMeta: l => ({ ...l }),
    operationalStockSnapshotsByLocation: s => s,
  });
  assert.deepStrictEqual(plain(makeAssign(CUR_HTML).decodeAssignmentWorkspaceV286(assignWire, 's1')), plain(makeAssign(OLD_HTML).decodeAssignmentWorkspaceV286(assignWire, 's1')));

  // decodeManagementWireV273
  const keys = Object.keys(columns);
  const packed = {
    schema_version: 1, actor_id: 'u1', session_id: 's1', tab: 'summary', revision: 5, catalog_revision: 1,
    unchanged: false, delta: false, location_ids: [], rules: { max_rounds: 3, repeat_match_action: 'recount' },
    wire_format: 'columns-v1', columns: plain(columns),
    row_counts: Object.fromEntries(keys.map(k => [k, 1])),
    ...Object.fromEntries(keys.map(k => [k, [columns[k].map((col, idx) => col === 'id' ? `${k}-1` : idx)]])),
  };
  const oDec = productionContext(['managementErrorV263', 'decodeManagementWireV273'], { MANAGEMENT_ARRAYS_V263: keys }, ['MANAGEMENT_COLUMNS_V273']);
  const nDec = makeCtx(CUR_HTML, ['managementErrorV263', 'decodeManagementWireV273'], { MANAGEMENT_ARRAYS_V263: keys }, ['MANAGEMENT_COLUMNS_V273']);
  assert.deepStrictEqual(plain(nDec.decodeManagementWireV273(packed)), plain(oDec.decodeManagementWireV273(packed)));
});

test('buildSummaryZoneProgressV276, summaryZonePlanModeV276, and setSummaryZonePlanModeV276 remain byte-identical to V2.91', () => {
  for (const name of ['buildSummaryZoneProgressV276', 'summaryZonePlanModeV276', 'setSummaryZonePlanModeV276']) {
    const hOld = crypto.createHash('sha256').update(extractFn(OLD_HTML, name)).digest('hex');
    const hCur = crypto.createHash('sha256').update(extractFn(CUR_HTML, name)).digest('hex');
    assert.equal(hCur, hOld, `${name} changed`);
  }
});
