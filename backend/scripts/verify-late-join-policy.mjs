// Migration 040 (late-joining policy and joining window) on a full migration
// replay in disposable memory only. No remote database is used.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migrationDirectory = new URL('../migrations/', import.meta.url);
const sql = name => readFile(new URL(name, migrationDirectory), 'utf8');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STUDENT = id(4);
const questions = JSON.stringify([
  { text: 'MCQ', questionType: 'multipleChoice', options: ['a', 'b'], correctAnswer: 0, timeLimit: 60, points: 1 },
  { text: 'Short', questionType: 'shortAnswer', options: [], correctAnswer: -1, timeLimit: 60, points: 1 },
]);

async function fixture() {
  const db = await PGlite.create();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT NULL::uuid';
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS 'SELECT NULL::text';`);
  const base = await readFile(new URL('../src/scripts/create-all-tables.sql', import.meta.url), 'utf8');
  await db.exec(base.split('-- Create indexes for better performance')[0]);
  for (const name of (await readdir(migrationDirectory)).filter(name => /^\d+.*\.sql$/.test(name)).sort()) {
    try { await db.exec(await sql(name)); }
    catch (error) { await db.close(); throw new Error(`${name}: ${error.message}`); }
  }
  await db.query(`INSERT INTO users(id,name,email,password,role) VALUES
    ($1,'Teacher','teacher@example.invalid','fixture','teacher'),($2,'Student','student@example.invalid','fixture','student')`, [id(2), STUDENT]);
  return db;
}

// An exam that started `startedAgo` minutes ago, 30 minutes long.
async function exam(db, n, { policy, startedAgo = 5, joinIn = 10, mode = 'overall' }) {
  await db.query(`INSERT INTO teacher_quizzes(id,teacher_id,title,questions,access_code,time_limit,timing_mode,scheduled_start,late_join_policy,join_deadline,is_active)
    VALUES ($1,$2,'Exam',$3,$4,30,$5,now() - make_interval(mins => $6),$7,
      CASE WHEN $8::int IS NULL THEN NULL ELSE now() + make_interval(mins => $8::int) END, true)`,
  [id(n), id(2), questions, String(1000 + n), mode, startedAgo, policy, joinIn]);
  return id(n);
}
const start = async (db, quiz) => (await db.query('SELECT start_teacher_attempt($1,$2) AS r', [STUDENT, quiz])).rows[0].r;
const action = async (db, attempt, name, qid = null) =>
  (await db.query('SELECT teacher_attempt_action($1,$2,$3,$4) AS r', [STUDENT, attempt, name, qid])).rows[0].r;
const minutes = (later, earlier) => (Date.parse(later) - Date.parse(earlier)) / 60000;

test('Full Duration: a student 5 minutes late still gets all 30 minutes, fixed in the attempt', async () => {
  const db = await fixture();
  try {
    const quiz = await exam(db, 20, { policy: 'full_duration' });
    const attempt = await start(db, quiz);
    assert.equal(attempt.teacher_quiz_snapshot.late_join_policy, 'full_duration');
    assert.equal(Math.round(minutes(attempt.teacher_quiz_snapshot.attempt_deadline_at, attempt.started_at)), 30);
    const activated = await action(db, attempt.id, 'activate', `${quiz}-q0`);
    assert.equal(activated.teacher_question_state[`${quiz}-q0`].deadlineAt, activated.overallDeadlineAt);
    assert.equal(Date.parse(activated.overallDeadlineAt), Date.parse(attempt.teacher_quiz_snapshot.attempt_deadline_at));
  } finally { await db.close(); }
});

test('Common Deadline: a student 5 minutes late gets only the remaining 25 minutes', async () => {
  const db = await fixture();
  try {
    const quiz = await exam(db, 21, { policy: 'common_deadline' });
    const attempt = await start(db, quiz);
    const scheduled = (await db.query('SELECT scheduled_start FROM teacher_quizzes WHERE id=$1', [quiz])).rows[0].scheduled_start;
    assert.equal(Math.round(minutes(attempt.teacher_quiz_snapshot.attempt_deadline_at, scheduled)), 30);
    assert.equal(Math.round(minutes(attempt.teacher_quiz_snapshot.attempt_deadline_at, attempt.started_at)), 25);
  } finally { await db.close(); }
});

test('joining window: refused after the last joining time, but a started attempt resumes', async () => {
  const db = await fixture();
  try {
    const quiz = await exam(db, 22, { policy: 'full_duration', startedAgo: 40, joinIn: 5 });
    const attempt = await start(db, quiz);
    await db.query("UPDATE teacher_quizzes SET join_deadline = now() - interval '1 minute' WHERE id=$1", [quiz]);
    const resumed = await start(db, quiz);
    assert.equal(resumed.id, attempt.id);
    assert.equal(resumed.teacher_quiz_snapshot.attempt_deadline_at, attempt.teacher_quiz_snapshot.attempt_deadline_at);
    const late = await exam(db, 23, { policy: 'full_duration', startedAgo: 40, joinIn: -1 });
    await assert.rejects(start(db, late), /Joining period has ended/);
    const early = await exam(db, 24, { policy: 'full_duration', startedAgo: -60, joinIn: 90 });
    await assert.rejects(start(db, early), /Exam has not started/);
  } finally { await db.close(); }
});

test('editing the exam after a student started does not move that student\'s deadline', async () => {
  const db = await fixture();
  try {
    const quiz = await exam(db, 25, { policy: 'full_duration' });
    const attempt = await start(db, quiz);
    await db.query("UPDATE teacher_quizzes SET late_join_policy='common_deadline', time_limit=5, scheduled_start=now() - interval '20 minutes' WHERE id=$1", [quiz]);
    const read = await action(db, attempt.id, 'read');
    assert.equal(read.status, 'in-progress');
    assert.equal(Date.parse(read.overallDeadlineAt), Date.parse(attempt.teacher_quiz_snapshot.attempt_deadline_at));
  } finally { await db.close(); }
});

test('auto-submit uses each attempt\'s own deadline: Full Duration outlasts the common end', async () => {
  const db = await fixture();
  try {
    // Scheduled 40 minutes ago: a common deadline would already have passed.
    const quiz = await exam(db, 26, { policy: 'full_duration', startedAgo: 40, joinIn: 5 });
    const attempt = await start(db, quiz);
    assert.equal((await db.query('SELECT finalize_expired_teacher_attempts(ARRAY[$1::uuid], NULL) AS n', [quiz])).rows[0].n, 0);
    await db.query("UPDATE quiz_attempts SET started_at = now() - interval '31 minutes' WHERE id=$1", [attempt.id]);
    assert.equal((await db.query('SELECT finalize_expired_teacher_attempts(ARRAY[$1::uuid], NULL) AS n', [quiz])).rows[0].n, 1);
    const row = (await db.query('SELECT status, submission_reason FROM quiz_attempts WHERE id=$1', [attempt.id])).rows[0];
    assert.deepEqual(row, { status: 'completed', submission_reason: 'time_expired' });
    await assert.rejects(start(db, quiz), /already submitted/);
  } finally { await db.close(); }
});

test('existing exams keep the common deadline, and 040 can be run again safely', async () => {
  const db = await fixture();
  try {
    await db.query(`INSERT INTO teacher_quizzes(id,teacher_id,title,questions,access_code,time_limit,scheduled_start,is_active)
      VALUES ($1,$2,'Old exam',$3,'2027',30,now() - interval '5 minutes',true)`, [id(27), id(2), questions]);
    assert.equal((await db.query('SELECT late_join_policy FROM teacher_quizzes WHERE id=$1', [id(27)])).rows[0].late_join_policy, 'common_deadline');
    const before = (await db.query("SELECT string_agg(pg_get_functiondef(oid), '') AS d FROM pg_proc WHERE proname IN ('start_teacher_attempt','teacher_attempt_action','finalize_expired_teacher_attempts')")).rows[0].d;
    await db.exec(await sql('040_exam_late_join_policy.sql'));
    const after = (await db.query("SELECT string_agg(pg_get_functiondef(oid), '') AS d FROM pg_proc WHERE proname IN ('start_teacher_attempt','teacher_attempt_action','finalize_expired_teacher_attempts')")).rows[0].d;
    assert.equal(after, before);
    await assert.rejects(db.query("UPDATE teacher_quizzes SET join_deadline = scheduled_start - interval '1 minute' WHERE id=$1", [id(27)]), /join_deadline_check/);
  } finally { await db.close(); }
});
