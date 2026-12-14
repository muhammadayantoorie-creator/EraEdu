import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ExamOfflineStore, MemoryKeyValue, sanitizeExamQuiz, checksumOf, purgeStaleOfflineExams, OFFLINE_EXAM_MAX_AGE_MS,
} from '../src/services/examOfflineStore.ts';
import {
  ExamAnswerSync, backoffDelay, classifyAnswerError, classifySubmitError, MAX_BACKOFF_MS,
} from '../src/services/examAnswerSync.ts';

const quiz = {
  _id: 'quiz-1',
  title: 'Midterm',
  description: '',
  timeLimit: 30,
  timingMode: 'overall',
  questions: [
    { _id: 'quiz-1-q0', text: 'Pick one', options: ['A', 'B', 'C'], questionType: 'multipleChoice', timeLimit: 60, points: 1, correctAnswer: 2 },
    { _id: 'quiz-1-q1', text: 'Explain', options: [], questionType: 'shortAnswer', timeLimit: 60, points: 2, answerText: 'secret' },
  ],
  correctAnswers: [2],
};
const deadline = '2030-01-01T00:30:00.000Z';
const serverView = (extra = {}) => ({
  quiz,
  questionStates: { 'quiz-1-q0': { activatedAt: '2030-01-01T00:00:00.000Z', deadlineAt: deadline } },
  savedAnswers: {},
  answerVersions: {},
  serverClockOffsetMs: 0,
  ...extra,
});
function markers() {
  const m = new Map();
  return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: k => m.delete(k), m };
}
let ids = 0;
const store = (kv, user = 'student-1', marks = null) => new ExamOfflineStore(kv, user, 'attempt-1', marks, () => `update-${++ids}`, () => 1_000);

// A fake timer so backoff can be inspected without waiting.
function timers() {
  const list = [];
  return {
    list,
    setTimer: (fn, ms) => { const t = { fn, ms }; list.push(t); return t; },
    clearTimer: t => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); },
    fire: async () => { const t = list.shift(); t?.fn(); await new Promise(r => setTimeout(r, 0)); },
  };
}

test('answer keys and unknown fields are never written to offline storage', async () => {
  const kv = new MemoryKeyValue();
  await store(kv).reconcileWithServer(serverView());
  const text = JSON.stringify([...kv.data.values()]);
  assert.ok(!text.includes('correctAnswer'));
  assert.ok(!text.includes('answerText'));
  assert.ok(!text.includes('secret'));
  assert.deepEqual(Object.keys(sanitizeExamQuiz(quiz).questions[0]).sort(), ['_id', 'options', 'points', 'questionType', 'text', 'timeLimit']);
});

test('every change is persisted immediately with a growing sequence and unique update ID', async () => {
  const kv = new MemoryKeyValue();
  const s = store(kv);
  await s.reconcileWithServer(serverView());
  const a = await s.recordAnswer('quiz-1-q0', 0, 1);
  const b = await s.recordAnswer('quiz-1-q0', 0, 2);
  const c = await s.recordAnswer('quiz-1-q1', 1, 'draft');
  assert.deepEqual([a.seq, b.seq, c.seq], [1, 2, 3]);
  assert.equal(new Set([a.updateId, b.updateId, c.updateId]).size, 3);
  // A fresh instance (page refresh / browser restart) sees the same queue.
  const pending = await store(kv).pendingAnswers();
  assert.deepEqual(pending.map(p => [p.questionId, p.value, p.seq]), [['quiz-1-q0', 2, 2], ['quiz-1-q1', 'draft', 3]]);
});

test('two tabs writing at once never reuse a sequence number', async () => {
  const kv = new MemoryKeyValue();
  await store(kv).reconcileWithServer(serverView());
  const tabA = store(kv); const tabB = store(kv);
  const results = await Promise.all([
    tabA.recordAnswer('quiz-1-q0', 0, 0), tabB.recordAnswer('quiz-1-q1', 1, 'x'),
    tabA.recordAnswer('quiz-1-q1', 1, 'y'), tabB.recordAnswer('quiz-1-q0', 0, 2),
  ]);
  assert.equal(new Set(results.map(r => r.seq)).size, 4);
});

test('a confirmation for an older send never marks a newer local edit as synced', async () => {
  const kv = new MemoryKeyValue();
  const s = store(kv);
  await s.reconcileWithServer(serverView());
  const first = await s.recordAnswer('quiz-1-q0', 0, 0);
  await s.recordAnswer('quiz-1-q0', 0, 1);
  await s.markAnswer('quiz-1-q0', first.seq, 'synced');
  const pending = await s.pendingAnswers();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].value, 1);
});

