'use strict';
// The packed V2.92 read must give the page exactly the rows V2.73 / V2.75 give it.
// Runs the real migrations and the real page functions on generated data; no live data.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');
const { productionContext } = require('./production-harness.cjs');

const root = path.join(__dirname, '..');
const sql = name => fs.readFileSync(path.join(root, name), 'utf8');
const uuid = (kind, n) => `${kind.toString(16).padStart(8, '0')}-7a1b-4c2d-8e3f-${(n * 7919 % 9973).toString(16).padStart(4, '0')}${n.toString(16).padStart(8, '0')}`;
const SID = uuid(1, 1), OTHER_SID = uuid(1, 2), EMPTY_SID = uuid(1, 3);
const ADMIN = uuid(2, 1), SUPERVISOR = uuid(2, 2), COUNTER = uuid(2, 3), COUNTER_B = uuid(2, 4), STRANGER = uuid(2, 99);
const TABS = ['summary', 'executive', 'wms', 'variance', 'layout', 'tracker', 'log', 'team', 'detail'];
const plain = value => JSON.parse(JSON.stringify(value));

const page = productionContext(
  ['normalizeImportHeader', 'dataInfoAttributesObject', 'dataInfoCategory', 'managementErrorV263', 'decodeManagementWireV273', 'unpackUuidsV292', 'unpackTimesV292', 'decodeManagementWireV292',
    'validateDashboardRulesV252', 'dashboardReadErrorV252', 'validateManagementBundleV263', 'mergeManagementBundleV263'],
  { atob, TextDecoder },
  ['MANAGEMENT_ARRAYS_V263', 'MANAGEMENT_COLUMNS_V273', 'MANAGEMENT_PACKED_COLUMNS_V292', 'MANAGEMENT_PACKED_ROWS_V292'],
);
const ARRAYS = plain(vm.runInContext('MANAGEMENT_ARRAYS_V263', page));

let db;
const as = async (userId, work, role = 'authenticated') => {
  await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify(userId ? { sub: userId } : {})]);
  await db.exec(`set role ${role}`);
  try { return await work(); } finally { await db.exec('reset role'); }
};
const read = (name, args) => db.query(`select public.${name}($1,$2,$3,$4,$5)::text t`, args).then(r => JSON.parse(r.rows[0].t));
const oldRead = (tab, sid = SID, rev = null, cat = null, loc = null) =>
  read(tab === 'wms' ? 'get_wms_read_bundle_v275' : 'get_management_read_bundle_v273', [sid, tab, rev, cat, loc]).then(page.decodeManagementWireV273);
const newRead = (tab, sid = SID, rev = null, cat = null, loc = null) =>
  read('get_management_read_bundle_v292', [sid, tab, rev, cat, loc]).then(page.decodeManagementWireV292);

// IDs that no screen uses are not downloaded; the page numbers those rows itself.
const ownIds = (name, tab) => name === 'details' || name === 'job_items' || (name === 'audit' && tab !== 'wms');
// Dashboard V.2 takes only the category from an item's attributes; these four fields are not downloaded.
const KNOWN_FIELDS = ['Item Code', 'Description', 'UOM', 'Brand'];
const withoutKnownFields = row => { if (row.attributes && !Array.isArray(row.attributes) && typeof row.attributes === 'object') KNOWN_FIELDS.forEach(key => delete row.attributes[key]); };
function sameRows(oldPacket, newPacket, tab, message) {
  const a = plain(oldPacket), b = plain(newPacket);
  delete a.generated_at; delete b.generated_at;
  a.master?.forEach(withoutKnownFields);
  for (const name of ARRAYS) {
    if (!a[name] || !ownIds(name, tab)) continue;
    assert.equal(new Set(b[name].map(r => r.id)).size, b[name].length, `${message}: unique ${name}`);
    a[name].forEach(r => delete r.id); b[name].forEach(r => delete r.id);
  }
  assert.deepEqual(b, a, message);
}

