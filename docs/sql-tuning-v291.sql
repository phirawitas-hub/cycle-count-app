-- ============================================================================
-- Cycle Count V2.91 — Database Diagnostics, Indexes & Fast-Read RPC Runbook
-- Target: uiuaboxsfepyftqjlwil
-- ============================================================================
-- IMPORTANT:
--   1. This file has NOT been executed against production (uiuaboxsfepyftqjlwil).
--      Run Section 1 (STRICTLY READ ONLY) first to verify live schema, column
--      types, policies, indexes, photo_url format, and private schema grants.
--   2. Section 1 is strictly read-only. Every active statement can run safely
--      in Supabase SQL Editor (the EXPLAIN templates in 1.11 are commented out
--      because they take session_id / actor_id placeholders).
--   3. Section 2 (CREATE INDEX CONCURRENTLY) is commented out on purpose.
--      Uncomment ONLY indexes confirmed missing in Section 1.3 (and check
--      existing UNIQUE constraints to avoid duplicates), then run each
--      statement ONE AT A TIME outside any BEGIN/COMMIT transaction block.
--   4. Section 3 covers RLS InitPlan wrapping, incremental v273/v275 tuning,
--      memory/timeout guidance, and security hygiene notes.
--   5. Section 4 documents the future V2.91 server-side fast-read RPC design
--      (pure comment blueprint; do NOT wire speculative frontend RPC calls
--      until the migrations are installed and PGlite parity tests pass).
--   6. Supersedes docs/sql-tuning-v290.sql (retained in repo for V2.90 history).
-- ============================================================================


-- ############################################################################
-- SECTION 1: STRICTLY READ-ONLY DIAGNOSTICS (STEP A — RUN FIRST)
-- ############################################################################

-- 1.1 Role timeouts, work_mem, lock_timeout, and cluster defaults
SELECT rolname, rolconfig
FROM pg_catalog.pg_roles
WHERE rolname IN ('anon', 'authenticated', 'authenticator', 'service_role', 'postgres')
ORDER BY rolname;

SELECT name, setting, unit, source
FROM pg_catalog.pg_settings
WHERE name IN (
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'work_mem',
  'maintenance_work_mem',
  'shared_buffers',
  'effective_cache_size',
  'max_connections',
  'random_page_cost'
)
ORDER BY name;

-- 1.2 Live row estimates, dead tuples (bloat), scan ratios, vacuum/analyze freshness
SELECT
  schemaname,
  relname AS table_name,
  n_live_tup,
  n_dead_tup,
  CASE WHEN (n_live_tup + n_dead_tup) > 0
       THEN round(100.0 * n_dead_tup / (n_live_tup + n_dead_tup), 1)
       ELSE 0 END AS dead_pct,
  seq_scan,
  idx_scan,
  last_autovacuum,
  last_autoanalyze,
  pg_catalog.pg_size_pretty(pg_catalog.pg_relation_size(relid)) AS heap_size,
  pg_catalog.pg_size_pretty(pg_catalog.pg_indexes_size(relid)) AS index_size,
  pg_catalog.pg_size_pretty(pg_catalog.pg_total_relation_size(relid)) AS total_size
FROM pg_catalog.pg_stat_user_tables
WHERE schemaname = 'public'
ORDER BY pg_catalog.pg_total_relation_size(relid) DESC;

-- 1.3 Full index inventory (check against Section 2 before creating anything)
SELECT
  t.relname AS table_name,
  i.relname AS index_name,
  ix.indisunique AS is_unique,
  ix.indisprimary AS is_primary,
  ix.indisvalid AS is_valid,
  pg_catalog.pg_size_pretty(pg_catalog.pg_relation_size(i.oid)) AS index_size,
  s.idx_scan,
  pg_catalog.pg_get_indexdef(i.oid) AS indexdef
FROM pg_catalog.pg_index ix
JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
LEFT JOIN pg_catalog.pg_stat_user_indexes s ON s.indexrelid = ix.indexrelid
WHERE n.nspname = 'public'
ORDER BY t.relname, i.relname;

-- 1.4 Foreign keys lacking a leading covering index (causes slow joins/deletes)
SELECT
  c.conrelid::regclass AS table_name,
  c.conname AS fk_name,
  pg_catalog.pg_get_constraintdef(c.oid) AS fk_def
FROM pg_catalog.pg_constraint c
JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
WHERE c.contype = 'f'
  AND n.nspname = 'public'
  AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index ix
    WHERE ix.indrelid = c.conrelid
      AND ix.indisvalid
      AND (ix.indkey::int2[])[0:cardinality(c.conkey)-1] = c.conkey
  )
ORDER BY c.conrelid::regclass::text, c.conname;

