import crypto from 'crypto';
import { supabase } from '../config/supabase';
import { explainProtectedDelete, requireAssessmentHistoryProtection } from './assessmentHistoryPolicy';
import { assertStudentEmailPolicy } from './authService';
import { aiService } from './aiService';
import { analyticsService, readAllRows, readRowsForIds } from './analyticsService';
import { canReleaseStudentResult } from './resultReleasePolicy';
import {
  finalResultMarks,
  finalResultPercentage,
  parseTeacherMarks,
  roundMarks,
  summarizeResults,
} from './resultMetrics';
import { teacherTimingSchemaError, legacyTeacherAttemptError } from './teacherTimingSchema';

interface QuizQuestion {
  text: string;
  options: string[];
  correctAnswer: number;
  difficulty: string;
  explanation?: string;
  timeLimit?: number;
  points?: number;
  questionType?: 'multipleChoice' | 'shortAnswer';
  answerText?: string;
}

const MIN_QUESTION_POINTS = 1;
const MAX_QUESTION_POINTS = 1000;

export function questionPoints(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_QUESTION_POINTS && value <= MAX_QUESTION_POINTS
    ? value
    : 1;
}

export function totalQuestionPoints(questions: Array<{ points?: unknown }>): number {
  return (Array.isArray(questions) ? questions : []).reduce((sum, question) => sum + questionPoints(question?.points), 0);
}

interface QuizData {
  title: string;
  description?: string;
  timeLimit?: number;
  // 'overall': one timer for the whole exam (timeLimit minutes) with free
  // navigation. 'perQuestion' (default): each question has its own timer.
  timingMode?: ExamTimingMode;
  scheduledStart?: string;
  // Scheduled exams only. 'commonDeadline' (default): everyone shares the
  // deadline scheduled start + duration. 'fullDuration': each student gets the
  // whole duration from their own start. joinDeadline: last moment a new
  // attempt may start (inclusive); null clears it.
  latePolicy?: LateJoinPolicy;
  joinDeadline?: string | null;
  courseId?: string;
  questions: QuizQuestion[];
  bankQuestionIds?: string[];
  cameraMonitoring?: boolean;
  violationLimit?: number;
}

export type ExamTimingMode = 'perQuestion' | 'overall';
// teacher_quizzes.timing_mode stores 'per_question' | 'overall'. Rows from
// before migration 038 have no value and keep per-question timing.
export const timingModeFromRow = (row: any): ExamTimingMode =>
  row?.timing_mode === 'overall' ? 'overall' : 'perQuestion';

export type LateJoinPolicy = 'fullDuration' | 'commonDeadline';
// teacher_quizzes.late_join_policy stores 'full_duration' | 'common_deadline'.
// Rows from before migration 040 keep the common deadline (old behaviour).
export const lateJoinPolicyFromRow = (row: any): LateJoinPolicy =>
  row?.late_join_policy === 'full_duration' ? 'fullDuration' : 'commonDeadline';

// The exam window in seconds, computed exactly like start_teacher_attempt:
// the exam time limit, or for per-question exams without one the sum of the
// question timers (60 s for a question without a time).
export function examWindowSeconds(timeLimitMinutes: unknown, questions: Array<{ timeLimit?: unknown }> | undefined): number {
  const minutes = Number(timeLimitMinutes);
  if (Number.isInteger(minutes) && minutes > 0) return minutes * 60;
  const total = (Array.isArray(questions) ? questions : []).reduce((sum: number, q) => {
    const sec = Number(q?.timeLimit);
    return sum + (Number.isInteger(sec) && sec >= 1 && sec <= 86400 ? sec : 60);
  }, 0);
  return Math.max(60, total || 1800);
}