function generated() {
  let seed = 292;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = list => list[Math.floor(random() * list.length)];
  const some = (chance, value) => random() < chance ? value() : null;
  const time = () => {
    const micro = pick([0, 0, 120000, 5, 999999, 123456, 100]);
    const at = new Date(Date.UTC(2026, 7, 1 + Math.floor(random() * 90), Math.floor(random() * 24), Math.floor(random() * 60), Math.floor(random() * 60)));
    return at.toISOString().slice(0, 19) + '.' + String(micro).padStart(6, '0') + '+00';
  };
  const text = () => pick(['ปกติ', "it's", 'a "quoted" \\ value', 'บรรทัด\nใหม่', '😀 ok', '0', ' ', 'null']);
  const rows = { locations: [], items: [], assignments: [], stock_snapshot: [], count_records: [], variance_approvals: [], audit_log: [],
    stock_snapshot_detail: [], annual_count_jobs: [], annual_count_job_items: [], found_items: [], paper_form_counts: [] };
  const people = [ADMIN, SUPERVISOR, COUNTER, COUNTER_B, STRANGER];
  for (let i = 0; i < 60; i++) rows.locations.push({ id: uuid(3, i), code: `B-${i % 7}-${i}-A`, zone: some(.9, () => 'B'), area: some(.2, text), row_no: some(.8, () => String(i % 7)), level: some(.8, () => 'A') });
  for (let i = 0; i < 30; i++) rows.items.push({ id: uuid(4, i), code: i === 0 ? '-' : `ITEM-${i}`, description: some(.8, text), inventory_type: 'Good', category: some(.3, text), uom: some(.8, () => 'EA') });
  let n = 0;
  for (const sid of [SID, OTHER_SID]) {
    for (let l = 0; l < (sid === SID ? 56 : 9); l++) {
      const location_id = uuid(3, l), assignment_id = uuid(5, ++n);
      const assigned = l % 11 !== 5;
      if (assigned) rows.assignments.push({ id: assignment_id, session_id: sid, location_id, assigned_to: some(.8, () => pick(people)),
        status: pick(['pending', 'in_progress', 'completed', 'completed', 'completed', 'variance', 'approved']), created_at: time(), assigned_at: some(.7, time),
        counter_r2_id: some(.2, () => pick(people)), counter_r3_id: some(.1, () => pick(people)), wms_closed_at: some(.2, time), wms_closed_by: some(.2, () => pick(people)) });
      for (let i = 0; i < 1 + (l % 3); i++) {
        const item_id = uuid(4, (l * 5 + i * 11) % 30), tag = ++n;
        rows.stock_snapshot.push({ id: uuid(6, tag), session_id: sid, location_id, item_id, onhand_qty: pick([0, 0, 5, 12.5, 100, '0.000001', -3]), created_at: some(.95, time), al_qty: some(.5, () => pick([0, 1.25])) });
        for (let d = 0; d < l % 4; d++) rows.stock_snapshot_detail.push({ id: uuid(7, ++n), session_id: sid, location_id, item_id, license_plate: some(.8, () => 'LP' + n), lot: some(.5, text), inventory_status: some(.7, () => 'Good'), qty: pick([1, 2.5, 0]), uom: some(.8, () => 'EA'), created_at: time() });
        if (!assigned) continue;
        const rounds = pick([0, 1, 1, 2, 3]);
        for (let r = 1; r <= rounds; r++) rows.count_records.push({ id: uuid(8, ++n), assignment_id, item_id, round: r, count_qty: pick([0, 5, 12.5, 99]), counted_by: some(.9, () => pick(people)), counted_at: some(.97, time), actual_counter_name: some(.9, () => pick(['สมชาย', 'A, B'])), remark: some(.3, text), type_issue: some(.3, text), photo_url: some(.2, () => 'https://example.test/' + n) });
        if (random() < .35) rows.variance_approvals.push({ id: uuid(9, ++n), assignment_id, item_id, final_qty: some(.9, () => pick([0, 5, 7.5])), variance: some(.8, () => pick([-5, 0, 2.5])), resolution: some(.7, text), supervisor_note: some(.5, text), approved_by: some(.9, () => pick(people)), approved_at: some(.9, time), wms_fixed: random() < .5, wms_fixed_at: some(.4, time), wms_fixed_by: some(.4, () => pick(people)), review_status: pick(['draft', 'confirmed']), released_to_wms: random() < .5, draft_saved_by: some(.3, () => pick(people)), draft_saved_at: some(.3, time), updated_at: time() });
        const actions = ['wms_import_count_baseline', 'wms_import_count_baseline', 'wms_status_change', 'wms_note', 'wms_note_removed', 'oh_edit', 'count_round_submit'];
        for (let a = 0; a < 4; a++) rows.audit_log.push({ id: uuid(10, ++n), created_at: time(), session_id: pick([sid, sid, sid, null, OTHER_SID]), location_id: some(.85, () => pick([location_id, uuid(3, 59), uuid(3, 777)])), assignment_id: some(.95, () => assignment_id), item_id: some(.9, () => pick([item_id, uuid(4, 888)])), action: pick(actions), old_value: pick([null, '', '0', '0.0', ' 0e5 ', '5', '1.5', 'ยังไม่ได้ตรวจสอบ']), new_value: some(.8, text), performed_by: ADMIN });
      }
    }
  }
  for (let j = 0; j < 5; j++) rows.annual_count_jobs.push({ id: uuid(11, j), session_id: SID, job_no: 5 - j, job_code: `JOB-${j}`, assigned_to: [COUNTER, COUNTER_B, null, STRANGER, COUNTER][j], status: 'pending', created_at: time() });
  rows.stock_snapshot.filter(s => s.session_id === SID).slice(0, 40).forEach((s, i) => rows.annual_count_job_items.push({ id: uuid(12, i), job_id: uuid(11, i % 5), session_id: SID, stock_snapshot_id: s.id, location_id: s.location_id, item_id: s.item_id, sort_order: i % 6, created_at: time() }));
  for (let f = 0; f < 9; f++) rows.found_items.push({ id: uuid(13, f), session_id: SID, assignment_id: some(.5, () => rows.assignments[f].id), location_id: some(.5, () => uuid(3, f)), location_code: `B-X-${f}`, license_plate: 'LPF' + f, item_id: some(.5, () => uuid(4, f)), item_code: pick(['ITEM-1', 'ITEM-29', 'NEW']), description: text(), uom: 'EA', qty: pick([1, 0.5]), remark: some(.5, text), photo_url: some(.5, () => 'x'), actual_counter_name: 'สมชาย', source_type: 'counter', status: pick(['pending_review', 'approved', 'rejected']), discovered_by: pick(people), discovered_at: time(), reviewed_at: some(.5, time), supervisor_note: some(.5, text), lot: some(.5, text), inventory_status: 'Good', type_issue: some(.5, text) });
  for (let p = 0; p < 6; p++) rows.paper_form_counts.push({ id: uuid(14, p), session_id: SID, source_type: p < 4 ? 'paper_form' : 'paper_found', row_key: 'k' + p, source_assignment_id: rows.assignments[p].id, source_location_id: uuid(3, p), source_item_id: uuid(4, p), location_code: 'B', item_code: 'ITEM-1', count1: some(.7, () => 4.5), count2: null, count3: null, physical_count: some(.5, () => 4), created_at: time(), updated_at: time() });
  return rows;
}

