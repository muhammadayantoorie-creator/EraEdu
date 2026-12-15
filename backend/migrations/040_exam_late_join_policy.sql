-- Teacher-selectable late-joining policy and joining window for teacher exams.
--
-- teacher_quizzes.late_join_policy
--   'common_deadline' (default, the existing behaviour): every student shares
--     one exam deadline = scheduled start + exam duration. A late student gets
--     only the remaining time.
--   'full_duration': every student gets the full exam duration, counted from
--     the moment that student starts.
-- teacher_quizzes.join_deadline (nullable): the last moment a NEW attempt may
--   start (inclusive). Students who already started may always resume; their
--   own deadline decides when their exam ends. NULL keeps the existing rule
--   (joining is possible until the common deadline, or any time if the exam
--   is not scheduled).
--
-- Each attempt now stores its final deadline in its immutable snapshot
-- (teacher_quiz_snapshot -> 'attempt_deadline_at'), computed once on the
-- server clock when the attempt starts. Reading, answering, activating
-- questions and auto-finalizing all use that stored deadline, so a refresh,
-- reconnect, second tab or later edit of the exam can never move it.
-- Attempts started before this migration have no stored deadline and keep
-- exactly their previous computation.
--
-- Existing exams keep behaving exactly as before: their policy defaults to
-- 'common_deadline' and their join_deadline is NULL.
-- Safe and idempotent to run in Supabase SQL Editor.
BEGIN;

