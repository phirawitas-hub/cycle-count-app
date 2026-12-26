-- V2.92: one packed read for every management menu, WMS included.
-- It returns the same rows as get_management_read_bundle_v273 (and, for the WMS tab,
-- get_wms_read_bundle_v275) under the same RLS, in about a third of the bytes and
-- well inside the 8 second limit that V2.73 exceeds on a full warehouse.
-- It works part by part and so holds about 30 MB of memory at a time; as one statement it held
-- about 140 MB, which on a small database server slowed down every read that followed.
-- One deliberate difference: the attributes in "master" (Dashboard V.2) come without Item Code,
-- Description, UOM and Brand. The page takes only the category from them.
-- Reads only. Existing functions, tables, data and permissions are not changed.
-- Wire format "columns-v2" (decoded by decodeManagementWireV292 in index.html):
--   IDs are base64 of raw UUID bytes; rows refer to items (keys.i), locations (keys.l),
--   people (keys.u), jobs and assignments by position; -1 = the full ID is in "<column>_x".
--   Times are microseconds since 1970-01-01 UTC. A column that is entirely null is null.
-- Rollback: DROP FUNCTION public.get_management_read_bundle_v292(uuid,text,bigint,bigint,uuid);
--   The page then goes back to V2.73/V2.75 by itself.
CREATE OR REPLACE FUNCTION public.get_management_read_bundle_v292(
  p_session_id uuid,
  p_tab text DEFAULT 'summary'::text,
  p_since_revision bigint DEFAULT NULL::bigint,
  p_since_catalog bigint DEFAULT NULL::bigint,
  p_location_id uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 STABLE
 SECURITY INVOKER
 SET search_path TO ''
 SET work_mem TO '16MB'
 SET enable_nestloop TO 'off'
 SET enable_seqscan TO 'on'
 SET plan_cache_mode TO 'force_custom_plan'
AS $function$
DECLARE
  actor_id uuid := (SELECT auth.uid());
  actor_role text := (SELECT private.my_role());
  contract text := CASE WHEN p_tab='wms' THEN 'wms-candidates-v1' END;
  clock_revision bigint;
  clock_full bigint;
  catalog_revision bigint;
  changed_locations uuid[];
  delta boolean := false;
  v_wanted uuid[];v_scope uuid[];v_recovery uuid[];v_recovery_scope uuid[];v_locations uuid[];
  v_items uuid[];v_people uuid[];v_actors uuid[];v_jobs uuid[];v_codes text[];
  key_i text;key_l text;key_u text;
  j_assignments json;j_snapshots json;j_counts json;j_approvals json;j_audit json;j_details json;j_jobs json;j_job_items json;
  j_found json;j_paper json;j_items json;j_locations json;j_profiles json;j_remarks json;j_master json;j_settings json;
BEGIN
  IF actor_id IS NULL OR COALESCE(actor_role,'') NOT IN ('admin','supervisor') THEN
    RAISE EXCEPTION 'Management reads require an authenticated admin or supervisor' USING ERRCODE='42501';
  END IF;
  IF COALESCE(p_tab,'') NOT IN ('summary','executive','wms','variance','layout','tracker','log','team','detail') OR p_session_id IS NULL THEN
    RAISE EXCEPTION 'Invalid management scope' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.count_sessions s WHERE s.id=p_session_id) THEN
    RAISE EXCEPTION 'Session is missing or inaccessible' USING ERRCODE='42501';
  END IF;
  SELECT v.revision,v.full_revision INTO clock_revision,clock_full
  FROM public.cycle_count_read_versions v WHERE v.scope_key='session:'||p_session_id::text;
  SELECT v.revision INTO catalog_revision FROM public.cycle_count_read_versions v WHERE v.scope_key='catalog';
  IF clock_revision IS NULL OR clock_full IS NULL OR catalog_revision IS NULL THEN
    RAISE EXCEPTION 'Read version metadata is missing; rerun the V2.63 migration' USING ERRCODE='55000';
  END IF;
  IF p_location_id IS NULL AND p_since_revision=clock_revision AND p_since_catalog=catalog_revision THEN
    RETURN json_build_object('schema_version',1,'read_contract',contract,'actor_id',actor_id,'session_id',p_session_id,'tab',p_tab,
      'revision',clock_revision,'catalog_revision',catalog_revision,'unchanged',true,'generated_at',statement_timestamp());
  END IF;
  IF p_location_id IS NOT NULL THEN changed_locations:=ARRAY[p_location_id];delta:=true;
  ELSIF p_since_revision IS NOT NULL AND p_since_revision>=clock_full AND p_since_revision<clock_revision
      AND p_since_catalog=catalog_revision THEN
    SELECT array_agg(v.location_id ORDER BY v.location_id) INTO changed_locations
    FROM public.cycle_count_location_versions v WHERE v.session_id=p_session_id AND v.revision>p_since_revision;
    delta:=COALESCE(cardinality(changed_locations),0)>0 AND cardinality(changed_locations)<=160;
    IF NOT delta THEN changed_locations:=NULL;END IF;
  END IF;
  IF delta THEN PERFORM set_config('enable_nestloop','on',true);END IF;

  -- Every part below is a statement of its own, so its memory is free again before the next one starts.
  -- As one statement this read held about 140 MB at once, which a small database server cannot spare.
  -- The function is STABLE: all statements still read the same moment of the database.
  IF p_tab='wms' THEN
    -- Locations that still need a decision, or whose book stock may be a recovered zero.
    WITH all_scope AS MATERIALIZED (
      SELECT a.id,a.location_id,a.status FROM public.assignments a WHERE a.session_id=p_session_id
        AND (NOT delta OR a.location_id=ANY(changed_locations))
    )
    SELECT array_agg(DISTINCT a.location_id) INTO v_wanted FROM all_scope a
    WHERE p_location_id IS NOT NULL OR a.status IS DISTINCT FROM 'completed' OR a.location_id IN (
      SELECT s.location_id FROM public.stock_snapshot s
      WHERE s.session_id=p_session_id AND (s.onhand_qty IS NULL OR s.onhand_qty=0)
        AND (NOT delta OR s.location_id=ANY(changed_locations))
      UNION
      SELECT b_scope.location_id FROM public.audit_log b JOIN all_scope b_scope ON b_scope.id=b.assignment_id
      WHERE b.session_id=p_session_id AND b.action='wms_import_count_baseline'
        AND (b.old_value IS NULL OR b.old_value !~ '^[0-9]*[1-9][0-9]*$')
      UNION
      SELECT v_scope_row.location_id FROM public.variance_approvals v JOIN all_scope v_scope_row ON v_scope_row.id=v.assignment_id);
  END IF;

  -- Which assignments, locations, items and people this read is about.
  WITH scope AS MATERIALIZED (
    SELECT a.id,a.location_id,a.assigned_to FROM public.assignments a WHERE a.session_id=p_session_id
      AND (NOT delta OR a.location_id=ANY(changed_locations))
      AND (p_tab<>'wms' OR a.location_id=ANY(v_wanted))
  ), snapshot_rows AS MATERIALIZED (
    SELECT s.location_id,s.item_id,s.onhand_qty FROM public.stock_snapshot s WHERE s.session_id=p_session_id
      AND (NOT delta OR s.location_id=ANY(changed_locations))
      AND (p_tab<>'wms' OR s.location_id=ANY(v_wanted))
  ), count_rows AS MATERIALIZED (
    SELECT DISTINCT c.assignment_id,c.item_id,c.counted_by FROM public.count_records c JOIN scope a ON a.id=c.assignment_id
  ), approval_rows AS MATERIALIZED (
    SELECT v.item_id,v.approved_by,v.wms_fixed_by,v.draft_saved_by
    FROM public.variance_approvals v JOIN scope a ON a.id=v.assignment_id
  ), found_rows AS MATERIALIZED (
    SELECT f.item_code,f.discovered_by FROM public.found_items f WHERE f.session_id=p_session_id
      AND (p_tab='executive' OR (p_tab IN ('summary','variance','wms') AND f.status='pending_review'))
  ), zero_baselines AS MATERIALIZED (
    SELECT DISTINCT b.assignment_id,b.item_id
    FROM public.audit_log b JOIN scope a ON a.id=b.assignment_id
    WHERE b.action='wms_import_count_baseline' AND b.session_id=p_session_id
      AND (b.old_value IS NULL OR btrim(b.old_value)=''
        OR b.old_value ~ '^[[:space:]]*[+-]?0([.]0+)?([eE][+-]?[0-9]+)?[[:space:]]*$')
  ), recovery_locations AS MATERIALIZED (
    SELECT DISTINCT s.location_id
    FROM snapshot_rows s JOIN scope a ON a.location_id=s.location_id
    JOIN (SELECT DISTINCT c.assignment_id FROM count_rows c) c ON c.assignment_id=a.id
    LEFT JOIN zero_baselines b ON b.assignment_id=a.id AND b.item_id=s.item_id
    WHERE s.onhand_qty=0 OR b.assignment_id IS NOT NULL
  )
  SELECT (SELECT array_agg(a.id ORDER BY a.id) FROM scope a),
    (SELECT array_agg(r.location_id) FROM recovery_locations r),
    (SELECT array_agg(a.id) FROM scope a WHERE a.location_id IN (SELECT r.location_id FROM recovery_locations r)),
    (SELECT array_agg(x.id) FROM (SELECT a.location_id AS id FROM scope a UNION SELECT s.location_id FROM snapshot_rows s) x),
    (SELECT array_agg(x.id) FROM (
      SELECT s.item_id AS id FROM snapshot_rows s UNION SELECT c.item_id FROM count_rows c UNION SELECT v.item_id FROM approval_rows v
      UNION SELECT i.id FROM public.items i WHERE p_tab='executive' AND i.code IN (SELECT f.item_code FROM found_rows f)) x),
    (SELECT array_agg(x.id) FROM (
      SELECT a.assigned_to AS id FROM scope a UNION SELECT c.counted_by FROM count_rows c
      UNION SELECT v.approved_by FROM approval_rows v UNION SELECT v.wms_fixed_by FROM approval_rows v
      UNION SELECT v.draft_saved_by FROM approval_rows v UNION SELECT f.discovered_by FROM found_rows f
      UNION SELECT j.assigned_to FROM public.annual_count_jobs j
        WHERE j.session_id=p_session_id AND p_tab IN ('layout','tracker','detail')) x)
  INTO v_scope,v_recovery,v_recovery_scope,v_locations,v_items,v_actors;

  -- From here on these lists are sorted by ID; a row's place in its list is its number in the answer.
  SELECT array_agg(r.id),encode(string_agg(uuid_send(r.id),''::bytea),'base64') INTO v_people,key_u
  FROM (SELECT p.id FROM public.profiles p ORDER BY p.id) r;

  SELECT array_agg(r.id),encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    json_build_object('n',count(*),
    'code',CASE WHEN count(r.code)=0 THEN NULL ELSE array_to_json(array_agg(r.code)) END,
    'zone',CASE WHEN count(r.zone)=0 THEN NULL ELSE array_to_json(array_agg(r.zone)) END,
    'area',CASE WHEN count(r.area)=0 THEN NULL ELSE array_to_json(array_agg(r.area)) END,
    'row_no',CASE WHEN count(r.row_no)=0 THEN NULL ELSE array_to_json(array_agg(r.row_no)) END,
    'level',CASE WHEN count(r.level)=0 THEN NULL ELSE array_to_json(array_agg(r.level)) END)
  INTO v_locations,key_l,j_locations FROM (
    SELECT l.id,l.code,l.zone,l.area,l.row_no,l.level FROM public.locations l WHERE l.id=ANY(v_locations) ORDER BY l.id) r;

  SELECT array_agg(r.id),array_agg(r.code) FILTER (WHERE p_tab='executive'),encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    json_build_object('n',count(*),
    'code',CASE WHEN count(r.code)=0 THEN NULL ELSE array_to_json(array_agg(r.code)) END,
    'description',CASE WHEN count(r.description)=0 THEN NULL ELSE array_to_json(array_agg(r.description)) END,
    'uom',CASE WHEN count(r.uom)=0 THEN NULL ELSE array_to_json(array_agg(r.uom)) END,
    'category',CASE WHEN count(r.category)=0 THEN NULL ELSE array_to_json(array_agg(r.category)) END)
  INTO v_items,v_codes,key_i,j_items FROM (
    SELECT i.id,i.code,i.description,i.uom,i.category FROM public.items i WHERE i.id=ANY(v_items) ORDER BY i.id) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'assignment_id',CASE WHEN count(r.assignment_id)=0 THEN NULL ELSE array_to_json(array_agg(r.assignment_id)) END,
    'item_id',CASE WHEN count(r.item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.item_id)) END,'item_id_x',array_to_json(array_agg(r.item_id_raw) FILTER (WHERE r.item_id=-1)),
    'round',CASE WHEN count(r.round)=0 THEN NULL ELSE array_to_json(array_agg(r.round)) END,
    'count_qty',CASE WHEN count(r.count_qty)=0 THEN NULL ELSE array_to_json(array_agg(r.count_qty)) END,
    'counted_by',CASE WHEN count(r.counted_by)=0 THEN NULL ELSE array_to_json(array_agg(r.counted_by)) END,'counted_by_x',array_to_json(array_agg(r.counted_by_raw) FILTER (WHERE r.counted_by=-1)),
    'counted_at',CASE WHEN count(r.counted_at)=0 THEN NULL ELSE array_to_json(array_agg(r.counted_at)) END,
    'actual_counter_name',CASE WHEN count(r.actual_counter_name)=0 THEN NULL ELSE array_to_json(array_agg(r.actual_counter_name)) END,
    'type_issue',CASE WHEN count(r.type_issue)=0 THEN NULL ELSE array_to_json(array_agg(r.type_issue)) END,
    'remark',CASE WHEN count(r.remark)=0 THEN NULL ELSE array_to_json(array_agg(r.remark)) END,
    'photo_url',CASE WHEN count(r.photo_url)=0 THEN NULL ELSE array_to_json(array_agg(r.photo_url)) END)
  INTO j_counts FROM (
    SELECT c.id,a.n-1 AS assignment_id,CASE WHEN i.n IS NULL AND c.item_id IS NOT NULL THEN -1 ELSE i.n-1 END AS item_id,c.item_id AS item_id_raw,c.round,c.count_qty,
      CASE WHEN u.n IS NULL AND c.counted_by IS NOT NULL THEN -1 ELSE u.n-1 END AS counted_by,c.counted_by AS counted_by_raw,(date_part('epoch',c.counted_at)*1000000)::bigint AS counted_at,
      c.actual_counter_name,c.type_issue,c.remark,
      CASE WHEN p_tab IN ('executive','detail','tracker','layout') THEN c.photo_url END AS photo_url
    FROM public.count_records c JOIN unnest(v_scope) WITH ORDINALITY a(id,n) ON a.id=c.assignment_id
      LEFT JOIN unnest(v_items) WITH ORDINALITY i(id,n) ON i.id=c.item_id LEFT JOIN unnest(v_people) WITH ORDINALITY u(id,n) ON u.id=c.counted_by
    ORDER BY c.id) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'created_at',CASE WHEN count(r.created_at)=0 THEN NULL ELSE array_to_json(array_agg(r.created_at)) END,
    'location_id',CASE WHEN count(r.location_id)=0 THEN NULL ELSE array_to_json(array_agg(r.location_id)) END,'location_id_x',array_to_json(array_agg(r.location_id_raw) FILTER (WHERE r.location_id=-1)),
    'item_id',CASE WHEN count(r.item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.item_id)) END,'item_id_x',array_to_json(array_agg(r.item_id_raw) FILTER (WHERE r.item_id=-1)),
    'onhand_qty',CASE WHEN count(r.onhand_qty)=0 THEN NULL ELSE array_to_json(array_agg(r.onhand_qty)) END,
    'al_qty',CASE WHEN count(r.al_qty)=0 THEN NULL ELSE array_to_json(array_agg(r.al_qty)) END)
  INTO j_snapshots FROM (
    SELECT s.id,(date_part('epoch',s.created_at)*1000000)::bigint AS created_at,CASE WHEN l.n IS NULL AND s.location_id IS NOT NULL THEN -1 ELSE l.n-1 END AS location_id,s.location_id AS location_id_raw,
      CASE WHEN i.n IS NULL AND s.item_id IS NOT NULL THEN -1 ELSE i.n-1 END AS item_id,s.item_id AS item_id_raw,s.onhand_qty,s.al_qty
    FROM public.stock_snapshot s LEFT JOIN unnest(v_locations) WITH ORDINALITY l(id,n) ON l.id=s.location_id
      LEFT JOIN unnest(v_items) WITH ORDINALITY i(id,n) ON i.id=s.item_id
    WHERE s.session_id=p_session_id
      AND (NOT delta OR s.location_id=ANY(changed_locations))
      AND (p_tab<>'wms' OR s.location_id=ANY(v_wanted)) ORDER BY s.id) r;

  SELECT json_build_object('n',count(*),
    'location_id',CASE WHEN count(r.location_id)=0 THEN NULL ELSE array_to_json(array_agg(r.location_id)) END,'location_id_x',array_to_json(array_agg(r.location_id_raw) FILTER (WHERE r.location_id=-1)),
    'item_id',CASE WHEN count(r.item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.item_id)) END,'item_id_x',array_to_json(array_agg(r.item_id_raw) FILTER (WHERE r.item_id=-1)),
    'license_plate',CASE WHEN count(r.license_plate)=0 THEN NULL ELSE array_to_json(array_agg(r.license_plate)) END,
    'lot',CASE WHEN count(r.lot)=0 THEN NULL ELSE array_to_json(array_agg(r.lot)) END,
    'inventory_status',CASE WHEN count(r.inventory_status)=0 THEN NULL ELSE array_to_json(array_agg(r.inventory_status)) END,
    'qty',CASE WHEN count(r.qty)=0 THEN NULL ELSE array_to_json(array_agg(r.qty)) END,
    'uom',CASE WHEN count(r.uom)=0 THEN NULL ELSE array_to_json(array_agg(r.uom)) END)
  INTO j_details FROM (
    SELECT CASE WHEN l.n IS NULL AND d.location_id IS NOT NULL THEN -1 ELSE l.n-1 END AS location_id,d.location_id AS location_id_raw,
      CASE WHEN i.n IS NULL AND d.item_id IS NOT NULL THEN -1 ELSE i.n-1 END AS item_id,d.item_id AS item_id_raw,d.license_plate,d.lot,d.inventory_status,d.qty,d.uom
    FROM public.stock_snapshot_detail d LEFT JOIN unnest(v_locations) WITH ORDINALITY l(id,n) ON l.id=d.location_id
      LEFT JOIN unnest(v_items) WITH ORDINALITY i(id,n) ON i.id=d.item_id
    WHERE d.session_id=p_session_id AND (NOT delta OR d.location_id=ANY(changed_locations))
      AND (p_tab IN ('tracker','detail') OR d.location_id=ANY(v_recovery)) ORDER BY d.id) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'location_id',CASE WHEN count(r.location_id)=0 THEN NULL ELSE array_to_json(array_agg(r.location_id)) END,'location_id_x',array_to_json(array_agg(r.location_id_raw) FILTER (WHERE r.location_id=-1)),
    'assigned_to',CASE WHEN count(r.assigned_to)=0 THEN NULL ELSE array_to_json(array_agg(r.assigned_to)) END,'assigned_to_x',array_to_json(array_agg(r.assigned_to_raw) FILTER (WHERE r.assigned_to=-1)),
    'status',CASE WHEN count(r.status)=0 THEN NULL ELSE array_to_json(array_agg(r.status)) END,
    'assigned_at',CASE WHEN count(r.assigned_at)=0 THEN NULL ELSE array_to_json(array_agg(r.assigned_at)) END,
    'created_at',CASE WHEN count(r.created_at)=0 THEN NULL ELSE array_to_json(array_agg(r.created_at)) END,
    'counter_r2_id',CASE WHEN count(r.counter_r2_id)=0 THEN NULL ELSE array_to_json(array_agg(r.counter_r2_id)) END,'counter_r2_id_x',array_to_json(array_agg(r.counter_r2_id_raw) FILTER (WHERE r.counter_r2_id=-1)),
    'counter_r3_id',CASE WHEN count(r.counter_r3_id)=0 THEN NULL ELSE array_to_json(array_agg(r.counter_r3_id)) END,'counter_r3_id_x',array_to_json(array_agg(r.counter_r3_id_raw) FILTER (WHERE r.counter_r3_id=-1)),
    'wms_closed_at',CASE WHEN count(r.wms_closed_at)=0 THEN NULL ELSE array_to_json(array_agg(r.wms_closed_at)) END,
    'wms_closed_by',CASE WHEN count(r.wms_closed_by)=0 THEN NULL ELSE array_to_json(array_agg(r.wms_closed_by)) END,'wms_closed_by_x',array_to_json(array_agg(r.wms_closed_by_raw) FILTER (WHERE r.wms_closed_by=-1)))
  INTO j_assignments FROM (
    SELECT a.id,CASE WHEN l.n IS NULL AND a.location_id IS NOT NULL THEN -1 ELSE l.n-1 END AS location_id,a.location_id AS location_id_raw,CASE WHEN u1.n IS NULL AND a.assigned_to IS NOT NULL THEN -1 ELSE u1.n-1 END AS assigned_to,a.assigned_to AS assigned_to_raw,
      a.status,(date_part('epoch',a.assigned_at)*1000000)::bigint AS assigned_at,(date_part('epoch',a.created_at)*1000000)::bigint AS created_at,
      CASE WHEN u2.n IS NULL AND a.counter_r2_id IS NOT NULL THEN -1 ELSE u2.n-1 END AS counter_r2_id,a.counter_r2_id AS counter_r2_id_raw,CASE WHEN u3.n IS NULL AND a.counter_r3_id IS NOT NULL THEN -1 ELSE u3.n-1 END AS counter_r3_id,a.counter_r3_id AS counter_r3_id_raw,
      (date_part('epoch',a.wms_closed_at)*1000000)::bigint AS wms_closed_at,CASE WHEN u4.n IS NULL AND a.wms_closed_by IS NOT NULL THEN -1 ELSE u4.n-1 END AS wms_closed_by,a.wms_closed_by AS wms_closed_by_raw
    FROM unnest(v_scope) WITH ORDINALITY k(id,n) JOIN public.assignments a ON a.id=k.id
      LEFT JOIN unnest(v_locations) WITH ORDINALITY l(id,n) ON l.id=a.location_id LEFT JOIN unnest(v_people) WITH ORDINALITY u1(id,n) ON u1.id=a.assigned_to
      LEFT JOIN unnest(v_people) WITH ORDINALITY u2(id,n) ON u2.id=a.counter_r2_id LEFT JOIN unnest(v_people) WITH ORDINALITY u3(id,n) ON u3.id=a.counter_r3_id
      LEFT JOIN unnest(v_people) WITH ORDINALITY u4(id,n) ON u4.id=a.wms_closed_by ORDER BY k.n) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'session_id',CASE WHEN count(r.session_id)=0 THEN NULL ELSE array_to_json(array_agg(r.session_id)) END,
    'location_id',CASE WHEN count(r.location_id)=0 THEN NULL ELSE array_to_json(array_agg(r.location_id)) END,'location_id_x',array_to_json(array_agg(r.location_id_raw) FILTER (WHERE r.location_id=-1)),
    'item_id',CASE WHEN count(r.item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.item_id)) END,'item_id_x',array_to_json(array_agg(r.item_id_raw) FILTER (WHERE r.item_id=-1)),
    'assignment_id',CASE WHEN count(r.assignment_id)=0 THEN NULL ELSE array_to_json(array_agg(r.assignment_id)) END,
    'action',CASE WHEN count(r.action)=0 THEN NULL ELSE array_to_json(array_agg(r.action)) END,
    'old_value',CASE WHEN count(r.old_value)=0 THEN NULL ELSE array_to_json(array_agg(r.old_value)) END,
    'new_value',CASE WHEN count(r.new_value)=0 THEN NULL ELSE array_to_json(array_agg(r.new_value)) END,
    'created_at',CASE WHEN count(r.created_at)=0 THEN NULL ELSE array_to_json(array_agg(r.created_at)) END)
  INTO j_audit FROM (
    SELECT CASE WHEN p_tab='wms' THEN x.id END AS id,
      CASE WHEN x.session_id=p_session_id THEN NULL ELSE COALESCE(x.session_id::text,'') END AS session_id,
      CASE WHEN l.n IS NULL AND x.location_id IS NOT NULL THEN -1 ELSE l.n-1 END AS location_id,x.location_id AS location_id_raw,CASE WHEN i.n IS NULL AND x.item_id IS NOT NULL THEN -1 ELSE i.n-1 END AS item_id,x.item_id AS item_id_raw,
      a.n-1 AS assignment_id,x.action,x.old_value,x.new_value,(date_part('epoch',x.created_at)*1000000)::bigint AS created_at
    FROM public.audit_log x JOIN unnest(v_scope) WITH ORDINALITY a(id,n) ON a.id=x.assignment_id
      LEFT JOIN unnest(v_locations) WITH ORDINALITY l(id,n) ON l.id=x.location_id LEFT JOIN unnest(v_items) WITH ORDINALITY i(id,n) ON i.id=x.item_id
    WHERE (x.session_id=p_session_id
        AND (x.action='wms_import_count_baseline' OR x.assignment_id=ANY(v_recovery_scope)
          OR (p_tab IN ('summary','executive','wms') AND x.action='wms_status_change')
          OR (p_tab='wms' AND x.action IN ('wms_note','wms_note_removed'))))
      OR (x.session_id IS DISTINCT FROM p_session_id
        AND ((p_tab IN ('summary','executive','wms') AND x.action='wms_status_change')
          OR (p_tab='wms' AND x.action IN ('wms_note','wms_note_removed'))))
    ORDER BY x.created_at,x.id) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'assignment_id',CASE WHEN count(r.assignment_id)=0 THEN NULL ELSE array_to_json(array_agg(r.assignment_id)) END,
    'item_id',CASE WHEN count(r.item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.item_id)) END,'item_id_x',array_to_json(array_agg(r.item_id_raw) FILTER (WHERE r.item_id=-1)),
    'final_qty',CASE WHEN count(r.final_qty)=0 THEN NULL ELSE array_to_json(array_agg(r.final_qty)) END,
    'variance',CASE WHEN count(r.variance)=0 THEN NULL ELSE array_to_json(array_agg(r.variance)) END,
    'resolution',CASE WHEN count(r.resolution)=0 THEN NULL ELSE array_to_json(array_agg(r.resolution)) END,
    'supervisor_note',CASE WHEN count(r.supervisor_note)=0 THEN NULL ELSE array_to_json(array_agg(r.supervisor_note)) END,
    'approved_by',CASE WHEN count(r.approved_by)=0 THEN NULL ELSE array_to_json(array_agg(r.approved_by)) END,'approved_by_x',array_to_json(array_agg(r.approved_by_raw) FILTER (WHERE r.approved_by=-1)),
    'approved_at',CASE WHEN count(r.approved_at)=0 THEN NULL ELSE array_to_json(array_agg(r.approved_at)) END,
    'wms_fixed',CASE WHEN count(r.wms_fixed)=0 THEN NULL ELSE array_to_json(array_agg(r.wms_fixed)) END,
    'wms_fixed_at',CASE WHEN count(r.wms_fixed_at)=0 THEN NULL ELSE array_to_json(array_agg(r.wms_fixed_at)) END,
    'wms_fixed_by',CASE WHEN count(r.wms_fixed_by)=0 THEN NULL ELSE array_to_json(array_agg(r.wms_fixed_by)) END,'wms_fixed_by_x',array_to_json(array_agg(r.wms_fixed_by_raw) FILTER (WHERE r.wms_fixed_by=-1)),
    'review_status',CASE WHEN count(r.review_status)=0 THEN NULL ELSE array_to_json(array_agg(r.review_status)) END,
    'released_to_wms',CASE WHEN count(r.released_to_wms)=0 THEN NULL ELSE array_to_json(array_agg(r.released_to_wms)) END,
    'draft_saved_by',CASE WHEN count(r.draft_saved_by)=0 THEN NULL ELSE array_to_json(array_agg(r.draft_saved_by)) END,'draft_saved_by_x',array_to_json(array_agg(r.draft_saved_by_raw) FILTER (WHERE r.draft_saved_by=-1)),
    'draft_saved_at',CASE WHEN count(r.draft_saved_at)=0 THEN NULL ELSE array_to_json(array_agg(r.draft_saved_at)) END,
    'updated_at',CASE WHEN count(r.updated_at)=0 THEN NULL ELSE array_to_json(array_agg(r.updated_at)) END)
  INTO j_approvals FROM (
    SELECT v.id,a.n-1 AS assignment_id,CASE WHEN i.n IS NULL AND v.item_id IS NOT NULL THEN -1 ELSE i.n-1 END AS item_id,v.item_id AS item_id_raw,v.final_qty,v.variance,v.resolution,v.supervisor_note,
      CASE WHEN u1.n IS NULL AND v.approved_by IS NOT NULL THEN -1 ELSE u1.n-1 END AS approved_by,v.approved_by AS approved_by_raw,(date_part('epoch',v.approved_at)*1000000)::bigint AS approved_at,
      v.wms_fixed,(date_part('epoch',v.wms_fixed_at)*1000000)::bigint AS wms_fixed_at,CASE WHEN u2.n IS NULL AND v.wms_fixed_by IS NOT NULL THEN -1 ELSE u2.n-1 END AS wms_fixed_by,v.wms_fixed_by AS wms_fixed_by_raw,
      v.review_status,v.released_to_wms,CASE WHEN u3.n IS NULL AND v.draft_saved_by IS NOT NULL THEN -1 ELSE u3.n-1 END AS draft_saved_by,v.draft_saved_by AS draft_saved_by_raw,
      (date_part('epoch',v.draft_saved_at)*1000000)::bigint AS draft_saved_at,(date_part('epoch',v.updated_at)*1000000)::bigint AS updated_at
    FROM public.variance_approvals v JOIN unnest(v_scope) WITH ORDINALITY a(id,n) ON a.id=v.assignment_id
      LEFT JOIN unnest(v_items) WITH ORDINALITY i(id,n) ON i.id=v.item_id LEFT JOIN unnest(v_people) WITH ORDINALITY u1(id,n) ON u1.id=v.approved_by
      LEFT JOIN unnest(v_people) WITH ORDINALITY u2(id,n) ON u2.id=v.wms_fixed_by LEFT JOIN unnest(v_people) WITH ORDINALITY u3(id,n) ON u3.id=v.draft_saved_by
    ORDER BY v.id) r;

  SELECT array_agg(r.id),json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'job_code',CASE WHEN count(r.job_code)=0 THEN NULL ELSE array_to_json(array_agg(r.job_code)) END,
    'assigned_to',CASE WHEN count(r.assigned_to)=0 THEN NULL ELSE array_to_json(array_agg(r.assigned_to)) END,'assigned_to_x',array_to_json(array_agg(r.assigned_to_raw) FILTER (WHERE r.assigned_to=-1)),
    'status',CASE WHEN count(r.status)=0 THEN NULL ELSE array_to_json(array_agg(r.status)) END,
    'job_no',CASE WHEN count(r.job_no)=0 THEN NULL ELSE array_to_json(array_agg(r.job_no)) END)
  INTO v_jobs,j_jobs FROM (
    SELECT j.id,j.job_code,CASE WHEN u.n IS NULL AND j.assigned_to IS NOT NULL THEN -1 ELSE u.n-1 END AS assigned_to,j.assigned_to AS assigned_to_raw,j.status,j.job_no
    FROM public.annual_count_jobs j LEFT JOIN unnest(v_people) WITH ORDINALITY u(id,n) ON u.id=j.assigned_to
    WHERE j.session_id=p_session_id AND p_tab IN ('layout','tracker','detail') ORDER BY j.job_no,j.id) r;

  SELECT json_build_object('n',count(*),
    'job_id',CASE WHEN count(r.job_id)=0 THEN NULL ELSE array_to_json(array_agg(r.job_id)) END,'job_id_x',array_to_json(array_agg(r.job_id_raw) FILTER (WHERE r.job_id=-1)),
    'location_id',CASE WHEN count(r.location_id)=0 THEN NULL ELSE array_to_json(array_agg(r.location_id)) END,'location_id_x',array_to_json(array_agg(r.location_id_raw) FILTER (WHERE r.location_id=-1)),
    'item_id',CASE WHEN count(r.item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.item_id)) END,'item_id_x',array_to_json(array_agg(r.item_id_raw) FILTER (WHERE r.item_id=-1)),
    'sort_order',CASE WHEN count(r.sort_order)=0 THEN NULL ELSE array_to_json(array_agg(r.sort_order)) END)
  INTO j_job_items FROM (
    SELECT CASE WHEN j.n IS NULL AND x.job_id IS NOT NULL THEN -1 ELSE j.n-1 END AS job_id,x.job_id AS job_id_raw,CASE WHEN l.n IS NULL AND x.location_id IS NOT NULL THEN -1 ELSE l.n-1 END AS location_id,x.location_id AS location_id_raw,
      CASE WHEN i.n IS NULL AND x.item_id IS NOT NULL THEN -1 ELSE i.n-1 END AS item_id,x.item_id AS item_id_raw,x.sort_order
    FROM public.annual_count_job_items x LEFT JOIN unnest(v_jobs) WITH ORDINALITY j(id,n) ON j.id=x.job_id
      LEFT JOIN unnest(v_locations) WITH ORDINALITY l(id,n) ON l.id=x.location_id LEFT JOIN unnest(v_items) WITH ORDINALITY i(id,n) ON i.id=x.item_id
    WHERE x.session_id=p_session_id AND p_tab IN ('layout','tracker','detail')
      AND (NOT delta OR x.location_id=ANY(changed_locations)) ORDER BY x.sort_order,x.id) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'status',CASE WHEN count(r.status)=0 THEN NULL ELSE array_to_json(array_agg(r.status)) END,
    'source_type',CASE WHEN count(r.source_type)=0 THEN NULL ELSE array_to_json(array_agg(r.source_type)) END,
    'location_code',CASE WHEN count(r.location_code)=0 THEN NULL ELSE array_to_json(array_agg(r.location_code)) END,
    'license_plate',CASE WHEN count(r.license_plate)=0 THEN NULL ELSE array_to_json(array_agg(r.license_plate)) END,
    'lot',CASE WHEN count(r.lot)=0 THEN NULL ELSE array_to_json(array_agg(r.lot)) END,
    'inventory_status',CASE WHEN count(r.inventory_status)=0 THEN NULL ELSE array_to_json(array_agg(r.inventory_status)) END,
    'item_code',CASE WHEN count(r.item_code)=0 THEN NULL ELSE array_to_json(array_agg(r.item_code)) END,
    'description',CASE WHEN count(r.description)=0 THEN NULL ELSE array_to_json(array_agg(r.description)) END,
    'uom',CASE WHEN count(r.uom)=0 THEN NULL ELSE array_to_json(array_agg(r.uom)) END,
    'qty',CASE WHEN count(r.qty)=0 THEN NULL ELSE array_to_json(array_agg(r.qty)) END,
    'actual_counter_name',CASE WHEN count(r.actual_counter_name)=0 THEN NULL ELSE array_to_json(array_agg(r.actual_counter_name)) END,
    'discovered_at',CASE WHEN count(r.discovered_at)=0 THEN NULL ELSE array_to_json(array_agg(r.discovered_at)) END,
    'discovered_by',CASE WHEN count(r.discovered_by)=0 THEN NULL ELSE array_to_json(array_agg(r.discovered_by)) END,
    'assignment_id',CASE WHEN count(r.assignment_id)=0 THEN NULL ELSE array_to_json(array_agg(r.assignment_id)) END,
    'location_id',CASE WHEN count(r.location_id)=0 THEN NULL ELSE array_to_json(array_agg(r.location_id)) END,
    'item_id',CASE WHEN count(r.item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.item_id)) END,
    'type_issue',CASE WHEN count(r.type_issue)=0 THEN NULL ELSE array_to_json(array_agg(r.type_issue)) END,
    'remark',CASE WHEN count(r.remark)=0 THEN NULL ELSE array_to_json(array_agg(r.remark)) END,
    'reviewed_at',CASE WHEN count(r.reviewed_at)=0 THEN NULL ELSE array_to_json(array_agg(r.reviewed_at)) END,
    'supervisor_note',CASE WHEN count(r.supervisor_note)=0 THEN NULL ELSE array_to_json(array_agg(r.supervisor_note)) END,
    'photo_url',CASE WHEN count(r.photo_url)=0 THEN NULL ELSE array_to_json(array_agg(r.photo_url)) END)
  INTO j_found FROM (
    SELECT f.id,f.status,f.source_type,f.location_code,f.license_plate,f.lot,f.inventory_status,
      f.item_code,f.description,f.uom,f.qty,f.actual_counter_name,f.discovered_at,f.discovered_by,
      f.assignment_id,f.location_id,f.item_id,f.type_issue,f.remark,f.reviewed_at,f.supervisor_note,
      CASE WHEN p_tab='executive' THEN f.photo_url END AS photo_url
    FROM public.found_items f WHERE f.session_id=p_session_id
      AND (p_tab='executive' OR (p_tab IN ('summary','variance','wms') AND f.status='pending_review')) ORDER BY f.discovered_at,f.id) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'source_type',CASE WHEN count(r.source_type)=0 THEN NULL ELSE array_to_json(array_agg(r.source_type)) END,
    'source_assignment_id',CASE WHEN count(r.source_assignment_id)=0 THEN NULL ELSE array_to_json(array_agg(r.source_assignment_id)) END,
    'source_location_id',CASE WHEN count(r.source_location_id)=0 THEN NULL ELSE array_to_json(array_agg(r.source_location_id)) END,
    'source_item_id',CASE WHEN count(r.source_item_id)=0 THEN NULL ELSE array_to_json(array_agg(r.source_item_id)) END,
    'location_code',CASE WHEN count(r.location_code)=0 THEN NULL ELSE array_to_json(array_agg(r.location_code)) END,
    'item_code',CASE WHEN count(r.item_code)=0 THEN NULL ELSE array_to_json(array_agg(r.item_code)) END,
    'count1',CASE WHEN count(r.count1)=0 THEN NULL ELSE array_to_json(array_agg(r.count1)) END,
    'count2',CASE WHEN count(r.count2)=0 THEN NULL ELSE array_to_json(array_agg(r.count2)) END,
    'count3',CASE WHEN count(r.count3)=0 THEN NULL ELSE array_to_json(array_agg(r.count3)) END,
    'physical_count',CASE WHEN count(r.physical_count)=0 THEN NULL ELSE array_to_json(array_agg(r.physical_count)) END,
    'updated_at',CASE WHEN count(r.updated_at)=0 THEN NULL ELSE array_to_json(array_agg(r.updated_at)) END,
    'created_at',CASE WHEN count(r.created_at)=0 THEN NULL ELSE array_to_json(array_agg(r.created_at)) END)
  INTO j_paper FROM (
    SELECT p.id,p.source_type,p.source_assignment_id,p.source_location_id,p.source_item_id,
      p.location_code,p.item_code,p.count1,p.count2,p.count3,p.physical_count,p.updated_at,p.created_at
    FROM public.paper_form_counts p WHERE p.session_id=p_session_id AND p_tab='executive'
      AND p.source_type='paper_form' AND actor_role='admin' ORDER BY p.id) r;

  SELECT json_build_object('n',count(*),
    'id',CASE WHEN count(r.id)=0 THEN NULL ELSE array_to_json(array_agg(r.id)) END,'id_x',array_to_json(array_agg(r.id_raw) FILTER (WHERE r.id=-1)),
    'name',CASE WHEN count(r.name)=0 THEN NULL ELSE array_to_json(array_agg(r.name)) END)
  INTO j_profiles FROM (
    SELECT k.n-1 AS id,k.id AS id_raw,p.name FROM unnest(v_people) WITH ORDINALITY k(id,n) JOIN public.profiles p ON p.id=k.id
    WHERE k.id=ANY(v_actors) ORDER BY k.n) r;

  SELECT json_build_object('n',count(*),
    'id',encode(string_agg(uuid_send(r.id),''::bytea),'base64'),
    'label',CASE WHEN count(r.label)=0 THEN NULL ELSE array_to_json(array_agg(r.label)) END)
  INTO j_remarks FROM (
    SELECT m.id,m.label FROM public.remark_options m
    WHERE p_tab='wms' AND m.context='wms' AND m.active IS TRUE ORDER BY m.label,m.id) r;

  IF p_tab='executive' THEN
    SELECT array_agg(DISTINCT x.code) INTO v_codes FROM (
      SELECT c.code FROM unnest(v_codes) c(code)
      UNION ALL SELECT f.item_code FROM public.found_items f WHERE f.session_id=p_session_id) x;
    -- This table is large and mostly about other items: go through its key, never through all of it.
    PERFORM set_config('enable_seqscan','off',true);
  END IF;
  SELECT json_build_object('n',count(*),
    'item_code',CASE WHEN count(r.item_code)=0 THEN NULL ELSE array_to_json(array_agg(r.item_code)) END,
    'attributes',CASE WHEN count(r.attributes)=0 THEN NULL ELSE array_to_json(array_agg(r.attributes)) END)
  INTO j_master FROM (
    -- The dashboard takes only the category from here, so the well-known other fields stay behind.
    SELECT m.item_code,CASE WHEN jsonb_typeof(m.attributes)='object'
      THEN m.attributes-ARRAY['Item Code','Description','UOM','Brand'] ELSE m.attributes END AS attributes
    FROM public.data_info_items m WHERE p_tab='executive' AND NULLIF(btrim(m.item_code),'') IS NOT NULL
      AND m.item_code=ANY(v_codes) ORDER BY m.item_code) r;
  PERFORM set_config('enable_seqscan','on',true);

  SELECT json_build_object('n',count(*),
    'key',CASE WHEN count(r.key)=0 THEN NULL ELSE array_to_json(array_agg(r.key)) END,
    'value',CASE WHEN count(r.value)=0 THEN NULL ELSE array_to_json(array_agg(r.value)) END)
  INTO j_settings FROM (
    SELECT s.key,s.value FROM public.app_settings s
    WHERE (p_tab='layout' AND s.key IN ('warehouse_layout_v1','plan_location_v1'))
      OR (p_tab='summary' AND s.key='plan_location_v1') ORDER BY s.key) r;

  RETURN json_build_object(
    'schema_version',1,'read_contract',contract,'actor_id',actor_id,'session_id',p_session_id,'tab',p_tab,'unchanged',false,
    'revision',clock_revision,'catalog_revision',catalog_revision,'generated_at',statement_timestamp(),
    'delta',delta,'location_ids',COALESCE(to_json(changed_locations),'[]'::json),
    'rules',(SELECT json_build_object('max_rounds',s.max_rounds,'repeat_match_action',s.repeat_match_action)
      FROM public.count_sessions s WHERE s.id=p_session_id),
    'wire_format','columns-v2','keys',json_build_object('i',key_i,'l',key_l,'u',key_u),
    'assignments',j_assignments,'snapshots',j_snapshots,'counts',j_counts,'approvals',j_approvals,'audit',j_audit,
    'details',j_details,'jobs',j_jobs,'job_items',j_job_items,'found',j_found,'paper',j_paper,'items',j_items,
    'locations',j_locations,'profiles',j_profiles,'remarks',j_remarks,'master',j_master,'settings',j_settings);
END;
$function$;
REVOKE ALL ON FUNCTION public.get_management_read_bundle_v292(uuid,text,bigint,bigint,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_management_read_bundle_v292(uuid,text,bigint,bigint,uuid) TO authenticated;
COMMENT ON FUNCTION public.get_management_read_bundle_v292(uuid,text,bigint,bigint,uuid) IS
  'V2.92 packed management read: same RLS, revisions and rows as V2.73, and as V2.75 for the WMS tab.';