before(async () => {
  db = new PGlite();
  await db.exec(`set timezone='UTC';
  create role anon; create role authenticated; create schema auth; create schema private;
  create function auth.uid() returns uuid language sql stable as $$ select (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid $$;
  create table profiles(id uuid primary key,name text not null,role text not null);
  create function private.my_role() returns text language sql stable security definer set search_path to '' as $$ select p.role from public.profiles p where p.id=(select auth.uid()) $$;
  create table count_sessions(id uuid primary key,name text,status text,max_rounds int not null,repeat_match_action text not null);
  create table locations(id uuid primary key,code text not null unique,zone text,area text,row_no text,level text);
  create table items(id uuid primary key,code text not null unique,description text,inventory_type text,category text,uom text);
  create table assignments(id uuid primary key,session_id uuid not null,location_id uuid not null,assigned_to uuid,status text,created_at timestamptz,counter_r2_id uuid,counter_r3_id uuid,assigned_at timestamptz,wms_closed_at timestamptz,wms_closed_by uuid,unique(session_id,location_id));
  create table stock_snapshot(id uuid primary key,session_id uuid not null,location_id uuid not null,item_id uuid not null,onhand_qty numeric not null,created_at timestamptz,al_qty numeric,unique(session_id,location_id,item_id));
  create table count_records(id uuid primary key,assignment_id uuid not null,item_id uuid not null,round smallint not null,count_qty numeric not null,counted_by uuid,counted_at timestamptz,remark text,photo_url text,actual_counter_name text,type_issue text,unique(assignment_id,item_id,round));
  create table variance_approvals(id uuid primary key,assignment_id uuid not null,item_id uuid not null,final_qty numeric,variance numeric,resolution text,supervisor_note text,approved_by uuid,approved_at timestamptz,wms_fixed boolean not null,wms_fixed_at timestamptz,wms_fixed_by uuid,review_status text not null,released_to_wms boolean not null,draft_saved_by uuid,draft_saved_at timestamptz,updated_at timestamptz not null,unique(assignment_id,item_id));
  create table audit_log(id uuid primary key,created_at timestamptz not null,session_id uuid,location_id uuid,assignment_id uuid,item_id uuid,action text not null,old_value text,new_value text,performed_by uuid);
  create table stock_snapshot_detail(id uuid primary key,session_id uuid not null,location_id uuid not null,item_id uuid not null,license_plate text,lot text,inventory_status text,qty numeric not null,created_at timestamptz,uom text);
  create table annual_count_jobs(id uuid primary key,session_id uuid not null,job_no int not null,job_code text not null,assigned_to uuid,status text not null,created_at timestamptz not null);
  create table annual_count_job_items(id uuid primary key,job_id uuid not null,session_id uuid not null,stock_snapshot_id uuid not null,location_id uuid not null,item_id uuid not null,sort_order int not null,created_at timestamptz not null);
  create table found_items(id uuid primary key,session_id uuid not null,assignment_id uuid,location_id uuid,location_code text not null,license_plate text not null,item_id uuid,item_code text not null,description text,uom text,qty numeric not null,remark text,photo_url text,actual_counter_name text,source_type text not null,status text not null,discovered_by uuid not null,discovered_at timestamptz not null,reviewed_at timestamptz,supervisor_note text,lot text,inventory_status text,type_issue text);
  create table paper_form_counts(id uuid primary key,session_id uuid not null,source_type text not null,row_key text not null,source_assignment_id uuid,source_location_id uuid,source_item_id uuid,location_code text not null,item_code text not null,count1 numeric,count2 numeric,count3 numeric,physical_count numeric,created_at timestamptz not null,updated_at timestamptz not null);
  create table data_info_items(item_code text primary key,attributes jsonb not null);
  create table app_settings(key text primary key,value jsonb not null);
  create table remark_options(id uuid primary key,context text not null,label text not null,active boolean not null);
  create table cycle_count_read_versions(scope_key text primary key,revision bigint not null,full_revision bigint not null);
  create table cycle_count_location_versions(session_id uuid not null,location_id uuid not null,revision bigint not null,primary key(session_id,location_id));
  insert into profiles values('${ADMIN}','Admin','admin'),('${SUPERVISOR}','หัวหน้า','supervisor'),('${COUNTER}','Counter','counter'),('${COUNTER_B}','Counter B','counter');
  insert into count_sessions values('${SID}','รอบ 1','active',3,'auto_pass'),('${OTHER_SID}','รอบ 2','closed',2,'recount'),('${EMPTY_SID}','ว่าง','active',3,'auto_pass');
  insert into cycle_count_read_versions values('session:${SID}',50,10),('session:${OTHER_SID}',9,9),('session:${EMPTY_SID}',0,0),('catalog',7,7);
  insert into data_info_items values('ITEM-1','{"Category":"ก","nested":{"a":[1,null,"x"]}}'),('ITEM-29','{}'),('NEW','{"n":1.50}'),('ITEM-2','{"Item Code":"ITEM-2","Description":"d","UOM":"EA","Brand":"b","CATEGORY":"ข","brand":"kept"}'),('ITEM-10','["Brand","CATEGORY"]'),('ITEM-15','null'),('ITEM-5','"Brand"'),('  ','{}'),('UNUSED','{}');
  insert into app_settings values('plan_location_v1','{"zones":[{"id":"B","plan":60}]}'),('warehouse_layout_v1','{"version":1}'),('other','1');
  insert into remark_options values('${uuid(15, 1)}','wms','ข','t'),('${uuid(15, 2)}','wms','ก','t'),('${uuid(15, 3)}','wms','เก่า','f'),('${uuid(15, 4)}','count','ค','t');`);
  for (const [table, rows] of Object.entries(generated())) {
    const columns = Object.keys(rows[0]).join(',');
    await db.query(`insert into ${table}(${columns}) select ${columns} from json_populate_recordset(null::${table},$1::json)`, [JSON.stringify(rows)]);
  }
  await db.exec(`insert into cycle_count_location_versions select session_id,location_id,20 from assignments;
  grant usage on schema auth,private,public to authenticated,anon; grant execute on all functions in schema auth,private to authenticated;
  grant select on all tables in schema public to authenticated;`);
  // The read rules in force on the live project before V2.92.
  const staff = "(select private.my_role()) = any(array['admin','supervisor'])", self = '(select auth.uid())';
  const rules = { assignments: `assigned_to=${self} or ${staff}`, count_records: `counted_by=${self} or ${staff}`, audit_log: staff, variance_approvals: staff,
    found_items: `discovered_by=${self} or ${staff}`, cycle_count_read_versions: staff, cycle_count_location_versions: staff,
    paper_form_counts: `exists(select 1 from profiles p where p.id=${self} and p.role='admin')`, profiles: `id=${self} or ${staff}` };
  for (const [table, rule] of Object.entries(rules)) await db.exec(`alter table ${table} enable row level security; create policy ${table}_read on ${table} for select to authenticated using (${rule})`);
  await db.exec(`alter table annual_count_jobs enable row level security; alter table annual_count_job_items enable row level security;
  create policy annual_jobs_select on annual_count_jobs for select to authenticated using ((private.my_role() = any (array['admin','supervisor'])) or (assigned_to = (select auth.uid())));
  create policy annual_job_items_select on annual_count_job_items for select to authenticated using ((private.my_role() = any (array['admin','supervisor'])) or (exists (select 1 from annual_count_jobs job where job.id = annual_count_job_items.job_id and job.assigned_to = (select auth.uid()))));`);
  for (const file of ['20260921014205_management_compact_read_v273', '20260922010001_wms_scoped_read_v275', '20261225090000_management_packed_read_v292']) {
    await db.exec(`begin;${sql(`supabase/migrations/${file}.sql`)};commit;`);
  }
});
after(async () => { await db?.close(); });

