-- ============================================================================
-- Cycle Count V2.90 — Database Diagnostics & Tuning Guide (Target: uiuaboxsfepyftqjlwil)
-- ============================================================================
-- IMPORTANT:
--   1. This file has NOT been executed against production (uiuaboxsfepyftqjlwil).
--      Verify live schema, policies, and indexes using Section 1 (READ ONLY) first.
--   2. Section 1 is strictly read-only. You can run it safely in Supabase SQL Editor.
--   3. Section 2 (CREATE INDEX CONCURRENTLY) is commented out on purpose.
--      Uncomment ONLY indexes confirmed missing in Section 1, and run each
--      statement ONE AT A TIME outside any BEGIN/COMMIT transaction block.
--   4. Section 3 provides RLS InitPlan optimization templates, audit_rows
--      narrowing notes for v273/v275, and memory/timeout tuning guidance.
--      Do NOT weaken authorization, RLS, or NULL-session_id legacy note visibility.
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

-- 1.6 Check read-bundle RPC inventory, volatility, SECURITY DEFINER flag, & search_path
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
    'save_count_records_v122',
    'set_wms_remarks_v177',
    'save_plan_location_setting',
    'save_warehouse_layout_setting',
    'heartbeat_user_login',
    'release_user_login'
  ))
  OR (n.nspname = 'private' AND p.proname IN ('my_role', 'my_tasks_version_v270'))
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

-- 1.8 Run during a live hang to rule out blocking locks or connection saturation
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

-- Also verify read-version metadata row counts (no business data read)
SELECT
  count(*) FILTER (WHERE scope_key = 'catalog') AS catalog_rows,
  count(*) FILTER (WHERE scope_key LIKE 'session:%') AS session_clock_rows,
  max(revision) AS max_revision
FROM public.cycle_count_read_versions;


-- ############################################################################
-- SECTION 2: OPTIONAL INDEXES (STEP B — DO NOT RUN BLINDLY!)
-- ############################################################################
-- Apply ONLY the indexes that Section 1.3 shows are missing (or have different
-- column order). Each CREATE INDEX CONCURRENTLY MUST run standalone, outside
-- BEGIN / COMMIT, and will not block normal reads or writes.
-- Note: Check existing UNIQUE constraints first so you do not duplicate an
-- equivalent btree index (e.g., stock_snapshot (session_id, location_id, item_id)
-- or count_records (assignment_id, item_id, round)).
-- ----------------------------------------------------------------------------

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
-- -- Count records: supports V2.90 session/counter filtering in ad-history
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
-- -- After adding indexes, refresh planner stats on touched tables:
-- -- ANALYZE public.stock_snapshot, public.stock_snapshot_detail, public.assignments,
-- --         public.annual_count_job_items, public.annual_count_jobs, public.count_records,
-- --         public.variance_approvals, public.audit_log, public.data_info_items, public.found_items;


-- ############################################################################
-- SECTION 3: RLS InitPlan, audit_rows NARROWING, & CONFIG NOTES (STEP C)
-- ############################################################################
--
-- 3.1 RLS InitPlan Wrapping (fixes per-row SECURITY DEFINER re-execution!)
--     Even though private.my_role() internally uses (SELECT auth.uid()),
--     PostgreSQL CANNOT inline a SECURITY DEFINER SQL function. Calling
--     private.my_role() directly inside a policy's USING/WITH CHECK expression
--     can re-execute it once per scanned row (explaining 9k-26k buffer hits per
--     1,000-row page in the 2026-09-07 pg_stat_statements export).
--
--     Checklist (inspect exact policy names & logic from Section 1.5 first):
--       [ ] Wrap every auth.uid()           -> (SELECT auth.uid())
--       [ ] Wrap every auth.jwt()           -> (SELECT auth.jwt())
--       [ ] Wrap every auth.role()          -> (SELECT auth.role())
--       [ ] Wrap every private.my_role()    -> (SELECT private.my_role())
--       [ ] For multiple permissive SELECT policies on the same table/role,
--           verify whether combining them or short-circuiting with InitPlan
--           avoids redundant EXISTS subqueries per row.
--
--     Template (replace placeholders with exact policy output from Section 1.5;
--     preserve role scope, command, and security semantics verbatim):
--
--       ALTER POLICY "<exact_policy_name>" ON public.<table_name>
--         USING (
--           (SELECT private.my_role()) IN ('admin', 'supervisor')
--           -- OR assigned_to = (SELECT auth.uid())
--         );
--       -- For INSERT/UPDATE policies, apply the same wrapping to WITH CHECK (...).
--
-- 3.2 Optional audit_rows narrowing in get_management_read_bundle_v273 / v275
--     Currently, audit_rows joins public.audit_log l ON l.assignment_id = a.id
--     with NO session_id predicate on wms_status_change / wms_note /
--     wms_note_removed. This is intentional to preserve legacy notes where
--     l.session_id IS NULL (see Cycle_Count_Dashboard_RPC_Install.sql:46).
--     When tuning v273/v275, narrow those branches safely WITHOUT losing legacy
--     NULL-session rows by adding:
--
--       AND (l.session_id = p_session_id OR l.session_id IS NULL)
--
--     Wait to verify with an exact same-snapshot row comparison before replacing
--     any installed function body.
--
-- 3.3 Also review v275 recovery_guard_locations (20260922010001_wms_scoped_read_v275.sql)
--     Locations with onhand_qty IS NULL OR onhand_qty = 0 are retained even when
--     completed with no approval. If empty-location counts grow large, consider a
--     future server-side WMS queue RPC with verified equivalence tests.
--
-- 3.4 Memory spills & timeouts (check Section 1.1 & 1.7 before altering!)
--     - If temp_blks_written remains high (25k-36k blocks on stock_snapshot,
--       stock_snapshot_detail, items) even after adding the ordered indexes above,
--       inspect effective work_mem and consider raising it conservatively for the
--       authenticated role ONLY if pool memory allows (never unbounded).
--     - Do NOT raise statement_timeout blindly as the primary fix; fix missing
--       indexes, RLS InitPlan, and v273 routing first so queries finish well inside
--       the default timeout.
--
-- 3.5 Medium-term architectural optimization (for >15k-location Sessions)
--     Raw uncompressed JSON bundles scale linearly with Session size (10.7-12.1 MB
--     at 8,157 assignments -> ~15-17 MB extrapolated at 11,713 assignments; v286
--     assign workspace was 8.12 MB). Moving Summary/Team to server-aggregated KPI
--     RPCs and Layout/Assign/History to zone- or page-scoped RPCs removes the
--     multi-MB serialization bottleneck permanently.
--
-- 3.6 Separate security hygiene items (non-hang, outside V2.90 scope)
--     - set_wms_remarks_v177 uses search_path = public, auth, pg_temp and
--       unwrapped auth.uid(); v240/v241 use search_path = public. Harden to
--       search_path = '' with fully qualified names during a security pass.
-- ============================================================================