-- 1.5 RLS policy inventory + automated detector for unwrapped InitPlan calls
--     Flags any policy calling auth.uid(), auth.jwt(), auth.role(), or
--     private.my_role() without an enclosing (SELECT ...) InitPlan wrapper.
SELECT
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  (
    (coalesce(qual, '') || ' ' || coalesce(with_check, ''))
      ~* '(auth\.(uid|jwt|role)|private\.my_role)\s*\('
    AND (coalesce(qual, '') || ' ' || coalesce(with_check, ''))
      !~* '\(\s*select\s+(auth\.(uid|jwt|role)|private\.my_role)\s*\('
  ) AS suspect_unwrapped_per_row_call,
  qual,
  with_check
FROM pg_catalog.pg_policies
WHERE schemaname = 'public'
ORDER BY suspect_unwrapped_per_row_call DESC, tablename, cmd, policyname;

-- 1.6 Read-bundle RPC inventory, volatility, SECURITY DEFINER flag, & search_path
SELECT
  n.nspname AS schema_name,
  p.proname AS function_name,
  pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,
  p.provolatile AS volatility,
  p.prosecdef AS security_definer,
  p.proconfig AS settings,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  md5(pg_catalog.pg_get_functiondef(p.oid)) AS body_md5
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE (n.nspname = 'public' AND p.proname IN (
    'get_management_read_bundle_v263',
    'get_management_read_bundle_v273',
    'get_management_view_version_v271',
    'get_wms_read_bundle_v275',
    'get_my_tasks_read_bundle_v270',
    'get_my_tasks_workspace',
    'get_count_read_bundle_v261',
    'get_count_offline_bundle_v279',
    'submit_count_operation_v279',
    'get_dashboard_read_bundle_v252',
    'get_assignment_workspace_v286',
    'preview_assignment_cancel_v286',
    'cancel_assignment_locations_v286',
    'get_work_tracker_view_v291',
    'get_warehouse_layout_slim_v291',
    'get_team_progress_v291',
    'get_team_progress_detail_v291',
    'get_variance_log_v291',
    'get_management_summary_v291',
    'save_count_records_v122',
    'set_wms_remarks_v177',
    'save_plan_location_setting',
    'save_warehouse_layout_setting',
    'heartbeat_user_login',
    'release_user_login'
  ))
  OR (n.nspname = 'private' AND p.proname IN (
    'my_role',
    'my_tasks_version_v270',
    'cc_item_status_v291',
    'cc_js_num_v291',
    'cc_audit_status_v291',
    'cc_natural_sort_key_v291',
    'cc_session_state_v291'
  ))
ORDER BY n.nspname, p.proname;

-- 1.7 Top queries by mean & total execution time (check temp_blks_written spills!)
--     Requires extensions.pg_stat_statements (confirmed installed on 2026-09-07).
SELECT
  pg_catalog.pg_get_userbyid(s.userid) AS role_name,
  s.calls,
  round(s.total_exec_time::numeric, 1) AS total_ms,
  round(s.mean_exec_time::numeric, 1) AS mean_ms,
  round(s.max_exec_time::numeric, 1) AS max_ms,
  s.rows,
  CASE WHEN s.calls > 0 THEN round(s.shared_blks_hit::numeric / s.calls, 0) ELSE 0 END AS hit_per_call,
  s.shared_blks_read,
  s.temp_blks_written,
  left(regexp_replace(s.query, '\s+', ' ', 'g'), 220) AS query_sample
FROM extensions.pg_stat_statements s
WHERE s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
  AND s.calls > 0
  AND s.query NOT ILIKE '%pg_stat_statements%'
ORDER BY s.mean_exec_time DESC
LIMIT 30;

SELECT
  pg_catalog.pg_get_userbyid(s.userid) AS role_name,
  s.calls,
  round(s.total_exec_time::numeric, 1) AS total_ms,
  round(s.mean_exec_time::numeric, 1) AS mean_ms,
  round(s.max_exec_time::numeric, 1) AS max_ms,
  s.temp_blks_written,
  left(regexp_replace(s.query, '\s+', ' ', 'g'), 220) AS query_sample
FROM extensions.pg_stat_statements s
WHERE s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
  AND s.calls > 0
  AND s.query NOT ILIKE '%pg_stat_statements%'
ORDER BY s.total_exec_time DESC
LIMIT 30;

-- 1.8 Blocking locks, active queries, & read-version clock check
SELECT
  a.pid,
  a.usename,
  a.application_name,
  a.state,
  a.wait_event_type,
  a.wait_event,
  now() - a.query_start AS query_age,
  pg_catalog.pg_blocking_pids(a.pid) AS blocked_by,
  left(regexp_replace(a.query, '\s+', ' ', 'g'), 200) AS query_sample
FROM pg_catalog.pg_stat_activity a
WHERE a.datname = current_database()
  AND a.pid <> pg_catalog.pg_backend_pid()
  AND a.state <> 'idle'
ORDER BY a.query_start ASC;

SELECT
  count(*) FILTER (WHERE scope_key = 'catalog') AS catalog_rows,
  count(*) FILTER (WHERE scope_key LIKE 'session:%') AS session_clock_rows,
  max(revision) AS max_revision
