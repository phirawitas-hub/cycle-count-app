# Cycle Count V2.90 Release Notes

## Overview

V2.90 eliminates the Loading Cat indefinite hang paths across dashboard and admin menus, expands compact columnar RPC coverage to all non-WMS management tabs, adds verified cross-tab superset reuse, removes unbounded history/import scans, hardens Service Worker navigation fallback, and trims ~234 KB net of dead code from `index.html`.

All V2.63–V2.89 read-integrity, security, offline IndexedDB (`cycle_count_work_v279`), and release preservation invariants remain intact.

## Changes

### Hard Hang Fixes
- **`supabaseFetchWithTimeout` (`index.html`)**:
  - Added read-only RPCs `get_management_view_version_v271`, `get_my_tasks_workspace`, `get_assignment_workspace_v286`, and `get_count_offline_bundle_v279` to `readRpcNames` (write RPCs such as `submit_count_operation_v279` remain strictly non-retryable).
  - Kept abort listeners and a dedicated `SUPABASE_BODY_TIMEOUT_MS` (35s) active past HTTP headers across `response.text`/`json`/`arrayBuffer`/`blob`/`body.cancel`, so stalled streaming bodies time out (`REQUEST_TIMEOUT`) or abort immediately on menu switch (`AbortError`).
- **Abort signal on `get_my_tasks_workspace`**: attached `.abortSignal(loadScope.signal)` in `loadCTasksCoreV270`.
- **Progress-aware watchdogs on `sv-dash`**:
  - Removed the `S?.page === 'sv-dash'` bypass from both `armPageLoadingSafetyTimer` and `runPageLoaderWithTimeout`.
  - Set route timeouts: `layout` 90s, other `sv-dash` tabs 60s, `c-tasks` 20s, default 45s.
  - Added `touchPageLoadingProgressV290()` (hard ceiling `startedAt + 120s`) wired into `fetchDashboardPagedRowsV266` and `updateDashboardTimeoutLoadingV264`.
- **`invokeProtectedEdge` (`index.html`)**: added 20s `AbortController` covering `fetch()` and `response.text()`; forwards `_activePageRequestController.signal` for read-only actions (`user_list`, `storage_usage`, `backup_list`, `get_*`, `list_*`, `read_*`) while protecting write actions from navigation aborts.
- **Service Worker (`sw.js`)**: bumped `CACHE_NAME` to `cycle-count-pwa-v290`, added 8s `AbortController` timeout on `navigate` fetches falling back to cached `./index.html`, and guarded `cache.put` on `response.ok`. Preserved omission of `skipWaiting()` and `clients.claim()`.
- **Unhandled rejection recovery & Auth listener**:
  - `recoverPageLoadingFromUnhandledFailure` ignores `AbortError`/`STALE_PAGE_REQUEST` and aborts `_activePageRequestController` before painting the error state.
  - Heartbeat calls in `startLoginSessionGuard` / `loginSessionVisibilityCheck` catch rejections.
  - Registered `sb.auth.onAuthStateChange` immediately after `createClient` in `boot()`, before `await brandingPromise`.
- **`refreshDashboardData`**: tracks in-flight `(pending, tab, sessionId, actorId, role)` metadata so mismatched requests abort and restart rather than coalescing onto another tab/session.

### Speedup & Payload Fixes
- **Expanded `v273` compact RPC routing**: routed all 8 non-WMS management tabs (`summary`, `executive`, `team`, `log`, `tracker`, `layout`, `detail`, `variance`) to `get_management_read_bundle_v273` (`wms` stays on `get_wms_read_bundle_v275`; missing-RPC fallback to `v263` retained). Verified 100% lossless against `v263`.
- **Verified Cross-Tab Session Reuse (`findVerifiedSupersetBundleV290`)**:
  - Reuses cached full-session `summary`/`executive`/`log` for `team` and `summary`/`executive` for `log` **only after** `readManagementViewVersionV271` confirms matching actor, role, session, revision, and catalog revision.
  - Excludes `wms` (`wms-candidates-v1`), delta bundles, and `tracker`/`layout` (to preserve `recoverHistoricalOhFromStockDetailsInMemory` parity when `stock_snapshot_detail` exceeds `recovery_locations`).
  - Cold empty cache still skips metadata RPC and fetches directly.
