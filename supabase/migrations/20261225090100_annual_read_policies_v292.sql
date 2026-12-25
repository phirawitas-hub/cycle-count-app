-- V2.92: the two Annual JOB read rules ask for the caller's role once per query
-- instead of once per row (about 10,000 lookups for a full warehouse).
-- Who may read what is unchanged: admin and supervisor read every row, anyone else
-- reads only the JOBs assigned to them. Insert, update and delete rules are not touched.
-- Rollback: the same two statements with private.my_role() in place of (SELECT private.my_role()).
-- Changing a rule needs the table for a moment; give up after 3 seconds rather than
-- keep counting waiting behind a long read. Nothing has changed then: run it again.
SET LOCAL lock_timeout = '3s';
ALTER POLICY annual_jobs_select ON public.annual_count_jobs
  USING (((SELECT private.my_role()) = ANY (ARRAY['admin'::text,'supervisor'::text]))
    OR (assigned_to = (SELECT auth.uid())));
ALTER POLICY annual_job_items_select ON public.annual_count_job_items
  USING (((SELECT private.my_role()) = ANY (ARRAY['admin'::text,'supervisor'::text]))
    OR (EXISTS (SELECT 1 FROM public.annual_count_jobs job
      WHERE job.id = annual_count_job_items.job_id AND job.assigned_to = (SELECT auth.uid()))));
