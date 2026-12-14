// Offline copy of an in-progress teacher exam attempt.
//
// What is stored (per attempt, per student, in IndexedDB):
// - the public exam variant the server already sent to this student
//   (question text and shuffled options only; answer keys are never sent to the
//   browser, and anything unexpected is stripped again here);
// - the server-issued activation times and deadlines;
// - the student's own answers, each with a sequence number and update ID, and
//   whether the server has confirmed it;
// - the current question and whether a submission is waiting to be sent.
//
// Every write is one IndexedDB read-write transaction, so two tabs never hand
// out the same sequence number or lose each other's changes. Each record has
// a checksum; a damaged record is moved aside and never used. The server
// remains the only authority for time, deadlines, and what was accepted.

export type OfflineAnswerValue = number | string;
export type OfflineAnswerStatus = 'pending' | 'synced' | 'rejected';

export interface OfflineExamQuestion {
  _id: string;
  text: string;
  options: string[];
  difficulty?: string;
  questionType?: 'multipleChoice' | 'shortAnswer';
  timeLimit?: number;
  points?: number;
}

export interface OfflineExamQuiz {
  _id: string;
  title: string;
  description: string;
  timeLimit: number;
  timingMode?: 'perQuestion' | 'overall';
  totalPoints?: number;
  cameraMonitoring?: boolean;
  violationLimit?: number;
  questions: OfflineExamQuestion[];
}

export interface OfflineQuestionState {
  activatedAt?: string;
  deadlineAt?: string;
}

export interface OfflineAnswer {
  questionId: string;
  questionIndex: number;
  value: OfflineAnswerValue;
  seq: number;
  updateId: string;
  status: OfflineAnswerStatus;
  reason?: string;
}

export interface OfflineExamRecord {
  version: 1;
  attemptId: string;
  userId: string;
  savedAt: number;
  quiz: OfflineExamQuiz;
  questionStates: Record<string, OfflineQuestionState>;
  serverClockOffsetMs: number;
  currentIndex: number;
  lastSeq: number;
  answers: Record<string, OfflineAnswer>;
  submission?: { requestedAt: number; automatic: boolean };
}

