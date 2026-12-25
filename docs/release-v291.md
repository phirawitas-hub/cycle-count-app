# Cycle Count V2.91 Release Notes

## Overview

V2.91 achieves **0.21–2.59 s cold** across all 14 menus and **0.42–1.13 s warm/delta/reuse** on desktop CPU (1x) at 13,490+ assignments — plus **6.2× / 9.5×** faster `tracker` cold load and **12.7×** faster `tracker` filter under 4x CPU throttle — with 100% lossless data parity, server-verified revision checks, 0 runtime/page errors, and zero impact on `cycle_count_work_v279` offline pending counts.

## Changes

### A. Global Collator & Date-Formatter Hoisting
- Hoisted shared `Intl.Collator` instances (`_collatorDefaultNumV291`, `_collatorThV291`, `_collatorThNumV291`, `_collatorThNumBaseV291`, `_collatorEnNumV291`, `_collatorEnNumBaseV291`, `_collatorDefaultV291`) and function-attached lazy collators across hot paths (`tracker`, `executive`, `layout`, `team`, `wms`, `ad-assign`, `c-tasks`, `ad-history`, `ad-backup`, `sortRowsByLocation`, `fillDependentSelect`, `fillDependentOptionSelect`, `refreshNormalFreeDependentFilters`, `refreshMyTaskFilters`, `decodeAssignmentWorkspaceV286`).
- Hoisted a single `Asia/Bangkok` `Intl.DateTimeFormat` instance in `filterRowsByDashboardDate`, cached locale `Intl.DateTimeFormat` in `workTrackerDate`, and cached `Intl.NumberFormat` in `fmtIntV291`.

### B. Client CPU, Algorithmic, & DOM Speedups
- **`tracker` (`งานตรวจนับทั้งหมด`)**:
  - `buildWorkTrackerRows`: `Map` lookups, `WeakMap` `countTimeMap`, pre-parsed `counted_at` epoch ms, scalar max timestamp comparison, memoized `workTrackerUniqueNames`, skipped empty `details`/`jobItems` Map lookups, and inline dedupe.
  - `getFilteredWorkTrackerRows(excludeKey, { sort })`: lazy cached lowercase `_searchHaystackV291` and cached collator.
  - `refreshWorkTrackerFilterOptions()`: single O(N) mismatch-counting pass with zero row sorting.
  - `renderWorkTrackerList()`: fused KPI loop; `pageSize = 50` (cuts table DOM nodes in half); `_workTrackerHeaderSigV291` header skip (includes language, reset in `workTrackerViewHtml()`); flattened `workTrackerApprovalCell` & omitted unused `data-column-key` on `<td>`; removed `content-visibility: auto` on `tbody tr` and added `contain: layout style` on `.work-tracker-scroll` & `.work-tracker-table tbody`; replaced `color-mix()` on `.work-tracker-return-sup` / `tr:hover td` with `rgba(...)`; emitted inline `note`/`camera` SVGs via `workTrackerInlineIconV291` and marked `<tbody id="tracker-table-body" data-stable-icon-skip>` so `startStableUiIconGuard` skips bulk table scans.