- **Faster fallback paging**: `fetchDashboardPagedRowsV266` starts at `1000` rows (halving `1000 -> 500 -> 250 -> 125` on `57014`), updates loader subtitle progress, and calls `touchPageLoadingProgressV290()`. Raised `SUPABASE_IN_BATCH_SIZE` `80 -> 150` and `fetchSupabaseRowsByValues` worker concurrency `2 -> 3`.
- **Eliminated `loadAdHistory` full-DB scan**: defaults to remembered active/newest active Session (`__all__` explicit option), filters server-side with `range(0, 99)`, resolves search terms (`locations`, `items` -> `stock_snapshot`, `stock_snapshot_detail`) and counter filter before querying `assignments`, and loads `count_records`/`audit_log` only for displayed assignment IDs.
- **Deferred `loadDeleteZoneFilters()`**: runs only when `#import-delete-details` is toggled open in `renderManageImport`.
- **Dropped `annual_form_logo_data_url`** from `renderManageAssign` bootstrap query (`printCountForm` unchanged).
- **Optimized `startWarehouseLayoutLiveSync`**: caches `_assignmentIdSetV290` on session data and backs off polling exponentially on consecutive failures (up to 120s).
- **Dead code & main-thread churn**:
  - Removed unused `vespaLoaderSvg()` (~210 KB base64 PNG) and 5 dead duplicate overwritten executive dashboard/presentation function definitions (~250 KB removed total; `index.html`: 4,125,349 B -> 3,890,869 B, **-234,480 B / -228.98 KB net**).
  - Removed duplicate `dashboardSettingsPromise` entry in `loadSvDashCoreV262`.
  - Optimized `_uiTranslationObserver` (skip Thai / `#page-loading-overlay`, translate only mutated subtrees) and `_stableIconObserver` (skip `#page-loading-overlay`, microtask batching).
  - Throttled `startUnifiedCatLoader` to ~30fps, skipped when `document.hidden`, and cancelled RAF in `finishPageLoadingVisual`/`failPageLoadingVisual`.

### Companion Database Diagnostics
- See `docs/sql-tuning-v290.sql` for read-only Step A diagnostics, optional Step B `CREATE INDEX CONCURRENTLY` candidates, and Step C RLS InitPlan guidance.
- **Database Status**: `docs/sql-tuning-v290.sql` was **NOT** executed against live Supabase project `uiuaboxsfepyftqjlwil`; no live DB data or schema changes were made.

## Verification Status
- `node tests/production-harness.cjs`: **PASS** (`Parsed 2 inline scripts (2506763 characters).`)
- `node --test tests/*.test.cjs`: **209 pass / 1 fail** (210 total, 24.79s). All PGlite SQL tests (`assignment-expired-v289`, `assignment-v286`, `count-sync-sql-v279`), `fake-indexeddb` recovery tests (`count-outbox-v279`, `count-recovery-v285`), `tests/management-compact-v273.test.cjs`, and all 10 `tests/loading-resilience-v290.test.cjs` tests passed.
  - Only failure: `tests/zone-plan-ui-v277.test.cjs:27` (`ENOENT: D:\Wap app count\outputs\Cycle_Count_V2.76.html` — external archive missing).
  - Byte-identity independently verified vs `git show HEAD:index.html` for `buildSummaryZoneProgressV276` (2,596 B), `summaryZonePlanModeV276` (473 B), and `setSummaryZonePlanModeV276` (508 B): all identical.
- `index.html` size: **4,125,349 B → 3,890,869 B** (**-234,480 B / -228.98 KB net**).
- Isolated browser benchmarks:
  - `tests/assignment-browser-v286.cjs` (12,000 locations, 4x CPU throttle): **PASS** (`loadMs: 3808`, `initialBundleRequests: 1`, `normalRowsPerPage: 100`, `reviewRowsPerPage: 100`, `printCount: 11998`, `mobileOverflow: false`, `browserErrors: []`).
  - `tests/oh-browser-v288.cjs`: **PASS** (OH off→on→off, cached next Locations, offline reopen, keyboard toggle + DB state, 0 page errors).
  - `verify-v290-browser.cjs`: **PASS** (`appVersion: "2.90"`, stalled stream aborts in 10ms on menu switch, watchdogs active, `executive`/`tracker` call `v273`, `summary`→`team`→`log` reuse via `v271`, `ad-history` defaults to single active Session, `import` defers `locations` scan until `#import-delete-details` opens, `pageErrors: []`, `unexpectedConsoleErrors: []`).
- GitHub Pages deployment & live asset check: pending post-push verification by `@live-profiler`.