// Minimal key-value contract. update() must run fn and write its result
// atomically (IndexedDB read-write transaction, or a plain Map in tests).
export interface ExamKeyValue {
  get(key: string): Promise<unknown>;
  update(key: string, fn: (current: unknown) => unknown): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

const RECORD_PREFIX = 'exam:v1:';
const QUARANTINE_PREFIX = 'corrupt:v1:';
export const OFFLINE_EXAM_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MARKER_PREFIX = 'eraedu:exam-offline:v1:';

// FNV-1a over the JSON text: detects accidental damage (partial writes,
// manual edits, extension interference). It is not a security boundary; the
// server validates every answer independently.
export function checksumOf(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isAnswerValue = (value: unknown): value is OfflineAnswerValue =>
  (typeof value === 'number' && Number.isInteger(value) && value >= 0) || typeof value === 'string';
const isSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// Keep only the fields the exam page displays. The server never sends answer
// keys to students, and this whitelist makes sure none can be persisted even
// if a future response accidentally included one.
export function sanitizeExamQuiz(quiz: any): OfflineExamQuiz {
  if (!isRecord(quiz) || typeof quiz._id !== 'string' || !Array.isArray(quiz.questions)) {
    throw new Error('The exam could not be saved for offline use');
  }
  return {
    _id: quiz._id,
    title: String(quiz.title ?? 'Exam'),
    description: String(quiz.description ?? ''),
    timeLimit: Number(quiz.timeLimit) || 0,
    ...(quiz.timingMode === 'overall' || quiz.timingMode === 'perQuestion' ? { timingMode: quiz.timingMode } : {}),
    ...(typeof quiz.totalPoints === 'number' ? { totalPoints: quiz.totalPoints } : {}),
    ...(typeof quiz.cameraMonitoring === 'boolean' ? { cameraMonitoring: quiz.cameraMonitoring } : {}),
    ...(typeof quiz.violationLimit === 'number' ? { violationLimit: quiz.violationLimit } : {}),
    questions: quiz.questions.map((question: any) => {
      if (!isRecord(question) || typeof question._id !== 'string') {
        throw new Error('The exam could not be saved for offline use');
      }
      return {
        _id: question._id,
        text: String(question.text ?? ''),
        options: Array.isArray(question.options) ? question.options.map((option: unknown) => String(option)) : [],
        ...(typeof question.difficulty === 'string' ? { difficulty: question.difficulty } : {}),
        ...(question.questionType === 'shortAnswer' || question.questionType === 'multipleChoice'
          ? { questionType: question.questionType } : {}),
        ...(typeof question.timeLimit === 'number' ? { timeLimit: question.timeLimit } : {}),
        ...(typeof question.points === 'number' ? { points: question.points } : {}),
      };
    }),
  };
}

function sanitizeQuestionStates(states: unknown): Record<string, OfflineQuestionState> {
  const result: Record<string, OfflineQuestionState> = {};
  if (!isRecord(states)) return result;
  for (const [questionId, state] of Object.entries(states)) {
    if (!isRecord(state)) continue;
    const activatedAt = typeof state.activatedAt === 'string' ? state.activatedAt : undefined;
    const deadlineAt = typeof state.deadlineAt === 'string' ? state.deadlineAt : undefined;
    if (!deadlineAt || Number.isNaN(Date.parse(deadlineAt))) continue;
    result[questionId] = { ...(activatedAt ? { activatedAt } : {}), deadlineAt };
  }
  return result;
}

function validRecord(value: unknown, attemptId: string): value is OfflineExamRecord {
  if (!isRecord(value) || value.version !== 1 || value.attemptId !== attemptId) return false;
  if (typeof value.userId !== 'string' || !value.userId || !isRecord(value.quiz) || !Array.isArray((value.quiz as any).questions)) return false;
  if (!isSeq(value.lastSeq) || !isRecord(value.answers) || !isRecord(value.questionStates)) return false;
  if (typeof value.serverClockOffsetMs !== 'number' || !Number.isFinite(value.serverClockOffsetMs)) return false;
  if (typeof value.currentIndex !== 'number' || typeof value.savedAt !== 'number') return false;
  for (const [questionId, answer] of Object.entries(value.answers)) {
    if (!isRecord(answer) || answer.questionId !== questionId || !isAnswerValue(answer.value) || !isSeq(answer.seq)
      || typeof answer.updateId !== 'string' || typeof answer.questionIndex !== 'number'
      || !['pending', 'synced', 'rejected'].includes(String(answer.status))) {
      return false;
    }
  }
  return true;
}

function wrap(record: OfflineExamRecord) {
  return { record, checksum: checksumOf(record) };
}

type Unwrapped = { record: OfflineExamRecord | null; corrupt: boolean };

function unwrap(raw: unknown, attemptId: string): Unwrapped {
  if (raw === undefined || raw === null) return { record: null, corrupt: false };
  if (!isRecord(raw) || !validRecord(raw.record, attemptId) || raw.checksum !== checksumOf(raw.record)) {
    return { record: null, corrupt: true };
  }
  return { record: raw.record, corrupt: false };
}

export function newUpdateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
}

export interface ServerAttemptView {
  quiz: unknown;
  questionStates?: Record<string, OfflineQuestionState>;
  savedAnswers?: Record<string, OfflineAnswerValue>;
  answerVersions?: Record<string, number>;
  serverClockOffsetMs: number;
}

export class ExamOfflineStore {
  private readonly key: string;
  private readonly marker: string;
  private readonly kv: ExamKeyValue;
  private readonly markers: Pick<Storage, 'setItem' | 'removeItem' | 'getItem'> | null;
  private readonly makeUpdateId: () => string;
  private readonly clock: () => number;
  readonly userId: string;
  readonly attemptId: string;
  corruptionDetected = false;

