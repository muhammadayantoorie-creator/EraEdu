process.env.JWT_SECRET = 'test-secret-key-minimum-32-characters-ok';
process.env.SUPABASE_URL = 'https://placeholder.supabase.co';
process.env.SUPABASE_KEY = 'placeholder-anon-key';
process.env.NODE_ENV = 'test';

const mockFrom = jest.fn();
const mockRpc = jest.fn();
const mockAssertStudentEmailPolicy = jest.fn().mockResolvedValue(undefined);

jest.mock('../config/supabase', () => ({ supabase: { from: mockFrom, rpc: mockRpc } }));
jest.mock('../services/authService', () => ({ assertStudentEmailPolicy: mockAssertStudentEmailPolicy }));

import { normalizeAttemptAnswers, optionOrderForAttempt, quizService } from '../services/quizService';

const questions = [
  { text: 'Q1', options: ['A', 'B', 'C'], correctAnswer: 0, difficulty: 'Easy' },
  { text: 'Q2', options: ['A', 'B', 'C'], correctAnswer: 1, difficulty: 'Easy' },
  { text: 'Q3', options: ['A', 'B', 'C'], correctAnswer: 2, difficulty: 'Easy' },
];
const quizId = 'quiz-123';

function displayedIndexFor(attemptId: string, questionIndex: number, canonicalIndex: number) {
  return optionOrderForAttempt(questions[questionIndex].options.length, attemptId, questionIndex).indexOf(canonicalIndex);
}

function answersWithOnlyQ3Correct(attemptId: string) {
  return [
    { questionId: `${quizId}-q0`, selectedAnswer: displayedIndexFor(attemptId, 0, 1) },
    { questionId: `${quizId}-q1`, selectedAnswer: displayedIndexFor(attemptId, 1, 0) },
    { questionId: `${quizId}-q2`, selectedAnswer: displayedIndexFor(attemptId, 2, 2) },
  ];
}

describe('normalized teacher-quiz answers (no auto-grading)', () => {
  it.each(['attempt-alpha', 'attempt-bravo', 'attempt-charlie'])(
    'stores canonical answer indices without auto-grading for %s',
    (attemptId) => {
      const result = normalizeAttemptAnswers(quizId, attemptId, questions, answersWithOnlyQ3Correct(attemptId));

      expect(result.score).toBe(0);
      expect(result.answers.map((answer) => answer.selectedAnswer)).toEqual([1, 0, 2]);
      expect(result.answers.map((answer) => answer.isCorrect)).toEqual([null, null, null]);
      expect(result.answers.every((answer) => answer.answerVersion === 2)).toBe(true);
    },
  );

  it('keeps an unanswered MCQ unscored with no selected canonical option and isCorrect = null', () => {
    const result = normalizeAttemptAnswers(quizId, 'attempt-unanswered', questions, [
      { questionId: `${quizId}-q0`, selectedAnswer: -1 },
    ]);

    expect(result.score).toBe(0);
    expect(result.answers[0]).toMatchObject({ selectedAnswer: null, isCorrect: null });
  });

  it.each([
    [[{ questionId: `${quizId}-q0`, selectedAnswer: 3 }], 'out of range'],
    [[{ questionId: `${quizId}-q0`, selectedAnswer: null }], 'must be an integer'],
    [[{ questionId: `${quizId}-q0`, selectedAnswer: true }], 'must be an integer'],
    [[{ questionId: `${quizId}-q0`, selectedAnswer: '0' }], 'must be an integer'],
    [[{ questionId: `${quizId}-q0`, selectedAnswer: 0 }, { questionId: `${quizId}-q0`, selectedAnswer: 1 }], 'only be answered once'],
    [[{ questionId: 'other-quiz-q0', selectedAnswer: 0 }], 'does not belong'],
  ])('rejects invalid answer payloads: %s', (answers, message) => {
    expect(() => normalizeAttemptAnswers(quizId, 'attempt-invalid', questions, answers as any)).toThrow(message);
  });

  it('never auto-grades weighted MCQ or short-answer questions at submission time', () => {
    const weightedQuestions = [
      { text: 'Q1', options: ['A', 'B', 'C'], correctAnswer: 0, difficulty: 'Easy', points: 4 },
      { text: 'Q2', options: [], correctAnswer: -1, questionType: 'shortAnswer' as const, answerText: 'photon', difficulty: 'Hard', points: 6 },
    ];
    const attemptId = 'attempt-weighted';
    const displayedRight = optionOrderForAttempt(3, attemptId, 0).indexOf(0);
    const result = normalizeAttemptAnswers(quizId, attemptId, weightedQuestions, [
      { questionId: `${quizId}-q0`, selectedAnswer: displayedRight },
      { questionId: `${quizId}-q1`, selectedAnswer: 'Photon' },
    ]);
    expect(result.score).toBe(0);
    expect(result.answers[0]).toMatchObject({ questionType: 'multipleChoice', selectedAnswer: 0, isCorrect: null });
    expect(result.answers[1]).toMatchObject({ questionType: 'shortAnswer', selectedAnswer: 'Photon', isCorrect: null });
  });
});