- **`executive` (`แดชบอร์ด V.2`)**: single linear pass in `buildExecutiveDataset` (cached categories, ASCII uppercase, `for` loops, no per-row `Set`/spreads), single-pass `buildExecutiveTrueDiffAnalytics` (reuses `_countedAtMsV291`, eliminates repeated `items.get`/`.filter`/`.reduce`), removed dead `zoneOptions`/`categoryOptions` sorts in `renderExecutiveDashboard`, and pre-indexed Zone×Category map in `executiveHeatmapHtml`.
- **`layout` (`ผังคลังสินค้า`)**: single precompiled regex in `formatWarehouseLocationCode`, memoized `warehouseLocationKey`, single-pass `buildWarehouseLocationIndicesV291` passed into `repairWarehouseLegacyRackIdentities` (using `fastDeepCloneV291`) and `generateWarehouseLayoutLocations` (`{ alreadyNormalized: true }`, scalar-first `codeFirst` map eliminating 13.5k single-element arrays), deferred `analyzeStockSnapshotHygiene` lazily into `ensureWarehouseSnapshotAuditV291`, skipped `buildWorkTrackerRows` on `tab === 'layout'`, zero-allocation 1:1 fast paths in `warehouseCountHistoryV253` & `buildWarehouseLayoutRuntime`, single-pass `warehouseLayoutMatrixRackHtml` with `data-stable-icon-skip`, `contain: layout style paint` on `.warehouse-matrix-rack`/`.warehouse-matrix-table`, and removed `.warehouse-matrix-cell` transitions.
- **Shared `loadSvDashCoreV262` pipeline**:
  - Guarded `summary`-only computation strictly inside `if (tab === 'summary')` (reusing `sessionCountByAsgn` when unfiltered, fusing count scans into 1 loop using `_countedAtMsV291` with `new Date(ms)` only once per unique `firstCountMsByWork` entry, `for..in` on `okItemKeys`, keeping `buildSummaryZoneProgressV276` call untouched) and `varianceReportRows` strictly inside `if (tab === 'log')`.
  - Fast-pathed `stockSnapshotItemKind`, zero-alloc `operationalStockSnapshotRows` / `operationalStockSnapshotsByLocation`, single-loop `deriveAssignmentWorkflowStatus` (reused when `_storedStatus !== 'approved'`), tab-scoped guards on `buildActualCounter*`/`varianceWorkflowByWork`/`reduceActiveWmsRemarkAudit`/`countRemarkMap`, pre-parsed timestamps across recovery/audit sorts, zero-OH early exits, and prebuilt `{ snapshotsByLocation, roundsByAssignment }` in `recoverCompletedAssignmentStatusesInMemory`.
  - `startStableUiIconGuard`: skips `#page-loading-overlay,[data-stable-icon-skip]` on `mutation.target` first so large `innerHTML` swaps avoid pre-paint `TreeWalker` scans.
- **`ad-assign`, `wms`, `team`, `c-tasks`, `ad-history`, `ad-backup`**:
  - Monomorphic row factories, in-place `attach` (eliminates 55k spreads), and cached collator in `decodeAssignmentWorkspaceV286`; single-pass `refreshNormalFreeDependentFilters`; `{ skipFilterRefresh: true }` in `handleAssignSessionChange` → `focusRoundOneAssignmentWorkspace`; shared `workspace._sortedLocationsV291`/`workspace._sortedAssignmentsV291` and `window._assignWorkspaceSortedLocsV291` between `refreshLocs` and `getNormalLocationRows` (fixed `sortedLocations.length` scope bug at `index.html:68222`).
  - Lazy-rendered `.wms-note-menu` checkboxes inside `toggleWmsNoteMenu` (`ensureWmsNoteOptionsRenderedV291`).
  - Kept exact `buildTeamProgressViewV274` / `teamDetailGroupsV272` parity with cached Thai collator + single-extraction `sortRowsByLocation`.
  - Pre-grouped `annualJobItems` by `job_id` in `renderMyTasks` and deduped before sorting in `refreshMyTaskFilters`.
  - Session-scoped counter filter + parallelized assignment batch waves in `loadAdHistory`.
  - Pre-indexed `Stock`/`Stock_Detail`/`Counts` by `item_id` in `validateBackupRestoreData` and cached collators in `buildTeamBackupData`.