  constructor(
    kv: ExamKeyValue,
    userId: string,
    attemptId: string,
    markers: Pick<Storage, 'setItem' | 'removeItem' | 'getItem'> | null = null,
    makeUpdateId: () => string = newUpdateId,
    clock: () => number = Date.now,
  ) {
    if (!userId || !attemptId) throw new Error('An exam attempt and signed-in student are required');
    this.kv = kv;
    this.userId = userId;
    this.attemptId = attemptId;
    this.markers = markers;
    this.makeUpdateId = makeUpdateId;
    this.clock = clock;
    this.key = `${RECORD_PREFIX}${attemptId}`;
    this.marker = `${MARKER_PREFIX}${attemptId}`;
  }

  // A damaged record is moved aside (kept for support), never silently used.
  private async quarantine(raw: unknown) {
    this.corruptionDetected = true;
    try {
      await this.kv.put(`${QUARANTINE_PREFIX}${this.attemptId}:${this.clock()}`, raw);
    } finally {
      await this.kv.delete(this.key);
    }
  }

  async load(): Promise<OfflineExamRecord | null> {
    const raw = await this.kv.get(this.key);
    const { record, corrupt } = unwrap(raw, this.attemptId);
    if (corrupt) {
      await this.quarantine(raw);
      return null;
    }
    // Another student's copy on a shared device is never shown or synced.
    if (!record || record.userId !== this.userId) return null;
    return record;
  }

  // Atomic read-modify-write. fn sees the current valid record (or null) and
  // returns the next one, or null to leave storage unchanged.
  private async mutate(fn: (current: OfflineExamRecord | null) => OfflineExamRecord | null): Promise<OfflineExamRecord | null> {
    let corruptRaw: unknown;
    let result: OfflineExamRecord | null = null;
    await this.kv.update(this.key, (raw) => {
      const { record, corrupt } = unwrap(raw, this.attemptId);
      if (corrupt) corruptRaw = raw;
      const current = record && record.userId === this.userId ? record : null;
      if (record && record.userId !== this.userId) {
        // Leave the other account's copy untouched.
        result = null;
        return raw;
      }
      const next = fn(current);
      result = next;
      if (!next) return corrupt ? undefined : raw;
      return wrap({ ...next, savedAt: this.clock() });
    });
    if (corruptRaw !== undefined) {
      this.corruptionDetected = true;
      await this.kv.put(`${QUARANTINE_PREFIX}${this.attemptId}:${this.clock()}`, corruptRaw);
    }
    if (result) this.markers?.setItem(this.marker, this.userId);
    return result;
  }

  // Merge the authoritative server view with local edits. Local edits that the
  // server has not confirmed yet (higher sequence than the server's confirmed
  // version) stay pending; everything else follows the server.
  async reconcileWithServer(server: ServerAttemptView): Promise<OfflineExamRecord> {
    const quiz = sanitizeExamQuiz(server.quiz);
    const serverStates = sanitizeQuestionStates(server.questionStates);
    const versions = isRecord(server.answerVersions) ? server.answerVersions : {};
    const saved = isRecord(server.savedAnswers) ? server.savedAnswers : {};
    const indexById = new Map(quiz.questions.map((question, index) => [question._id, index]));
    const next = await this.mutate((current) => {
      const answers: Record<string, OfflineAnswer> = {};
      let lastSeq = current?.lastSeq ?? 0;
      for (const version of Object.values(versions)) {
        if (isSeq(version)) lastSeq = Math.max(lastSeq, version);
      }
      for (const [questionId, value] of Object.entries(saved)) {
        const questionIndex = indexById.get(questionId);
        if (questionIndex === undefined || !isAnswerValue(value)) continue;
        const version = isSeq(versions[questionId]) ? versions[questionId] as number : 0;
        answers[questionId] = { questionId, questionIndex, value, seq: version, updateId: 'server', status: 'synced' };
      }
      for (const local of Object.values(current?.answers ?? {})) {
        if (!indexById.has(local.questionId)) continue;
        const version = isSeq(versions[local.questionId]) ? versions[local.questionId] as number : -1;
        if (local.status === 'pending' && local.seq > version) {
          answers[local.questionId] = local;
        } else if (local.status === 'rejected' && !answers[local.questionId]) {
          answers[local.questionId] = local;
        }
      }
      return {
        version: 1,
        attemptId: this.attemptId,
        userId: this.userId,
        savedAt: this.clock(),
        quiz,
        questionStates: { ...(current?.questionStates ?? {}), ...serverStates },
        serverClockOffsetMs: Number.isFinite(server.serverClockOffsetMs) ? server.serverClockOffsetMs : 0,
        currentIndex: Math.min(Math.max(0, current?.currentIndex ?? 0), Math.max(0, quiz.questions.length - 1)),
        lastSeq,
        answers,
        ...(current?.submission ? { submission: current.submission } : {}),
      };
    });
    if (!next) throw new Error('This exam is saved on this device for another account');
    return next;
  }

