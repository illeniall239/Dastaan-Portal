-- UNDO 2026-12-16_bandhan_ep7_rev2_date_fix.sql: puts the captured value back (original_submission_date 0026-07-30).
-- Row as captured 16 Dec 2026 (read-only): id 5e887792-c007-482f-b691-6577b62a4bd5, Salman, bandhan CR-2026-3736 EP 7 Rev 2,
-- grade 7.0, needs_revision, submitted_at = created_at = 2026-12-12 07:40:43.97391+00, started_at 2026-12-12 07:40:43.323+00,
-- original_submission_date 0026-07-30. Refuses (changes nothing) unless the row is still as the fix left it.
DO $$
DECLARE v_n int;
BEGIN
  PERFORM set_config('search_path', 'public, extensions', true);
  UPDATE public.episodic_evaluations SET original_submission_date = DATE '0026-07-30'
   WHERE id = '5e887792-c007-482f-b691-6577b62a4bd5' AND evaluator_id = '9848cd7f-b70c-4eb1-8ecf-a833b86f222f'
     AND original_submission_date = DATE '2026-07-30' AND overall_assessment_score = 7.0 AND decision = 'needs_revision';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'bandhan EP 7 Rev 2: % rows matched, expected 1, nothing changed', v_n; END IF;
  RAISE NOTICE 'bandhan EP 7 Rev 2: feedback date restored to 0026-07-30';
END $$;
