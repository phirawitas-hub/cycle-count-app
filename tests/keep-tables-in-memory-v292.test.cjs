'use strict';
// The once-a-minute job of V2.92 may look at the tables, and must not change anything but its own history.
// Runs the real migration with a small stand-in for pg_cron; no live data.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const file = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261226090000_keep_tables_in_memory_v292.sql'), 'utf8');
const NAME = 'cycle-count-keep-tables-in-memory', NIGHTLY = 'cycle-count-return-overdue-at-bangkok-midnight';
// The nine tables, with only the columns the job looks at.
const TABLES = {
  stock_snapshot: 'onhand_qty numeric', stock_snapshot_detail: 'license_plate text', locations: 'zone text', items: 'description text', audit_log: 'action text',
  count_records: 'count_qty numeric', assignments: 'status text', variance_approvals: 'resolution text', annual_count_job_items: 'job_id uuid,sort_order int',
};
const VALUE = { numeric: 'i', int: 'i', uuid: 'gen_random_uuid()', text: "nullif('t'||i,'t7')" };
const ROWS = 50;

let db;
const rows = (sql, args) => db.query(sql, args).then(r => r.rows);
const jobs = () => rows('select jobid,jobname,schedule,command from cron.job order by jobid');
const history = () => rows("select jobid,count(*)::int n,count(*) filter (where start_time<now()-interval '1 day')::int older from cron.job_run_details group by 1 order by 1");
const appRows = async () => {
  const state = {};
  for (const table of Object.keys(TABLES)) state[table] = await rows(`select ctid::text,xmin::text,xmax::text,* from ${table} order by id`);
  return JSON.stringify(state);
};

before(async () => {
  db = new PGlite();
  for (const [table, columns] of Object.entries(TABLES)) {
    await db.exec(`create table ${table}(id int primary key,${columns})`);
    const values = columns.split(',').map(column => VALUE[column.split(' ')[1]]);
    await db.exec(`insert into ${table} select i,${values.join(',')} from generate_series(1,${ROWS}) i`);
  }
  await db.exec(`create schema cron;
  create table cron.job(jobid bigserial primary key,jobname text unique,schedule text,command text);
  create table cron.job_run_details(jobid bigint,runid bigserial primary key,start_time timestamptz);
  create function cron.schedule(job_name text,schedule text,command text) returns bigint language sql as $$
    insert into cron.job(jobname,schedule,command) values($1,$2,$3) on conflict(jobname) do update set schedule=excluded.schedule,command=excluded.command returning jobid $$;
  create function cron.unschedule(job_name text) returns boolean language sql as $$ delete from cron.job where jobname=$1 returning true $$;
  insert into cron.job(jobname,schedule,command) values('${NIGHTLY}','0 17 * * *','select public.return_overdue_count_work();');
  insert into cron.job_run_details(jobid,start_time) select 1,now()-interval '1 hour'-i*interval '1 day' from generate_series(0,139) i;`);
});
after(async () => { await db?.close(); });

test('running the file adds one job, also when it is run twice, and leaves the nightly job alone', async () => {
  const [nightly] = await jobs();
  await db.exec(file); await db.exec(file);
  const after = await jobs();
  assert.equal(after.length, 2);
  assert.deepEqual(after[0], nightly);
  assert.equal(after[1].jobname, NAME); assert.equal(after[1].schedule, '* * * * *');
});

test('a run reads every row of the nine tables and changes none', async () => {
  const [, job] = await jobs();
  const before = await appRows();
  await db.exec('begin');
  await db.exec(job.command);
  const read = await rows(`select relname,seq_tup_read::int n from pg_stat_xact_user_tables where schemaname='public' and seq_tup_read>0 order by 1`);
  await db.exec('commit');
  assert.deepEqual(read, Object.keys(TABLES).sort().map(relname => ({ relname, n: ROWS })));
  assert.equal(await appRows(), before);
});

test("a run removes only this job's own history, and only after a day", async () => {
  const [nightly, job] = await jobs();
  await db.query("insert into cron.job_run_details(jobid,start_time) select $1,now()+interval '30 seconds'-i*interval '1 minute' from generate_series(1,1500) i", [job.jobid]);
  assert.deepEqual((await history()).find(row => row.jobid === job.jobid), { jobid: job.jobid, n: 1500, older: 60 });
  await db.exec(job.command);
  assert.deepEqual(await history(), [{ jobid: nightly.jobid, n: 140, older: 139 }, { jobid: job.jobid, n: 1440, older: 0 }]);
});

test('the undo line in the file removes this job and nothing else', async () => {
  const undo = file.match(/^-- Undo: (.+;)$/m)[1];
  await db.exec(undo);
  assert.deepEqual((await jobs()).map(job => job.jobname), [NIGHTLY]);
});