  // Persist one answer change immediately, with the next sequence number.
  async recordAnswer(questionId: string, questionIndex: number, value: OfflineAnswerValue): Promise<OfflineAnswer> {
    if (!isAnswerValue(value)) throw new Error('Invalid answer');
    let saved: OfflineAnswer | null = null;
    await this.mutate((current) => {
      if (!current) return null;
      const seq = current.lastSeq + 1;
      saved = { questionId, questionIndex, value, seq, updateId: this.makeUpdateId(), status: 'pending' };
      return { ...current, lastSeq: seq, answers: { ...current.answers, [questionId]: saved } };
    });
    if (!saved) throw new Error('The exam is not saved on this device yet');
    return saved;
  }

  // Only the exact update that was sent can be marked; a newer local edit to
  // the same question stays pending.
  async markAnswer(questionId: string, seq: number, status: Exclude<OfflineAnswerStatus, 'pending'>, reason?: string) {
    return this.mutate((current) => {
      const answer = current?.answers[questionId];
      if (!current || !answer || answer.seq !== seq || answer.status !== 'pending') return null;
      return {
        ...current,
        answers: { ...current.answers, [questionId]: { ...answer, status, ...(reason ? { reason } : {}) } },
      };
    });
  }

  async setQuestionState(questionId: string, state: OfflineQuestionState) {
    const clean = sanitizeQuestionStates({ [questionId]: state })[questionId];
    if (!clean) return null;
    return this.mutate((current) => current
      ? { ...current, questionStates: { ...current.questionStates, [questionId]: clean } }
      : null);
  }

  async setServerClockOffset(offsetMs: number) {
    if (!Number.isFinite(offsetMs)) return null;
    return this.mutate((current) => current ? { ...current, serverClockOffsetMs: offsetMs } : null);
  }

  async setCurrentIndex(index: number) {
    return this.mutate((current) => current && Number.isInteger(index) && index >= 0 && index < current.quiz.questions.length
      ? { ...current, currentIndex: index }
      : null);
  }

  async requestSubmission(automatic: boolean) {
    return this.mutate((current) => current
      ? { ...current, submission: current.submission ?? { requestedAt: this.clock(), automatic } }
      : null);
  }

  async pendingAnswers(): Promise<OfflineAnswer[]> {
    const record = await this.load();
    return Object.values(record?.answers ?? {})
      .filter((answer) => answer.status === 'pending')
      .sort((a, b) => a.seq - b.seq);
  }