### C. Persistent Server-Verified IndexedDB Read Cache, Verified Derived Cache, Lossless Cross-Tab Reuse & Fast Fallback
- Added `createReadCacheV291` on dedicated DB `cycle_count_read_cache_v291` (`meta` + `blobs` stores, defaults to raw `columns-v1` structured clone with `preferGzip: true` opt-in and always-on gzip decode compat, LRU max 6, 24h TTL, `buildId`-scoped, fail-silent on quota/errors). Strictly separate from `cycle_count_work_v279`.
- Deferred persistence off the critical paint path via `scheduleIdleReadCacheWriteV291` (`requestIdleCallback` timeout 3000ms / `setTimeout` 1500ms with `.unref()` + actor guard) in `loadManagementBundleV263` and `loadMyTasksBundleV270`.
- Wired verified LRU=2 `_derivedMgmtStateCacheV291` (`derivedMgmtStateKeyV291`, `storeDerivedMgmtStateV291`, `tryPaintDerivedTabV291`, `derivedSummaryV291`, cleared in `clearLocalAuthSession`) into `loadSvDashCoreV262`, consulted strictly after server `unchanged`/matching revision confirmation so cross-tab reuse and revisits skip `deriveSupersetBundleV291` clone, baseline/recovery, workflow derivation, and approval reconciliation (preserving fresh `app_settings` checks for `layout`/`summary`, zero `wms_notes` leakage, and verbatim `read-path-v274` / `wms-scoped-v275` / `management-view-v271` invariants).
- `clearLocalAuthSession({ explicitLogout = false })`: explicit manual Sign Out (`doLogout`) clears that actor's read cache; automatic expiry/refresh preserves actor-isolated read cache. Never touches `cycle_count_work_v279`.
- Added `filterRecoveryDetailsForSupersetV291` (exact POSIX `[[:space:]]` zero/blank/NULL/multi-assignment parity) and `deriveSupersetBundleV291`: `team` ← `['summary','executive','tracker','layout','log']`, `log` ← `['summary','executive','tracker','layout']`, `layout` ← `['tracker']` (verified via `v273` metadata + fresh `warehouse_layout_v1`/`plan_location_v1`), `summary` ← `['executive']` (verified via `v271` + fresh `plan_location_v1`, `found` filtered to `pending_review` without photos). `wms` (`wms-candidates-v1`) remains strictly isolated.
- Fast parallel fallback on `57014`: skip `loadDashboardReadBundleV252`, parallelize all `session_id`-scoped tables + single session-scoped `baseline_audit` query in Wave 1, omit `photo_url` outside `('executive','detail','tracker','layout')`, and adaptive parallel wave paging (`page 0` probe → `concurrency = 3` → drop to `1` + halve `pageSize` on `57014` retaining contiguous prefix) in `fetchDashboardPagedRowsV266`.
- Monomorphic row factories in `decodeManagementWireV273`, nested `Map`/round-bitmask `validateManagementBundleV263`, and `fastDeepCloneV291` (`structuredClone` fallback) in `cloneManagementBundleV263`.
- Zero speculative calls to uninstalled V2.91 server RPCs (`docs/sql-tuning-v291.sql` remains unexecuted on live DB `uiuaboxsfepyftqjlwil`).

### D. Versioning & Service Worker
- Bumped `APP_VERSION = '2.91'`, `<title>Cycle Count V2.91</title>`, `<body data-build="v2-91">`, and `sw.js` `CACHE_NAME = 'cycle-count-pwa-v291'` (retaining 8s navigate timeout, `response.ok` guard, no `skipWaiting`/`clients.claim`).

## Verification (Round 4 — Final, Independently Verified by `@perf-profiler`)

### Tests & Browser Harnesses
- `node tests/production-harness.cjs`: **PASS** (`Parsed 2 inline scripts (2598039 characters).`)
- `node --test tests/*.test.cjs`: **225 pass / 1 fail** (226 total; includes `tests/perf-parity-v291.test.cjs` 5/5 with V2.76 SHA-256 byte-identity + `tests/read-cache-v291.test.cjs` 11/11 incl. `derivedSummaryV291` end-to-end smoke test).
  - Only failure: pre-existing `tests/zone-plan-ui-v277.test.cjs:27` (`ENOENT: D:\Wap app count\outputs\Cycle_Count_V2.76.html`).
- `tests/oh-browser-v288.cjs`: **PASS** (0 page errors).
- `tests/assignment-browser-v286.cjs` (12,000 PGlite locations, 4x CPU): **PASS** (`loadMs`: **8,134 ms → 4,198 ms**, **1.94× faster**, `browserErrors: []`, `mobileOverflow: false`).
- `index.html` size: **3,890,869 B → 3,982,459 B**.
- `docs/sql-tuning-v291.sql`: **0** uncommented DDL/DML; **NOT** executed against live DB `uiuaboxsfepyftqjlwil`.

### Cold First Load — V2.90 vs V2.91 R4 (13,490 rows, 0 Errors)