test('reconnect merge: server-confirmed versions win, newer unsent local edits stay pending, and the counter never goes backwards', async () => {
  const kv = new MemoryKeyValue();
  const s = store(kv);
  await s.reconcileWithServer(serverView());
  await s.recordAnswer('quiz-1-q0', 0, 1); // seq 1, will be confirmed by server
  await s.recordAnswer('quiz-1-q1', 1, 'unsent'); // seq 2, server has not seen it
  const merged = await store(kv).reconcileWithServer(serverView({
    savedAnswers: { 'quiz-1-q0': 1 },
    answerVersions: { 'quiz-1-q0': 1, 'quiz-1-q1': 0 },
  }));
  assert.equal(merged.answers['quiz-1-q0'].status, 'synced');
  assert.equal(merged.answers['quiz-1-q1'].status, 'pending');
  assert.equal(merged.answers['quiz-1-q1'].value, 'unsent');
  // Storage was cleared on another device but the server knows seq 40.
  const fresh = await store(new MemoryKeyValue()).reconcileWithServer(serverView({ answerVersions: { 'quiz-1-q0': 40 } }));
  assert.equal(fresh.lastSeq, 40);
});

test('a damaged record is detected, moved aside, and never used', async () => {
  const kv = new MemoryKeyValue();
  const s = store(kv);
  await s.reconcileWithServer(serverView());
  await s.recordAnswer('quiz-1-q0', 0, 1);
  const key = [...kv.data.keys()].find(k => k.startsWith('exam:'));
  const raw = kv.data.get(key);
  raw.record.answers['quiz-1-q0'].value = 2; // checksum no longer matches
  kv.data.set(key, raw);
  const reader = store(kv);
  assert.equal(await reader.load(), null);
  assert.equal(reader.corruptionDetected, true);
  assert.ok([...kv.data.keys()].some(k => k.startsWith('corrupt:')));
  assert.equal(checksumOf({ a: 1 }), checksumOf({ a: 1 }));
});

test("another student's copy on a shared device is not visible or writable", async () => {
  const kv = new MemoryKeyValue();
  await store(kv, 'student-1').reconcileWithServer(serverView());
  await store(kv, 'student-1').recordAnswer('quiz-1-q0', 0, 1);
  const other = store(kv, 'student-2');
  assert.equal(await other.load(), null);
  await assert.rejects(other.recordAnswer('quiz-1-q0', 0, 2));
  assert.equal((await store(kv, 'student-1').pendingAnswers())[0].value, 1);
});

test('submission request and current question survive a restart; removal happens only on explicit confirmation', async () => {
  const kv = new MemoryKeyValue(); const marks = markers();
  const s = store(kv, 'student-1', marks);
  await s.reconcileWithServer(serverView());
  await s.setCurrentIndex(1);
  await s.requestSubmission(true);
  const restarted = await store(kv).load();
  assert.equal(restarted.currentIndex, 1);
  assert.equal(restarted.submission.automatic, true);
  assert.equal(marks.getItem('eraedu:exam-offline:v1:attempt-1'), 'student-1');
  await s.remove();
  assert.equal(await store(kv).load(), null);
  assert.equal(marks.getItem('eraedu:exam-offline:v1:attempt-1'), null);
});

test('abandoned copies older than the limit are purged; recent ones are kept', async () => {
  const kv = new MemoryKeyValue();
  await store(kv).reconcileWithServer(serverView());
  await purgeStaleOfflineExams(kv, 1_000 + OFFLINE_EXAM_MAX_AGE_MS - 1);
  assert.equal(kv.data.size, 1);
  await purgeStaleOfflineExams(kv, 1_000 + OFFLINE_EXAM_MAX_AGE_MS + 1);
  assert.equal(kv.data.size, 0);
});

test('backoff doubles from 1s, is capped at 30s, and is jittered', () => {
  assert.equal(backoffDelay(1, () => 0.5), 1000);
  assert.equal(backoffDelay(2, () => 0.5), 2000);
  assert.equal(backoffDelay(4, () => 0.5), 8000);
  assert.equal(backoffDelay(20, () => 0.5), MAX_BACKOFF_MS);
  assert.equal(backoffDelay(1, () => 0), 750);
  assert.equal(backoffDelay(1, () => 1), 1250);
});

test('error classification keeps answers on every non-final failure', () => {
  assert.deepEqual(classifyAnswerError({ message: 'Network Error' }).kind, 'transient');
  assert.equal(classifyAnswerError({ response: { status: 503, data: {} } }).kind, 'transient');
  assert.equal(classifyAnswerError({ response: { status: 429, data: {} } }).kind, 'transient');
  assert.equal(classifyAnswerError({ response: { status: 401, data: {} } }).kind, 'transient');
  assert.equal(classifyAnswerError({ response: { status: 409, data: { error: { message: 'Question deadline has passed' } } } }).kind, 'rejected');
  assert.equal(classifyAnswerError({ response: { status: 409, data: { error: { message: 'Exam already submitted' } } } }).kind, 'closed');
  assert.equal(classifyAnswerError({ response: { status: 400, data: { error: { message: 'Selected option is out of range' } } } }).kind, 'rejected');
  assert.equal(classifySubmitError({ response: { status: 409, data: { error: { message: 'Exam already submitted' } } } }).kind, 'done');
  assert.equal(classifySubmitError({ message: 'Network Error' }).kind, 'transient');
});

