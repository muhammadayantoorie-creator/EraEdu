process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'isolated-late-join-policy-secret-minimum-32-characters';
process.env.SUPABASE_URL = 'https://placeholder.supabase.co';
process.env.SUPABASE_KEY = 'placeholder-key';
const mockFrom = jest.fn();
jest.mock('../config/supabase', () => ({ supabase: { from: mockFrom, rpc: jest.fn() } }));
jest.mock('../services/authService', () => ({ assertStudentEmailPolicy: jest.fn() }));
import { quizService, validateJoiningPolicy, examWindowSeconds, lateJoinPolicyFromRow } from '../services/quizService';
import { quizCodeService } from '../services/quizCodeService';

const START = '2026-12-20T10:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(START) + minutes * 60_000).toISOString();
const question = { text: 'Q', options: ['A', 'B'], correctAnswer: 0, difficulty: 'Easy', timeLimit: 60 };
const base = { title: 'Exam', timeLimit: 30, timingMode: 'overall' as const, scheduledStart: START, questions: [question] };

describe('joining policy validation', () => {
  test('Full Duration: joining may stay open after the 30 minutes of the first students', () => {
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'fullDuration', joinDeadline: at(45) })).not.toThrow();
  });

  test('Full Duration needs a last joining time for a scheduled exam', () => {
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'fullDuration' })).toThrow(/last joining time/);
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'fullDuration', joinDeadline: null })).toThrow(/last joining time/);
  });

  test('Common Deadline: joining must close before the common end (start + duration)', () => {
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'commonDeadline', joinDeadline: at(10) })).not.toThrow();
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'commonDeadline', joinDeadline: at(29) })).not.toThrow();
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'commonDeadline', joinDeadline: at(30) })).toThrow(/before the exam ends/);
  });

  test('per-question exams use the total of the question timers as the duration', () => {
    const perQuestion = { ...base, timingMode: 'perQuestion' as const, timeLimit: undefined,
      questions: [{ ...question, timeLimit: 300 }, { ...question, timeLimit: 300 }] };
    expect(examWindowSeconds(undefined, perQuestion.questions)).toBe(600);
    expect(() => validateJoiningPolicy({ ...perQuestion, latePolicy: 'commonDeadline', joinDeadline: at(9) })).not.toThrow();
    expect(() => validateJoiningPolicy({ ...perQuestion, latePolicy: 'commonDeadline', joinDeadline: at(10) })).toThrow(/before the exam ends/);
  });

  test('the joining time cannot be before the start, invalid, or set without a schedule', () => {
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'fullDuration', joinDeadline: at(-1) })).toThrow(/before the scheduled start/);
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'fullDuration', joinDeadline: 'not a date' })).toThrow(/not a valid date/);
    expect(() => validateJoiningPolicy({ ...base, scheduledStart: undefined, latePolicy: 'fullDuration', joinDeadline: at(5) })).toThrow(/scheduled start/);
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'sometimes' as any })).toThrow(/fullDuration or commonDeadline/);
  });

  test('joining exactly at the scheduled start is allowed (inclusive window)', () => {
    expect(() => validateJoiningPolicy({ ...base, latePolicy: 'commonDeadline', joinDeadline: START })).not.toThrow();
  });

  test('older clients that send no policy keep working, scheduled or not', () => {
    expect(() => validateJoiningPolicy({ ...base })).not.toThrow();
    expect(() => validateJoiningPolicy({ ...base, scheduledStart: undefined })).not.toThrow();
    expect(lateJoinPolicyFromRow({})).toBe('commonDeadline');
    expect(lateJoinPolicyFromRow({ late_join_policy: 'full_duration' })).toBe('fullDuration');
  });
});