FROM public.cycle_count_read_versions;

-- 1.9 V2.91 pre-migration schema checks:
--     (a) Exact column types of audit_log.id, count_records.id, variance_approvals.id
--         (uuid vs bigint affects JS Number(id) tie-breaking parity!) and whether
--         variance_approvals.created_at exists (omitted in v273).
SELECT
  c.table_name,
  c.column_name,
  c.data_type,
  c.udt_name,
  c.is_nullable,
  c.column_default
FROM information_schema.columns c
WHERE c.table_schema = 'public'
  AND (
    (c.table_name IN ('audit_log', 'count_records', 'variance_approvals')
      AND c.column_name IN ('id', 'created_at', 'updated_at', 'approved_at', 'wms_fixed_at', 'counted_at'))
    OR (c.table_name IN ('variance_approvals', 'assignments', 'stock_snapshot', 'stock_snapshot_detail', 'annual_count_jobs', 'annual_count_job_items'))
  )
ORDER BY c.table_name, c.ordinal_position;

--     (b) Confirm authenticated has USAGE on private schema (required for
--         SECURITY INVOKER public RPCs calling private.* helpers) and check
--         whether anon/PUBLIC are denied. Also confirm PostgREST pgrst.db_schemas
--         does NOT expose private via HTTP /rpc/*.
SELECT
  r.rolname,
  has_schema_privilege(r.rolname, 'private', 'USAGE') AS private_usage,
  has_schema_privilege(r.rolname, 'public', 'USAGE') AS public_usage
FROM pg_catalog.pg_roles r
WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
ORDER BY r.rolname;

SELECT
  n.nspname AS schema_name,
  n.nspacl::text AS schema_acl
FROM pg_catalog.pg_namespace n
WHERE n.nspname IN ('public', 'private');

SELECT rolname, rolconfig
FROM pg_catalog.pg_roles
WHERE rolname = 'authenticator';

-- 1.10 V2.91 photo_url format/size check + active session recovery-set blast radius
--      Confirms whether any row stores inline base64 data:image URLs (expected: 0)
--      and measures how many counted locations enter v273 recovery_locations /
--      v275 recovery_guard_locations because of onhand_qty = 0.
SELECT
  'count_records' AS table_name,
  count(*) AS total_rows,
  count(photo_url) FILTER (WHERE NULLIF(btrim(photo_url), '') IS NOT NULL) AS non_null_photos,
  count(*) FILTER (WHERE photo_url ~* '^\s*data:image') AS inline_data_image_rows,
  count(*) FILTER (WHERE photo_url ~* '^https://') AS https_url_rows,
  round(avg(octet_length(photo_url)) FILTER (WHERE photo_url IS NOT NULL), 0) AS avg_photo_bytes,
  coalesce(max(octet_length(photo_url)), 0) AS max_photo_bytes,
  round(coalesce(sum(octet_length(photo_url)), 0) / 1048576.0, 2) AS total_photo_mb
FROM public.count_records
UNION ALL
SELECT
  'found_items',
  count(*),
  count(photo_url) FILTER (WHERE NULLIF(btrim(photo_url), '') IS NOT NULL),
  count(*) FILTER (WHERE photo_url ~* '^\s*data:image'),
  count(*) FILTER (WHERE photo_url ~* '^https://'),
  round(avg(octet_length(photo_url)) FILTER (WHERE photo_url IS NOT NULL), 0),
  coalesce(max(octet_length(photo_url)), 0),
  round(coalesce(sum(octet_length(photo_url)), 0) / 1048576.0, 2)
FROM public.found_items;

SELECT
  cs.id AS session_id,
  cs.status,
  (SELECT count(*) FROM public.assignments a WHERE a.session_id = cs.id) AS assignments,
  (SELECT count(DISTINCT c.assignment_id)
     FROM public.count_records c
     JOIN public.assignments a ON a.id = c.assignment_id
     WHERE a.session_id = cs.id) AS counted_assignments,
  (SELECT count(*) FROM public.stock_snapshot s WHERE s.session_id = cs.id) AS snapshots,
  (SELECT count(*) FROM public.stock_snapshot s WHERE s.session_id = cs.id AND (s.onhand_qty IS NULL OR s.onhand_qty = 0)) AS zero_or_null_oh_snapshots,
  (SELECT count(DISTINCT s.location_id)
     FROM public.stock_snapshot s
     JOIN public.assignments a ON a.session_id = s.session_id AND a.location_id = s.location_id
     WHERE s.session_id = cs.id
       AND (s.onhand_qty IS NULL OR s.onhand_qty = 0)
       AND EXISTS (SELECT 1 FROM public.count_records c WHERE c.assignment_id = a.id)) AS counted_zero_oh_locations,
  (SELECT count(*) FROM public.stock_snapshot_detail d WHERE d.session_id = cs.id) AS details,
  (SELECT count(*) FROM public.annual_count_job_items j WHERE j.session_id = cs.id) AS job_items,
  (SELECT count(*) FROM public.audit_log l WHERE l.session_id = cs.id) AS session_audit_rows,
  (SELECT count(*) FROM public.audit_log l
     JOIN public.assignments a ON a.id = l.assignment_id
     WHERE a.session_id = cs.id AND l.session_id IS NULL
       AND l.action IN ('wms_status_change', 'wms_note', 'wms_note_removed')) AS legacy_null_session_wms_audit
FROM public.count_sessions cs
WHERE cs.status = 'active'
ORDER BY cs.created_at DESC;

-- 1.11 Commented read-only EXPLAIN (ANALYZE, BUFFERS) templates for v273 / v275
--      Replace <admin_actor_uuid> and <active_session_uuid>, then run ONE tab
--      at a time inside BEGIN; ... ROLLBACK; so SET LOCAL resets automatically.
--
-- BEGIN;
-- SET LOCAL ROLE authenticated;
-- SET LOCAL "request.jwt.claim.sub" = '<admin_actor_uuid>';
-- SET LOCAL "request.jwt.claims" = '{"sub":"<admin_actor_uuid>","role":"authenticated"}';
-- SET LOCAL statement_timeout = '30s';
--
-- -- Measure serialized byte length + DB execution plan/temp spills for tracker & layout:
-- EXPLAIN (ANALYZE, BUFFERS)
-- SELECT octet_length(public.get_management_read_bundle_v273('<active_session_uuid>'::uuid, 'tracker')::text) AS raw_bytes;
--
-- EXPLAIN (ANALYZE, BUFFERS)
-- SELECT octet_length(public.get_management_read_bundle_v273('<active_session_uuid>'::uuid, 'layout')::text) AS raw_bytes;
--
-- EXPLAIN (ANALYZE, BUFFERS)
-- SELECT octet_length(public.get_management_read_bundle_v273('<active_session_uuid>'::uuid, 'summary')::text) AS raw_bytes;
--
-- EXPLAIN (ANALYZE, BUFFERS)
-- SELECT octet_length(public.get_wms_read_bundle_v275('<active_session_uuid>'::uuid, 'wms')::text) AS raw_bytes;
--
-- ROLLBACK;


-- ############################################################################
-- SECTION 2: OPTIONAL COMPOSITE / COVERING INDEXES (STEP B — DO NOT RUN BLINDLY!)
-- ############################################################################
-- Apply ONLY indexes that Section 1.3 shows are missing (or have different
-- column order). Each CREATE INDEX CONCURRENTLY MUST run standalone, outside
-- BEGIN / COMMIT, and will not block normal reads or writes.
-- Note: Check existing UNIQUE constraints first so you do not duplicate an
-- equivalent btree index (e.g., stock_snapshot (session_id, location_id, item_id)
-- or count_records (assignment_id, item_id, round)).
-- ----------------------------------------------------------------------------

-- --- 2A. Base Composite Indexes (consolidated from docs/sql-tuning-v290.sql) ---

-- -- Stock snapshot: session-scoped full read (ORDER BY id) & temp-spill avoidance
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_snapshot_session_id_id_idx
--   ON public.stock_snapshot (session_id, id);
--
-- -- Stock snapshot: location/item lookup (skip if covered by UNIQUE constraint)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_snapshot_session_loc_item_idx
--   ON public.stock_snapshot (session_id, location_id, item_id);
--
-- -- Stock snapshot detail: session + ordered pagination & recovery lookup
-- -- (2026-09-07 pg_stat_statements showed 36,432 temp_blks_written!)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_snapshot_detail_session_loc_idx
--   ON public.stock_snapshot_detail (session_id, location_id, item_id, license_plate, lot);
--
-- -- Assignments: session scope + deterministic ORDER BY id (v273/v275/v286)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS assignments_session_id_id_idx
--   ON public.assignments (session_id, id);
--
-- -- Assignments: ordered fallback & sv-list (status, created_at, id)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS assignments_session_status_created_id_idx
--   ON public.assignments (session_id, status, created_at, id);
--
-- -- Assignments: My Tasks / my_tasks_version_v270 membership lookup
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS assignments_assigned_to_session_idx
--   ON public.assignments (assigned_to, session_id)
--   WHERE assigned_to IS NOT NULL;
--
-- -- Annual job items: session + ordered pagination (2026-09-07 mean 519ms, 11k hits/call!)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS annual_count_job_items_session_sort_idx
--   ON public.annual_count_job_items (session_id, sort_order, job_id, location_id, item_id);
--
-- -- Annual job items: location lookup (count entry & v286 cancel preview)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS annual_count_job_items_session_loc_idx
--   ON public.annual_count_job_items (session_id, location_id);
--
-- -- Annual jobs: session ordering & My Tasks lookup
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS annual_count_jobs_session_job_no_id_idx
--   ON public.annual_count_jobs (session_id, job_no, id);
--
-- -- Count records: assignment_id ordered lookup (skip if UNIQUE prefix suffices)
-- -- CREATE INDEX CONCURRENTLY IF NOT EXISTS count_records_assignment_id_id_idx
-- --   ON public.count_records (assignment_id, id);
--
-- -- Count records: supports V2.90/V2.91 session/counter filtering in ad-history
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS count_records_counter_name_asgn_idx
--   ON public.count_records (actual_counter_name, assignment_id)
--   WHERE actual_counter_name IS NOT NULL;
--
-- -- Variance approvals: assignment_id ordered lookup
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS variance_approvals_assignment_id_id_idx
--   ON public.variance_approvals (assignment_id, id);
--
-- -- Audit log: hot lookup in v273/v275/v261/v177/fallback (71k calls in 2026-09-07 CSV)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_assignment_action_created_idx
--   ON public.audit_log (assignment_id, action, created_at, id);
--
-- -- Audit log: session-scoped baseline & recovery lookup
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_session_action_created_idx
--   ON public.audit_log (session_id, action, created_at, id);
--
-- -- Audit log: single-location history (ad-txlog)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_session_loc_created_idx
--   ON public.audit_log (session_id, location_id, created_at, id);
--
-- -- Item Master: fixes 526ms mean / 2,241ms max ORDER BY updated_at DESC LIMIT 8
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS data_info_items_updated_at_desc_idx
--   ON public.data_info_items (updated_at DESC);
--
-- -- Found items: session + pending_review queue ordered by discovered_at
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS found_items_session_status_disc_idx
--   ON public.found_items (session_id, status, discovered_at, id);
--
-- -- Delta revision log: v273/v275 location delta lookup
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS cycle_count_location_versions_session_rev_idx
--   ON public.cycle_count_location_versions (session_id, revision);


-- --- 2B. V2.91 Partial / Covering Indexes (for v273 tuning & future v291 RPCs) ---
-- Note: Where a covering INCLUDE index replaces a narrower index in 2A, install
-- ONLY the covering index to avoid redundant write amplification.

-- -- 1. Baseline audit Stage 0 (tiny partial covering index for wms_import_count_baseline)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_baseline_session_v291_idx
--   ON public.audit_log (session_id, assignment_id, item_id, created_at, id)
--   WHERE action = 'wms_import_count_baseline';
--
-- -- 2. Historical OH / status recovery Stage 3 & 4 (skips unrelated audit noise)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_oh_recovery_session_v291_idx
--   ON public.audit_log (session_id, assignment_id, created_at, id)
--   WHERE action IN (
--     'oh_edit',
--     'wms_import_oh_restored',
--     'count_round_submit',
--     'variance_location_closed',
--     'variance_item_reopened',
--     'variance_reopened',
--     'wms_return_review',
--     'assignment_history_restored',
--     'count_confirmed',
--     'count_completed'
--   );
--
-- -- 3. Legacy NULL-session WMS status & remark lookup (avoids full audit_log scan)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_wms_status_notes_v291_idx
--   ON public.audit_log (assignment_id, created_at, id)
--   WHERE action IN ('wms_status_change', 'wms_note', 'wms_note_removed');
--
-- -- 4. Stock snapshot detail index-only scan (tracker LPN/Lot/status & Stage 5 OH recovery)
-- --    Eliminates heap fetches & temp spills at 18,000+ detail rows.
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_snapshot_detail_covering_v291_idx
--   ON public.stock_snapshot_detail (session_id, location_id, item_id)
--   INCLUDE (license_plate, lot, inventory_status, qty, uom);
--
-- -- 5. Assignments covering index-only scan by (session_id, location_id)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS assignments_session_loc_covering_v291_idx
--   ON public.assignments (session_id, location_id)
--   INCLUDE (id, assigned_to, status, assigned_at, created_at, wms_closed_at);
--
-- -- 6. Partial index for zero-OH recovery candidates (instant remainingZeroLocationIds)
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_snapshot_zero_oh_v291_idx
--   ON public.stock_snapshot (session_id, location_id, item_id)
--   WHERE onhand_qty = 0;
--
-- -- 7. Annual count job items covering index by (session_id, location_id, item_id)
-- --    Replaces full sort for tracker/layout job_code lookup.
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS annual_count_job_items_loc_covering_v291_idx
--   ON public.annual_count_job_items (session_id, location_id, item_id)
--   INCLUDE (job_id);
--
-- -- OPTIONAL (only if ad-history free-text ILIKE '%term%' stays slow after Session scoping):
-- -- Requires pg_trgm extension in `extensions` schema:
-- -- CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
-- -- CREATE INDEX CONCURRENTLY IF NOT EXISTS locations_code_trgm_idx
-- --   ON public.locations USING gin (code extensions.gin_trgm_ops);
-- -- CREATE INDEX CONCURRENTLY IF NOT EXISTS items_code_trgm_idx
-- --   ON public.items USING gin (code extensions.gin_trgm_ops);
-- -- CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_snapshot_detail_lp_trgm_idx
-- --   ON public.stock_snapshot_detail USING gin (license_plate extensions.gin_trgm_ops)
-- --   WHERE license_plate IS NOT NULL;
--
-- -- OPTIONAL (verify heap fetch cost in Section 1.11 first; do not duplicate UNIQUE index):
-- -- CREATE INDEX CONCURRENTLY IF NOT EXISTS count_records_asgn_covering_v291_idx
-- --   ON public.count_records (assignment_id, item_id, round)
-- --   INCLUDE (count_qty, counted_by, counted_at, actual_counter_name, type_issue, remark);
--
-- -- After adding indexes, refresh planner stats on touched tables:
-- -- ANALYZE public.stock_snapshot, public.stock_snapshot_detail, public.assignments,
-- --         public.annual_count_job_items, public.annual_count_jobs, public.count_records,
-- --         public.variance_approvals, public.audit_log, public.data_info_items, public.found_items;


-- ############################################################################
-- SECTION 3: RLS InitPlan, INCREMENTAL v273 / v275 TUNING & CONFIG NOTES
-- ############################################################################
--
-- 3.1 RLS InitPlan Wrapping (fixes per-row SECURITY DEFINER re-execution!)
--     Even though private.my_role() internally uses (SELECT auth.uid()),
--     PostgreSQL CANNOT inline a SECURITY DEFINER SQL function. Calling
--     private.my_role() directly inside a policy's USING / WITH CHECK clause
--     can re-execute it once per scanned row (explaining 9k-26k buffer hits
--     per 1,000-row page in the 2026-09-07 pg_stat_statements export).
--
--     Checklist (inspect exact policy names & logic from Section 1.5 first):
--       [ ] Wrap every auth.uid()           -> (SELECT auth.uid())
--       [ ] Wrap every auth.jwt()           -> (SELECT auth.jwt())
--       [ ] Wrap every auth.role()          -> (SELECT auth.role())
--       [ ] Wrap every private.my_role()    -> (SELECT private.my_role())
--       [ ] Check multiple permissive SELECT policies on the same table/role
--           for redundant EXISTS subqueries evaluated per row.
--
--     Template (replace placeholders with exact Section 1.5 output; preserve
--     role scope, command, and security semantics verbatim):
--
--       ALTER POLICY "<exact_policy_name>" ON public.<table_name>
--         USING (
--           (SELECT private.my_role()) IN ('admin', 'supervisor')
--           -- OR assigned_to = (SELECT auth.uid())
--         );
--       -- For INSERT/UPDATE policies, apply the same wrapping to WITH CHECK (...).
--
-- 3.2 Incremental tuning for get_management_read_bundle_v273 (keep exact v263 contract!)
--     Apply ONLY after verifying exact same-snapshot row equivalence against
--     the currently installed v273 body (MD5 in Section 1.6):
--
--     (a) Narrow audit_rows WITHOUT losing legacy NULL-session WMS notes:
--         Currently audit_rows joins public.audit_log l ON l.assignment_id = a.id
--         with no session_id predicate on wms_status_change / wms_note /
--         wms_note_removed. Add:
--           AND (l.session_id = p_session_id OR l.session_id IS NULL)
--         On the recovery_locations branch, restrict to actions actually read by
--         recoverHistoricalOhFromAuditInMemory & historicalAssignmentStatusByAudit:
--           AND l.action IN (
--             'oh_edit','wms_import_oh_restored',
--             'count_round_submit','variance_location_closed',
--             'variance_item_reopened','variance_reopened','wms_return_review',
--             'assignment_history_restored','count_confirmed','count_completed'
--           )
--         (Wait: verify no regex-matched custom action like assignment.*status /
--          count.*(submit|confirm|complete) exists in live audit_log before
--          dropping unmatched actions — add OR l.action ~* '...' if needed!)
--
--     (b) Narrow recovery_locations using Stage 1 & Stage 2 elimination:
--         Match index.html:54790-54806! Today v273 pulls audit_log and details
--         for EVERY counted location with ANY raw onhand_qty = 0 or zero baseline
--         (at 97.7% counted, every empty location inflates recovery_locations).
--         Eliminating locations already recovered by Stage 1 (variance_approvals:
--         final_qty - variance <> 0) and Stage 2 (completed assignment counts,
--         R1-only when repeat_match_action = 'auto_pass') dramatically shrinks
--         recovery audit_rows & detail_rows.
--
--     (c) Replace 16 redundant SELECT count(*) FROM <cte> rescans in row_counts:
--         Build each jsonb array once (into PL/pgSQL jsonb variables or a CTE)
--         and compute row_counts with jsonb_array_length(arr) instead of scanning
--         each MATERIALIZED CTE a second time.
--
--     (d) Do NOT remove ORDER BY inside v273 jsonb_agg(...):
--         Existing v263/v273 equivalence tests compare array ordering directly.
--         Only omit unneeded ORDER BY sorts in the new v291 RPCs (Section 4).
--
--     (e) Verify photo_url usage in warehouseLayoutLocationItemsHtml before
--         considering omitting c.photo_url on p_tab = 'layout' (v273:62).
--         (Confirmed: photo_url holds Supabase Storage public URLs ~120-140 B,
--          NOT inline base64; still adds up to ~2 MB raw JSON at 15k counts.)
--
-- 3.3 Incremental tuning for get_wms_read_bundle_v275
--     - Apply the same safe NULL-session predicate (3.2a) and Stage 1/2
--       elimination on recovery_guard_locations (20260922010001:57-66) so
--       completed empty/zero-OH locations without approvals do not bloat WMS.
--     - Verify same-snapshot equivalence before replacing installed function body.
--
-- 3.4 Memory spills & timeouts (check Section 1.1 & 1.7 before altering!)
--     - If temp_blks_written remains high (25k-36k blocks on stock_snapshot,
--       stock_snapshot_detail, items) even after adding Section 2 indexes,
--       inspect effective work_mem and consider raising it conservatively for
--       the authenticated role ONLY if pool memory allows (never unbounded).
--     - Do NOT raise statement_timeout blindly as the primary fix.
--
-- 3.5 Separate security hygiene items (outside V2.91 read-perf scope)
--     - set_wms_remarks_v177 uses search_path = public, auth, pg_temp and
--       unwrapped auth.uid(); v240/v241 use search_path = public. Harden to
--       search_path = '' with fully qualified names during a security pass.


-- ############################################################################
-- SECTION 4: FUTURE V2.91 SERVER-SIDE FAST-READ RPC DESIGN (BLUEPRINT ONLY)
-- ############################################################################
-- Goal: Guarantee < 5s EVEN ON BRAND-NEW COLD LOAD at 13,500+ assignments
--       (97.7% counted, ~15k counts, ~18k details, ~10k items/audit) with
--       100% bit-for-bit parity against index.html JS calculations.
--
-- Why needed beyond V2.91 client optimizations:
--   Extrapolated v273 raw JSON at 13,490 assignments is ~16.8 MB for tracker,
--   ~13.6 MB for layout, ~12.2-12.7 MB for summary/team/log/executive.
--   Even with O(N) JS + persistent IndexedDB delta cache, a brand-new cold
--   device still downloads & parses 12-17 MB (2.7-3.7 MB gzipped).
--
-- Security baseline for EVERY public V2.91 RPC:
--   STABLE | SECURITY INVOKER | SET search_path = ''
--   Explicit (SELECT auth.uid()) IS NOT NULL
--     AND COALESCE((SELECT private.my_role()), '') IN ('admin', 'supervisor')
--     -> else RAISE EXCEPTION ... USING ERRCODE = '42501'
--   Session existence check (respects RLS)
--   REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon;
--   GRANT EXECUTE ON FUNCTION ... TO authenticated;
--
-- Shared internal derivation engine (in private schema — hidden from PostgREST;
-- confirm USAGE ON SCHEMA private in Section 1.9b first):
--   1. private.cc_item_status_v291(oh, r1, r2, r3, max_rounds, repeat_match_action)
--      IMMUTABLE mirror of computeItemStatus (index.html:34730).
--   2. private.cc_js_num_v291(text)
--      IMMUTABLE JS Number() mirror for wmsCountBaselineMap (L35412):
--      NULL / '' / whitespace -> 0; commas -> NULL (unlike historicalNumberFromAudit
--      at L34955 which strips commas!).
--   3. private.cc_audit_status_v291(action, new_value)
--      IMMUTABLE mirror of historicalAssignmentStatusByAudit (L34960-34995).
--   4. private.cc_natural_sort_key_v291(text)
--      IMMUTABLE digit-run zero-padded key matching JS localeCompare({numeric:true})
--      identically in both Supabase PostgreSQL and PGlite.
--   5. private.cc_session_state_v291(p_session_id, p_need_details, p_need_jobs, p_need_photos)
--      STABLE SECURITY INVOKER relational engine (no giant intermediate jsonb!).
--      Executes in exact index.html order:
--        applyWmsCountBaselines (wmsBaselineStartedAtV254 excluded/later flags)
--        -> Stage 1 OH recovery (variance_approvals: final_qty - variance <> 0)
--        -> Stage 2 OH recovery (completed counts; R1-only if auto_pass)
--        -> narrowed remainingZeroLocationIds
--        -> Stage 3 OH recovery (audit_log oh_edit / wms_import_oh_restored)
--        -> Stage 4 OH recovery (completed via historicalAssignmentStatusByAudit)
--        -> Stage 5 OH recovery (stock_snapshot_detail consolidated LP/lot sum)
--        -> recoverCompletedAssignmentStatusesInMemory
--        -> operationalStockSnapshotsByLocation
--        -> normalizeVarianceApprovalRow + reconcileApprovalWithPhysicalCount
--        -> deriveAssignmentWorkflowStatus
--
-- Public RPC contracts & estimated raw payload budgets (13,490 assignments;
-- estimates only — NOT live-measured):
--   P1. public.get_work_tracker_view_v291(
--         p_session_id uuid, p_filters jsonb DEFAULT '{}', p_search text DEFAULT '',
--         p_sort text DEFAULT 'location', p_limit int DEFAULT 100, p_offset int DEFAULT 0,
--         p_lang text DEFAULT 'th', p_date_from date DEFAULT NULL, p_date_to date DEFAULT NULL,
--         p_since_revision bigint DEFAULT NULL, p_since_catalog bigint DEFAULT NULL
--       )
--       - Payload: ~60-110 KB raw (~15-25 KB gzip) vs ~16.8 MB (-99.3%+); budget < 150 KB.
--       - Returns: unchanged flag, revisions, total_all, total_filtered,
--         all 11 KPI cards / 14 values (8 scalar + OK/Gain/Lost item & SUM(oh) pcs),
--         all 7 cascading excludeKey facets (job/zone/row/level/status/inventory/variance_type),
--         and Page rows.
--       - Optimization: sort + LIMIT/OFFSET FIRST, then aggregate count1/2/3 JSON
--         (incl. photo_url) and stock_snapshot_detail LPN/Lot/status/uom ONLY for the
--         100 returned rows (unless p_inventory or p_search requires filtering on them).
--       - Latent parity note: dashboardDateRange() (index.html:25814) returns
--         {from:'YYYY-MM-DD', to:'YYYY-MM-DD', start, end} with NO toExclusive, so
--         getFilteredWorkTrackerRows (L46995-46999) is currently a no-op for dates.
--         Keep p_date_from/p_date_to DEFAULT NULL for 100% current parity until a
--         separate product decision wires Asia/Bangkok date filtering.
--
--   P2. public.get_warehouse_layout_slim_v291(
--         p_session_id uuid, p_zone_id text DEFAULT NULL,
--         p_since_revision bigint DEFAULT NULL, p_since_catalog bigint DEFAULT NULL
--       )
--       - Payload: ~0.9-1.7 MB raw (~150-300 KB gzip) vs ~13.6 MB (-90%+); budget < 2 MB.
--       - Returns: revisions, rules, settings (warehouse_layout_v1, plan_location_v1),
--         hygiene_summary (flagged rows only), columnar per-location status rows
--         (exact warehouseLayoutEffectiveApprovals + warehouseLayoutStatusForLocation +
--          warehouseCountHistoryV253 parity).
--       - Single-location drilldown (showWarehouseLocationDetail) reuses existing
--         delta RPC get_management_read_bundle_v273(p_session_id, 'layout', NULL, NULL, p_location_id).
--
--   P3. Ultra-thin server aggregates (no details/jobs/photo_url):
--       - public.get_team_progress_v291(p_session_id, p_date_from, p_date_to)
--         -> ~2-5 KB (budget < 20 KB) + lazy get_team_progress_detail_v291 (~20-80 KB).
--       - public.get_variance_log_v291(p_session_id, p_date_from, p_date_to, p_limit DEFAULT 5)
--         -> ~1-3 KB (budget < 10 KB; log tab renders recentVars.slice(0,5)).
--       - public.get_management_summary_v291(p_session_id, p_date_from, p_date_to, p_zone_plan_mode DEFAULT 'central')
--         -> ~10-25 KB (budget < 50 KB; central & imported modes per buildSummaryZoneProgressV276).
--       - Optional follow-up: get_wms_queue_v291 (~150-250 KB) & get_executive_summary_v291.
--
-- PGlite 13,500-row parity verification checklist (before shipping migrations):
--   [ ] Extend tests/fixtures/count-sync-schema.sql -> v291-management-schema.sql
--       matching exact column types from Section 1.9a (audit_log/count_records/
--       variance_approvals IDs + created_at presence).
--   [ ] Seed via SQL generate_series: 13,490 assignments/snapshots, 13,181 counted
--       (~15k counts), 18k details, 735 confirmed approvals (398 variance),
--       6.5k job items, 10k items/audit, plus adversarial edge cases (empty/mixed/
--       orphan snapshots, NULL/''/0/1e0/'abc' baselines, _baselineAddedLaterV254,
--       all 4 OH recovery stages + auto_pass R1-only + comma audit numbers,
--       reconcileApprovalWithPhysicalCount draft vs confirmed, session_id IS NULL
--       WMS audit rows, duplicate confirmed approvals, Thai/numeric natural sort
--       tie-breaks, admin/supervisor/counter/anon RBAC, unchanged:true, PGRST202).
--   [ ] Run v273 -> productionContext() JS pipeline AND v291 RPCs on the SAME
--       PGlite snapshot; assert deepStrictEqual on KPIs, facets, pages (1/2/mid/last),
--       layout statuses + drilldown, team cards + detail, log top-5, and summary
--       central/imported modes.
-- ============================================================================