test('every menu gets the same rows, in the same order, as the V2.73 and V2.75 reads', async () => {
  for (const user of [ADMIN, SUPERVISOR]) {
    for (const sid of [SID, OTHER_SID, EMPTY_SID]) {
      for (const tab of TABS) {
        const [a, b] = await as(user, async () => [await oldRead(tab, sid), await newRead(tab, sid)]);
        sameRows(a, b, tab, `${tab} ${sid === SID ? 'full' : sid === OTHER_SID ? 'other' : 'empty'} ${user === ADMIN ? 'admin' : 'supervisor'}`);
        page.validateManagementBundleV263(b, sid, tab, user);
        if (sid === SID) assert.ok(b.assignments.length > 20 && b.audit.length > 20, `${tab} has data to compare`);
      }
    }
  }
});

test('Dashboard V.2 finds the same category for every item although less is downloaded', async () => {
  const [a, b] = await as(ADMIN, async () => [await oldRead('executive'), await newRead('executive')]);
  const categories = packet => plain(packet.master).map(row => [row.item_code, page.dataInfoCategory(row)]);
  assert.deepEqual(categories(b), categories(a));
  assert.deepEqual(Object.fromEntries(categories(b)), { 'ITEM-1': 'ก', 'ITEM-2': 'ข', 'ITEM-10': '', 'ITEM-15': '', 'ITEM-29': '', 'ITEM-5': '', NEW: '' });
  assert.deepEqual(plain(b.master.find(row => row.item_code === 'ITEM-2').attributes), { CATEGORY: 'ข', brand: 'kept' });
});

