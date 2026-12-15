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

CREATE OR REPLACE FUNCTION public.start_teacher_attempt(p_student_id uuid, p_quiz_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_quiz public.teacher_quizzes;
  v_attempt public.quiz_attempts;
  v_now timestamptz;
  v_window_seconds integer;
  v_scheduled_end timestamptz;
  v_overall_deadline timestamptz;
  v_attempt_deadline timestamptz;
  v_common_deadline boolean;
  v_has_active boolean;
  v_course_published boolean;
  v_max_score integer;
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtext(p_student_id::text),
    hashtext(p_quiz_id::text)
  );

  IF NOT EXISTS (
    SELECT 1 FROM public.users
    WHERE id = p_student_id AND role = 'student' AND COALESCE(is_suspended, false) = false
  ) THEN
    RAISE EXCEPTION 'Student account is unavailable';
  END IF;

  SELECT * INTO v_quiz
  FROM public.teacher_quizzes
  WHERE id = p_quiz_id
  FOR UPDATE;
  IF NOT FOUND OR v_quiz.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Exam is unavailable';
  END IF;

  v_now := clock_timestamp();
  IF v_quiz.scheduled_start IS NOT NULL AND v_quiz.scheduled_start > v_now THEN
    RAISE EXCEPTION 'Exam has not started';
  END IF;
  IF jsonb_typeof(v_quiz.questions) IS DISTINCT FROM 'array' OR jsonb_array_length(v_quiz.questions) = 0 THEN
    RAISE EXCEPTION 'Exam has no questions';
  END IF;

  IF v_quiz.time_limit IS NOT NULL AND v_quiz.time_limit > 0 THEN
    v_window_seconds := v_quiz.time_limit * 60;
  ELSE
    SELECT GREATEST(60, COALESCE(SUM(
      CASE
        WHEN (q ->> 'timeLimit') ~ '^[0-9]{1,5}$' AND (q ->> 'timeLimit')::integer BETWEEN 1 AND 86400
        THEN (q ->> 'timeLimit')::integer
        ELSE 60
      END
    )::integer, 1800))
    INTO v_window_seconds
    FROM jsonb_array_elements(v_quiz.questions) AS q;
  END IF;

  v_common_deadline := COALESCE(v_quiz.late_join_policy, 'common_deadline') <> 'full_duration';
  IF v_quiz.scheduled_start IS NOT NULL AND v_common_deadline THEN
    v_scheduled_end := v_quiz.scheduled_start + make_interval(secs => v_window_seconds);
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.quiz_attempts
    WHERE user_id = p_student_id AND quiz_id = p_quiz_id
      AND topic_id IS NULL AND status = 'in-progress'
  ) INTO v_has_active;

  IF EXISTS (
    SELECT 1 FROM public.quiz_attempts
    WHERE user_id = p_student_id AND quiz_id = p_quiz_id
      AND topic_id IS NULL AND status = 'completed'
  ) THEN
    RAISE EXCEPTION 'You have already submitted this exam';
  END IF;

  IF v_quiz.course_id IS NOT NULL THEN
    SELECT course_row.is_published
    INTO v_course_published
    FROM public.courses course_row
    JOIN public.enrollments enrollment ON enrollment.course_id = course_row.id
    WHERE course_row.id = v_quiz.course_id
      AND enrollment.user_id = p_student_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Course access is unavailable';
    END IF;

    IF v_course_published IS DISTINCT FROM true AND NOT v_has_active THEN
      RAISE EXCEPTION 'Course is not published';
    END IF;
  END IF;

  -- Joining window: only new attempts are refused. A started attempt always
  -- resumes and ends at its own stored deadline.
  IF NOT v_has_active AND v_quiz.join_deadline IS NOT NULL AND v_now > v_quiz.join_deadline THEN
    RAISE EXCEPTION 'Joining period has ended';
  END IF;
  IF v_scheduled_end IS NOT NULL AND v_now >= v_scheduled_end AND NOT v_has_active THEN
    RAISE EXCEPTION 'Exam has expired';
  END IF;

  SELECT COALESCE(SUM(
    CASE
      WHEN (q ->> 'points') ~ '^[0-9]{1,4}$' AND (q ->> 'points')::integer BETWEEN 1 AND 1000
      THEN (q ->> 'points')::integer
      ELSE 1
    END
  )::integer, jsonb_array_length(v_quiz.questions))
  INTO v_max_score
  FROM jsonb_array_elements(v_quiz.questions) AS q;

  -- The deadline of a NEW attempt, on the server clock. Only used if this
  -- insert creates the attempt; a resumed attempt keeps its stored snapshot.
  v_attempt_deadline := LEAST(
    v_now + make_interval(secs => v_window_seconds),
    COALESCE(v_scheduled_end, 'infinity'::timestamptz)
  );

  INSERT INTO public.quiz_attempts (
    user_id, quiz_id, started_at, status, max_score, total_questions,
    teacher_quiz_snapshot, teacher_question_state
  ) VALUES (
    p_student_id, p_quiz_id, v_now, 'in-progress',
    v_max_score, jsonb_array_length(v_quiz.questions),
    to_jsonb(v_quiz) || jsonb_build_object(
      'late_join_policy', CASE WHEN v_common_deadline THEN 'common_deadline' ELSE 'full_duration' END,
      'attempt_deadline_at', v_attempt_deadline
    ),
    '{}'::jsonb
  )
  ON CONFLICT (user_id, quiz_id)
    WHERE topic_id IS NULL AND status = 'in-progress'
  DO UPDATE SET id = public.quiz_attempts.id
  RETURNING * INTO v_attempt;

  IF NULLIF(v_attempt.teacher_quiz_snapshot ->> 'attempt_deadline_at', '') IS NOT NULL THEN
    v_overall_deadline := (v_attempt.teacher_quiz_snapshot ->> 'attempt_deadline_at')::timestamptz;
  ELSE
    -- Attempt started before migration 040: previous computation.
    v_overall_deadline := LEAST(
      v_attempt.started_at + make_interval(secs => v_window_seconds),
      COALESCE(v_quiz.scheduled_start + make_interval(secs => v_window_seconds), 'infinity'::timestamptz)
    );
  END IF;

  RETURN to_jsonb(v_attempt) || jsonb_build_object(
    'serverNow', v_now,
    'overallDeadlineAt', v_overall_deadline
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.start_teacher_attempt(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_teacher_attempt(uuid, uuid) TO service_role;

-- teacher_attempt_action and finalize_expired_teacher_attempts: patch the
-- live definitions in place (like 038/039) so no other drift is overwritten.
-- After their previous deadline computation, a stored attempt deadline wins.
DO $migration$
DECLARE
  v_def text;
  v_target constant text := 'IF v_overall_deadline IS NOT NULL AND v_now >= v_overall_deadline THEN';
  v_fn text;
  v_snapshot text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.teacher_attempt_action(uuid,uuid,text,text,jsonb)',
    'public.finalize_expired_teacher_attempts(uuid[],uuid)'
  ] LOOP
    v_def := pg_get_functiondef(v_fn::regprocedure);
    IF position('attempt_deadline_at' IN v_def) > 0 THEN
      RAISE NOTICE '% already uses the stored attempt deadline', v_fn;
      CONTINUE;
    END IF;
    IF (length(v_def) - length(replace(v_def, v_target, ''))) / length(v_target) <> 1 THEN
      RAISE EXCEPTION '% does not match the expected definition; apply the late-join change manually', v_fn;
    END IF;
    v_snapshot := CASE WHEN v_fn LIKE '%teacher_attempt_action%'
      THEN 'v_attempt.teacher_quiz_snapshot' ELSE 'v_rec.teacher_quiz_snapshot' END;
    v_def := replace(v_def, v_target,
      'IF NULLIF(' || v_snapshot || ' ->> ''attempt_deadline_at'', '''') IS NOT NULL THEN BEGIN v_overall_deadline := (' || v_snapshot || ' ->> ''attempt_deadline_at'')::timestamptz; EXCEPTION WHEN OTHERS THEN NULL; END; END IF; '
      || v_target);
    EXECUTE v_def;
  END LOOP;
END
$migration$;

COMMIT;