ALTER TABLE public.teacher_quizzes
  ADD COLUMN IF NOT EXISTS late_join_policy text NOT NULL DEFAULT 'common_deadline',
  ADD COLUMN IF NOT EXISTS join_deadline timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'teacher_quizzes_late_join_policy_check'
      AND conrelid = 'public.teacher_quizzes'::regclass
  ) THEN
    ALTER TABLE public.teacher_quizzes
      ADD CONSTRAINT teacher_quizzes_late_join_policy_check
      CHECK (late_join_policy IN ('common_deadline', 'full_duration'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'teacher_quizzes_join_deadline_check'
      AND conrelid = 'public.teacher_quizzes'::regclass
  ) THEN
    ALTER TABLE public.teacher_quizzes
      ADD CONSTRAINT teacher_quizzes_join_deadline_check
      CHECK (join_deadline IS NULL OR (scheduled_start IS NOT NULL AND join_deadline >= scheduled_start));
  END IF;
END $$;

-- start_teacher_attempt: patched in place (like 038/039), not restated, so
-- each database keeps the rest of its deployed definition (for example its
-- course-publication rule). Only single-line targets are used, so the patch
-- also works on definitions stored with Windows line endings.
DO $migration$
DECLARE
  v_def text;
  v_count integer;
  v_declare constant text := 'DECLARE';
  v_insert constant text := 'INSERT INTO public.quiz_attempts (';
  v_snapshot_old constant text := 'to_jsonb(v_quiz), ''{}''::jsonb';
  v_snapshot_new constant text := 'to_jsonb(v_quiz) || jsonb_build_object(''late_join_policy'', CASE WHEN v040_common THEN ''common_deadline'' ELSE ''full_duration'' END, ''attempt_deadline_at'', v040_deadline), ''{}''::jsonb';
  -- Present only in definitions that already end a scheduled exam at its
  -- common deadline; with Full Duration that common end must not apply.
  v_end_old constant text := 'v_scheduled_end := v_quiz.scheduled_start + make_interval(secs => v_window_seconds);';
  v_end_new constant text := 'IF COALESCE(v_quiz.late_join_policy, ''common_deadline'') <> ''full_duration'' THEN v_scheduled_end := v_quiz.scheduled_start + make_interval(secs => v_window_seconds); END IF;';
  v_block constant text :=
       '-- Migration 040: joining window and this attempt''s own deadline.' || chr(10)
    || '  v040_common := COALESCE(v_quiz.late_join_policy, ''common_deadline'') <> ''full_duration'';' || chr(10)
    || '  IF v_quiz.time_limit IS NOT NULL AND v_quiz.time_limit > 0 THEN v040_window := v_quiz.time_limit * 60; ELSE'
    || ' SELECT GREATEST(60, COALESCE(SUM(CASE WHEN (q ->> ''timeLimit'') ~ ''^[0-9]{1,5}$'' AND (q ->> ''timeLimit'')::integer BETWEEN 1 AND 86400'
    || ' THEN (q ->> ''timeLimit'')::integer ELSE 60 END)::integer, 1800)) INTO v040_window FROM jsonb_array_elements(v_quiz.questions) AS q; END IF;' || chr(10)
    || '  SELECT EXISTS (SELECT 1 FROM public.quiz_attempts WHERE user_id = p_student_id AND quiz_id = p_quiz_id AND topic_id IS NULL AND status = ''in-progress'') INTO v040_active;' || chr(10)
    || '  IF NOT v040_active AND v_quiz.join_deadline IS NOT NULL AND v_now > v_quiz.join_deadline THEN RAISE EXCEPTION ''Joining period has ended''; END IF;' || chr(10)
    || '  v040_deadline := LEAST(v_now + make_interval(secs => v040_window), CASE WHEN v040_common AND v_quiz.scheduled_start IS NOT NULL'
    || ' THEN v_quiz.scheduled_start + make_interval(secs => v040_window) ELSE ''infinity''::timestamptz END);' || chr(10)
    || '  ';
BEGIN
  v_def := pg_get_functiondef('public.start_teacher_attempt(uuid,uuid)'::regprocedure);
  IF position('attempt_deadline_at' IN v_def) > 0 THEN
    RAISE NOTICE 'start_teacher_attempt already stores the attempt deadline';
    RETURN;
  END IF;
  FOREACH v_count IN ARRAY ARRAY[
    (length(v_def) - length(replace(v_def, v_declare, ''))) / length(v_declare),
    (length(v_def) - length(replace(v_def, v_insert, ''))) / length(v_insert),
    (length(v_def) - length(replace(v_def, v_snapshot_old, ''))) / length(v_snapshot_old)
  ] LOOP
    IF v_count <> 1 THEN
      RAISE EXCEPTION 'start_teacher_attempt does not match the expected definition; apply the late-join change manually';
    END IF;
  END LOOP;
  IF (length(v_def) - length(replace(v_def, v_end_old, ''))) / length(v_end_old) > 1 THEN
    RAISE EXCEPTION 'start_teacher_attempt does not match the expected definition; apply the late-join change manually';
  END IF;
  v_def := replace(v_def, v_declare, 'DECLARE' || chr(10) || '  v040_window integer; v040_common boolean; v040_active boolean; v040_deadline timestamptz;');
  v_def := replace(v_def, v_insert, v_block || v_insert);
  v_def := replace(v_def, v_snapshot_old, v_snapshot_new);
  v_def := replace(v_def, v_end_old, v_end_new);
  EXECUTE v_def;
END
$migration$;

-- teacher_attempt_action and finalize_expired_teacher_attempts: also patched
-- in place. After their previous deadline computation, the stored attempt
-- deadline wins, never later than the attempt's start + exam duration.
DO $migration$
DECLARE
  v_def text;
  v_target constant text := 'IF v_overall_deadline IS NOT NULL AND v_now >= v_overall_deadline THEN';
  v_fn text;
  v_row text;
  v_old text;
  v_new text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.teacher_attempt_action(uuid,uuid,text,text,jsonb)',
    'public.finalize_expired_teacher_attempts(uuid[],uuid)'
  ] LOOP
    v_row := CASE WHEN v_fn LIKE '%teacher_attempt_action%' THEN 'v_attempt' ELSE 'v_rec' END;
    -- The stored deadline, never later than this attempt's start + duration.
    v_new := 'IF NULLIF(' || v_row || '.teacher_quiz_snapshot ->> ''attempt_deadline_at'', '''') IS NOT NULL THEN BEGIN v_overall_deadline := LEAST((' || v_row || '.teacher_quiz_snapshot ->> ''attempt_deadline_at'')::timestamptz, ' || v_row || '.started_at + make_interval(secs => v_window_seconds)); EXCEPTION WHEN OTHERS THEN NULL; END; END IF; ';
    -- First form of this patch (applied once to production before review).
    v_old := 'IF NULLIF(' || v_row || '.teacher_quiz_snapshot ->> ''attempt_deadline_at'', '''') IS NOT NULL THEN BEGIN v_overall_deadline := (' || v_row || '.teacher_quiz_snapshot ->> ''attempt_deadline_at'')::timestamptz; EXCEPTION WHEN OTHERS THEN NULL; END; END IF; ';
    v_def := pg_get_functiondef(v_fn::regprocedure);
    IF position(v_new IN v_def) > 0 THEN
      RAISE NOTICE '% already uses the stored attempt deadline', v_fn;
      CONTINUE;
    END IF;
    IF position(v_old IN v_def) > 0 THEN
      EXECUTE replace(v_def, v_old, v_new);
      CONTINUE;
    END IF;
    IF (length(v_def) - length(replace(v_def, v_target, ''))) / length(v_target) <> 1 THEN
      RAISE EXCEPTION '% does not match the expected definition; apply the late-join change manually', v_fn;
    END IF;
    EXECUTE replace(v_def, v_target, v_new || v_target);
  END LOOP;
END
$migration$;

COMMIT;