test('the read never holds the whole answer of several parts in memory at once', async () => {
  const body = (await db.query("select prosrc from pg_proc where proname='get_management_read_bundle_v292'")).rows[0].prosrc;
  const statements = body.split(/;\s*\n/).filter(part => /json_build_object\('n',count\(\*\)/.test(part));
  assert.equal(statements.length, 16, 'one statement for each part of the answer');
  for (const statement of statements) assert.equal(statement.match(/json_build_object\('n',count\(\*\)/g).length, 1);
});

test('one Location and unchanged answers match the older reads', async () => {
  await as(ADMIN, async () => {
    for (const tab of ['detail', 'tracker', 'wms', 'variance']) {
      for (const n of [0, 5, 12, 33, 59]) {
        sameRows(await oldRead(tab, SID, null, null, uuid(3, n)), await newRead(tab, SID, null, null, uuid(3, n)), tab, `${tab} location ${n}`);
      }
      const a = plain(await oldRead(tab, SID, 50, 7)), b = plain(await newRead(tab, SID, 50, 7));
      assert.equal(b.unchanged, true);
      delete a.generated_at; delete b.generated_at; if (tab !== 'wms') delete b.read_contract;
      assert.deepEqual(b, a);
    }
  });
});

test('changed Locations merge into exactly what a new full read returns', async () => {
  const start = {};
  await as(ADMIN, async () => { for (const tab of TABS) start[tab] = await newRead(tab); });
  await db.exec(`begin;
    update count_records set count_qty=count_qty+1,remark='แก้แล้ว' where assignment_id in (select id from assignments where session_id='${SID}' and location_id='${uuid(3, 1)}');
    delete from count_records where assignment_id in (select id from assignments where session_id='${SID}' and location_id='${uuid(3, 2)}');
    update assignments set status='completed',assigned_at='2026-12-25 01:02:03.000004+00' where session_id='${SID}' and location_id='${uuid(3, 3)}';
    delete from stock_snapshot where session_id='${SID}' and location_id='${uuid(3, 4)}';
    update cycle_count_read_versions set revision=51 where scope_key='session:${SID}';
    update cycle_count_location_versions set revision=51 where session_id='${SID}' and location_id in ('${uuid(3, 1)}','${uuid(3, 2)}','${uuid(3, 3)}','${uuid(3, 4)}'); commit;`);
  await as(ADMIN, async () => {
    for (const tab of TABS) {
      const change = await newRead(tab, SID, 50, 7);
      assert.equal(change.delta, true, tab);
      sameRows(await oldRead(tab, SID, 50, 7), change, tab, `${tab} change`);
      page.validateManagementBundleV263(change, SID, tab, ADMIN, start[tab]);
      const merged = plain(page.mergeManagementBundleV263(start[tab], change)), full = plain(await newRead(tab));
      for (const name of ARRAYS) {
        const rows = packet => packet[name].map(({ id, ...row }) => JSON.stringify(ownIds(name, tab) ? row : { id, ...row })).sort();
        if (['items', 'locations', 'profiles'].includes(name)) { // a merge may keep a dictionary row that is no longer used
          const kept = new Set(rows(merged)); rows(full).forEach(row => assert.ok(kept.has(row), `${tab} ${name}`));
        } else assert.deepEqual(rows(merged), rows(full), `${tab} ${name}`);
      }
      page.validateManagementBundleV263({ ...page.mergeManagementBundleV263(start[tab], change), delta: false }, SID, tab, ADMIN);
      assert.equal((await newRead(tab, SID, 9, 7)).delta, false, 'older than the last full change');
      assert.equal((await newRead(tab, SID, 50, 6)).delta, false, 'dictionary changed');
    }
  });
});

test('the same callers are refused with the same codes, and anonymous cannot call it', async () => {
  const code = async work => { try { await work(); return 'allowed'; } catch (error) { return error.code; } };
  for (const [user, sid, tab] of [[COUNTER, SID, 'summary'], [STRANGER, SID, 'summary'], [null, SID, 'summary'], [ADMIN, uuid(1, 9), 'summary'], [ADMIN, SID, 'nope'], [ADMIN, null, 'summary']]) {
    const a = await as(user, () => code(() => oldRead(tab, sid))), b = await as(user, () => code(() => newRead(tab, sid)));
    assert.equal(b, a); assert.match(b, /^(42501|22023)$/);
  }
  assert.equal(await as(ADMIN, () => code(() => newRead(null))), '22023');
  assert.equal(await as(ADMIN, () => code(() => newRead('summary')), 'anon'), '42501');
  const grants = (await db.query("select grantee from information_schema.routine_privileges where routine_name='get_management_read_bundle_v292' order by 1")).rows.map(r => r.grantee);
  assert.deepEqual(grants, ['authenticated', 'postgres']);
  const info = (await db.query("select prosecdef,provolatile,proconfig from pg_proc where proname='get_management_read_bundle_v292'")).rows[0];
  assert.equal(info.prosecdef, false); assert.equal(info.provolatile, 's'); assert.ok(info.proconfig.includes('search_path=""'));
});

test('the Annual JOB read rules show every person the same rows as before', async () => {
  const visible = async () => {
    const result = {};
    for (const user of [ADMIN, SUPERVISOR, COUNTER, COUNTER_B, STRANGER, null]) {
      result[user] = await as(user, async () => [(await db.query('select id from annual_count_jobs order by id')).rows, (await db.query('select id from annual_count_job_items order by id')).rows]);
    }
    return result;
  };
  const rules = () => db.query("select tablename,policyname,cmd,permissive,roles::text,with_check from pg_policies where tablename like 'annual%' order by 1,2").then(r => r.rows);
  const before = await visible(), rulesBefore = await rules();
  await db.exec(`begin;${sql('supabase/migrations/20261225090100_annual_read_policies_v292.sql')};commit;`);
  assert.deepEqual(await visible(), before);
  assert.deepEqual(await rules(), rulesBefore);
  assert.equal(before[ADMIN][0].length, 5); assert.equal(before[COUNTER][0].length, 2); assert.equal(before[COUNTER][1].length, 16); assert.equal(before[null][0].length, 0);
  const plan = JSON.stringify((await as(ADMIN, () => db.query('explain select * from annual_count_job_items'))).rows);
  assert.match(plan, /InitPlan/);
});
