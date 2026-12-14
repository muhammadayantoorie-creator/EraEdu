process.env.JWT_SECRET = 'test-secret-key-minimum-32-characters-ok';
process.env.SUPABASE_URL = 'https://placeholder.supabase.co';
process.env.SUPABASE_KEY = 'placeholder-anon-key';
process.env.NODE_ENV = 'test';

const mockFrom = jest.fn();
const mockRpc = jest.fn();

jest.mock('../config/supabase', () => ({ supabase: { from: mockFrom, rpc: mockRpc } }));
jest.mock('../services/authService', () => ({ assertStudentEmailPolicy: jest.fn().mockResolvedValue(undefined) }));

import { autoGradeMcqPoints, quizService } from '../services/quizService';

describe('autoGradeMcqPoints (teacher-only suggestion)', () => {
  const mcq = { text: 'Q', options: ['A', 'B', 'C'], correctAnswer: 1, difficulty: 'Easy', points: 2 } as any;

  it('awards full points for the key option', () => {
    expect(autoGradeMcqPoints(mcq, { selectedAnswer: 1 })).toBe(2);
  });

  it('awards 0 for a wrong or missing option', () => {
    expect(autoGradeMcqPoints(mcq, { selectedAnswer: 0 })).toBe(0);
    expect(autoGradeMcqPoints(mcq, { selectedAnswer: null })).toBe(0);
    expect(autoGradeMcqPoints(mcq, undefined)).toBe(0);
  });

  it('never auto-grades short answers', () => {
    const short = { text: 'Explain', options: [], correctAnswer: -1, questionType: 'shortAnswer', answerText: 'x' } as any;
    expect(autoGradeMcqPoints(short, { selectedAnswer: 'x' })).toBeNull();
  });
});

describe('starting an exam on an unpublished course', () => {
  it('returns a clear 403 instead of a 500 Server error', async () => {
    mockFrom.mockReturnValue({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'quiz-1' }, error: null }) }) }),
    });
    mockRpc.mockResolvedValue({ data: null, error: { message: 'Course is not published', code: 'P0001' } });
    await expect(quizService.startQuizByCode('9832', 'student-1')).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('not published'),
    });
  });
});