function setupSnapshotSubmission({ status = 'in-progress', score = 0 }: { status?: string; score?: number } = {}) {
  const notify = jest.fn().mockResolvedValue({ error: null });
  const snapshot = {
    id: quizId,
    title: 'Exam',
    teacher_id: 'teacher-1',
    questions,
  };
  const attempt = {
    id: 'attempt-1',
    user_id: 'student-1',
    quiz_id: quizId,
    status,
    score,
    max_score: questions.length,
    started_at: new Date().toISOString(),
    teacher_quiz_snapshot: snapshot,
  };
  mockFrom.mockImplementation((table: string) => {
    if (table === 'quiz_attempts') {
      return {
        select: () => ({ eq: () => ({ eq: () => ({ single: async () => ({ data: attempt, error: null }) }) }) }),
      };
    }
    if (table === 'cheating_violations') {
      return { select: () => ({ in: () => ({ order: async () => ({ data: [], error: null }) }) }) };
    }
    if (table === 'notifications') return { insert: notify };
    if (table === 'teacher_quizzes') return { select: () => ({ eq: () => ({ single: async () => ({ data: { teacher_id: 'current-teacher' }, error: null }) }) }) };
    throw new Error(`Unexpected table ${table}`);
  });
  mockRpc.mockImplementation(async (fn: string, params: any) => {
    if (fn !== 'teacher_attempt_action') throw new Error(`Unexpected RPC ${fn}`);
    if (params.p_action === 'answer') {
      return { data: { ...attempt, status: 'in-progress' }, error: null };
    }
    if (params.p_action === 'submit') {
      return {
        data: {
          ...attempt,
          status: 'completed',
          score: 0,
          max_score: questions.length,
          newlyCompleted: true,
        },
        error: null,
      };
    }
    throw new Error(`Unexpected action ${params.p_action}`);
  });
  return { attempt, snapshot, notify };
}

