-- The Overall Grade is ALWAYS the score of an evaluation made under the Overall Grade rule (created on/after
-- overall_grade_rule_since(), 26 Nov 2026), even when every criterion is also filled in.
--
-- Until now a new evaluation with all criteria filled was still scored as the criteria average, so placeholder criteria
-- (e.g. every box 5) pulled the score far from the evaluator's own grade (Waris EP 1-5: grade 8.5, counted 5.5).
-- Criteria stay on the form as detail; they no longer change the score.
-- Older evaluations (before the rule) keep their criteria average, unchanged (user decision 3 Dec 2026).
-- Episodes: overall_average := overall_assessment_score. One-liners: average_score := overall_oneliner_grade_score.
-- No existing row changes: no new evaluation currently has a gap (checked 3 Dec: 0 of 1,298 episode / 66 one-liner).
-- Run on staging first, then production. Rollback: supabase/one-off/2026-12-03_overall_grade_always_the_score_rollback.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.auto_calculate_episodic_scores()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_new boolean := COALESCE(NEW.created_at, now()) >= overall_grade_rule_since();
BEGIN
  IF v_new THEN
    NEW.is_feedback_only := false;  -- no feedback-only evaluations any more
    IF NEW.submitted_at IS NOT NULL AND NEW.overall_assessment_score IS NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P0001',
        MESSAGE = 'OVERALL_GRADE_REQUIRED: Give the episode an Overall Assessment (1-10).',
        HINT = 'overall_grade_required';
    END IF;
  END IF;

  -- Older feedback-only evaluations carry no scores
  IF NEW.is_feedback_only THEN
    NEW.overall_average := NULL;
    NEW.overall_grade := NULL;
    NEW.pages_score := NULL;
    NEW.scenes_score := NULL;
    RETURN NEW;
  END IF;

  NEW.pages_score := calculate_pages_score(NEW.no_of_pages);
  NEW.scenes_score := calculate_scenes_score(NEW.no_of_scenes);

  IF v_new THEN
    -- The Overall Grade is the score; the criteria are detail only
    NEW.overall_average := NEW.overall_assessment_score;
  ELSE
    -- Older evaluations: the average of the 9 criteria, as before. Dragness is reversed.
    NEW.overall_average := (
      COALESCE(NEW.conflict_of_content_score, 0) +
      COALESCE(NEW.characterization_score, 0) +
      COALESCE(NEW.story_progression_score, 0) +
      COALESCE(NEW.main_event_score, 0) +
      COALESCE(NEW.small_event_score, 0) +
      (11 - COALESCE(NEW.dragness_score, 6)) +
      COALESCE(NEW.freezes_score, 0) +
      COALESCE(NEW.whats_next_element_score, 0) +
      COALESCE(NEW.overall_assessment_score, 0)
    )::DECIMAL / 9.0;
  END IF;

  NEW.overall_grade := calculate_grade(NEW.overall_average);
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_evaluation_average()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_new boolean := COALESCE(NEW.created_at, now()) >= overall_grade_rule_since();
BEGIN
  IF v_new AND NEW.submitted_at IS NOT NULL AND NEW.overall_oneliner_grade_score IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'OVERALL_GRADE_REQUIRED: Give the one-liner an Overall One-liner Grade (1-10).',
      HINT = 'overall_grade_required';
  END IF;

  IF v_new AND NEW.overall_oneliner_grade_score IS NOT NULL THEN
    -- The Overall One-liner Grade is the score; the criteria are detail only
    NEW.average_score := NEW.overall_oneliner_grade_score;
  ELSIF NEW.conflict_of_content_score IS NOT NULL
     AND NEW.characterization_score IS NOT NULL
     AND NEW.story_progression_score IS NOT NULL
     AND NEW.whats_next_element_score IS NOT NULL
     AND NEW.overall_oneliner_grade_score IS NOT NULL THEN
    -- Older evaluations: all 5 criteria
    NEW.average_score := ROUND(
      (NEW.conflict_of_content_score +
       NEW.characterization_score +
       NEW.story_progression_score +
       NEW.whats_next_element_score +
       NEW.overall_oneliner_grade_score)::NUMERIC / 5, 2
    );
  ELSIF NEW.premise_conflict_score IS NOT NULL
        AND NEW.storyline_plot_score IS NOT NULL
        AND NEW.episodic_progression_score IS NOT NULL
        AND NEW.characters_score IS NOT NULL
        AND NEW.overall_assessment_score IS NOT NULL THEN
    -- Old criteria (backward compat)
    NEW.average_score := ROUND(
      (NEW.premise_conflict_score +
       NEW.storyline_plot_score +
       NEW.episodic_progression_score +
       NEW.characters_score +
       NEW.overall_assessment_score)::NUMERIC / 5, 2
    );
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;