function quizCreationId(teacherId: string, requestKey?: string): string | undefined {
  if (requestKey === undefined) return undefined;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)) {
    throw Object.assign(new Error('Idempotency-Key must be a valid UUID.'), { statusCode: 400 });
  }
  // The existing exam primary key is the cross-process uniqueness boundary.
  // Scope each operation to its authenticated creator; do not use a rotating
  // JWT secret or in-memory cache. No additional database schema is required.
  const bytes = crypto.createHash('sha256').update(`eraedu:exam-create:v1:${teacherId}:${requestKey.toLowerCase()}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function findCreatedQuiz(teacherId: string, creationId?: string) {
  if (!creationId) return null;
  const { data, error } = await supabase.from('teacher_quizzes').select('*')
    .eq('id', creationId).eq('teacher_id', teacherId).maybeSingle();
  if (error) throw Object.assign(new Error('Unable to confirm the exam save. Retry the same request.'), { statusCode: 503 });
  return data;
}

async function createdQuizResponse(quiz: any) {
  let courseTitle = 'Unknown Course';
  // Failure of this display-only lookup must not turn a committed create
  // into an apparent save failure and encourage another creation.
  try {
    const { data: course } = await supabase.from('courses').select('title').eq('id', quiz.course_id).single();
    if (course?.title) courseTitle = course.title;
  } catch { /* The saved exam remains the authoritative result. */ }
  const questions = Array.isArray(quiz.questions) ? quiz.questions : [];
  return {
    _id: quiz.id, title: quiz.title, description: quiz.description,
    courseId: quiz.course_id, courseTitle, timeLimit: quiz.time_limit, timingMode: timingModeFromRow(quiz),
    totalMarks: totalQuestionPoints(questions),
    questions, accessCode: quiz.access_code,
    scheduledStart: quiz.scheduled_start, cameraMonitoring: quiz.camera_monitoring !== false,
    latePolicy: lateJoinPolicyFromRow(quiz), joinDeadline: quiz.join_deadline ?? null,
    violationLimit: quiz.violation_limit ?? 3, createdAt: quiz.created_at,
  };
}

// PostgREST returns 42703 / "column ... does not exist" when a referenced
// column is missing. Match the named column, never every 42703 error.
function isMissingColumnError(err: any, column: string): boolean {
  if (!err) return false;
  const msg: string = err.message || '';
  const details: string = err.details || '';
  const haystack = `${msg} ${details}`.toLowerCase();
  return (
    ((err.code === '42703' || err.code === 'PGRST204') && new RegExp(`\\b${column}\\b`).test(haystack)) ||
    haystack.includes(`column "${column}"`) ||
    haystack.includes(`'${column}' column`) ||
    haystack.includes(`column ${column} does not exist`) ||
    haystack.includes(`could not find the '${column}'`)
  );
}

function requireExamSettingsSchema(error: any): void {
  if (isMissingColumnError(error, 'timing_mode')) {
    throw Object.assign(new Error('Whole-exam timing is not set up in the database yet. Apply backend/migrations/038_exam_timing_mode.sql before saving this exam.'), { statusCode: 503 });
  }
  if (['late_join_policy', 'join_deadline'].some(column => isMissingColumnError(error, column))) {
    throw Object.assign(new Error('The joining policy is not set up in the database yet. Apply backend/migrations/040_exam_late_join_policy.sql before saving this exam.'), { statusCode: 503 });
  }
  if (error?.code === '23514' && /join_deadline/.test(String(error.message || ''))) {
    throw Object.assign(new Error('The last joining time cannot be before the scheduled start time.'), { statusCode: 400 });
  }
  if (['camera_monitoring', 'course_id', 'violation_limit'].some(column => isMissingColumnError(error, column))) {
    throw Object.assign(new Error('Exam settings storage is unavailable. Apply backend/migrations/016_complete_teacher_quiz_schema.sql before saving this exam.'), { statusCode: 503 });
  }
}

type PersistedViolation = { type: string; timestamp: string; details?: unknown; eventId?: string; severity?: string; detectionMethod?: string };
async function persistedViolationsForAttempts(attemptIds: string[]): Promise<Map<string, PersistedViolation[]>> {
  const result = new Map<string, PersistedViolation[]>();
  if (!attemptIds.length) return result;
  const { data, error } = await supabase.from('cheating_violations')
    // Match the single-attempt review reader: historical rows can predate
    // event_id, which is required for retrying new WRITES, not reading events.
    // Select all available fields so current schemas retain their event IDs.
    .select('*')
    .in('quiz_attempt_id', attemptIds).order('timestamp', { ascending: true });
  if (error || !Array.isArray(data)) {
    // Never replace unavailable monitoring records with a factual zero count.
    throw Object.assign(new Error('Submission monitoring records could not be loaded. Please retry or contact an administrator.'), { statusCode: 503 });
  }
  for (const event of data) {
    const events = result.get(event.quiz_attempt_id) || [];
    events.push({ type: event.violation_type || 'unknown', timestamp: event.timestamp, details: event.details, eventId: event.event_id || undefined, severity: event.severity || 'low', detectionMethod: event.detection_method || 'unknown' });
    result.set(event.quiz_attempt_id, events);
  }
  return result;
}

const MAX_TITLE_LEN = 200;
const MAX_DESCRIPTION_LEN = 2000;

// Every attempt receives a stable, server-derived variant. It changes the
// order of questions and multiple-choice options for different students,
// while remaining identical if a student refreshes or resumes the attempt.
// We retain the original question id so submissions can still be graded
// authoritatively by the server.
function stableShuffle<T>(items: T[], seed: string): T[] {
  const result = [...items];
  let counter = 0;
  for (let index = result.length - 1; index > 0; index -= 1) {
    const digest = crypto.createHash('sha256').update(`${seed}:${counter++}`).digest();
    const target = digest.readUInt32BE(0) % (index + 1);
    [result[index], result[target]] = [result[target], result[index]];
  }
  return result;
}

function questionOrderForAttempt(questionCount: number, attemptId: string): number[] {
  return stableShuffle(Array.from({ length: questionCount }, (_, index) => index), `${attemptId}:questions`);
}

export function optionOrderForAttempt(optionCount: number, attemptId: string, questionIndex: number): number[] {
  return stableShuffle(Array.from({ length: optionCount }, (_, index) => index), `${attemptId}:question:${questionIndex}:options`);
}

type SubmittedAttemptAnswer = { questionId: string; selectedAnswer: number | string };

export interface SavedAttemptAnswer {
  questionId: string;
  // Multiple-choice answers are always saved as the canonical option index.
  // Short answers remain text for teacher review and are never auto-graded.
  selectedAnswer: number | string | null;
  isCorrect: boolean | null;
  questionType?: 'multipleChoice' | 'shortAnswer';
  awardedPoints?: number | null;
  manuallyGraded?: boolean;
  answerVersion: 2;
}

export function isShortAnswerQuizQuestion(question: Partial<QuizQuestion> | null | undefined): boolean {
  if (!question) return false;
  return question.questionType === 'shortAnswer' || !Array.isArray(question.options) || question.options.length === 0;
}

// Teacher-only suggestion for a multiple-choice answer: full points for the
// key option, otherwise 0. It is never stored as a grade and never sent to a
// student; the teacher must review and save it like any other mark. Short
// answers are never auto-graded (always null).
export function autoGradeMcqPoints(
  question: Partial<QuizQuestion> | null | undefined,
  answer: Pick<SavedAttemptAnswer, 'selectedAnswer'> | null | undefined,
): number | null {
  if (!question || isShortAnswerQuizQuestion(question)) return null;
  const key = question.correctAnswer;
  if (typeof key !== 'number' || !Number.isInteger(key) || key < 0) return null;
  const selected = answer?.selectedAnswer;
  return typeof selected === 'number' && selected === key ? questionPoints(question.points) : 0;
}

export interface AttemptScoringSummary {
  totalQuestions: number;
  mcqCount: number;
  mcqScore: number;
  mcqMaxScore: number;
  mcqGradedCount: number;
  mcqAwardedScore: number | null;
  shortAnswerCount: number;
  shortAnswerMaxScore: number;
  shortAnswerGradedCount: number;
  shortAnswerScore: number | null;
  gradedQuestionCount: number;
  awardedMarksTotal: number | null;
  hasShortAnswers: boolean;
  totalMaxScore: number;
}

export function summarizeAttemptScoring(
  questions: QuizQuestion[],
  answers: SavedAttemptAnswer[],
  attempt?: { score?: unknown; max_score?: unknown },
): AttemptScoringSummary {
  const safeQuestions = Array.isArray(questions) ? questions : [];
  const safeAnswers = Array.isArray(answers) ? answers : [];
  let mcqCount = 0;
  let mcqMaxScore = 0;
  let mcqGradedCount = 0;
  let mcqAwardedTotal = 0;
  let shortAnswerCount = 0;
  let shortAnswerMaxScore = 0;
  let shortAnswerGradedCount = 0;
  let shortAnswerAwardedTotal = 0;

  safeQuestions.forEach((question, qIndex) => {
    const pts = questionPoints(question?.points);
    const answer = safeAnswers.find((entry) => entry?.questionId?.endsWith(`-q${qIndex}`));
    const hasAwarded = typeof answer?.awardedPoints === 'number' && Number.isFinite(answer.awardedPoints) && answer.awardedPoints >= 0;
    if (isShortAnswerQuizQuestion(question)) {
      shortAnswerCount += 1;
      shortAnswerMaxScore += pts;
      if (hasAwarded) {
        shortAnswerGradedCount += 1;
        shortAnswerAwardedTotal += answer!.awardedPoints!;
      }
      return;
    }
    mcqCount += 1;
    mcqMaxScore += pts;
    if (hasAwarded) {
      mcqGradedCount += 1;
      mcqAwardedTotal += answer!.awardedPoints!;
    }
  });

  const computedMax = mcqMaxScore + shortAnswerMaxScore;
  const fallbackMax = Number(attempt?.max_score) || 0;
  const gradedQuestionCount = mcqGradedCount + shortAnswerGradedCount;
  const mcqAwardedScore = mcqGradedCount > 0 ? roundMarks(mcqAwardedTotal) : null;
  const shortAnswerScore = shortAnswerGradedCount > 0 ? roundMarks(shortAnswerAwardedTotal) : null;
  const awardedMarksTotal = gradedQuestionCount > 0 ? roundMarks(mcqAwardedTotal + shortAnswerAwardedTotal) : null;

  return {
    totalQuestions: safeQuestions.length,
    mcqCount,
    mcqScore: mcqAwardedScore ?? 0,
    mcqMaxScore,
    mcqGradedCount,
    mcqAwardedScore,
    shortAnswerCount,
    shortAnswerMaxScore,
    shortAnswerGradedCount,
    shortAnswerScore,
    gradedQuestionCount,
    awardedMarksTotal,
    hasShortAnswers: shortAnswerCount > 0,
    totalMaxScore: safeQuestions.length > 0 ? computedMax : fallbackMax,
  };
}

export function resolveAttemptMarks(
  attempt: {
    teacher_marks?: unknown;
    teacher_grade?: unknown;
    max_score?: unknown;
    total_questions?: unknown;
    score?: unknown;
    answers?: unknown;
    topic_id?: unknown;
    status?: string;
  },
  questions: QuizQuestion[],
  reviewAnswers: SavedAttemptAnswer[],
): {
  isGraded: boolean;
  obtainedMarks: number | null;
  maxScore: number;
  totalQuestions: number;
  gradedQuestionCount: number;
  scoring: AttemptScoringSummary;
} {
  const scoring = summarizeAttemptScoring(questions, reviewAnswers, attempt);
  const maxScore = Number(attempt.max_score) > 0 ? roundMarks(Number(attempt.max_score)) : scoring.totalMaxScore;
  const totalQuestions = questions.length > 0 ? questions.length : Number(attempt.total_questions || 0);

  if (attempt.topic_id) {
    const obtained = typeof attempt.score === 'number' && Number.isFinite(attempt.score) ? roundMarks(attempt.score) : 0;
    return {
      isGraded: attempt.status === 'completed',
      obtainedMarks: attempt.status === 'completed' ? obtained : null,
      maxScore,
      totalQuestions,
      gradedQuestionCount: scoring.gradedQuestionCount,
      scoring,
    };
  }

  const parsedTeacherMarks = parseTeacherMarks(attempt.teacher_marks);
  const hasTeacherGradeValue = typeof attempt.teacher_grade === 'number' && Number.isFinite(attempt.teacher_grade);
  const isGraded = parsedTeacherMarks !== null || hasTeacherGradeValue;

  if (!isGraded) {
    return {
      isGraded: false,
      obtainedMarks: null,
      maxScore,
      totalQuestions,
      gradedQuestionCount: scoring.gradedQuestionCount,
      scoring,
    };
  }

  let obtainedMarks: number;
  if (parsedTeacherMarks !== null) {
    obtainedMarks = parsedTeacherMarks;
  } else if (scoring.awardedMarksTotal !== null) {
    obtainedMarks = scoring.awardedMarksTotal;
  } else {
    obtainedMarks = maxScore > 0 ? roundMarks((Number(attempt.teacher_grade) / 100) * maxScore) : 0;
  }

  return {
    isGraded: true,
    obtainedMarks,
    maxScore,
    totalQuestions,
    gradedQuestionCount: scoring.gradedQuestionCount,
    scoring,
  };
}

function submissionError(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function questionIndexFromId(questionId: unknown, quizId: string): number {
  if (typeof questionId !== 'string') throw submissionError('Each answer must include a question ID');
  const marker = questionId.lastIndexOf('-q');
  if (marker < 1 || questionId.slice(0, marker) !== quizId) {
    throw submissionError('Answer question ID does not belong to this quiz');
  }
  const suffix = questionId.slice(marker + 2);
  if (!/^\d+$/.test(suffix)) throw submissionError('Answer question ID is invalid');
  return Number(suffix);
}

// Convert the browser's displayed option position to the canonical question
// option index exactly once. Teacher-assigned exams are NEVER auto-graded;
// answers are stored with isCorrect = null until the teacher assigns marks.
export function normalizeAttemptAnswers(
  quizId: string,
  attemptId: string,
  questions: QuizQuestion[],
  submittedAnswers: SubmittedAttemptAnswer[],
): { answers: SavedAttemptAnswer[]; score: number } {
  if (!Array.isArray(submittedAnswers)) throw submissionError('Answers must be an array');

  const answeredQuestions = new Set<number>();
  const answers = submittedAnswers.map((answer) => {
    if (!answer || typeof answer !== 'object') throw submissionError('Each answer must be an object');
    const questionIndex = questionIndexFromId(answer.questionId, quizId);
    const question = questions[questionIndex];
    if (!question) throw submissionError('Answer references an unknown question');
    if (answeredQuestions.has(questionIndex)) throw submissionError('Each question can only be answered once');
    answeredQuestions.add(questionIndex);

    const isShortAnswer = isShortAnswerQuizQuestion(question);
    if (isShortAnswer) {
      if (typeof answer.selectedAnswer !== 'string') {
        throw submissionError('Short-answer responses must be text');
      }
      return {
        questionId: `${quizId}-q${questionIndex}`,
        selectedAnswer: answer.selectedAnswer,
        isCorrect: null,
        questionType: 'shortAnswer' as const,
        answerVersion: 2 as const,
      };
    }

    // Do not coerce browser input: `null`, booleans, empty strings, and
    // numeric-looking strings otherwise become valid option zero/one values.
    // The JSON API for an MCQ accepts an integer display position only.
    if (typeof answer.selectedAnswer !== 'number') {
      throw submissionError('Selected option must be an integer');
    }
    const displayedOptionIndex = answer.selectedAnswer;
    // -1 is the browser's explicit unanswered sentinel.
    if (displayedOptionIndex === -1) {
      return {
        questionId: `${quizId}-q${questionIndex}`,
        selectedAnswer: null,
        isCorrect: null,
        questionType: 'multipleChoice' as const,
        answerVersion: 2 as const,
      };
    }
    if (!Number.isInteger(displayedOptionIndex) || displayedOptionIndex < 0 || displayedOptionIndex >= question.options.length) {
      throw submissionError('Selected option is out of range');
    }

    const selectedAnswer = optionOrderForAttempt(question.options.length, attemptId, questionIndex)[displayedOptionIndex];
    return {
      questionId: `${quizId}-q${questionIndex}`,
      selectedAnswer,
      isCorrect: null,
      questionType: 'multipleChoice' as const,
      answerVersion: 2 as const,
    };
  });

  return { answers, score: 0 };
}

// Older attempts saved the displayed option position. Normalize them only in
// review responses so historic teacher views remain accurate without trusting
// the browser or rewriting assessment records. Preserves teacher-assigned marks
// for every question and never auto-marks right or wrong.
export function answersForReview(attempt: { id: string; answers?: any[] }, quiz: { id: string; questions?: QuizQuestion[] }): SavedAttemptAnswer[] {
  const questions = quiz.questions || [];
  return (Array.isArray(attempt.answers) ? attempt.answers : []).map((answer: any) => {
    try {
      const questionIndex = questionIndexFromId(answer?.questionId, quiz.id);
      const question = questions[questionIndex];
      if (!question) throw submissionError('Unknown question', 400);

      const hasAwardedPoints = typeof answer?.awardedPoints === 'number' && Number.isFinite(answer.awardedPoints) && answer.awardedPoints >= 0;
      const awardedFields = hasAwardedPoints
        ? { awardedPoints: roundMarks(answer.awardedPoints), manuallyGraded: true }
        : {};
      const isShortAnswer = isShortAnswerQuizQuestion(question);
      if (isShortAnswer) {
        const rawText = typeof answer?.selectedAnswer === 'string' ? answer.selectedAnswer : null;
        return {
          questionId: `${quiz.id}-q${questionIndex}`,
          selectedAnswer: rawText,
          isCorrect: null,
          questionType: 'shortAnswer' as const,
          ...awardedFields,
          answerVersion: 2 as const,
        };
      }

      let selectedAnswer: number | null = null;
      if (answer?.answerVersion === 2) {
        selectedAnswer = typeof answer?.selectedAnswer === 'number' && Number.isInteger(answer.selectedAnswer)
          ? answer.selectedAnswer
          : null;
      } else {
        const displayedOptionIndex = Number(answer?.selectedAnswer);
        selectedAnswer = Number.isInteger(displayedOptionIndex) && displayedOptionIndex >= 0 && displayedOptionIndex < question.options.length
          ? optionOrderForAttempt(question.options.length, attempt.id, questionIndex)[displayedOptionIndex]
          : null;
      }
      return {
        questionId: `${quiz.id}-q${questionIndex}`,
        selectedAnswer,
        isCorrect: null,
        questionType: 'multipleChoice' as const,
        ...awardedFields,
        answerVersion: 2 as const,
      };
    } catch {
      return { questionId: String(answer?.questionId ?? ''), selectedAnswer: null, isCorrect: null, answerVersion: 2 };
    }
  });
}

type TeacherAttemptState = Record<string, {
  activatedAt?: string;
  deadlineAt?: string;
  answer?: SavedAttemptAnswer;
  // Highest client answer sequence the server accepted (migration 039).
  answerSeq?: number;
}>;

// Offline-synced answers carry a per-attempt sequence that only grows. The
// server keeps the highest accepted one per question and ignores older ones.
export const MAX_CLIENT_ANSWER_SEQ = 999_999_999_999_999;

export function isValidClientAnswerSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_CLIENT_ANSWER_SEQ;
}

function answerSeqOf(entry: { answerSeq?: unknown } | undefined): number | null {
  const value = entry?.answerSeq;
  return isValidClientAnswerSeq(value) ? value : null;
}

type TeacherQuizSnapshot = {
  id?: string;
  teacher_id?: string | null;
  title?: string;
  description?: string;
  course_id?: string | null;
  time_limit?: number | null;
  scheduled_start?: string | null;
  camera_monitoring?: boolean | null;
  violation_limit?: number | null;
  timing_mode?: string | null;
  late_join_policy?: string | null;
  join_deadline?: string | null;
  // Set by start_teacher_attempt (migration 040): this attempt's own final
  // deadline, fixed on the server clock when the attempt started.
  attempt_deadline_at?: string | null;
  questions?: QuizQuestion[];
};

function teacherAttemptError(error: any): never {
  const migrationError = teacherTimingSchemaError(error);
  if (migrationError) throw migrationError;
  const message = String(error?.message || 'Teacher exam request failed');
  if (message === 'Course access is unavailable') {
    throw Object.assign(new Error('Ask your teacher to confirm the course linked to this exam and your enrollment. Join it from My Courses using its 6-character course code, then retry the 4-digit exam code.'), { statusCode: 403 });
  }
  if (message === 'Exam is unavailable') {
    throw Object.assign(new Error('This exam is currently unavailable or inactive. Please check with your teacher.'), { statusCode: 403 });
  }
  if (message === 'Exam has not started') {
    throw Object.assign(new Error('This exam has not started yet. Please wait until the scheduled start time.'), { statusCode: 403 });
  }
  if (message === 'Joining period has ended') {
    throw Object.assign(new Error('The joining period for this exam has ended, so new attempts are no longer accepted. Please contact your teacher.'), { statusCode: 409 });
  }
  if (message === 'Exam has expired') {
    throw Object.assign(new Error('This exam has expired and is no longer accepting submissions.'), { statusCode: 409 });
  }
  if (message === 'Course is not published') {
    throw Object.assign(new Error('This exam\'s course is not published yet, so the exam cannot be started. Ask your teacher to publish the course, then retry the exam code.'), { statusCode: 403 });
  }
  if (message === 'Each question can only be answered once') {
    throw Object.assign(new Error('This question has already been answered. Reload the exam to continue.'), { statusCode: 409 });
  }
  if (message === 'Exam has no questions') {
    throw Object.assign(new Error('This exam has no questions yet. Please contact your teacher.'), { statusCode: 400 });
  }
  if (message === 'Student account is unavailable') {
    throw Object.assign(new Error('Your student account is currently unavailable. Please contact an administrator.'), { statusCode: 403 });
  }
  const statusCode = /already submitted|deadline|expired/i.test(message) ? 409
    : /unavailable|not enrolled|has not started|student account/i.test(message) ? 403
    : /not found/i.test(message) ? 404
    : /out of range|must be|does not belong|not been activated|invalid/i.test(message) ? 400
    : 500;
  throw Object.assign(new Error(message), { statusCode });
}

function snapshotForAttempt(attempt: any): TeacherQuizSnapshot {
  const snapshot = attempt?.teacher_quiz_snapshot;
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.questions)) {
    throw legacyTeacherAttemptError();
  }
  return snapshot as TeacherQuizSnapshot;
}

// Only this formatter reads the server snapshot. It removes answer keys and
// turns stored canonical option IDs back into the student-specific display
// positions. The browser never receives correctAnswer, answerText, or score.
function publicTeacherAttempt(attempt: any) {
  const snapshot = snapshotForAttempt(attempt);
  const quizId = String(attempt.quiz_id || snapshot.id || '');
  const questions = snapshot.questions || [];
  if (!quizId || !questions.length) {
    throw Object.assign(new Error('This exam is missing its immutable question snapshot.'), { statusCode: 503 });
  }
  const state = (attempt.teacher_question_state && typeof attempt.teacher_question_state === 'object'
    ? attempt.teacher_question_state
    : {}) as TeacherAttemptState;
  const savedAnswers: Record<string, number | string> = {};
  const questionStates: Record<string, { activatedAt?: string; deadlineAt?: string }> = {};
  const answerVersions: Record<string, number> = {};

  for (let questionIndex = 0; questionIndex < questions.length; questionIndex += 1) {
    const questionId = `${quizId}-q${questionIndex}`;
    const entry = state[questionId];
    if (entry?.activatedAt || entry?.deadlineAt) {
      questionStates[questionId] = {
        ...(entry.activatedAt ? { activatedAt: entry.activatedAt } : {}),
        ...(entry.deadlineAt ? { deadlineAt: entry.deadlineAt } : {}),
      };
    }
    const confirmedSeq = answerSeqOf(entry);
    if (confirmedSeq !== null) answerVersions[questionId] = confirmedSeq;
    const saved = entry?.answer;
    if (!saved || saved.selectedAnswer === null || saved.selectedAnswer === undefined) continue;
    const isShortAnswer = saved.questionType === 'shortAnswer'
      || questions[questionIndex].questionType === 'shortAnswer'
      || !questions[questionIndex].options?.length;
    if (isShortAnswer) {
      if (typeof saved.selectedAnswer === 'string' && saved.selectedAnswer.length > 0) {
        savedAnswers[questionId] = saved.selectedAnswer;
      }
      continue;
    }
    if (typeof saved.selectedAnswer === 'number') {
      const displayIndex = optionOrderForAttempt(
        questions[questionIndex].options?.length || 0,
        String(attempt.id),
        questionIndex,
      ).indexOf(saved.selectedAnswer);
      if (displayIndex >= 0) savedAnswers[questionId] = displayIndex;
    }
  }

  return {
    attemptId: attempt.id,
    status: attempt.status,
    serverNow: attempt.serverNow || attempt.server_now,
    autoSubmitted: attempt.auto_submitted === true,
    submissionReason: attempt.submission_reason || null,
    questionStates,
    savedAnswers,
    answerVersions,
    quiz: {
      _id: quizId,
      title: snapshot.title || 'Exam',
      description: snapshot.description || '',
      courseId: snapshot.course_id || null,
      timeLimit: Number(snapshot.time_limit || 0),
      timingMode: timingModeFromRow(snapshot),
      totalPoints: totalQuestionPoints(questions),
      cameraMonitoring: snapshot.camera_monitoring !== false,
      violationLimit: Number(snapshot.violation_limit || 3),
      questions: questionOrderForAttempt(questions.length, String(attempt.id)).map((questionIndex) => {
        const question = questions[questionIndex];
        const optionOrder = optionOrderForAttempt(question.options?.length || 0, String(attempt.id), questionIndex);
        return {
          _id: `${quizId}-q${questionIndex}`,
          text: question.text,
          options: optionOrder.map((optionIndex) => question.options[optionIndex]),
          difficulty: question.difficulty,
          questionType: question.questionType,
          timeLimit: question.timeLimit,
          points: questionPoints(question.points),
        };
      }),
    },
  };
}

// Review must use the same immutable question/options variant that was used
// for grading. Live quiz edits are only a legacy fallback.
export function reviewQuizForAttempt(attempt: any, liveQuiz: any) {
  const snapshot = attempt?.teacher_quiz_snapshot;
  if (snapshot && typeof snapshot === 'object' && Array.isArray(snapshot.questions)) {
    return {
      id: String(snapshot.id || attempt.quiz_id),
      title: snapshot.title || liveQuiz?.title || 'Exam',
      description: snapshot.description || liveQuiz?.description || '',
      // Snapshot ownership is evidence of who authored the exam variant, not
      // an authorization grant. Course reassignment can change the live quiz
      // owner, and that current owner is the only teacher who may review it.
      teacher_id: liveQuiz?.teacher_id ?? snapshot.teacher_id,
      camera_monitoring: snapshot.camera_monitoring ?? liveQuiz?.camera_monitoring,
      violation_limit: snapshot.violation_limit ?? liveQuiz?.violation_limit ?? 3,
      questions: snapshot.questions as QuizQuestion[],
    };
  }
  return liveQuiz;
}

async function teacherAttemptAction(
  studentId: string,
  attemptId: string,
  action: 'read' | 'activate' | 'answer' | 'submit',
  questionId?: string,
  answers?: SavedAttemptAnswer[],
) {
  const { data, error } = await supabase.rpc('teacher_attempt_action', {
    p_student_id: studentId,
    p_attempt_id: attemptId,
    p_action: action,
    p_question_id: questionId || null,
    p_answers: answers || [],
  });
  if (error || !data) teacherAttemptError(error || new Error('Teacher exam request returned no attempt'));
  return data as any;
}

function isMissingFunctionError(err: any, fnName: string): boolean {
  if (!err) return false;
  const haystack = `${err.message || ''} ${err.details || ''}`.toLowerCase();
  return (
    err.code === '42883' ||
    err.code === 'PGRST202' ||
    haystack.includes(fnName.toLowerCase())
  );
}

// Automatically submit expired in-progress teacher attempts without auto-grading
// so teachers always see timed-out submissions and can grade saved answers.
export async function finalizeExpiredTeacherAttempts(options: {
  quizIds?: string[];
  studentId?: string;
} = {}): Promise<number> {
  if (typeof (supabase as any).rpc !== 'function') return 0;
  const quizIds = Array.isArray(options.quizIds) && options.quizIds.length > 0 ? options.quizIds : null;
  const studentId = typeof options.studentId === 'string' && options.studentId.trim() ? options.studentId.trim() : null;
  try {
    const { data, error } = await supabase.rpc('finalize_expired_teacher_attempts', {
      p_quiz_ids: quizIds,
      p_student_id: studentId,
    });
    if (!error) return typeof data === 'number' ? data : 0;
    if (!isMissingFunctionError(error, 'finalize_expired_teacher_attempts')) {
      return 0;
    }
  } catch {
    return 0;
  }

  // Fallback before migration 041/036 RPC is applied in Supabase: finalize
  // expired in-progress teacher attempts safely with zero auto-grading.
  try {
    let query = supabase
      .from('quiz_attempts')
      .select('id, quiz_id, user_id, topic_id, started_at, teacher_quiz_snapshot, teacher_question_state')
      .eq('status', 'in-progress');
    if (quizIds) query = query.in('quiz_id', quizIds);
    if (studentId) query = query.eq('user_id', studentId);
    const { data: activeAttempts, error } = await query;
    if (error || !Array.isArray(activeAttempts) || activeAttempts.length === 0) return 0;

    const nowMs = Date.now();
    let finalized = 0;
    for (const row of activeAttempts) {
      if (row.topic_id || !row.teacher_quiz_snapshot || !Array.isArray(row.teacher_quiz_snapshot.questions)) continue;
      const snapshot = row.teacher_quiz_snapshot as TeacherQuizSnapshot;
      const questions = snapshot.questions || [];
      const minutes = Number(snapshot.time_limit || 0);
      const windowMs = Number.isFinite(minutes) && minutes > 0
        ? minutes * 60_000
        : Math.max(60, questions.reduce((sum, q) => {
            const sec = Number(q?.timeLimit);
            return sum + (Number.isInteger(sec) && sec >= 1 && sec <= 86400 ? sec : 60);
          }, 0)) * 1000;

      const deadlines: number[] = [];
      const storedDeadline = snapshot.attempt_deadline_at ? Date.parse(snapshot.attempt_deadline_at) : NaN;
      // Migration 040: the attempt's own deadline, fixed when it started,
      // never later than its start + duration.
      if (!Number.isNaN(storedDeadline)) deadlines.push(storedDeadline);
      if (row.started_at && !Number.isNaN(Date.parse(row.started_at))) {
        deadlines.push(Date.parse(row.started_at) + windowMs);
      }
      if (Number.isNaN(storedDeadline) && snapshot.scheduled_start && !Number.isNaN(Date.parse(snapshot.scheduled_start))) {
        deadlines.push(Date.parse(snapshot.scheduled_start) + windowMs);
      }
      if (!deadlines.length || nowMs < Math.min(...deadlines)) continue;

      const state = (row.teacher_question_state && typeof row.teacher_question_state === 'object'
        ? row.teacher_question_state
        : {}) as TeacherAttemptState;
      const materialized: SavedAttemptAnswer[] = questions.map((question, qIndex) => {
        const qId = `${row.quiz_id}-q${qIndex}`;
        const saved = state[qId]?.answer;
        const isShort = isShortAnswerQuizQuestion(question);
        return {
          questionId: qId,
          selectedAnswer: saved?.selectedAnswer ?? null,
          isCorrect: null,
          questionType: isShort ? 'shortAnswer' : 'multipleChoice',
          answerVersion: 2,
        };
      });
      const completedAt = new Date(nowMs).toISOString();
      const { error: updateErr } = await supabase
        .from('quiz_attempts')
        .update({
          status: 'completed',
          completed_at: completedAt,
          answers: materialized,
          score: 0,
          max_score: totalQuestionPoints(questions),
          total_questions: questions.length,
          auto_submitted: true,
          submission_reason: 'time_expired',
          teacher_answers_finalized_at: completedAt,
        })
        .eq('id', row.id)
        .eq('status', 'in-progress');
      if (!updateErr) finalized += 1;
    }
    return finalized;
  } catch {
    return 0;
  }
}
const MAX_QUESTIONS = 200;
// Per-question timer bounds (seconds), set by the teacher on each question.
const MIN_QUESTION_SECONDS = 10;
const MAX_QUESTION_SECONDS = 3600;
const MAX_QUESTION_TEXT_LEN = 2000;
const MAX_OPTION_LEN = 500;
const MAX_OPTIONS = 10;

export function snapshotBankQuestion(row: any): QuizQuestion {
  const questionType = row.question_type || 'multipleChoice';
  if (questionType !== 'multipleChoice' && questionType !== 'shortAnswer') {
    throw submissionError('Selected bank question has an unsupported type');
  }
  const options = row.options;
  if (questionType === 'multipleChoice' && (
    !Array.isArray(options) || options.length < 2 || options.length > MAX_OPTIONS ||
    options.some((option: unknown) => typeof option !== 'string' || !option.trim()) ||
    !Number.isInteger(row.correct_answer) || row.correct_answer < 0 || row.correct_answer >= options.length
  )) {
    throw submissionError('Selected bank question has incompatible options or answer');
  }
  return {
    text: row.content || row.question_text,
    options: questionType === 'shortAnswer' ? [] : [...options],
    correctAnswer: questionType === 'shortAnswer' ? -1 : row.correct_answer,
    questionType,
    answerText: questionType === 'shortAnswer' ? String(row.correct_answers?.[0] || '') : undefined,
    difficulty: row.difficulty || 'Medium',
    explanation: row.explanation || row.hint || '',
    timeLimit: Number.isInteger(row.time_limit) && row.time_limit > 0 ? row.time_limit : 60,
    points: questionPoints(row.points),
  };
}

function sanitizeQuizQuestion(question: QuizQuestion): QuizQuestion {
  const isShortAnswer = question.questionType === 'shortAnswer';
  return {
    ...question,
    ...(isShortAnswer ? { options: [], correctAnswer: -1, questionType: 'shortAnswer' as const } : {}),
    points: questionPoints(question.points),
  };
}
type TopicSnapshotQuestion = {
  id: string;
  text: string;
  options: string[];
  correctAnswer: number;
  difficulty: string;
  timeLimit: number;
  points: number;
};

function topicSnapshotQuestion(row: any): TopicSnapshotQuestion {
  if (!row?.id || typeof (row.content || row.question_text) !== 'string' || !(row.content || row.question_text).trim()) {
    throw submissionError('Topic question has no usable text');
  }
  const question = snapshotBankQuestion(row);
  if (question.questionType !== 'multipleChoice') throw submissionError('Topic exam requires multiple-choice questions');
  return {
    id: row.id,
    text: question.text,
    options: question.options,
    correctAnswer: question.correctAnswer,
    difficulty: question.difficulty,
    timeLimit: question.timeLimit || 60,
    points: questionPoints(question.points),
  };
}

function topicRemainingSeconds(attempt: { started_at: string; answers?: any[] }, question: TopicSnapshotQuestion, overallMinutes?: number | null) {
  const lastAnswer = Array.isArray(attempt.answers) ? attempt.answers[attempt.answers.length - 1] : null;
  const activatedAt = new Date(lastAnswer?.answeredAt || attempt.started_at).getTime();
  const questionDeadline = activatedAt + question.timeLimit * 1000;
  const overallDeadline = overallMinutes && overallMinutes > 0
    ? new Date(attempt.started_at).getTime() + overallMinutes * 60_000
    : Infinity;
  return Math.max(0, Math.ceil((Math.min(questionDeadline, overallDeadline) - Date.now()) / 1000));
}

function publicTopicQuestion(question: TopicSnapshotQuestion, remainingSeconds: number) {
  return { _id: question.id, content: question.text, options: question.options, difficulty: question.difficulty, timeLimit: question.timeLimit, points: questionPoints(question.points), remainingSeconds };
}

function topicError(message: string, statusCode: number) {
  return Object.assign(new Error(message), { statusCode });
}

export function validateJoiningPolicy(data: QuizData) {
  const err = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
  if (data.latePolicy !== undefined && data.latePolicy !== null && data.latePolicy !== 'fullDuration' && data.latePolicy !== 'commonDeadline') {
    throw err('Late-joining policy must be fullDuration or commonDeadline');
  }
  const start = data.scheduledStart ? Date.parse(data.scheduledStart) : NaN;
  if (data.scheduledStart && Number.isNaN(start)) throw err('Scheduled start time is not a valid date');
  if (data.joinDeadline === undefined || data.joinDeadline === null || data.joinDeadline === '') {
    if (data.latePolicy === 'fullDuration' && data.scheduledStart) {
      throw err('Set the last joining time: with Full Duration for Every Student, joining must close at a set time');
    }
    return;
  }
  if (typeof data.joinDeadline !== 'string' || Number.isNaN(Date.parse(data.joinDeadline))) {
    throw err('Last joining time is not a valid date');
  }
  if (!data.scheduledStart) throw err('Set a scheduled start time before setting a last joining time');
  const join = Date.parse(data.joinDeadline);
  if (join < start) throw err('The last joining time cannot be before the scheduled start time');
  if (data.latePolicy !== 'fullDuration') {
    const end = start + examWindowSeconds(data.timeLimit, data.questions) * 1000;
    if (join >= end) {
      throw err('With a Common Exam Deadline, the last joining time must be before the exam ends (scheduled start + exam duration)');
    }
  }
}

function validateQuizPayload(data: QuizData) {
  const err = (m: string) => Object.assign(new Error(m), { statusCode: 400 });
  if (!data.title || typeof data.title !== 'string' || data.title.trim().length === 0) {
    throw err('Exam title is required');
  }
  if (data.title.length > MAX_TITLE_LEN) throw err(`Title must be at most ${MAX_TITLE_LEN} characters`);
  if (data.description && data.description.length > MAX_DESCRIPTION_LEN) {
    throw err(`Description must be at most ${MAX_DESCRIPTION_LEN} characters`);
  }
  if (data.timeLimit !== undefined && data.timeLimit !== null) {
    if (typeof data.timeLimit !== 'number' || data.timeLimit < 1 || data.timeLimit > 600) {
      throw err('Time limit must be between 1 and 600 minutes');
    }
  }
  if (data.timingMode !== undefined && data.timingMode !== null && data.timingMode !== 'perQuestion' && data.timingMode !== 'overall') {
    throw err('Timer mode must be perQuestion or overall');
  }
  if (data.timingMode === 'overall' && (typeof data.timeLimit !== 'number' || !Number.isInteger(data.timeLimit))) {
    throw err('Set the whole-exam time limit in whole minutes (1 to 600)');
  }
  validateJoiningPolicy(data);
  if (data.violationLimit !== undefined && (!Number.isInteger(data.violationLimit) || data.violationLimit < 1 || data.violationLimit > 100)) {
    throw err('Violation limit must be a whole number between 1 and 100');
  }
  if (!Array.isArray(data.questions) || data.questions.length === 0) {
    throw err('Exam must contain at least one question');
  }
  if (data.questions.length > MAX_QUESTIONS) {
    throw err(`Exam cannot have more than ${MAX_QUESTIONS} questions`);
  }
  data.questions.forEach((q, i) => {
    if (!q.text || typeof q.text !== 'string' || q.text.trim().length === 0) {
      throw err(`Question ${i + 1}: text is required`);
    }
    if (q.text.length > MAX_QUESTION_TEXT_LEN) {
      throw err(`Question ${i + 1}: text exceeds ${MAX_QUESTION_TEXT_LEN} characters`);
    }
    if (q.questionType !== undefined && q.questionType !== 'multipleChoice' && q.questionType !== 'shortAnswer') {
      throw err(`Question ${i + 1}: questionType must be multipleChoice or shortAnswer`);
    }
    if (q.timeLimit !== undefined && q.timeLimit !== null) {
      if (typeof q.timeLimit !== 'number' || !Number.isInteger(q.timeLimit) || q.timeLimit < MIN_QUESTION_SECONDS || q.timeLimit > MAX_QUESTION_SECONDS) {
        throw err(`Question ${i + 1}: time must be between ${MIN_QUESTION_SECONDS} seconds and ${MAX_QUESTION_SECONDS / 60} minutes`);
      }
    }
    if (q.points !== undefined && q.points !== null) {
      if (typeof q.points !== 'number' || !Number.isInteger(q.points) || q.points < MIN_QUESTION_POINTS || q.points > MAX_QUESTION_POINTS) {
        throw err(`Question ${i + 1}: points must be a whole number between ${MIN_QUESTION_POINTS} and ${MAX_QUESTION_POINTS}`);
      }
    }
    const isShortAnswer = q.questionType === 'shortAnswer';
    if (!isShortAnswer) {
      if (!Array.isArray(q.options) || q.options.length < 2) {
        throw err(`Question ${i + 1}: must have at least 2 options`);
      }
      if (q.options.length > MAX_OPTIONS) {
        throw err(`Question ${i + 1}: at most ${MAX_OPTIONS} options allowed`);
      }
      if (q.options.some((o) => typeof o !== 'string' || o.length > MAX_OPTION_LEN)) {
        throw err(`Question ${i + 1}: option exceeds ${MAX_OPTION_LEN} characters`);
      }
      if (
        typeof q.correctAnswer !== 'number' ||
        q.correctAnswer < 0 ||
        q.correctAnswer >= q.options.length
      ) {
        throw err(`Question ${i + 1}: correctAnswer index is out of range`);
      }
    } else {
      // Short-answer questions are teacher-graded; no expected answer required.
      if (q.answerText && typeof q.answerText !== 'string') {
        throw err(`Question ${i + 1}: answerText must be a string`);
      }
    }
  });
}

export const quizService = {
  // Generate a unique 4-digit access code. Cryptographically random to avoid
  // predictability; uses maybeSingle() so a no-row response is not treated as
  // an error. The 9000-key space is small — pair with a UNIQUE constraint on
  // teacher_quizzes.access_code so a race between two creators surfaces as a
  // DB error instead of silently overwriting.
  async generateUniqueCode(): Promise<string> {
    const randomCode = () => {
      const n = crypto.randomInt(1000, 10000);
      return n.toString();
    };
    const maxAttempts = 25;

    for (let i = 0; i < maxAttempts; i++) {
      const code = randomCode();
      const { data: existing } = await supabase
        .from('teacher_quizzes')
        .select('id')
        .eq('access_code', code)
        .maybeSingle();
      if (!existing) return code;
    }

    throw new Error('Failed to generate unique code. Please try again.');
  },

  // Send notification only to students enrolled in the quiz course
  async notifyCourseStudents(quizTitle: string, quizId: string, accessCode: string, teacherId: string, courseId: string, scheduledStart?: string) {
    // Get teacher name
    const { data: teacher } = await supabase
      .from('users')
      .select('name')
      .eq('id', teacherId)
      .single();

    const { data: course } = await supabase
      .from('courses')
      .select('title')
      .eq('id', courseId)
      .single();

    const teacherName = teacher?.name || 'Your teacher';

    // Format scheduled time message
    let timeMessage = '';
    if (scheduledStart) {
      const startDate = new Date(scheduledStart);
      timeMessage = ` Starts at: ${startDate.toLocaleString()}.`;
    }

    // Get only students enrolled in this course
    const { data: enrollments } = await supabase
      .from('enrollments')
      .select('user_id')
      .eq('course_id', courseId);

    const studentIds = [...new Set((enrollments || []).map((e: any) => e.user_id))];

    if (studentIds.length > 0) {
      const notifications = studentIds.map((studentId: string) => ({
        user_id: studentId,
        title: 'New Exam Available!',
        message: `${teacherName} has created a new exam for ${course?.title || 'your course'}: "${quizTitle}". Code: ${accessCode}.${timeMessage}`,
        type: 'quiz',
        quiz_id: quizId,
        quiz_code: accessCode,
        is_read: false,
      }));

      await supabase.from('notifications').insert(notifications);
    }
  },

  // Teacher quiz management
  async createQuiz(teacherId: string, data: QuizData, requestKey?: string) {
    const creationId = quizCreationId(teacherId, requestKey);
    const existing = await findCreatedQuiz(teacherId, creationId);
    if (existing) return createdQuizResponse(existing);
    if (!data.courseId) {
      throw Object.assign(new Error('Please select a course before creating an exam.'), { statusCode: 400 });
    }
    const bankIds = data.bankQuestionIds === undefined ? [] : data.bankQuestionIds;
    if (!Array.isArray(bankIds) || bankIds.some((id) => typeof id !== 'string' || !id.trim()) || new Set(bankIds).size !== bankIds.length) {
      throw submissionError('Selected bank question IDs must be unique and valid');
    }
    if (bankIds.length > MAX_QUESTIONS) throw submissionError(`Exam cannot have more than ${MAX_QUESTIONS} questions`);

    const { data: courseOwner } = await supabase
      .from('courses')
      .select('id, created_by')
      .eq('id', data.courseId)
      .single();

    if (!courseOwner || courseOwner.created_by !== teacherId) {
      throw Object.assign(new Error('You can only create exams for your assigned courses'), { statusCode: 403 });
    }

    let bankQuestions: QuizQuestion[] = [];
    if (bankIds.length) {
      const { data: rows, error: bankError } = await supabase.from('questions').select('*').in('id', bankIds);
      if (bankError) throw new Error(bankError.message);
      if (!rows || rows.length !== bankIds.length || rows.some((row: any) => !row.topic_id)) {
        throw Object.assign(new Error('Selected bank questions must belong to this course'), { statusCode: 403 });
      }
      const topicIds = [...new Set(rows.map((row: any) => row.topic_id))];
      const { data: topics, error: topicError } = await supabase.from('topics').select('id, course_id').in('id', topicIds);
      if (topicError) throw new Error(topicError.message);
      if (!topics || topics.length !== topicIds.length || topics.some((topic: any) => topic.course_id !== data.courseId)) {
        throw Object.assign(new Error('Selected bank questions must belong to this course'), { statusCode: 403 });
      }
      const byId = new Map(rows.map((row: any) => [row.id, row]));
      bankQuestions = bankIds.map((id) => snapshotBankQuestion(byId.get(id)));
    }
    const rawQuestions = [
      ...(Array.isArray(data.questions) ? data.questions : []),
      ...bankQuestions,
    ];
    validateQuizPayload({ ...data, questions: rawQuestions });
    const questions = rawQuestions.map(sanitizeQuizQuestion);

    // Generate unique 4-digit access code
    const accessCode = await this.generateUniqueCode();

    const baseInsert: any = {
      ...(creationId ? { id: creationId } : {}),
      teacher_id: teacherId,
      title: data.title,
      description: data.description || '',
      course_id: data.courseId,
      time_limit: data.timeLimit,
      // Only written when chosen, so exams still save on a database without
      // migration 038 unless the teacher actually asks for whole-exam timing.
      ...(data.timingMode === 'overall' ? { timing_mode: 'overall' } : {}),
      questions,
      access_code: accessCode,
      scheduled_start: data.scheduledStart || null,
      // Only written when set, so exams still save on a database without
      // migration 040 unless the teacher uses the new joining options.
      ...(data.latePolicy === 'fullDuration' ? { late_join_policy: 'full_duration' } : {}),
      ...(data.joinDeadline ? { join_deadline: data.joinDeadline } : {}),
      is_active: true,
      created_at: new Date(),
      violation_limit: data.violationLimit ?? 3,
    };

    // camera_monitoring column was added in migration 005.
    const insertResult = await supabase
      .from('teacher_quizzes')
      .insert([{ ...baseInsert, camera_monitoring: data.cameraMonitoring !== false }])
      .select()
      .single();

    if (insertResult.error && creationId) {
      // Recover when the response was lost after the database committed successfully.
      const completed = await findCreatedQuiz(teacherId, creationId);
      if (completed) return createdQuizResponse(completed);
    }
    requireExamSettingsSchema(insertResult.error);

    if (insertResult.error && String(insertResult.error.message || '').includes('FREE_ASSESSMENT_TRIAL_LIMIT_REACHED')) {
      const err: any = new Error('Legacy quiz trial trigger is still active in Supabase. Apply backend/migrations/037_remove_free_quiz_trial_limit.sql to enable unlimited exam creation.');
      err.statusCode = 503;
      throw err;
    }

    const { data: quiz, error } = insertResult;
    if (error) throw new Error(error.message);

    // Send notification only to enrolled students in selected course
    try {
      await this.notifyCourseStudents(data.title, quiz.id, accessCode, teacherId, data.courseId, data.scheduledStart);
    } catch {
      console.warn('Exam saved, but student notifications could not be delivered.');
    }
    return createdQuizResponse(quiz);
  },

  async getTeacherQuizzes(teacherId: string) {
    const { data: quizzes, error } = await supabase
      .from('teacher_quizzes')
      .select('*')
      .eq('teacher_id', teacherId)
      .order('created_at', { ascending: false });

    if (error) throw new Error(error.message);

    const courseIds = [...new Set((quizzes || []).map((q: any) => q.course_id).filter(Boolean))];
    let courseMap = new Map<string, string>();

    if (courseIds.length > 0) {
      const { data: courses } = await supabase
        .from('courses')
        .select('id, title')
        .in('id', courseIds);

      courseMap = new Map((courses || []).map((c: any) => [c.id, c.title]));
    }
    
    return (quizzes || []).map((q: any) => {
      const questions = Array.isArray(q.questions) ? q.questions : [];
      return {
        _id: q.id,
        title: q.title,
        description: q.description,
        courseId: q.course_id,
        courseTitle: q.course_id ? (courseMap.get(q.course_id) || 'Unknown Course') : 'General',
        timeLimit: q.time_limit,
        timingMode: timingModeFromRow(q),
        totalMarks: totalQuestionPoints(questions),
        questions,
        accessCode: q.access_code,
        scheduledStart: q.scheduled_start,
        latePolicy: lateJoinPolicyFromRow(q),
        joinDeadline: q.join_deadline ?? null,
        cameraMonitoring: q.camera_monitoring !== false,
        violationLimit: q.violation_limit ?? 3,
        createdAt: q.created_at,
      };
    });
  },

  async updateQuiz(quizId: string, teacherId: string, data: QuizData) {
    // Timing can be changed on edit. Attempts already started are unaffected:
    // each attempt runs from the immutable snapshot taken when it started.
    validateQuizPayload(data);
    // Older clients may omit the course; keep it unchanged in that case.
    // An explicit selection must belong to the authenticated teacher, just
    // as on create. Migration 024 also checks ownership inside the write,
    // protecting against a concurrent course reassignment after this read.
    if (data.courseId !== undefined) {
      if (typeof data.courseId !== 'string' || !data.courseId.trim()) {
        throw Object.assign(new Error('Please select a course'), { statusCode: 400 });
      }
      const { data: course, error: courseError } = await supabase.from('courses')
        .select('id, created_by').eq('id', data.courseId).single();
      if (courseError && courseError.code !== 'PGRST116') {
        throw Object.assign(new Error('Unable to verify the selected course. Please retry.'), { statusCode: 503 });
      }
      if (!course || course.created_by !== teacherId) {
        throw Object.assign(new Error('You can only save exams for your assigned courses'), { statusCode: 403 });
      }
    }
    const baseUpdate: any = {
      title: data.title,
      description: data.description || '',
      ...(data.courseId !== undefined ? { course_id: data.courseId } : {}),
      time_limit: data.timeLimit,
      // Older clients send no mode; their edit keeps the stored mode.
      ...(data.timingMode === 'overall' || data.timingMode === 'perQuestion'
        ? { timing_mode: data.timingMode === 'overall' ? 'overall' : 'per_question' }
        : {}),
      // Preserve a newly selected date/time and allow a teacher to clear an
      // existing schedule by submitting null from the edit form.
      scheduled_start: data.scheduledStart || null,
      // Older clients send neither; their edit keeps the stored policy and
      // joining time. Attempts already started keep their stored deadline.
      ...(data.latePolicy === 'fullDuration' || data.latePolicy === 'commonDeadline'
        ? { late_join_policy: data.latePolicy === 'fullDuration' ? 'full_duration' : 'common_deadline' }
        : {}),
      ...(data.joinDeadline !== undefined ? { join_deadline: data.joinDeadline || null } : {}),
      questions: data.questions.map(sanitizeQuizQuestion),
      updated_at: new Date(),
    };
    const withCamera = typeof data.cameraMonitoring === 'boolean'
      ? { ...baseUpdate, camera_monitoring: data.cameraMonitoring }
      : baseUpdate;
    const withSecuritySettings = typeof data.violationLimit === 'number'
      ? { ...withCamera, violation_limit: data.violationLimit }
      : withCamera;

    const runUpdate = (values: any) => supabase
      .from('teacher_quizzes')
      .update(values)
      .eq('id', quizId)
      .eq('teacher_id', teacherId)
      .select()
      .single();
    const updateResult = await runUpdate(withSecuritySettings);

    requireExamSettingsSchema(updateResult.error);

    const { data: quiz, error } = updateResult;
    if (error?.code === 'PGRST116' || (!error && !quiz)) {
      throw Object.assign(new Error('Exam not found or no longer assigned to you. Refresh your exams and try again.'), { statusCode: 404 });
    }
    if (error?.code === 'P0001' && error.message === 'Only the assigned course teacher can manage this exam') {
      throw Object.assign(new Error('The course assignment changed. Refresh your courses before saving this exam.'), { statusCode: 403 });
    }
    if (error) throw new Error(error.message);
    return createdQuizResponse(quiz);
  },

  async deleteQuiz(quizId: string, teacherId: string) {
    const { data: quiz, error: lookupError } = await supabase.from('teacher_quizzes')
      .select('teacher_id').eq('id', quizId).maybeSingle();
    if (lookupError) throw new Error(lookupError.message);
    if (!quiz) throw Object.assign(new Error('Exam not found'), { statusCode: 404 });
    if (quiz.teacher_id !== teacherId) throw Object.assign(new Error('Not authorized to delete this exam'), { statusCode: 403 });
    await requireAssessmentHistoryProtection();
    const { error } = await supabase
      .from('teacher_quizzes')
      .delete()
      .eq('id', quizId)
      .eq('teacher_id', teacherId);

    if (error) explainProtectedDelete(error);
    return { success: true };
  },

  // Start a teacher quiz by access code
  async startQuizByCode(code: string, userId: string) {
    await assertStudentEmailPolicy(userId);

    // The lookup only translates an access code to an opaque quiz ID. The
    // database function performs *all* availability, enrollment, role, and
    // one-attempt checks while atomically creating/resuming a snapshot.
    const { data: quiz, error } = await supabase
      .from('teacher_quizzes')
      .select('id')
      .eq('access_code', code)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!quiz) {
      throw Object.assign(
        new Error('Incorrect exam code. Please check the 4-digit code from your teacher and try again.'),
        { statusCode: 404 }
      );
    }

    const { data: attempt, error: startError } = await supabase.rpc('start_teacher_attempt', {
      p_student_id: userId,
      p_quiz_id: quiz.id,
    });
    if (startError || !attempt) teacherAttemptError(startError || new Error('Teacher exam start returned no attempt'));
    return publicTeacherAttempt(attempt);
  },

  // This replaces sessionStorage/result recovery for a code exam. It is
  // student-owned only and intentionally strips snapshot answer keys.
  async getActiveTeacherAttempt(attemptId: string, userId: string) {
    await assertStudentEmailPolicy(userId);
    const attempt = await teacherAttemptAction(userId, attemptId, 'read');
    if (attempt.status !== 'in-progress') {
      return {
        attemptId: attempt.id,
        status: attempt.status,
        serverNow: attempt.serverNow || attempt.server_now,
        autoSubmitted: attempt.auto_submitted === true,
        submissionReason: attempt.submission_reason || null,
      };
    }
    return publicTeacherAttempt(attempt);
  },

  async activateTeacherAttemptQuestion(attemptId: string, userId: string, questionId: string) {
    await assertStudentEmailPolicy(userId);
    if (typeof questionId !== 'string' || questionId.length > 200) {
      throw submissionError('A valid question ID is required');
    }
    const attempt = await teacherAttemptAction(userId, attemptId, 'activate', questionId);
    if (attempt.status !== 'in-progress') {
      return {
        attemptId: attempt.id,
        status: attempt.status,
        serverNow: attempt.serverNow || attempt.server_now,
        expired: attempt.expired === true,
      };
    }
    const state = (attempt.teacher_question_state || {}) as TeacherAttemptState;
    const entry = state[questionId];
    if (!entry?.deadlineAt) throw new Error('The server did not return a question deadline');
    return {
      attemptId: attempt.id,
      status: attempt.status,
      serverNow: attempt.serverNow || attempt.server_now,
      questionId,
      activatedAt: entry.activatedAt,
      deadlineAt: entry.deadlineAt,
    };
  },

  async saveTeacherAttemptAnswer(
    attemptId: string,
    userId: string,
    questionId: string,
    selectedAnswer: number | string,
    clientSeq?: number,
  ) {
    await assertStudentEmailPolicy(userId);
    if (clientSeq !== undefined && !isValidClientAnswerSeq(clientSeq)) {
      throw submissionError('Answer version must be a whole number');
    }
    const { data: attempt, error } = await supabase
      .from('quiz_attempts')
      .select('id, quiz_id, status, teacher_quiz_snapshot')
      .eq('id', attemptId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!attempt) throw Object.assign(new Error('Exam attempt not found'), { statusCode: 404 });
    if (attempt.status !== 'in-progress') {
      throw Object.assign(new Error('Exam already submitted'), { statusCode: 409 });
    }
    const snapshot = snapshotForAttempt(attempt);
    const normalized = normalizeAttemptAnswers(
      String(attempt.quiz_id),
      String(attempt.id),
      snapshot.questions || [],
      [{ questionId, selectedAnswer }],
    );
    const saved = normalized.answers[0];
    // This endpoint represents an explicit edit, including clearing a short
    // answer. Defaults are never sent on load; the database checks the same
    // activation/deadline for a clear as for any other change.
    // With a clientSeq the database ignores an update that is not newer than
    // the confirmed one for this question, so a delayed duplicate or an older
    // offline edit can never overwrite a newer saved answer.
    const updated = await teacherAttemptAction(
      userId,
      attemptId,
      'answer',
      undefined,
      [clientSeq === undefined ? saved : { ...saved, clientSeq } as SavedAttemptAnswer],
    );
    const entry = ((updated.teacher_question_state || {}) as TeacherAttemptState)[saved.questionId];
    return {
      attemptId: updated.id,
      status: updated.status,
      serverNow: updated.serverNow || updated.server_now,
      saved: updated.status === 'in-progress',
      expired: updated.expired === true,
      questionId: saved.questionId,
      // null when the database predates answer versioning (migration 039).
      confirmedSeq: answerSeqOf(entry),
    };
  },

  // Get attempt results for student
  async getAttemptResults(attemptId: string, userId: string, userRole: string) {
    let { data: attempt, error } = await supabase
      .from('quiz_attempts')
      .select('*')
      .eq('id', attemptId)
      .single();

    if (error || !attempt) {
      throw Object.assign(new Error('Exam attempt not found.'), { statusCode: 404 });
    }

    if (!attempt.topic_id && attempt.status === 'in-progress') {
      const finalized = await finalizeExpiredTeacherAttempts({
        quizIds: attempt.quiz_id ? [attempt.quiz_id] : undefined,
        studentId: attempt.user_id || undefined,
      });
      if (finalized > 0) {
        const refreshed = await supabase
          .from('quiz_attempts')
          .select('*')
          .eq('id', attemptId)
          .single();
        if (!refreshed.error && refreshed.data) {
          attempt = refreshed.data;
        }
      }
    }

    if (attempt.topic_id) {
      if (attempt.user_id !== userId && userRole !== 'admin') throw topicError('Unauthorized to view this attempt', 403);
      if (attempt.status !== 'completed') throw topicError('Exam attempt is not ready for results', 403);
      const snapshot = attempt.topic_question_snapshot as TopicSnapshotQuestion[] | null;
      if (!Array.isArray(snapshot) || !snapshot.length) throw topicError('Topic attempt is missing its question snapshot; contact support', 503);
      const { data: topicQuiz, error: topicQuizError } = await supabase.from('quizzes')
        .select('title, description').eq('id', attempt.quiz_id).maybeSingle();
      if (topicQuizError) throw new Error(topicQuizError.message);
      const maxScore = totalQuestionPoints(snapshot);
      return {
        id: attempt.id,
        score: attempt.score,
        obtainedMarks: roundMarks(Number(attempt.score || 0)),
        maxScore,
        percentage: maxScore > 0 ? Math.round((Number(attempt.score || 0) / maxScore) * 100) : 0,
        totalQuestions: snapshot.length,
        isTopicExam: true,
        autoSubmitted: attempt.auto_submitted === true,
        submissionReason: attempt.submission_reason || null,
        status: attempt.status,
        startedAt: attempt.started_at,
        completedAt: attempt.completed_at,
        answers: attempt.answers || [],
        reviewPending: false,
        reviewStatus: 'reviewed',
        quiz: {
          title: topicQuiz?.title || 'Topic exam',
          description: topicQuiz?.description || '',
          questions: snapshot.map(question => publicTopicQuestion(question, 0)),
        },
      };
    }

    // Get quiz details
    const { data: quiz } = await supabase
      .from('teacher_quizzes')
      .select('*')
      .eq('id', attempt.quiz_id)
      .single();
    const reviewQuiz = reviewQuizForAttempt(attempt, quiz);

    const isStudentOwner = attempt.user_id === userId;
    const isTeacherOwner = !!reviewQuiz && reviewQuiz.teacher_id === userId;

    if (!isStudentOwner && !(userRole === 'teacher' && isTeacherOwner) && userRole !== 'admin') {
      throw Object.assign(new Error('Unauthorized: you do not have permission to view this attempt.'), { statusCode: 403 });
    }

    // Teacher/admin review remains unavailable until the attempt has finished.
    if (!isStudentOwner && attempt.status !== 'completed') {
      throw Object.assign(new Error('Exam attempt is not ready for review'), { statusCode: 403 });
    }

    const persistedViolations = !isStudentOwner
      ? (await persistedViolationsForAttempts([attempt.id])).get(attempt.id) || []
      : [];
    const { data: attemptStudent } = !isStudentOwner
      ? await supabase.from('users').select('name, email').eq('id', attempt.user_id).single()
      : { data: null };

    // Students never see violation details — only teachers/admins.
    const showViolations = !isStudentOwner;

    if (isStudentOwner && !canReleaseStudentResult(attempt)) {
      return {
        id: attempt.id,
        status: attempt.status,
        startedAt: attempt.started_at,
        completedAt: attempt.completed_at,
        reviewPending: true,
        reviewStatus: 'pending',
        autoSubmitted: attempt.auto_submitted,
        quiz: reviewQuiz ? {
          title: reviewQuiz.title,
          description: reviewQuiz.description,
          cameraMonitoring: reviewQuiz.camera_monitoring !== false,
          questions: [],
        } : null,
      };
    }

    const rawQuestions: QuizQuestion[] = Array.isArray(reviewQuiz?.questions) ? reviewQuiz.questions : [];
    const reviewAnswers = reviewQuiz ? answersForReview(attempt, reviewQuiz) : [];
    const resolved = resolveAttemptMarks(attempt, rawQuestions, reviewAnswers);
    const { scoring } = resolved;

    // For students, show each question, their response, and the exact marks
    // assigned by the teacher without exposing teacher-only answer keys.
    const responseQuestions = isStudentOwner
      ? rawQuestions.map((question) => ({
          text: question.text,
          options: Array.isArray(question.options) ? question.options : [],
          difficulty: question.difficulty,
          questionType: isShortAnswerQuizQuestion(question) ? 'shortAnswer' as const : 'multipleChoice' as const,
          points: questionPoints(question.points),
          ...(question.explanation ? { explanation: question.explanation } : {}),
        }))
      : rawQuestions;

    return {
      id: attempt.id,
      score: resolved.obtainedMarks ?? 0,
      obtainedMarks: resolved.obtainedMarks,
      teacherMarks: resolved.obtainedMarks,
      maxScore: resolved.maxScore,
      totalQuestions: resolved.totalQuestions,
      gradedQuestionCount: resolved.gradedQuestionCount,
      isGraded: resolved.isGraded,
      hasShortAnswers: scoring.hasShortAnswers,
      mcqScore: scoring.mcqScore,
      mcqMaxScore: scoring.mcqMaxScore,
      shortAnswerCount: scoring.shortAnswerCount,
      shortAnswerMaxScore: scoring.shortAnswerMaxScore,
      shortAnswerScore: scoring.shortAnswerScore,
      status: attempt.status,
      startedAt: attempt.started_at,
      completedAt: attempt.completed_at,
      answers: reviewAnswers,
      ...(showViolations
        ? {
            violations: persistedViolations,
            violationCount: persistedViolations.length,
            violationLimit: reviewQuiz?.violation_limit ?? 3,
            submissionReason: attempt.submission_reason,
            studentName: attemptStudent?.name || 'Unknown student',
            studentEmail: attemptStudent?.email || '',
          }
        : {}),
      teacherGrade: attempt.teacher_grade,
      teacherFeedback: attempt.teacher_feedback,
      reviewPending: false,
      reviewStatus: 'reviewed',
      autoSubmitted: attempt.auto_submitted,
      quiz: reviewQuiz ? {
        title: reviewQuiz.title,
        description: reviewQuiz.description,
        cameraMonitoring: reviewQuiz.camera_monitoring !== false,
        questions: responseQuestions,
      } : null,
    };
  },

  // Get all submissions for teacher
  async getTeacherSubmissions(teacherId: string) {
    // Get all quizzes by this teacher
    const { data: quizzes, error: quizzesError } = await supabase
      .from('teacher_quizzes')
      .select('id, title, questions, violation_limit, course_id')
      .eq('teacher_id', teacherId);

    if (quizzesError || !Array.isArray(quizzes)) throw Object.assign(new Error('Student submissions could not be loaded. Please retry.'), { statusCode: 503 });
    if (quizzes.length === 0) return [];

    const quizIds = quizzes.map(q => q.id);
    const quizMap = new Map(quizzes.map(q => [q.id, q]));

    // Ensure expired in-progress student attempts are auto-submitted (without
    // auto-grading) so the teacher sees them immediately and can grade them.
    await finalizeExpiredTeacherAttempts({ quizIds });

    // Get all attempts for these quizzes
    const { data: attempts, error: attemptsError } = await supabase
      .from('quiz_attempts')
      .select('*')
      .in('quiz_id', quizIds)
      .eq('status', 'completed')
      .order('completed_at', { ascending: false });

    if (attemptsError || !Array.isArray(attempts)) throw Object.assign(new Error('Student submissions could not be loaded. Please retry.'), { statusCode: 503 });
    if (attempts.length === 0) return [];

    // Get student info for each attempt
    const userIds = [...new Set(attempts.map(a => a.user_id).filter(id => typeof id === 'string' && id.trim()))];
    const { data: users, error: usersError } = userIds.length ? await supabase
      .from('users')
      .select('id, name, email')
      .in('id', userIds) : { data: [], error: null };

    if (usersError || !Array.isArray(users)) throw Object.assign(new Error('Student submissions could not be loaded. Please retry.'), { statusCode: 503 });

    const userMap = new Map(users?.map(u => [u.id, u]) || []);

    const violationsByAttempt = await persistedViolationsForAttempts(attempts.map(attempt => attempt.id));
    return attempts.map(attempt => {
      const user = userMap.get(attempt.user_id) || { name: 'Unknown', email: '' };
      const normalizedViolations = violationsByAttempt.get(attempt.id) || [];
      const liveQuiz = quizMap.get(attempt.quiz_id);
      const reviewQuiz = reviewQuizForAttempt(attempt, liveQuiz);
      const questions: QuizQuestion[] = Array.isArray(reviewQuiz?.questions) ? reviewQuiz.questions : [];
      const reviewAnswers = reviewQuiz ? answersForReview(attempt, reviewQuiz) : [];
      const resolved = resolveAttemptMarks(attempt, questions, reviewAnswers);
      const { scoring } = resolved;

      return {
        id: attempt.id,
        quizId: attempt.quiz_id,
        quizTitle: reviewQuiz?.title || 'Unknown Exam',
        studentId: attempt.user_id,
        studentName: user.name || 'Unknown',
        studentEmail: user.email || '',
        score: resolved.obtainedMarks ?? 0,
        obtainedMarks: resolved.obtainedMarks,
        teacherMarks: resolved.obtainedMarks,
        maxScore: resolved.maxScore,
        totalQuestions: resolved.totalQuestions,
        gradedQuestionCount: resolved.gradedQuestionCount,
        isGraded: resolved.isGraded,
        hasShortAnswers: scoring.hasShortAnswers,
        mcqScore: scoring.mcqScore,
        mcqMaxScore: scoring.mcqMaxScore,
        shortAnswerCount: scoring.shortAnswerCount,
        shortAnswerMaxScore: scoring.shortAnswerMaxScore,
        shortAnswerScore: scoring.shortAnswerScore,
        status: attempt.status,
        startedAt: attempt.started_at,
        completedAt: attempt.completed_at,
        teacherGrade: attempt.teacher_grade,
        teacherFeedback: attempt.teacher_feedback,
        // Teacher-only: MCQ auto-grade suggestions for review. Short answers
        // carry no suggestion and must be marked manually.
        answers: reviewAnswers.map((answer) => {
          try {
            const question = questions[questionIndexFromId(answer.questionId, String(reviewQuiz?.id || attempt.quiz_id))];
            const autoGradedPoints = autoGradeMcqPoints(question, answer);
            return autoGradedPoints === null ? answer : { ...answer, autoGradedPoints };
          } catch {
            return answer;
          }
        }),
        quizQuestions: questions,
        violations: normalizedViolations,
        violationCount: normalizedViolations.length,
        violationLimit: reviewQuiz?.violation_limit ?? liveQuiz?.violation_limit ?? 3,
        autoSubmitted: attempt.auto_submitted,
        submissionReason: attempt.submission_reason,
      };
    });
  },

  // Get quiz details for teacher
  async getTeacherQuizDetails(quizId: string, teacherId: string) {
    const { data: quiz, error } = await supabase
      .from('teacher_quizzes')
      .select('*')
      .eq('id', quizId)
      .eq('teacher_id', teacherId)
      .single();

    if (error || !quiz) {
      throw Object.assign(new Error('Exam not found.'), { statusCode: 404 });
    }

    return {
      id: quiz.id,
      title: quiz.title,
      violationLimit: quiz.violation_limit ?? 3,
      questions: quiz.questions || [],
    };
  },

  // Grade a submission by assigning marks to each question (both MCQs and short
  // questions) and computing total marks. Accepts optional legacy grade (0..100).
  async gradeSubmission(
    submissionId: string,
    teacherId: string,
    grade?: number,
    feedback: string = '',
    questionGrades?: Record<string, number>,
    marks?: number,
  ) {
    if (typeof feedback !== 'string' || feedback.length > 5000) {
      throw Object.assign(new Error('Feedback must be text of at most 5000 characters.'), { statusCode: 400 });
    }
    if (questionGrades !== undefined && (typeof questionGrades !== 'object' || questionGrades === null || Array.isArray(questionGrades))) {
      throw Object.assign(new Error('Question marks must be an object mapping question IDs to awarded marks.'), { statusCode: 400 });
    }
    const hasQuestionGrades = Boolean(questionGrades && Object.keys(questionGrades).length > 0);
    const hasExplicitMarks = marks !== undefined && marks !== null;
    const hasExplicitGrade = grade !== undefined && grade !== null;
    if (!hasQuestionGrades && !hasExplicitMarks && !hasExplicitGrade) {
      throw Object.assign(new Error('Provide marks for each question or a valid total mark.'), { statusCode: 400 });
    }
    if (hasExplicitMarks && (typeof marks !== 'number' || !Number.isFinite(marks) || marks < 0)) {
      throw Object.assign(new Error('Provide valid total marks greater than or equal to 0.'), { statusCode: 400 });
    }
    if (!hasExplicitMarks && !hasQuestionGrades && (typeof grade !== 'number' || !Number.isFinite(grade) || grade < 0 || grade > 100)) {
      throw Object.assign(new Error('Provide valid marks for this submission.'), { statusCode: 400 });
    }

    // Verify the submission belongs to a quiz by this teacher
    const { data: attempt } = await supabase
      .from('quiz_attempts')
      .select('quiz_id, user_id, status, answers, max_score, teacher_quiz_snapshot')
      .eq('id', submissionId)
      .single();

    if (!attempt) {
      throw Object.assign(new Error('Submission not found.'), { statusCode: 404 });
    }

    const { data: quiz } = await supabase
      .from('teacher_quizzes')
      .select('teacher_id, title, questions')
      .eq('id', attempt.quiz_id)
      .single();

    if (!quiz || quiz.teacher_id !== teacherId) {
      throw Object.assign(new Error('Unauthorized: you do not have permission to grade this submission.'), { statusCode: 403 });
    }

    if (attempt.status !== 'completed') {
      throw Object.assign(new Error('Only completed attempts can be reviewed.'), { statusCode: 409 });
    }

    const reviewQuiz = reviewQuizForAttempt(attempt, { ...quiz, id: attempt.quiz_id });
    const questions: QuizQuestion[] = Array.isArray(reviewQuiz?.questions) ? reviewQuiz.questions : [];
    const quizIdStr = String(reviewQuiz?.id || attempt.quiz_id);
    const totalMaxScore = Number(attempt.max_score) > 0
      ? roundMarks(Number(attempt.max_score))
      : totalQuestionPoints(questions);

    let mergedAnswers: SavedAttemptAnswer[] | undefined;
    let awardedFromQuestions = 0;

    if (hasQuestionGrades && questionGrades) {
      const existingAnswers = reviewQuiz
        ? answersForReview({ id: submissionId, answers: attempt.answers }, { id: quizIdStr, questions })
        : [];
      const answerByIndex = new Map<number, SavedAttemptAnswer>();
      existingAnswers.forEach((ans) => {
        try {
          const idx = questionIndexFromId(ans.questionId, quizIdStr);
          answerByIndex.set(idx, ans);
        } catch {
          // Ignore malformed legacy IDs
        }
      });

      for (const [qId, rawAwarded] of Object.entries(questionGrades)) {
        const qIndex = questionIndexFromId(qId, quizIdStr);
        const question = questions[qIndex];
        if (!question) {
          throw submissionError(`Question mark references an unknown question (${qId}).`);
        }
        const maxPts = questionPoints(question.points);
        if (typeof rawAwarded !== 'number' || !Number.isFinite(rawAwarded) || rawAwarded < 0 || rawAwarded > maxPts) {
          throw submissionError(`Question ${qIndex + 1}: awarded marks must be between 0 and ${maxPts}.`);
        }
        const awardedPoints = roundMarks(rawAwarded);
        const prev = answerByIndex.get(qIndex);
        const isShort = isShortAnswerQuizQuestion(question);
        answerByIndex.set(qIndex, {
          questionId: `${quizIdStr}-q${qIndex}`,
          selectedAnswer: isShort
            ? (typeof prev?.selectedAnswer === 'string' ? prev.selectedAnswer : null)
            : (typeof prev?.selectedAnswer === 'number' && Number.isInteger(prev.selectedAnswer) ? prev.selectedAnswer : null),
          isCorrect: null,
          questionType: isShort ? 'shortAnswer' : 'multipleChoice',
          awardedPoints,
          manuallyGraded: true,
          answerVersion: 2,
        });
      }

      mergedAnswers = questions.map((question, qIndex) => {
        const existing = answerByIndex.get(qIndex);
        if (existing) return existing;
        const isShort = isShortAnswerQuizQuestion(question);
        return {
          questionId: `${quizIdStr}-q${qIndex}`,
          selectedAnswer: null,
          isCorrect: null,
          questionType: isShort ? 'shortAnswer' : 'multipleChoice',
          answerVersion: 2,
        };
      });

      awardedFromQuestions = roundMarks(
        mergedAnswers.reduce((sum, ans) => sum + (typeof ans.awardedPoints === 'number' ? ans.awardedPoints : 0), 0),
      );
    }

    let finalMarks: number;
    let derivedTeacherGrade: number;

    if (hasExplicitMarks) {
      if (totalMaxScore > 0 && (marks as number) > totalMaxScore) {
        throw submissionError(`Total marks must be between 0 and ${totalMaxScore}.`);
      }
      finalMarks = roundMarks(marks as number);
      derivedTeacherGrade = totalMaxScore > 0
        ? Math.min(100, Math.max(0, Math.round((finalMarks / totalMaxScore) * 100)))
        : 0;
    } else if (hasQuestionGrades) {
      finalMarks = totalMaxScore > 0 ? Math.min(totalMaxScore, awardedFromQuestions) : awardedFromQuestions;
      derivedTeacherGrade = totalMaxScore > 0
        ? Math.min(100, Math.max(0, Math.round((finalMarks / totalMaxScore) * 100)))
        : 0;
    } else {
      derivedTeacherGrade = Math.round(grade as number);
      finalMarks = totalMaxScore > 0
        ? roundMarks((derivedTeacherGrade / 100) * totalMaxScore)
        : 0;
    }

    const basePayload: Record<string, unknown> = {
      teacher_grade: derivedTeacherGrade,
      teacher_feedback: feedback,
      ...(mergedAnswers ? { answers: mergedAnswers } : {}),
    };

    // Persist exact marks in teacher_marks when migration 041/036 is applied;
    // fall back cleanly to answers JSONB + teacher_grade if teacher_marks has
    // not been added to the live database yet.
    let { data: updated, error: updateError } = await supabase
      .from('quiz_attempts')
      .update({ ...basePayload, teacher_marks: finalMarks })
      .eq('id', submissionId)
      .eq('status', 'completed')
      .select('id');

    if (updateError && isMissingColumnError(updateError, 'teacher_marks')) {
      ({ data: updated, error: updateError } = await supabase
        .from('quiz_attempts')
        .update(basePayload)
        .eq('id', submissionId)
        .eq('status', 'completed')
        .select('id'));
    }

    if (updateError) throw new Error(updateError.message);
    if (!updated?.length) throw Object.assign(new Error('Only completed attempts can be reviewed.'), { statusCode: 409 });

    // Send mark-based notification to student (no percentages)
    const marksLabel = totalMaxScore > 0 ? `${finalMarks} / ${totalMaxScore}` : `${finalMarks}`;
    await supabase.from('notifications').insert([{
      user_id: attempt.user_id,
      title: 'Exam Graded!',
      message: `Your exam "${quiz.title}" has been graded. Marks: ${marksLabel}`,
      type: 'grade',
      quiz_id: attempt.quiz_id,
      is_read: false,
    }]);

    return { success: true, obtainedMarks: finalMarks, maxScore: totalMaxScore };
  },

  // Submit all quiz answers at once
  async submitAllAnswers(
    attemptId: string, 
    userId: string, 
    answers: SubmittedAttemptAnswer[],
    violations?: { type: string; timestamp: string; details?: string }[]
  ) {
    await assertStudentEmailPolicy(userId);

    // Get the attempt
    const { data: attempt, error: attemptError } = await supabase
      .from('quiz_attempts')
      .select('*')
      .eq('id', attemptId)
      .eq('user_id', userId)
      .single();

    if (attemptError || !attempt) {
      throw Object.assign(new Error('Exam attempt not found.'), { statusCode: 404 });
    }

    // Code-based teacher exams are finalized from their immutable snapshot
    // and server-accepted question state. Do not score a browser-provided
    // replacement answer array, even during a retry or automatic submission.
    if (!attempt.topic_id && attempt.teacher_quiz_snapshot) {
      const snapshot = snapshotForAttempt(attempt);
      const questions = snapshot.questions || [];
      let result: any = attempt;
      if (attempt.status === 'completed') {
        // A retry can arrive after the first tab/timer already finalized the
        // attempt. Return the immutable result without parsing or writing its
        // stale browser payload, and never send a second notification.
        result = attempt;
      } else if (attempt.status === 'in-progress') {
        const normalized = normalizeAttemptAnswers(
          String(attempt.quiz_id),
          String(attempt.id),
          questions,
          answers,
        );
        const actualAnswers = normalized.answers.filter((answer) =>
          answer.selectedAnswer !== null &&
          !(answer.questionType === 'shortAnswer' && !String(answer.selectedAnswer).trim()),
        );
        if (actualAnswers.length) {
          result = await teacherAttemptAction(userId, attemptId, 'answer', undefined, actualAnswers);
        }
        if (result.status === 'in-progress') {
          result = await teacherAttemptAction(userId, attemptId, 'submit');
        }
      } else {
        throw Object.assign(new Error('Exam already submitted'), { statusCode: 409 });
      }

      // Only the transition that actually completes the attempt notifies the
      // teacher. Duplicate manual/timer/violation submits are idempotent.
      if (result.newlyCompleted) {
        // The snapshot preserves authorship, not the current manager's access.
        const { data: currentQuiz, error: managerError } = await supabase.from('teacher_quizzes')
          .select('teacher_id').eq('id', attempt.quiz_id).single();
        if (managerError) console.error('Could not resolve the current exam manager for a submission notification.');
        if (currentQuiz?.teacher_id && !managerError) {
          const { error: notifyError } = await supabase.from('notifications').insert([{
            user_id: currentQuiz.teacher_id,
            title: 'Submission Pending Review',
            message: `A student submitted exam "${snapshot.title || 'Exam'}" and is waiting for your review.`,
            type: 'submission',
            quiz_id: attempt.quiz_id,
            is_read: false,
          }]);
          if (notifyError) console.error('Failed to notify the current exam manager about submission.');
        }
      }

      const reviewAnswers = answersForReview(result, { id: String(attempt.quiz_id), questions });
      const resolved = resolveAttemptMarks(result, questions, reviewAnswers);
      return {
        ...(canReleaseStudentResult(result) ? {
          score: resolved.obtainedMarks ?? 0,
          obtainedMarks: resolved.obtainedMarks,
          maxScore: resolved.maxScore,
        } : {}),
        reviewPending: !canReleaseStudentResult(result),
        status: result.status,
        autoSubmitted: result.auto_submitted === true,
      };
    }
    if (!attempt.topic_id && attempt.status === 'in-progress') {
      throw legacyTeacherAttemptError();
    }

    // Topic attempts use their own snapshot/answer lifecycle. In particular,
    // an old threshold-completed teacher attempt must never be regraded
    // from a late browser array or the live (possibly edited) exam questions.
    if (attempt.topic_id) throw submissionError('Use the topic exam answer/submission workflow for this attempt');
    throw Object.assign(new Error('Exam already submitted'), { statusCode: 409 });
  },

  async getQuizForTopic(topicId: string, userId: string, difficulty?: string) {
    await assertStudentEmailPolicy(userId);
    if (difficulty && !['Easy', 'Medium', 'Hard'].includes(difficulty)) {
      throw topicError('Difficulty must be Easy, Medium, or Hard', 400);
    }
    const targetDifficulty = difficulty || 'Medium';
    const { data: topic, error: topicLookupError } = await supabase.from('topics')
      .select('id, title, course_id').eq('id', topicId).maybeSingle();
    if (topicLookupError?.code === '22P02') throw topicError('Topic not found', 404);
    if (topicLookupError) throw new Error(topicLookupError.message);
    if (!topic) throw topicError('Topic not found', 404);

    const { data: course, error: courseError } = await supabase.from('courses')
      .select('id, is_published').eq('id', topic.course_id).maybeSingle();
    if (courseError) throw new Error(courseError.message);
    if (!course) throw topicError('Course not found', 404);

    const { data: enrollment, error: enrollmentError } = await supabase.from('enrollments')
      .select('id').eq('user_id', userId).eq('course_id', course.id).maybeSingle();
    if (enrollmentError) throw new Error(enrollmentError.message);
    if (!enrollment) throw topicError('You are not enrolled in this course', 403);

    const { data: published, error: publicationError } = await supabase.from('quizzes')
      .select('id, title, topic_id, time_limit').eq('topic_id', topicId).eq('is_published', true)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (publicationError) throw new Error(publicationError.message);
    if (!published) throw topicError('No published exam is available for this topic', 403);

    const { data: existing, error: existingError } = await supabase.from('quiz_attempts')
      .select('id, started_at, answers, topic_question_snapshot').eq('user_id', userId).eq('quiz_id', published.id)
      .eq('status', 'in-progress').order('started_at', { ascending: false }).limit(1);
    if (existingError) throw new Error(existingError.message);
    if (existing?.length) {
      const attempt = existing[0];
      const snapshot = attempt.topic_question_snapshot as TopicSnapshotQuestion[] | null;
      if (!Array.isArray(snapshot) || !snapshot.length) throw topicError('Topic attempt is missing its question snapshot; contact support', 503);
      const nextIndex = Array.isArray(attempt.answers) ? attempt.answers.length : 0;
      return { quizId: published.id, attemptId: attempt.id, question: snapshot[nextIndex] ? publicTopicQuestion(snapshot[nextIndex], topicRemainingSeconds(attempt, snapshot[nextIndex], published.time_limit)) : null, isComplete: nextIndex >= snapshot.length };
    }

    let questionQuery = supabase.from('questions').select('*').eq('topic_id', topicId);
    if (difficulty) questionQuery = questionQuery.eq('difficulty', difficulty);
    const { data: rows, error: questionError } = await questionQuery.limit(5);
    if (questionError) throw new Error(questionError.message);
    const snapshot: TopicSnapshotQuestion[] = [];
    for (const row of rows || []) {
      try { snapshot.push(topicSnapshotQuestion(row)); } catch { /* Skip unsupported bank question types. */ }
    }

    if (snapshot.length < 5) {
      try {
        const generated = await aiService.generateQuestions(topic.title, targetDifficulty, 5 - snapshot.length);
        for (const item of Array.isArray(generated) ? generated : []) {
          try {
            snapshot.push(topicSnapshotQuestion({ ...item, id: crypto.randomUUID(), question_type: 'multipleChoice', correct_answer: item.correct_answer_index, difficulty: targetDifficulty }));
          } catch { /* Invalid AI output must not enter an attempt. */ }
          if (snapshot.length === 5) break;
        }
      } catch (error) {
        console.warn('Topic exam AI generation unavailable:', error);
      }
    }
    if (!snapshot.length) throw topicError('No usable questions are available for this topic, and AI generation is unavailable', 422);

    const startedAt = new Date();
    const { data: created, error: attemptError } = await supabase.from('quiz_attempts').insert([{
      user_id: userId, quiz_id: published.id, topic_id: topicId, difficulty: targetDifficulty,
      started_at: startedAt, status: 'in-progress', score: 0, max_score: totalQuestionPoints(snapshot),
      total_questions: snapshot.length, answers: [], topic_question_snapshot: snapshot,
    }]).select('id').single();
    if (attemptError) {
      if (isMissingColumnError(attemptError, 'topic_question_snapshot')) {
        throw topicError('Topic exam setup is incomplete. Apply backend/migrations/022_topic_exam_attempt_snapshots.sql', 503);
      }
      if (attemptError.code === '23505') {
        const { data: raced } = await supabase.from('quiz_attempts').select('id, started_at, answers, topic_question_snapshot')
          .eq('user_id', userId).eq('quiz_id', published.id).eq('status', 'in-progress').limit(1);
        if (raced?.length && Array.isArray(raced[0].topic_question_snapshot)) {
          const current = raced[0];
          const index = Array.isArray(current.answers) ? current.answers.length : 0;
          return { quizId: published.id, attemptId: current.id, question: current.topic_question_snapshot[index] ? publicTopicQuestion(current.topic_question_snapshot[index], topicRemainingSeconds(current, current.topic_question_snapshot[index], published.time_limit)) : null, isComplete: false };
        }
      }
      throw new Error(attemptError.message);
    }
    return { quizId: published.id, attemptId: created.id, question: publicTopicQuestion(snapshot[0], topicRemainingSeconds({ started_at: startedAt.toISOString(), answers: [] }, snapshot[0], published.time_limit)), isComplete: false };
  },

  async getCurrentTopicQuestion(attemptId: string, userId: string) {
    const { data: attempt, error } = await supabase.from('quiz_attempts').select('id, user_id, quiz_id, topic_id, started_at, status, answers, topic_question_snapshot')
      .eq('id', attemptId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!attempt || !attempt.topic_id) throw topicError('Topic attempt not found', 404);
    if (attempt.user_id !== userId) throw topicError('Not authorized to access this attempt', 403);
    if (attempt.status === 'completed') return { isComplete: true, question: null };
    if (attempt.status !== 'in-progress') throw topicError('Exam attempt is no longer active', 409);
    const snapshot = attempt.topic_question_snapshot as TopicSnapshotQuestion[] | null;
    if (!Array.isArray(snapshot) || !snapshot.length) throw topicError('Topic attempt is missing its question snapshot; contact support', 503);
    const index = Array.isArray(attempt.answers) ? attempt.answers.length : 0;
    const { data: quiz, error: quizError } = await supabase.from('quizzes').select('time_limit').eq('id', attempt.quiz_id).maybeSingle();
    if (quizError) throw new Error(quizError.message);
    return { isComplete: index >= snapshot.length, question: snapshot[index] ? publicTopicQuestion(snapshot[index], topicRemainingSeconds(attempt, snapshot[index], quiz?.time_limit)) : null };
  },

  async submitAnswer(attemptId: string, questionId: string, answer: number, userId: string) {
    const { data: attempt, error: lookupError } = await supabase.from('quiz_attempts')
      .select('id, user_id, quiz_id, topic_id, started_at, status, answers, score, topic_question_snapshot')
      .eq('id', attemptId).maybeSingle();
    if (lookupError) throw new Error(lookupError.message);
    if (!attempt || !attempt.topic_id) throw topicError('Topic attempt not found', 404);
    if (attempt.user_id !== userId) throw topicError('Not authorized to submit to this attempt', 403);
    if (attempt.status !== 'in-progress') throw topicError('Exam attempt is no longer active', 409);
    const snapshot = attempt.topic_question_snapshot as TopicSnapshotQuestion[] | null;
    const savedAnswers = attempt.answers;
    if (!Array.isArray(snapshot) || !Array.isArray(savedAnswers)) throw topicError('Topic attempt is missing its question snapshot; contact support', 503);
    const question = snapshot[savedAnswers.length];
    if (!question || question.id !== questionId) throw topicError('Answer does not match the current question', 400);
    if (!Number.isInteger(answer) || answer < -1 || answer >= question.options.length) throw topicError('Selected option is out of range', 400);
    const { data: quiz, error: quizError } = await supabase.from('quizzes').select('time_limit').eq('id', attempt.quiz_id).maybeSingle();
    if (quizError) throw new Error(quizError.message);
    if (topicRemainingSeconds(attempt, question, quiz?.time_limit) === 0 && answer !== -1) {
      throw topicError('Question time has expired; submit it unanswered', 409);
    }
    const isCorrect = answer === question.correctAnswer;
    const nextAnswers = [...savedAnswers, { questionId, selectedAnswer: answer === -1 ? null : answer, isCorrect, answeredAt: new Date().toISOString() }];
    const isComplete = nextAnswers.length === snapshot.length;
    const update = supabase.from('quiz_attempts').update({
      answers: nextAnswers, score: Number(attempt.score || 0) + (isCorrect ? questionPoints(question.points) : 0),
      ...(isComplete ? { status: 'completed', completed_at: new Date() } : {}),
    }).eq('id', attemptId).eq('user_id', userId).eq('status', 'in-progress')
      .eq('answers', JSON.stringify(savedAnswers));
    const { data: updated, error: updateError } = await update.select('id');
    if (updateError) throw new Error(updateError.message);
    if (!updated?.length) throw topicError('This answer was already submitted or the attempt changed. Refresh and try again', 409);
    return { isCorrect, isComplete };
  },

  // Get teacher analytics
  async getTeacherAnalytics(teacherId: string) {
    // Match the overview's unique enrolled-student metric, including teachers
    // who have courses and learners but have not authored an exam yet.
    const { totalStudents } = await analyticsService.getTeacherStudentSummary(teacherId);
    // Get all quizzes by this teacher
    const quizzes = await readAllRows('teacher_quizzes', 'id, title, course_id', query => query.eq('teacher_id', teacherId));

    if (!quizzes || quizzes.length === 0) {
      return {
        totalStudents,
        totalQuizzes: 0,
        totalAttempts: 0,
        avgScore: null,
        passRate: null,
        avgMarks: null,
        avgMaxMarks: null,
        totalMarksObtained: 0,
        totalMarksPossible: 0,
        passedAttempts: 0,
        reviewedAttempts: 0,
        pendingReviews: 0,
        recentAttempts: [],
        scoreDistribution: [],
        weeklyData: [],
        courseParticipation: [],
      };
    }

    const quizIds = quizzes.map(q => q.id);
    await finalizeExpiredTeacherAttempts({ quizIds });

    // Get all attempts for these quizzes
    const completedAttempts = await readRowsForIds('quiz_attempts',
      'id, quiz_id, user_id, status, topic_id, teacher_grade, score, max_score, answers, completed_at, teacher_quiz_snapshot', 'quiz_id', quizIds,
      query => query.eq('status', 'completed'));
    const summary = summarizeResults(completedAttempts);
    const { scores } = summary;

    // Performance tier distribution (derived from marks obtained vs total marks)
    const scoreDistribution = [
      { range: 'Needs Work', count: scores.filter(s => s < 50).length, color: '#EF4444' },
      { range: 'Developing', count: scores.filter(s => s >= 50 && s < 70).length, color: '#F59E0B' },
      { range: 'Proficient', count: scores.filter(s => s >= 70 && s < 85).length, color: '#10B981' },
      { range: 'Excellent', count: scores.filter(s => s >= 85).length, color: '#4ca1af' },
    ];

    // Weekly data for chart (last 4 weeks)
    const now = new Date();
    const weeklyData = [];
    for (let i = 3; i >= 0; i--) {
      const weekStart = new Date(now);
      weekStart.setDate(weekStart.getDate() - (i * 7) - 7);
      const weekEnd = new Date(now);
      weekEnd.setDate(weekEnd.getDate() - (i * 7));

      const weekAttempts = completedAttempts.filter(a => {
        const date = new Date(a.completed_at);
        return date >= weekStart && date < weekEnd;
      });
      const weekSummary = summarizeResults(weekAttempts);

      weeklyData.push({
        date: `Week ${4 - i}`,
        attempts: weekAttempts.length,
        avgMarks: weekSummary.avgMarks,
        avgMaxMarks: weekSummary.avgMaxMarks,
        avgScore: weekSummary.avgScore,
      });
    }

    // Course-wise participation data (enrolled count and participating students)
    const teacherCourses = await readAllRows('courses', 'id, title', query => query.eq('created_by', teacherId));
    const enrollments = await readRowsForIds('enrollments', 'id, user_id, course_id', 'course_id', teacherCourses.map(course => course.id));

    const courseParticipation: Array<{
      courseId: string;
      courseName: string;
      enrolledStudents: number;
      attemptedStudents: number;
      participationPercentage: number;
    }> = [];

    for (const course of teacherCourses) {
      const enrolledIds = new Set(enrollments.filter(enrollment => enrollment.course_id === course.id).map(enrollment => enrollment.user_id));
      const courseQuizIds = new Set(quizzes.filter(quiz => quiz.course_id === course.id).map(quiz => quiz.id));
      const attemptedStudents = new Set(completedAttempts
        .filter(attempt => courseQuizIds.has(attempt.quiz_id) && enrolledIds.has(attempt.user_id)).map(attempt => attempt.user_id)).size;

      const enrolledStudents = enrolledIds.size;
      const participationPercentage = enrolledStudents > 0
        ? Math.round((attemptedStudents / enrolledStudents) * 100)
        : 0;

      courseParticipation.push({
        courseId: course.id,
        courseName: course.title,
        enrolledStudents,
        attemptedStudents,
        participationPercentage,
      });
    }

    return {
      totalStudents,
      totalQuizzes: quizzes.length,
      totalAttempts: completedAttempts.length,
      avgScore: summary.avgScore,
      passRate: summary.passRate,
      avgMarks: summary.avgMarks,
      avgMaxMarks: summary.avgMaxMarks,
      totalMarksObtained: summary.totalMarksObtained,
      totalMarksPossible: summary.totalMarksPossible,
      passedAttempts: summary.passedAttempts,
      reviewedAttempts: summary.reviewedAttempts,
      pendingReviews: summary.pendingReviews,
      scoreDistribution,
      weeklyData,
      courseParticipation,
    };
  },

  // Get student analytics
  async getStudentAnalytics(userId: string) {
    await finalizeExpiredTeacherAttempts({ studentId: userId });

    const allAttempts = await readAllRows('quiz_attempts',
      'id, status, topic_id, teacher_grade, score, max_score, answers, completed_at, teacher_quiz_snapshot',
      query => query.eq('user_id', userId).eq('status', 'completed'));
    const summary = summarizeResults(allAttempts);
    const attempts = allAttempts.filter(attempt => finalResultMarks(attempt) !== null)
      .sort((left, right) => new Date(left.completed_at).getTime() - new Date(right.completed_at).getTime());
    const { pendingReviews } = summary;

    if (!attempts || attempts.length === 0) {
      return {
        totalQuizzes: (allAttempts || []).length,
        reviewedAttempts: 0,
        pendingReviews,
        avgScore: null,
        passRate: null,
        avgMarks: null,
        avgMaxMarks: null,
        totalMarksObtained: 0,
        totalMarksPossible: 0,
        passedAttempts: 0,
        streakDays: 0,
        performanceData: [],
      };
    }

    // Performance data for chart (last 6 graded attempts, using actual marks)
    const performanceData = attempts.slice(-6).map((a, index) => {
      const marks = finalResultMarks(a)!;
      const pct = finalResultPercentage(a);
      const snapshotTitle = typeof a.teacher_quiz_snapshot?.title === 'string' ? a.teacher_quiz_snapshot.title : undefined;
      return {
        week: snapshotTitle ? (snapshotTitle.length > 16 ? `${snapshotTitle.slice(0, 15)}…` : snapshotTitle) : `Exam ${index + 1}`,
        marks: marks.obtainedMarks,
        maxMarks: marks.maxMarks,
        score: pct !== null ? Math.round(pct) : 0,
      };
    });

    // Calculate streak (simplified - days with at least one quiz)
    let streakDays = 0;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 0; i < 30; i++) {
      const checkDate = new Date(today);
      checkDate.setDate(checkDate.getDate() - i);
      const hasAttempt = attempts.some(a => {
        const attemptDate = new Date(a.completed_at);
        attemptDate.setHours(0, 0, 0, 0);
        return attemptDate.getTime() === checkDate.getTime();
      });
      if (hasAttempt || i === 0) {
        if (hasAttempt) streakDays++;
      } else {
        break;
      }
    }

    return {
      totalQuizzes: (allAttempts || []).length,
      reviewedAttempts: summary.reviewedAttempts,
      pendingReviews,
      avgScore: summary.avgScore,
      passRate: summary.passRate,
      avgMarks: summary.avgMarks,
      avgMaxMarks: summary.avgMaxMarks,
      totalMarksObtained: summary.totalMarksObtained,
      totalMarksPossible: summary.totalMarksPossible,
      passedAttempts: summary.passedAttempts,
      streakDays,
      performanceData,
    };
  },

  async getHint(questionId: string) {
      const { data: question, error } = await supabase
      .from('questions')
      .select('*')
      .eq('id', questionId)
      .single();
      if (error && error.code !== 'PGRST116') {
        throw Object.assign(new Error('Question hint could not be loaded. Please retry.'), { statusCode: 503 });
      }
      if (!question) throw Object.assign(new Error('Question not found'), { statusCode: 404 });
      // explanation is the canonical schema field. Old installations may
      // additionally have hint; read that legacy value without requiring it.
      const hint = typeof question.explanation === 'string' ? question.explanation : question.hint;
      return typeof hint === 'string' && hint.trim() ? hint : 'No hint available.';
  },

  async getQuizHistory(userId: string) {
      await finalizeExpiredTeacherAttempts({ studentId: userId });

      // Get user's quiz attempts
      const { data: attempts, error } = await supabase
        .from('quiz_attempts')
        .select('*')
        .eq('user_id', userId)
        .order('completed_at', { ascending: false });

      if (error) throw new Error(error.message);
      if (!attempts || attempts.length === 0) return [];

      // Get quiz titles & course links
      const teacherIds = [...new Set(attempts.filter(a => !a.topic_id).map(a => a.quiz_id).filter(Boolean))];
      const topicIds = [...new Set(attempts.filter(a => a.topic_id).map(a => a.quiz_id).filter(Boolean))];
      const { data: teacherQuizzes, error: teacherError } = teacherIds.length
        ? await supabase.from('teacher_quizzes').select('id, title, course_id').in('id', teacherIds)
        : { data: [], error: null };
      if (teacherError) throw new Error(teacherError.message);
      const { data: topicQuizzes, error: topicError } = topicIds.length
        ? await supabase.from('quizzes').select('id, title').in('id', topicIds)
        : { data: [], error: null };
      if (topicError) throw new Error(topicError.message);

      const courseIds = [...new Set((teacherQuizzes || []).map((q: any) => q.course_id).filter((id: unknown) => typeof id === 'string' && id.trim()))];
      const { data: courses } = courseIds.length
        ? await supabase.from('courses').select('id, title').in('id', courseIds)
        : { data: [] };
      const courseMap = new Map((courses || []).map((c: any) => [c.id, c.title]));
      const teacherQuizMap = new Map((teacherQuizzes || []).map((q: any) => [q.id, q]));
      const quizMap = new Map([...(teacherQuizzes || []), ...(topicQuizzes || [])].map((q: any) => [q.id, q.title]));

      return attempts.map(attempt => {
        const reviewed = canReleaseStudentResult(attempt);
        const liveQuiz = !attempt.topic_id ? teacherQuizMap.get(attempt.quiz_id) : null;
        const reviewQuiz = !attempt.topic_id ? reviewQuizForAttempt(attempt, liveQuiz) : null;
        const questions: QuizQuestion[] = Array.isArray(reviewQuiz?.questions) ? reviewQuiz.questions : [];
        const reviewAnswers = reviewQuiz ? answersForReview(attempt, reviewQuiz) : [];
        const resolved = resolveAttemptMarks(attempt, questions, reviewAnswers);
        const courseId = liveQuiz?.course_id || attempt.teacher_quiz_snapshot?.course_id || null;
        const pct = reviewed ? finalResultPercentage(attempt) : null;

        return {
          _id: attempt.id,
          quizId: attempt.quiz_id,
          quizTitle: reviewQuiz?.title || quizMap.get(attempt.quiz_id) || 'Exam',
          courseTitle: courseId ? (courseMap.get(courseId) || 'General') : 'General',
          obtainedMarks: reviewed ? resolved.obtainedMarks : null,
          maxScore: resolved.maxScore,
          questionCount: resolved.totalQuestions,
          score: pct !== null ? Math.round(pct) : null,
          totalQuestions: resolved.maxScore,
          correctAnswers: reviewed ? resolved.obtainedMarks : null,
          timeTaken: 0,
          isCompleted: attempt.status === 'completed',
          attemptedAt: attempt.completed_at || attempt.started_at,
          teacherMarks: reviewed ? resolved.obtainedMarks : undefined,
          teacherGrade: reviewed ? attempt.teacher_grade : undefined,
          teacherFeedback: reviewed ? attempt.teacher_feedback : undefined,
          reviewStatus: reviewed ? 'reviewed' : 'pending',
          autoSubmitted: attempt.auto_submitted === true,
          submissionReason: attempt.submission_reason || null,
        };
      });
  },

};