| Menu | Wire MB | V2.90 4x (zero / net) | V2.91 R4 4x (zero / net) | 4x Speedup | V2.91 R4 1x Desktop (net) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **tracker** | 16.81 | 45,838 / 66,024 ms | 7,388 / 6,922 ms | **6.2× / 9.5×** | **2,592 ms** (net 1,578, build 265, paint 296) |
| ↳ filter `zone=B` | — | 16,870 ms | 1,325 ms (JS 254 ms) | **12.7×** | — |
| **executive** | 12.72 | 14,735 / 15,935 ms | 6,628 / 6,776 ms | **2.2× / 2.4×** | **2,171 ms** (net 1,372, build 306, paint 153) |
| **layout** | 13.58 | 13,553 / 15,032 ms | 6,378 / 6,774 ms | **2.1× / 2.2×** | **2,075 ms** (net 1,429, build 216, paint 123) |
| **summary** | 12.38 | 8,950 / 8,551 ms | 5,892 / 5,784 ms | **1.5× / 1.5×** | **2,000 ms** (net 1,307, build 3, paint 6) |
| **ad-assign** (`v286`) | 7.61 | 5,631 / 6,068 ms | 5,394 / 5,201 ms | **1.0× / 1.2×** | **2,575 ms** (net 1,843, build 180, paint 171) |
| **log** | 12.23 | 7,433 / 8,073 ms | 3,314 / 4,475 ms | **2.2× / 1.8×** | **1,662 ms** (net 1,337, paint 37) |
| **team** | 12.23 | 5,223 / 5,527 ms | 4,134 / 4,164 ms | **1.3× / 1.3×** | **1,651 ms** (net 1,339, build 23, paint 49) |
| **wms** (`v275`) | 3.21 | 4,344 / 3,884 ms | 3,354 / 3,269 ms | **1.3× / 1.2×** | **1,213 ms** (net 957, build 18, paint 175) |
| **c-tasks** (`v270`) | 1.11 | 2,589 / 2,034 ms | 1,929 / 1,859 ms | **1.3× / 1.1×** | **463 ms** (net 283) |
| **ad-history** | 0.11 | 867 / 1,623 ms | 627 / 1,029 ms | **1.4× / 1.6×** | **639 ms** |
| **ad-info** | 0.01 | 323 / 466 ms | 317 / 503 ms | — | **227 ms** |
| **ad-import** | 0.00 | 290 / 336 ms | 295 / 344 ms | — | **225 ms** |
| **ad-sessions** | 0.00 | 364 / 320 ms | 338 / 329 ms | — | **228 ms** |
| **ad-backup** | 0.00 | 237 / 297 ms | 166 / 310 ms | — | **213 ms** |

### Warm IDB Revisit, 10-Location Delta & Cross-Tab Reuse (`mode=net`, 0 Errors)

| Flow | Wire Bytes | V2.91 R4 4x CPU | V2.91 R4 1x Desktop CPU |
| --- | ---: | ---: | ---: |
| `idb-unchanged:c-tasks` | 233 B | 1,822 ms | **415 ms** |
| `idb-unchanged:summary` | 457 B | 2,280 ms | **680 ms** |
| `idb-unchanged:layout` | 456 B | 3,501 ms | **859 ms** |
| `idb-unchanged:tracker` | 457 B | 3,738 ms | **868 ms** |
| `idb-unchanged:executive` | 459 B | 4,853 ms | **1,018 ms** |
| `idb-delta10:summary` | 30.5 KB | 3,795 ms | **828 ms** |
| `idb-delta10:layout` | 116.0 KB | 4,391 ms | **946 ms** |
| `idb-delta10:executive` | 233.4 KB | 3,971 ms | **1,109 ms** |
| `idb-delta10:tracker` | 37.5 KB | 6,025 ms | **1,132 ms** |
| `reuse:summary->log` | 474 B | **838 ms** | **507 ms** |
| `reuse:summary->team` | 475 B | **1,383 ms** | **563 ms** |
| `reuse:executive->summary` | 792 B | 2,070 ms | **743 ms** |
| `reuse:tracker->layout` | 83.0 KB | 3,396 ms | **909 ms** |

### SLA Status & Next Phase
- **1x Desktop CPU**: **14/14 cold menus `< 5 s`** (0.21–2.59 s) and **13/13 warm/delta/reuse flows `< 1.5 s`** (0.42–1.13 s).
- **4x Throttled CPU**: **9/14 cold menus `< 5 s`** (`log`, `team`, `wms`, `c-tasks`, `ad-history`, `ad-info`, `ad-import`, `ad-sessions`, `ad-backup`) + `assignment-browser-v286` **4.20 s**; remaining 4x-CPU cold gap on 12.4–16.8 MB full payloads requires the server-side slim RPCs documented in `docs/sql-tuning-v291.sql`.
