-- V2.92: keeps the tables behind the large menus in the server's memory.
-- The database server has about 0.4 GB of memory for every program on it. After a minute or two without
-- use the tables are moved out to disk, and the first large menu opened afterwards waits for them
-- (5.4 to 7.1 seconds for "งานตรวจนับทั้งหมด"). This job looks at the nine tables once a minute.
-- It only counts rows: it returns nothing to anyone and changes no app data. pg_cron writes one history
-- line for every run; the second statement removes this job's own lines after a day, and no others.
-- Needs the pg_cron extension, which the project already has. Running this file again keeps one job.
-- Undo: SELECT cron.unschedule('cycle-count-keep-tables-in-memory');
SELECT cron.schedule('cycle-count-keep-tables-in-memory', '* * * * *', $job$
  select (select count(*) from public.stock_snapshot where onhand_qty <> -1)
       + (select count(*) from public.stock_snapshot_detail where coalesce(license_plate, '') <> '~')
       + (select count(*) from public.locations where coalesce(zone, '') <> '~')
       + (select count(*) from public.items where coalesce(description, '') <> '~')
       + (select count(*) from public.audit_log where action <> '~')
       + (select count(*) from public.count_records where count_qty <> -1)
       + (select count(*) from public.assignments where status <> '~')
       + (select count(*) from public.variance_approvals where coalesce(resolution, '') <> '~')
       + (select count(*) from public.annual_count_job_items where job_id is not null and sort_order <> -1);
  delete from cron.job_run_details d using cron.job j
   where j.jobname = 'cycle-count-keep-tables-in-memory' and d.jobid = j.jobid and d.start_time < now() - interval '1 day';
$job$);