describe('snapshot-backed submission and resubmission guard', () => {
  beforeEach(() => {
    mockFrom.mockReset();
    mockRpc.mockReset();
    mockAssertStudentEmailPolicy.mockClear();
  });

  it('sends canonical ungraded answers to the server-owned snapshot and keeps submission pending teacher grading', async () => {
    const { notify } = setupSnapshotSubmission();

    await expect(quizService.submitAllAnswers('attempt-1', 'student-1', answersWithOnlyQ3Correct('attempt-1')))
      .resolves.toMatchObject({ reviewPending: true, status: 'completed' });
    expect(mockRpc).toHaveBeenNthCalledWith(1, 'teacher_attempt_action', expect.objectContaining({
      p_action: 'answer',
      p_answers: expect.arrayContaining([
        expect.objectContaining({ questionId: `${quizId}-q0`, selectedAnswer: 1, isCorrect: null }),
        expect.objectContaining({ questionId: `${quizId}-q1`, selectedAnswer: 0, isCorrect: null }),
        expect.objectContaining({ questionId: `${quizId}-q2`, selectedAnswer: 2, isCorrect: null }),
      ]),
    }));
    expect(mockRpc).toHaveBeenNthCalledWith(2, 'teacher_attempt_action', expect.objectContaining({ p_action: 'submit' }));
    expect(notify).toHaveBeenCalledWith([expect.objectContaining({ user_id: 'current-teacher' })]);
  });

  it('returns the existing completed result for a stale duplicate submit without parsing or writing it again', async () => {
    setupSnapshotSubmission({ status: 'completed', score: 0 });
    await expect(quizService.submitAllAnswers('attempt-1', 'student-1', [
      { questionId: `${quizId}-q0`, selectedAnswer: true as any },
    ])).resolves.toMatchObject({ reviewPending: true, status: 'completed' });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('requires administrator review instead of regrading a legacy in-progress teacher exam', async () => {
    const attempt = { id: 'attempt-1', user_id: 'student-1', quiz_id: quizId, status: 'in-progress' };
    mockFrom.mockImplementation((table: string) => {
      if (table === 'quiz_attempts') {
        return { select: () => ({ eq: () => ({ eq: () => ({ single: async () => ({ data: attempt, error: null }) }) }) }) };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    await expect(quizService.submitAllAnswers('attempt-1', 'student-1', []))
      .rejects.toMatchObject({ statusCode: 409, code: 'LEGACY_TEACHER_ATTEMPT_REVIEW_REQUIRED' });
  });
});

function setupResult(attempt: any) {
  const quiz = { id: quizId, title: 'Quiz', description: '', teacher_id: 'teacher-1', questions };
  mockFrom.mockImplementation((table: string) => {
    if (table === 'quiz_attempts') return { select: () => ({ eq: () => ({ single: async () => ({ data: attempt, error: null }) }) }) };
    if (table === 'teacher_quizzes') return { select: () => ({ eq: () => ({ single: async () => ({ data: quiz, error: null }) }) }) };
    throw new Error(`Unexpected table ${table}`);
  });
}

describe('student results DTO', () => {
  beforeEach(() => {
    mockFrom.mockReset();
    mockRpc.mockReset();
  });

  it('returns teacher-assigned total marks and per-question marks without percentages or answer keys', async () => {
    setupResult({
      id: 'attempt-1',
      user_id: 'student-1',
      quiz_id: quizId,
      status: 'completed',
      score: 0,
      max_score: 3,
      teacher_marks: 2.5,
      teacher_grade: 83,
      teacher_feedback: 'Well done',
      answers: [
        { questionId: `${quizId}-q0`, selectedAnswer: 1, isCorrect: null, questionType: 'multipleChoice', awardedPoints: 0.5, manuallyGraded: true, answerVersion: 2 },
        { questionId: `${quizId}-q1`, selectedAnswer: 0, isCorrect: null, questionType: 'multipleChoice', awardedPoints: 1, manuallyGraded: true, answerVersion: 2 },
        { questionId: `${quizId}-q2`, selectedAnswer: 2, isCorrect: null, questionType: 'multipleChoice', awardedPoints: 1, manuallyGraded: true, answerVersion: 2 },
      ],
    });

    const result: any = await quizService.getAttemptResults('attempt-1', 'student-1', 'student');
    expect(result).toMatchObject({
      obtainedMarks: 2.5,
      score: 2.5,
      maxScore: 3,
      totalQuestions: 3,
      answers: expect.arrayContaining([
        expect.objectContaining({ questionId: `${quizId}-q0`, selectedAnswer: 1, awardedPoints: 0.5, isCorrect: null }),
        expect.objectContaining({ questionId: `${quizId}-q2`, selectedAnswer: 2, awardedPoints: 1, isCorrect: null }),
      ]),
    });
    expect(result).not.toHaveProperty('percentage');
    expect(result.quiz.questions[0]).not.toHaveProperty('correctAnswer');
  });

  it('keeps pre-review student results pending and rejects another student', async () => {
    setupResult({ id: 'attempt-1', user_id: 'student-1', quiz_id: quizId, status: 'completed', score: 0, max_score: 3, answers: [], teacher_grade: null, teacher_marks: null });
    await expect(quizService.getAttemptResults('attempt-1', 'student-1', 'student'))
      .resolves.toMatchObject({ reviewPending: true, quiz: { questions: [] } });
    await expect(quizService.getAttemptResults('attempt-1', 'student-2', 'student')).rejects.toThrow('Unauthorized');
  });

  it('never releases questions or marks for an active attempt even if a grade is present', async () => {
    setupResult({ id: 'attempt-1', user_id: 'student-1', quiz_id: quizId, status: 'in-progress', score: 0, max_score: 3, answers: [], teacher_grade: 33 });

    const result = await quizService.getAttemptResults('attempt-1', 'student-1', 'student');
    expect(result).toMatchObject({ reviewPending: true, quiz: { questions: [] } });
    expect(result).not.toHaveProperty('answers');
    expect(result).not.toHaveProperty('score');
  });
});

describe('completed-attempt review boundary', () => {
  const update = jest.fn();
  const statusFilter = jest.fn();
  const notifyInsert = jest.fn();
  function setup(status: string, rows: any[] = [{ id: 'attempt-1' }]) {
    update.mockReset();
    notifyInsert.mockReset().mockResolvedValue({ error: null });
    statusFilter.mockReset().mockReturnValue({ select: async () => ({ data: rows, error: null }) });
    update.mockReturnValue({ eq: () => ({ eq: statusFilter }) });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'quiz_attempts') return {
        select: () => ({ eq: () => ({ single: async () => ({ data: { quiz_id: quizId, user_id: 'student-1', status, max_score: 10 }, error: null }) }) }),
        update,
      };
      if (table === 'teacher_quizzes') return { select: () => ({ eq: () => ({ single: async () => ({ data: { teacher_id: 'teacher-1', title: 'Exam' }, error: null }) }) }) };
      if (table === 'notifications') return { insert: notifyInsert };
      throw new Error(`Unexpected table ${table}`);
    });
  }

  it('rejects early review and does not write marks', async () => {
    setup('in-progress');
    await expect(quizService.gradeSubmission('attempt-1', 'teacher-1', undefined, 'Reviewed', undefined, 7)).rejects.toMatchObject({ statusCode: 409 });
    expect(update).not.toHaveBeenCalled();
  });

  it('permits completed review only with an atomic completed-status predicate', async () => {
    setup('completed');
    await expect(quizService.gradeSubmission('attempt-1', 'teacher-1', undefined, 'Reviewed', undefined, 7)).resolves.toEqual({
      success: true,
      obtainedMarks: 7,
      maxScore: 10,
    });
    expect(statusFilter).toHaveBeenCalledWith('status', 'completed');
    expect(notifyInsert).toHaveBeenCalledWith([expect.objectContaining({
      message: 'Your exam "Exam" has been graded. Marks: 7 / 10',
    })]);
    setup('completed', []);
    await expect(quizService.gradeSubmission('attempt-1', 'teacher-1', undefined, 'Reviewed', undefined, 7)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rejects another teacher and invalid review input', async () => {
    setup('completed');
    await expect(quizService.gradeSubmission('attempt-1', 'teacher-2', undefined, 'Reviewed', undefined, 5)).rejects.toThrow('Unauthorized');
    await expect(quizService.gradeSubmission('attempt-1', 'teacher-1', NaN, '')).rejects.toMatchObject({ statusCode: 400 });
    await expect(quizService.gradeSubmission('attempt-1', 'teacher-1', undefined, '', undefined, -1)).rejects.toMatchObject({ statusCode: 400 });
    expect(update).not.toHaveBeenCalled();
  });

  it('persists manual per-question marks for BOTH MCQs and short answers and sums total marks', async () => {
    const mixedQuestions = [
      { text: 'MCQ', options: ['A', 'B'], correctAnswer: 0, difficulty: 'Easy', points: 2 },
      { text: 'Explain agents', options: [], correctAnswer: -1, questionType: 'shortAnswer' as const, difficulty: 'Medium', points: 3 },
    ];
    update.mockReset();
    notifyInsert.mockReset().mockResolvedValue({ error: null });
    statusFilter.mockReset().mockReturnValue({ select: async () => ({ data: [{ id: 'attempt-1' }], error: null }) });
    update.mockReturnValue({ eq: () => ({ eq: statusFilter }) });
    mockFrom.mockImplementation((table: string) => {
      if (table === 'quiz_attempts') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  quiz_id: quizId,
                  user_id: 'student-1',
                  status: 'completed',
                  max_score: 5,
                  answers: [
                    { questionId: `${quizId}-q0`, selectedAnswer: 0, isCorrect: null, questionType: 'multipleChoice', answerVersion: 2 },
                    { questionId: `${quizId}-q1`, selectedAnswer: 'Agents reason and act', isCorrect: null, questionType: 'shortAnswer', answerVersion: 2 },
                  ],
                  teacher_quiz_snapshot: { id: quizId, title: 'Agentic AI', teacher_id: 'teacher-1', questions: mixedQuestions },
                },
                error: null,
              }),
            }),
          }),
          update,
        };
      }
      if (table === 'teacher_quizzes') {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { teacher_id: 'teacher-1', title: 'Agentic AI', questions: mixedQuestions }, error: null }) }) }) };
      }
      if (table === 'notifications') return { insert: notifyInsert };
      throw new Error(`Unexpected table ${table}`);
    });

    await expect(
      quizService.gradeSubmission('attempt-1', 'teacher-1', undefined, 'Great work', {
        [`${quizId}-q0`]: 2,
        [`${quizId}-q1`]: 2.5,
      }),
    ).resolves.toEqual({ success: true, obtainedMarks: 4.5, maxScore: 5 });

    expect(update).toHaveBeenCalledWith({
      teacher_marks: 4.5,
      teacher_grade: 90,
      teacher_feedback: 'Great work',
      answers: [
        {
          questionId: `${quizId}-q0`,
          selectedAnswer: 0,
          isCorrect: null,
          questionType: 'multipleChoice',
          awardedPoints: 2,
          manuallyGraded: true,
          answerVersion: 2,
        },
        {
          questionId: `${quizId}-q1`,
          selectedAnswer: 'Agents reason and act',
          isCorrect: null,
          questionType: 'shortAnswer',
          awardedPoints: 2.5,
          manuallyGraded: true,
          answerVersion: 2,
        },
      ],
    });
    expect(notifyInsert).toHaveBeenCalledWith([expect.objectContaining({
      message: 'Your exam "Agentic AI" has been graded. Marks: 4.5 / 5',
    })]);

    // Rejects per-question marks exceeding question max points
    update.mockClear();
    await expect(
      quizService.gradeSubmission('attempt-1', 'teacher-1', undefined, '', { [`${quizId}-q1`]: 4 }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      quizService.gradeSubmission('attempt-1', 'teacher-1', undefined, '', { [`${quizId}-q0`]: 3 }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(update).not.toHaveBeenCalled();
  });
});
