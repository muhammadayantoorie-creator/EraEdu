-- Whole-exam timing option for teacher exams.
--
-- timing_mode = 'per_question' (default, existing behaviour): each question has
-- its own countdown starting when the student opens it.
-- timing_mode = 'overall': one countdown of time_limit minutes for the whole
-- exam. Every question's deadline is the exam deadline, so students can move
-- between questions and change answers until time runs out.
--
-- Attempts snapshot the quiz row (to_jsonb) at start, so the mode is frozen
-- per attempt; attempts started before this migration stay per-question.
-- Safe and idempotent to run in Supabase SQL Editor.
BEGIN;

ALTER TABLE public.teacher_quizzes
  ADD COLUMN IF NOT EXISTS timing_mode text NOT NULL DEFAULT 'per_question';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'teacher_quizzes_timing_mode_check'
      AND conrelid = 'public.teacher_quizzes'::regclass
  ) THEN
    ALTER TABLE public.teacher_quizzes
      ADD CONSTRAINT teacher_quizzes_timing_mode_check
      CHECK (timing_mode IN ('per_question', 'overall'));
  END IF;
END $$;

-- Patch the live teacher_attempt_action in place (one expression) instead of
-- restating the whole function, so no other drift in the deployed definition
-- is overwritten. Fails loudly if the expected expression is not found once.
DO $migration$
DECLARE
  v_def text;
  v_old constant text := 'v_now + make_interval(secs => v_question_seconds),';
  v_new constant text := 'CASE WHEN v_attempt.teacher_quiz_snapshot ->> ''timing_mode'' = ''overall'' AND v_overall_deadline IS NOT NULL THEN v_overall_deadline ELSE v_now + make_interval(secs => v_question_seconds) END,';
BEGIN
  v_def := pg_get_functiondef('public.teacher_attempt_action(uuid,uuid,text,text,jsonb)'::regprocedure);
  IF position('timing_mode' IN v_def) > 0 THEN
    RAISE NOTICE 'teacher_attempt_action already supports timing_mode';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'teacher_attempt_action does not match the expected definition; apply the timing change manually';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END
$migration$;

COMMIT;