  // Called only once the server confirms the attempt is submitted/closed.
  async remove() {
    await this.kv.delete(this.key);
    this.markers?.removeItem(this.marker);
  }
}

export function hasOfflineExamMarker(storage: Pick<Storage, 'getItem'> | null, attemptId: string): string | null {
  try {
    return storage?.getItem(`${MARKER_PREFIX}${attemptId}`) || null;
  } catch {
    return null;
  }
}

// Drop copies of exams that were abandoned long ago (never ones with
// unconfirmed answers younger than the limit).
export async function purgeStaleOfflineExams(kv: ExamKeyValue, now = Date.now()) {
  for (const key of await kv.keys()) {
    if (!key.startsWith(RECORD_PREFIX) && !key.startsWith(QUARANTINE_PREFIX)) continue;
    const raw = await kv.get(key);
    const savedAt = isRecord(raw) && isRecord(raw.record) && typeof raw.record.savedAt === 'number'
      ? raw.record.savedAt
      : null;
    const quarantinedAt = key.startsWith(QUARANTINE_PREFIX) ? Number(key.split(':').pop()) : null;
    const age = now - (savedAt ?? quarantinedAt ?? 0);
    if (age > OFFLINE_EXAM_MAX_AGE_MS) await kv.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Storage backends
// ---------------------------------------------------------------------------

export class MemoryKeyValue implements ExamKeyValue {
  readonly data = new Map<string, unknown>();
  async get(key: string) { return structuredCloneSafe(this.data.get(key)); }
  async update(key: string, fn: (current: unknown) => unknown) {
    const next = fn(structuredCloneSafe(this.data.get(key)));
    if (next === undefined) this.data.delete(key);
    else this.data.set(key, structuredCloneSafe(next));
    return next;
  }
  async put(key: string, value: unknown) { this.data.set(key, structuredCloneSafe(value)); }
  async delete(key: string) { this.data.delete(key); }
  async keys() { return [...this.data.keys()]; }
}

function structuredCloneSafe<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

const DB_NAME = 'eraedu-exam-offline';
const STORE = 'kv';

export class IndexedDbKeyValue implements ExamKeyValue {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private readonly factory: IDBFactory;

  constructor(factory: IDBFactory) {
    this.factory = factory;
  }

  static available(): boolean {
    try {
      return typeof indexedDB !== 'undefined' && indexedDB !== null;
    } catch {
      return false;
    }
  }

  private db(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const request = this.factory.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
        };
        request.onsuccess = () => {
          const db = request.result;
          // Another tab upgrading the schema must not be blocked by this one.
          db.onversionchange = () => { db.close(); this.dbPromise = null; };
          resolve(db);
        };
        request.onerror = () => { this.dbPromise = null; reject(request.error); };
        request.onblocked = () => { this.dbPromise = null; reject(new Error('Offline exam storage is blocked by another tab')); };
      });
    }
    return this.dbPromise;
  }

  private async run<T>(mode: IDBTransactionMode, body: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
    const db = await this.db();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      let result: T;
      body(tx.objectStore(STORE), (value) => { result = value; });
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Offline exam storage write was aborted'));
    });
  }

  get(key: string) {
    return this.run<unknown>('readonly', (store, done) => {
      const request = store.get(key);
      request.onsuccess = () => done(request.result);
    });
  }

  // get + put inside one read-write transaction: IndexedDB serializes these
  // across every tab of the origin, which makes sequence allocation atomic.
  update(key: string, fn: (current: unknown) => unknown) {
    return this.run<unknown>('readwrite', (store, done) => {
      const request = store.get(key);
      request.onsuccess = () => {
        let next: unknown;
        try {
          next = fn(request.result);
        } catch (error) {
          request.transaction?.abort();
          throw error;
        }
        if (next === request.result) { done(next); return; }
        if (next === undefined) store.delete(key);
        else store.put(next, key);
        done(next);
      };
    });
  }

  put(key: string, value: unknown) {
    return this.run<void>('readwrite', (store, done) => { store.put(value, key); done(undefined); });
  }

  delete(key: string) {
    return this.run<void>('readwrite', (store, done) => { store.delete(key); done(undefined); });
  }

  keys() {
    return this.run<string[]>('readonly', (store, done) => {
      const request = store.getAllKeys();
      request.onsuccess = () => done(request.result.map(String));
    });
  }
}

// IndexedDB when the browser offers it; otherwise memory only (the page then
// tells the student that answers are not protected against a refresh).
export function createExamKeyValue(): { kv: ExamKeyValue; durable: boolean } {
  if (IndexedDbKeyValue.available()) return { kv: new IndexedDbKeyValue(indexedDB), durable: true };
  return { kv: new MemoryKeyValue(), durable: false };
}
