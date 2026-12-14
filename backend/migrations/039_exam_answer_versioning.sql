-- Answer versioning for offline-resilient teacher exams.
--
-- The exam page keeps unsent answer changes in the browser and syncs them when
-- the connection returns. Each change carries a client sequence number
-- (clientSeq) that only grows for an attempt. The server stores the highest
-- accepted sequence per question (teacher_question_state -> qid -> answerSeq)
-- and ignores any update whose sequence is not newer, so a delayed or
-- duplicated older update can never overwrite a newer confirmed answer.
--
-- Answers without clientSeq (older clients) behave exactly as before.
-- Deadlines are unchanged and still enforced on the server clock: a newer
-- update that arrives after the question/exam deadline is still rejected.
-- No columns or tables are added; only the per-question state gains a key,
-- which finish_teacher_attempt and grading do not read.
-- Safe and idempotent to run in Supabase SQL Editor.
BEGIN;

-- Patch the live teacher_attempt_action in place, like 038, so no other drift
-- in the deployed definition is overwritten. Each target must occur once.
DO $migration$
DECLARE
  v_def text;
  v_count integer;
  v_same_old constant text := 'CONTINUE;';
  v_same_new constant text := 'IF v_answer ? ''clientSeq'' THEN v_state := jsonb_set(v_state, ARRAY[v_question_id, ''answerSeq''], v_answer -> ''clientSeq'', true); END IF; CONTINUE;';
  v_check_old constant text := 'IF (v_state -> v_question_id -> ''answer'') = v_answer';
  v_check_new constant text := 'IF v_answer ? ''clientSeq'' THEN IF jsonb_typeof(v_answer -> ''clientSeq'') <> ''number'' OR (v_answer ->> ''clientSeq'') !~ ''^[0-9]{1,15}$'' THEN RAISE EXCEPTION ''Answer version must be a whole number''; END IF; IF (v_state -> v_question_id ->> ''answerSeq'') ~ ''^[0-9]{1,15}$'' AND (v_answer ->> ''clientSeq'')::bigint <= (v_state -> v_question_id ->> ''answerSeq'')::bigint THEN CONTINUE; END IF; END IF; IF (v_state -> v_question_id -> ''answer'') = v_answer';
  v_save_old constant text := 'v_state := jsonb_set(v_state, ARRAY[v_question_id, ''answer''], v_canonical, true);';
  v_save_new constant text := 'v_state := jsonb_set(v_state, ARRAY[v_question_id, ''answer''], v_canonical, true); IF v_answer ? ''clientSeq'' THEN v_state := jsonb_set(v_state, ARRAY[v_question_id, ''answerSeq''], v_answer -> ''clientSeq'', true); END IF;';
BEGIN
  v_def := pg_get_functiondef('public.teacher_attempt_action(uuid,uuid,text,text,jsonb)'::regprocedure);
  IF position('answerSeq' IN v_def) > 0 THEN
    RAISE NOTICE 'teacher_attempt_action already supports answer versioning';
    RETURN;
  END IF;
  v_count := (length(v_def) - length(replace(v_def, v_same_old, ''))) / length(v_same_old);
  IF v_count <> 1 THEN RAISE EXCEPTION 'teacher_attempt_action: expected one CONTINUE, found %; apply manually', v_count; END IF;
  v_count := (length(v_def) - length(replace(v_def, v_check_old, ''))) / length(v_check_old);
  IF v_count <> 1 THEN RAISE EXCEPTION 'teacher_attempt_action: same-answer check found % times; apply manually', v_count; END IF;
  v_count := (length(v_def) - length(replace(v_def, v_save_old, ''))) / length(v_save_old);
  IF v_count <> 1 THEN RAISE EXCEPTION 'teacher_attempt_action: answer save found % times; apply manually', v_count; END IF;
  -- Order matters: the CONTINUE patch runs before the check patch adds another.
  v_def := replace(v_def, v_same_old, v_same_new);
  v_def := replace(v_def, v_check_old, v_check_new);
  v_def := replace(v_def, v_save_old, v_save_new);
  EXECUTE v_def;
END
$migration$;

COMMIT;
