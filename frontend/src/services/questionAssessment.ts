export type AssessmentQuestionType = 'multipleChoice' | 'shortAnswer';

export interface ExamQuestionDraft {
  text: string;
  questionType?: AssessmentQuestionType;
  options?: string[];
  correctAnswer?: number;
  difficulty: string;
  explanation?: string;
  timeLimit: number;
  points?: number;
  answerText?: string;
}

interface QuestionAssessmentDraft {
  questionTitle: string;
  description: string;
  courseId: string;
  questionScheduledStart: string;
  cameraMonitoring: boolean;
  violationLimit: number;
  questions: ExamQuestionDraft[];
}

export type ExamTimingMode = 'perQuestion' | 'overall';
// 'fullDuration': each student gets the whole exam time from their own start.
// 'commonDeadline': everyone finishes at scheduled start + exam time.
export type LateJoinPolicy = 'fullDuration' | 'commonDeadline';
export const MAX_EXAM_MINUTES = 600;
export const MIN_QUESTION_SECONDS = 10;
export const MAX_QUESTION_SECONDS = 3600;

export interface ExamAssessmentDraft {
  title: string;
  description: string;
  courseId: string;
  scheduledStart: string | null;
  // 'overall': one timer of overallMinutes for the whole exam.
  timingMode?: ExamTimingMode;
  overallMinutes?: number;
  // Scheduled exams: how late students are timed, and when joining closes.
  latePolicy?: LateJoinPolicy | '';
  joinDeadline?: string | null;
  cameraMonitoring: boolean;
  violationLimit: number;
  questions: ExamQuestionDraft[];
}

export interface AssessmentBankQuestion {
  _id: string;
  courseId: string | null;
  topicId: string | null;
  questionType: string;
  timeLimit?: number;
  points?: number;
}

export const MIN_QUESTION_POINTS = 1;
export const MAX_QUESTION_POINTS = 1000;

export function normalizeQuestionPoints(value: unknown, fallback = 1): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number(value);
  if (!Number.isInteger(parsed) || parsed < MIN_QUESTION_POINTS || parsed > MAX_QUESTION_POINTS) {
    throw new Error(`Points must be a whole number between ${MIN_QUESTION_POINTS} and ${MAX_QUESTION_POINTS}`);
  }
  return parsed;
}

export function calculateTotalPoints(
  questions: Array<{ points?: unknown }>,
  selectedBankQuestions: Array<{ points?: unknown }> = [],
): number {
  const safePoints = (value: unknown) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= MIN_QUESTION_POINTS && parsed <= MAX_QUESTION_POINTS ? parsed : 1;
  };
  return [...questions, ...selectedBankQuestions].reduce((sum, item) => sum + safePoints(item?.points), 0);
}

function validateAndSelectBankQuestions(
  courseId: string,
  selectedBankIds: string[],
  bankQuestions: AssessmentBankQuestion[],
): AssessmentBankQuestion[] {
  if (new Set(selectedBankIds).size !== selectedBankIds.length) {
    throw new Error('Select each bank question only once');
  }
  const byId = new Map(bankQuestions.map((question) => [question._id, question]));
  return selectedBankIds.map((id) => {
    const question = byId.get(id);
    if (!question || question.courseId !== courseId || !question.topicId) {
      throw new Error('Selected bank questions are unavailable for this course. Refresh the bank and select them again.');
    }
    if (!['multipleChoice', 'shortAnswer'].includes(question.questionType)) {
      throw new Error('Only multiple-choice and short-answer bank questions can be added.');
    }
    return question;
  });
}

function normalizeManualQuestion(
  question: ExamQuestionDraft,
  index: number,
  defaultType: AssessmentQuestionType,
) {
  if (!question.text.trim()) {
    throw new Error('All questions must have text');
  }
  const questionType: AssessmentQuestionType = question.questionType === 'shortAnswer'
    ? 'shortAnswer'
    : question.questionType === 'multipleChoice'
      ? 'multipleChoice'
      : defaultType;
  let points: number;
  try {
    points = normalizeQuestionPoints(question.points, 1);
  } catch {
    throw new Error(`Question ${index + 1}: points must be a whole number between ${MIN_QUESTION_POINTS} and ${MAX_QUESTION_POINTS}`);
  }

  // An empty or zero time means the default 60 seconds, as before.
  const timeLimit = !question.timeLimit ? 60 : question.timeLimit;
  if (!Number.isInteger(timeLimit) || timeLimit < MIN_QUESTION_SECONDS || timeLimit > MAX_QUESTION_SECONDS) {
    throw new Error(`Question ${index + 1}: time must be between ${MIN_QUESTION_SECONDS} seconds and ${MAX_QUESTION_SECONDS / 60} minutes`);
  }

  if (questionType === 'shortAnswer') {
    return {
      text: question.text,
      options: [] as string[],
      correctAnswer: -1,
      questionType: 'shortAnswer' as const,
      difficulty: question.difficulty || 'Medium',
      ...(question.explanation !== undefined ? { explanation: question.explanation } : {}),
      timeLimit,
      points,
      ...(question.answerText ? { answerText: question.answerText } : {}),
    };
  }

  const options = Array.isArray(question.options) ? question.options : [];
  if (options.length < 2 || options.some((option) => !String(option).trim())) {
    throw new Error(`Question ${index + 1}: all options must be filled`);
  }
  const correctAnswer = typeof question.correctAnswer === 'number' ? question.correctAnswer : 0;
  if (!Number.isInteger(correctAnswer) || correctAnswer < 0 || correctAnswer >= options.length) {
    throw new Error(`Question ${index + 1}: select a valid correct answer`);
  }

  return {
    text: question.text,
    options,
    correctAnswer,
    questionType: 'multipleChoice' as const,
    difficulty: question.difficulty || 'Medium',
    ...(question.explanation !== undefined ? { explanation: question.explanation } : {}),
    timeLimit,
    points,
  };
}