async function setup(sendImpl, submitImpl) {
  const kv = new MemoryKeyValue();
  const s = store(kv);
  await s.reconcileWithServer(serverView());
  const t = timers();
  const sent = [];
  const sync = new ExamAnswerSync(s, {
    send: async a => { sent.push([a.questionId, a.value, a.seq]); return sendImpl(a, sent.length); },
    submit: submitImpl,
    random: () => 0.5, now: () => 0, setTimer: t.setTimer, clearTimer: t.clearTimer,
  });
  return { kv, s, t, sent, sync };
}

test('offline: answers stay queued, retries back off, and everything syncs in order when the connection returns', async () => {
  let online = false;
  const { s, t, sent, sync } = await setup(async a => online
    ? { kind: 'confirmed', confirmedSeq: a.seq }
    : { kind: 'transient', offline: true });
  await s.recordAnswer('quiz-1-q0', 0, 1);
  await s.recordAnswer('quiz-1-q1', 1, 'text');
  await sync.flush();
  assert.equal(sync.state.phase, 'offline');
  assert.equal(sync.state.pending, 2);
  assert.equal(t.list[0].ms, 1000);
  await t.fire();
  assert.equal(t.list[0].ms, 2000);
  online = true;
  await sync.retryNow();
  assert.equal(sync.state.pending, 0);
  assert.equal(sync.state.phase, 'idle');
  assert.deepEqual(sent.slice(-2), [['quiz-1-q0', 1, 1], ['quiz-1-q1', 'text', 2]]);
  assert.equal((await s.pendingAnswers()).length, 0);
});

test('duplicate flush calls send each update once', async () => {
  const { s, sent, sync } = await setup(async a => ({ kind: 'confirmed', confirmedSeq: a.seq }));
  await s.recordAnswer('quiz-1-q0', 0, 2);
  await Promise.all([sync.flush(), sync.flush(), sync.flush()]);
  assert.equal(sent.length, 1);
});

test('an update the server rejects after its deadline is kept as rejected, not retried, and does not block later ones', async () => {
  const { s, sent, sync } = await setup(async a => a.questionId === 'quiz-1-q0'
    ? { kind: 'rejected', reason: 'time ended' }
    : { kind: 'confirmed', confirmedSeq: a.seq });
  await s.recordAnswer('quiz-1-q0', 0, 2);
  await s.recordAnswer('quiz-1-q1', 1, 'ok');
  await sync.flush();
  assert.equal(sent.length, 2);
  assert.equal(sync.state.rejected.length, 1);
  assert.equal(sync.state.rejected[0].reason, 'time ended');
  assert.equal(sync.state.pending, 0);
});

test('a failed server request keeps the answer; it is never discarded before confirmation', async () => {
  let fail = true;
  const { s, sync } = await setup(async a => fail ? Promise.reject({ response: { status: 500, data: {} } }) : { kind: 'confirmed', confirmedSeq: a.seq });
  await s.recordAnswer('quiz-1-q0', 0, 1);
  await sync.flush();
  assert.equal(sync.state.phase, 'waiting');
  assert.equal((await s.pendingAnswers()).length, 1);
  fail = false;
  await sync.retryNow();
  assert.equal((await s.pendingAnswers()).length, 0);
});

test('submission waits for queued answers, survives offline, and is confirmed once', async () => {
  let online = false; let submits = 0;
  const { s, sent, sync } = await setup(
    async a => online ? { kind: 'confirmed', confirmedSeq: a.seq } : { kind: 'transient', offline: true },
    async () => { if (!online) return { kind: 'transient', offline: true }; submits++; return { kind: 'done' }; },
  );
  await s.recordAnswer('quiz-1-q0', 0, 1);
  await sync.requestSubmission(true);
  assert.equal(sync.state.submission, 'pending');
  assert.equal(submits, 0);
  online = true;
  await sync.retryNow();
  assert.equal(sent.at(-1)[1], 1);
  assert.equal(submits, 1);
  assert.equal(sync.state.submission, 'confirmed');
  await sync.retryNow();
  assert.equal(submits, 1);
});

test('a closed attempt stops syncing immediately', async () => {
  const { s, sent, sync } = await setup(async () => ({ kind: 'closed' }));
  await s.recordAnswer('quiz-1-q0', 0, 1);
  await s.recordAnswer('quiz-1-q1', 1, 'x');
  await sync.flush();
  assert.equal(sent.length, 1);
  assert.equal(sync.state.closed, true);
});

test('only the tab holding the lock sends; the other checks back later', async () => {
  const kv = new MemoryKeyValue(); const s = store(kv);
  await s.reconcileWithServer(serverView());
  await s.recordAnswer('quiz-1-q0', 0, 1);
  const t = timers(); let sends = 0;
  const sync = new ExamAnswerSync(s, {
    send: async a => { sends++; return { kind: 'confirmed', confirmedSeq: a.seq }; },
    withLock: async () => false,
    setTimer: t.setTimer, clearTimer: t.clearTimer, now: () => 0,
  });
  await sync.flush();
  assert.equal(sends, 0);
  assert.equal(t.list.length, 1);
});
