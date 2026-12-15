-- Verify 2026-12-16_bandhan_ep7_rev2_date_fix.sql (read-only). Expect: 2026-07-30, 7.0, needs_revision; and 0 rows left with year < 2000.
SELECT id, original_submission_date, overall_assessment_score, decision, updated_at
  FROM public.episodic_evaluations WHERE id = '5e887792-c007-482f-b691-6577b62a4bd5';
SELECT count(*) AS dates_before_2000 FROM public.episodic_evaluations
 WHERE original_submission_date < DATE '2000-01-01' OR submitted_at < DATE '2000-01-01';