// Scheduled exams need a late-joining policy and a last joining time. The
// joining window is inclusive and starts at the scheduled start; with a
// common deadline it must close before the exam ends. Unscheduled exams have
// no joining window. Returns the fields to send.
export function validateJoiningPolicy(
  scheduledStart: string | null,
  latePolicy: LateJoinPolicy | '' | undefined,
  joinDeadline: string | null | undefined,
  durationMinutes: number,
): { latePolicy?: LateJoinPolicy; joinDeadline: string | null } {
  if (!scheduledStart) {
    return { ...(latePolicy ? { latePolicy } : {}), joinDeadline: null };
  }
  if (latePolicy !== 'fullDuration' && latePolicy !== 'commonDeadline') {
    throw new Error('Choose a late-joining policy for this scheduled exam');
  }
  if (!joinDeadline) throw new Error('Set the last joining time for this scheduled exam');
  const start = Date.parse(scheduledStart);
  const join = Date.parse(joinDeadline);
  if (Number.isNaN(join)) throw new Error('The last joining time is not a valid date');
  if (join < start) throw new Error('The last joining time cannot be before the scheduled start time');
  if (latePolicy === 'commonDeadline' && join >= start + durationMinutes * 60_000) {
    throw new Error('With a Common Exam Deadline, the last joining time must be before the exam ends (scheduled start + exam duration)');
  }
  return { latePolicy, joinDeadline };
}

export function buildExamPayload(
  draft: ExamAssessmentDraft,
  selectedBankIds: string[],
  bankQuestions: AssessmentBankQuestion[],
  isEditing = false,
) {
  if (!draft.courseId) throw new Error('Please select a course');
  if (!draft.title.trim()) throw new Error('Exam title is required');
  const activeBankIds = isEditing ? [] : selectedBankIds;
  if (!draft.questions.length && !activeBankIds.length) {
    throw new Error('Add a question or select one from the bank');
  }

  const selectedQuestions = validateAndSelectBankQuestions(draft.courseId, activeBankIds, bankQuestions);
  const questions = draft.questions.map((question, index) => normalizeManualQuestion(question, index, 'multipleChoice'));
  const totalSeconds = [...questions, ...selectedQuestions]
    .reduce((sum, question) => sum + (question.timeLimit || 60), 0);
  const timingMode: ExamTimingMode = draft.timingMode === 'overall' ? 'overall' : 'perQuestion';
  if (timingMode === 'overall') {
    const minutes = draft.overallMinutes;
    if (!minutes) {
      throw new Error('Set the whole-exam time before saving');
    }
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_EXAM_MINUTES) {
      throw new Error(`Whole-exam time must be between 1 minute and ${MAX_EXAM_MINUTES / 60} hours`);
    }
  } else if (Math.ceil(totalSeconds / 60) > MAX_EXAM_MINUTES) {
    throw new Error(`The question timers add up to more than ${MAX_EXAM_MINUTES / 60} hours. Shorten some questions or use a whole-exam timer.`);
  }

  const timeLimit = timingMode === 'overall'
    ? draft.overallMinutes as number
    : Math.max(1, Math.ceil(totalSeconds / 60));
  const joining = validateJoiningPolicy(draft.scheduledStart, draft.latePolicy, draft.joinDeadline, timeLimit);

  return {
    title: draft.title.trim(),
    description: draft.description || '',
    courseId: draft.courseId,
    scheduledStart: draft.scheduledStart,
    ...joining,
    timingMode,
    timeLimit,
    cameraMonitoring: draft.cameraMonitoring,
    violationLimit: draft.violationLimit,
    ...(isEditing ? {} : { bankQuestionIds: [...activeBankIds] }),
    questions,
  };
}

export function buildQuestionAssessmentPayload(
  draft: QuestionAssessmentDraft,
  selectedBankIds: string[],
  bankQuestions: AssessmentBankQuestion[],
) {
  if (!draft.courseId) throw new Error('Please select a course');
  if (!draft.questionTitle.trim()) throw new Error('Title is required');
  if (!draft.questions.length && !selectedBankIds.length) {
    throw new Error('Add a question or select one from the bank');
  }

  const selectedQuestions = validateAndSelectBankQuestions(draft.courseId, selectedBankIds, bankQuestions);
  const questions = draft.questions.map((question, index) => normalizeManualQuestion(question, index, 'shortAnswer'));
  const totalSeconds = [...questions, ...selectedQuestions]
    .reduce((sum, question) => sum + (question.timeLimit || 60), 0);

  return {
    title: draft.questionTitle.trim(),
    description: draft.description || 'Question assessment',
    courseId: draft.courseId,
    scheduledStart: draft.questionScheduledStart.trim()
      ? new Date(draft.questionScheduledStart).toISOString()
      : null,
    timeLimit: Math.max(1, Math.ceil(totalSeconds / 60)),
    cameraMonitoring: draft.cameraMonitoring,
    violationLimit: draft.violationLimit,
    // The server loads and snapshots bank questions, including their answer keys.
    bankQuestionIds: [...selectedBankIds],
    questions,
  };
}
