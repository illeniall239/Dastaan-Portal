-- Salman's evaluation of bandhan (CR-2026-3736) EP 7 Rev 2 has its feedback date (original_submission_date) stored as
-- 0026-07-30, a typo entered through the form on 12 Dec 2026. Sets it to 2026-07-30 (Rev 2 was uploaded 28 Jul 2026).
-- It is the only row in the database with a year-0026 date (checked 16 Dec: evaluations, one-liners, episodes, revisions, projects).
-- Nothing else on the row changes; updated_at is stamped by its trigger. Grade, decision and episode status are untouched.
-- Run on PRODUCTION (ivrsilgscxrobuewnbnd). One transaction; refuses (nothing written) unless the row is still as captured.
-- Undo: 2026-12-16_bandhan_ep7_rev2_date_fix_undo.sql. Redo after an undo: run this file again.
DO $$
DECLARE v_n int;
BEGIN
  PERFORM set_config('search_path', 'public, extensions', true);
  UPDATE public.episodic_evaluations SET original_submission_date = DATE '2026-07-30'
   WHERE id = '5e887792-c007-482f-b691-6577b62a4bd5' AND evaluator_id = '9848cd7f-b70c-4eb1-8ecf-a833b86f222f'
     AND original_submission_date = DATE '0026-07-30' AND overall_assessment_score = 7.0 AND decision = 'needs_revision';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'bandhan EP 7 Rev 2: % rows matched, expected 1 (already fixed or changed), nothing written', v_n; END IF;
  RAISE NOTICE 'bandhan EP 7 Rev 2: feedback date 0026-07-30 -> 2026-07-30';
END $$;
