-- Agreement Date: a date filled in by hand on the Content Aging sheet (the "Logged On" column beside it is the date
-- the one-liner was logged). Nullable; nothing is back-filled.
-- Run on staging first, then production. Rollback: supabase/one-off/2026-12-07_call_reports_agreement_date_rollback.sql

ALTER TABLE public.call_reports ADD COLUMN IF NOT EXISTS agreement_date date;