describe('saving the policy on edit', () => {
  function setup() {
    const stored: any = { id: 'exam', teacher_id: 'teacher', title: 'Old', course_id: 'course', questions: [],
      access_code: '1234', late_join_policy: 'full_duration', join_deadline: at(20) };
    let values: any;
    const filters: Record<string, string> = {};
    const query: any = {
      update: jest.fn(input => { values = input; return query; }),
      eq: (key: string, value: string) => { filters[key] = value; return query; },
      select: () => query,
      single: async () => { Object.assign(stored, values); return { data: { ...stored }, error: null }; },
    };
    mockFrom.mockImplementation(table => {
      if (table === 'teacher_quizzes') return query;
      throw new Error(`Unexpected table ${table}`);
    });
    return { stored, query };
  }
  beforeEach(() => mockFrom.mockReset());

  test('writes and returns the chosen policy and joining time', async () => {
    const { stored } = setup();
    const result = await quizService.updateQuiz('exam', 'teacher', { ...base, latePolicy: 'commonDeadline', joinDeadline: at(15) });
    expect(stored).toMatchObject({ late_join_policy: 'common_deadline', join_deadline: at(15) });
    expect(result).toMatchObject({ latePolicy: 'commonDeadline', joinDeadline: at(15) });
  });

  test('clearing the schedule also clears the joining time', async () => {
    const { stored } = setup();
    await quizService.updateQuiz('exam', 'teacher', { ...base, scheduledStart: undefined, latePolicy: 'commonDeadline', joinDeadline: null });
    expect(stored).toMatchObject({ scheduled_start: null, join_deadline: null });
  });

  test('an older client that sends neither keeps the stored policy and joining time', async () => {
    const { stored, query } = setup();
    await quizService.updateQuiz('exam', 'teacher', { ...base });
    expect(query.update.mock.calls[0][0]).not.toHaveProperty('late_join_policy');
    expect(query.update.mock.calls[0][0]).not.toHaveProperty('join_deadline');
    expect(stored).toMatchObject({ late_join_policy: 'full_duration', join_deadline: at(20) });
  });

  test('an invalid joining time is refused before writing', async () => {
    const { query } = setup();
    await expect(quizService.updateQuiz('exam', 'teacher', { ...base, latePolicy: 'commonDeadline', joinDeadline: at(40) }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(query.update).not.toHaveBeenCalled();
  });
});

describe('exam code page joining window', () => {
  function setup(quiz: any, { active = false } = {}) {
    mockFrom.mockImplementation((table: string) => {
      const filters: Record<string, unknown> = {};
      const finish = async () => {
        if (table === 'teacher_quizzes') return { data: { id: 'exam', course_id: null, title: 'Exam', access_code: '1234', is_active: true,
          questions: [question], time_limit: 30, ...quiz }, error: null };
        if (table === 'quiz_attempts') return { data: filters.status === 'in-progress' && active ? { id: 'attempt' } : null, error: null };
        throw new Error(`Unexpected table ${table}`);
      };
      const query: any = { select: () => query, eq: (key: string, value: unknown) => { filters[key] = value; return query; },
        single: finish, maybeSingle: finish };
      return query;
    });
  }
  beforeEach(() => mockFrom.mockReset());
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  test('Full Duration: joining stays open until the last joining time, past the first students\' 30 minutes', async () => {
    setup({ scheduled_start: minutesAgo(40), late_join_policy: 'full_duration', join_deadline: minutesAgo(-5) });
    const { quiz } = await quizCodeService.accessByCode('1234', 'student', 'student');
    expect(quiz).toMatchObject({ isExpired: false, latePolicy: 'fullDuration', examEndsAt: null, durationMinutes: 30 });
    expect(quiz.expiresAt).toBe(quiz.joinDeadline);
  });

  test('joining closed after the last joining time', async () => {
    setup({ scheduled_start: minutesAgo(40), late_join_policy: 'full_duration', join_deadline: minutesAgo(1) });
    const { quiz } = await quizCodeService.accessByCode('1234', 'student', 'student');
    expect(quiz.isExpired).toBe(true);
  });

  test('a student who already started can still resume after joining closes', async () => {
    setup({ scheduled_start: minutesAgo(40), late_join_policy: 'full_duration', join_deadline: minutesAgo(1) }, { active: true });
    const { quiz } = await quizCodeService.accessByCode('1234', 'student', 'student');
    expect(quiz).toMatchObject({ isExpired: false, hasActiveAttempt: true, expiresAt: null });
  });

  test('Common Deadline: reports the common end; an old exam with no joining time closes at that end', async () => {
    setup({ scheduled_start: minutesAgo(5), late_join_policy: 'common_deadline', join_deadline: null });
    const { quiz } = await quizCodeService.accessByCode('1234', 'student', 'student');
    expect(Date.parse(quiz.examEndsAt!) - Date.parse(minutesAgo(5))).toBeGreaterThan(29 * 60_000);
    expect(quiz.expiresAt).toBe(quiz.examEndsAt);
    expect(quiz.isExpired).toBe(false);
  });
});
