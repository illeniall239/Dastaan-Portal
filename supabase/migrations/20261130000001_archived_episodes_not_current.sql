-- Archived episodes are never current.
--
-- Archiving used to leave is_current = true on the archived rows, so when the episode was logged again
-- the project had two "current" EP N rows (the unique index on is_current skips archived rows). Anything
-- that resolved "the current EP N" by is_current alone could pick the archived one.
--
-- From now on the database keeps it true by itself:
--   * archiving an episode clears is_current on it (BEFORE row trigger);
--   * restoring is checked once the whole statement is done (AFTER statement trigger with transition
--     tables, so it never depends on which rows of the statement a row-level trigger can see): if the
--     episode has been logged again since it was archived, the restore is refused; otherwise the latest
--     restored version becomes current again;
--   * a CHECK constraint makes an archived current row impossible.
-- Existing archived rows are fixed below. Safe to run again.

BEGIN;

-- Earlier drafts of this migration (staging only)
DROP TRIGGER IF EXISTS episodes_restore_set_current ON public.episodes;
DROP FUNCTION IF EXISTS public.episodes_restore_set_current();

CREATE OR REPLACE FUNCTION public.episodes_archive_is_current()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- Archived and just-restored rows are not current; episodes_after_restore picks the current one.
  IF NEW.archived_at IS DISTINCT FROM OLD.archived_at THEN
    NEW.is_current := false;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.episodes_after_restore()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  g record;
  v_latest uuid;
BEGIN
  FOR g IN
    SELECT DISTINCT n.call_report_id, n.story_id, n.episode_number
    FROM new_rows n JOIN old_rows o ON o.id = n.id
    WHERE o.archived_at IS NOT NULL AND n.archived_at IS NULL
  LOOP
    -- A live row that this statement did not restore = the episode was logged again.
    IF EXISTS (
      SELECT 1 FROM public.episodes e
      WHERE e.call_report_id IS NOT DISTINCT FROM g.call_report_id
        AND e.story_id IS NOT DISTINCT FROM g.story_id
        AND e.episode_number = g.episode_number
        AND e.archived_at IS NULL
        AND e.id NOT IN (
          SELECT n.id FROM new_rows n JOIN old_rows o ON o.id = n.id
          WHERE o.archived_at IS NOT NULL AND n.archived_at IS NULL)
    ) THEN
      RAISE EXCEPTION 'Episode % has been logged again since it was archived. Archive that one first to restore this one.',
        g.episode_number
        USING ERRCODE = 'unique_violation', DETAIL = 'episodes_after_restore v3';
    END IF;

    SELECT e.id INTO v_latest
    FROM public.episodes e
    WHERE e.call_report_id IS NOT DISTINCT FROM g.call_report_id
      AND e.story_id IS NOT DISTINCT FROM g.story_id
      AND e.episode_number = g.episode_number
      AND e.archived_at IS NULL
    ORDER BY e.version DESC, e.created_at DESC
    LIMIT 1;

    UPDATE public.episodes e
    SET is_current = (e.id = v_latest)
    WHERE e.call_report_id IS NOT DISTINCT FROM g.call_report_id
      AND e.story_id IS NOT DISTINCT FROM g.story_id
      AND e.episode_number = g.episode_number
      AND e.archived_at IS NULL
      AND e.is_current IS DISTINCT FROM (e.id = v_latest);
  END LOOP;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS episodes_archive_is_current ON public.episodes;
CREATE TRIGGER episodes_archive_is_current
  BEFORE UPDATE OF archived_at ON public.episodes
  FOR EACH ROW
  EXECUTE FUNCTION public.episodes_archive_is_current();

-- Transition tables can't be combined with a column list, so this fires on every UPDATE statement on
-- episodes; it does nothing unless the statement restored a row.
DROP TRIGGER IF EXISTS episodes_after_restore ON public.episodes;
CREATE TRIGGER episodes_after_restore
  AFTER UPDATE ON public.episodes
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.episodes_after_restore();

-- Existing archived rows: no longer current. (The episodes_updated_at trigger stamps updated_at on them.)
UPDATE public.episodes SET is_current = false WHERE archived_at IS NOT NULL AND is_current;

ALTER TABLE public.episodes DROP CONSTRAINT IF EXISTS archived_episode_not_current;
ALTER TABLE public.episodes
  ADD CONSTRAINT archived_episode_not_current CHECK (archived_at IS NULL OR NOT is_current);

COMMENT ON COLUMN public.episodes.is_current IS
  'Whether this is the active/latest version. Only one per (source, episode_number) can be current; archived episodes are never current (constraint archived_episode_not_current).';

COMMIT;
