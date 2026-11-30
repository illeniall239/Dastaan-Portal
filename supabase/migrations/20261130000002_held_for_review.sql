-- Evaluations held for review: shown only to the evaluation's own team (and admins) until released.
--
-- Used for the evaluations imported under Humera Safder from Content Development's feedback emails:
-- she reviews and corrects the scores first, then they are released to everyone.
--   * held_for_review on episodic_evaluations and evaluator_forms (default false: nothing changes for other rows);
--   * logged-in users (RLS) see a held row only if it is their team's, or they are admin;
--   * the two *_with_type views carry the flag and apply the same rule for logged-in users
--     (service-role reads are filtered in the app, lib/evaluations/held-for-review.ts);
--   * aggregate views and get_all_evaluator_stats leave held rows out for everyone;
--   * episode approval status ignores held rows (re-computed when the flag changes);
--   * flipping the flag alone does not stamp updated_at.
-- Run on staging first, then production. Holding/releasing rows: supabase/one-off/2026-11-30_humera_imports_hold.sql /
-- _release.sql. Rollback: supabase/one-off/2026-11-30_held_for_review_rollback.sql.

BEGIN;

ALTER TABLE public.episodic_evaluations ADD COLUMN IF NOT EXISTS held_for_review boolean NOT NULL DEFAULT false;
ALTER TABLE public.evaluator_forms      ADD COLUMN IF NOT EXISTS held_for_review boolean NOT NULL DEFAULT false;

-- Originals of everything rewritten below, for the rollback (first run only)
CREATE TABLE IF NOT EXISTS public._held_for_review_backup (name text PRIMARY KEY, kind text NOT NULL, def text NOT NULL);
ALTER TABLE public._held_for_review_backup ENABLE ROW LEVEL SECURITY;  -- no policies: not readable through the API
INSERT INTO public._held_for_review_backup (name, kind, def)
SELECT v, 'view', pg_get_viewdef(('public.' || v)::regclass)
FROM unnest(ARRAY['episodic_evaluations_with_type', 'call_report_evaluations_with_type',
                  'consolidated_cms_view', 'team_performance', 'roadmap_list_view']) v
WHERE to_regclass('public.' || v) IS NOT NULL
ON CONFLICT (name) DO NOTHING;
INSERT INTO public._held_for_review_backup (name, kind, def)
SELECT p.oid::regprocedure::text, 'function', pg_get_functiondef(p.oid)
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.proname IN ('get_all_evaluator_stats', 'refresh_episode_approval', 'update_episodic_eval_updated_at')
ON CONFLICT (name) DO NOTHING;

-- 1. Logged-in users: a held row is visible to its own team and admins only (AND-ed with the existing policies)
DROP POLICY IF EXISTS held_for_review_own_team ON public.episodic_evaluations;
CREATE POLICY held_for_review_own_team ON public.episodic_evaluations AS RESTRICTIVE FOR SELECT TO public
  USING (NOT held_for_review
         OR team_id = (SELECT u.team_id FROM public.users u WHERE u.id = auth.uid())
         OR (SELECT u.role FROM public.users u WHERE u.id = auth.uid()) = 'admin');
DROP POLICY IF EXISTS held_for_review_own_team ON public.evaluator_forms;
CREATE POLICY held_for_review_own_team ON public.evaluator_forms AS RESTRICTIVE FOR SELECT TO public
  USING (NOT held_for_review
         OR team_id = (SELECT u.team_id FROM public.users u WHERE u.id = auth.uid())
         OR (SELECT u.role FROM public.users u WHERE u.id = auth.uid()) = 'admin');

-- 2. The *_with_type views: carry the flag, and apply the same rule to logged-in users
--    (no JWT / service role: unfiltered here, the app filters those reads)
DO $$
DECLARE
  v text; a text; d text; base text;
BEGIN
  FOREACH v IN ARRAY ARRAY['episodic_evaluations_with_type', 'call_report_evaluations_with_type'] LOOP
    a := CASE v WHEN 'episodic_evaluations_with_type' THEN 'ee' ELSE 'ef' END;
    SELECT def INTO base FROM public._held_for_review_backup WHERE name = v;
    d := rtrim(rtrim(base), ';');
    IF position('END AS evaluation_type' IN d) = 0 THEN
      RAISE EXCEPTION 'view % does not end its columns with evaluation_type, nothing changed', v;
    END IF;
    d := replace(d, 'END AS evaluation_type', 'END AS evaluation_type, ' || a || '.held_for_review');
    d := d || format(
      ' WHERE (NOT %1$s.held_for_review OR coalesce(auth.role(), ''service_role'') = ''service_role'''
      ' OR %1$s.team_id = (SELECT u2.team_id FROM users u2 WHERE u2.id = auth.uid())'
      ' OR (SELECT u2.role FROM users u2 WHERE u2.id = auth.uid()) = ''admin'')', a);
    EXECUTE format('CREATE OR REPLACE VIEW public.%I AS %s', v, d);
  END LOOP;
END $$;

-- 3. Aggregates: held rows are left out for everyone
DO $$
DECLARE
  r record; d text;
BEGIN
  FOR r IN SELECT name, kind, def FROM public._held_for_review_backup
           WHERE name IN ('consolidated_cms_view', 'team_performance', 'roadmap_list_view')
              OR name LIKE 'get_all_evaluator_stats(%' LOOP
    d := regexp_replace(r.def, '(^|[\s(])(evaluator_forms|episodic_evaluations) (ef|ee)\M',
                        '\1(SELECT * FROM \2 WHERE NOT \2.held_for_review) \3', 'g');
    IF d = r.def THEN
      RAISE EXCEPTION '% has no evaluator_forms ef / episodic_evaluations ee to filter, nothing changed', r.name;
    END IF;
    IF r.kind = 'view' THEN
      EXECUTE format('CREATE OR REPLACE VIEW public.%I AS %s', r.name, rtrim(rtrim(d), ';'));
    ELSE
      EXECUTE d;
    END IF;
  END LOOP;
END $$;

-- 4. Episode approval: held rows don't vote
DO $$
DECLARE d text;
BEGIN
  SELECT def INTO d FROM public._held_for_review_backup WHERE name = 'refresh_episode_approval(uuid)';
  IF position('AND lower(u.email) = ANY (v_approvers)' IN d) = 0 THEN
    RAISE EXCEPTION 'refresh_episode_approval is not the expected version, nothing changed';
  END IF;
  EXECUTE replace(d, 'AND lower(u.email) = ANY (v_approvers)',
                     'AND lower(u.email) = ANY (v_approvers)' || E'\n      AND NOT ee.held_for_review');
END $$;
-- (trg_refresh_episode_approval already re-computes the episode on every UPDATE, so flipping the flag re-runs it)

-- 5. Flipping only the flag doesn't count as an edit
CREATE OR REPLACE FUNCTION public.update_episodic_eval_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.held_for_review IS DISTINCT FROM OLD.held_for_review THEN
    RETURN NEW;
  END IF;
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

COMMIT;
