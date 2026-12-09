-- Remove the five free assessment creation cap for both independent teachers
-- and institution organizations so educators can create unlimited exams/quizzes.
-- Also resets obsolete free_assessment_trials_used counters to 0 so no older
-- cached or staggered deployment can trigger a trial-limit error.
-- Safe and idempotent to run in Supabase SQL Editor.
BEGIN;

DROP TRIGGER IF EXISTS enforce_free_assessment_trial_limit_on_create ON public.teacher_quizzes;
DROP FUNCTION IF EXISTS public.enforce_free_assessment_trial_limit();

ALTER TABLE public.users
  DROP CONSTRAINT IF EXISTS users_free_assessment_trials_used_check;

ALTER TABLE public.organizations
  DROP CONSTRAINT IF EXISTS organizations_free_assessment_trials_used_check;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'free_assessment_trials_used'
  ) THEN
    UPDATE public.organizations SET free_assessment_trials_used = 0 WHERE COALESCE(free_assessment_trials_used, 0) <> 0;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'free_assessment_trials_used'
  ) THEN
    UPDATE public.users SET free_assessment_trials_used = 0 WHERE COALESCE(free_assessment_trials_used, 0) <> 0;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
