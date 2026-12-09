import { z } from 'zod';
import { validateBody } from '../middleware/validate';
import { errorHandler } from '../middleware/errorHandler';

const mockFrom = jest.fn();

jest.mock('../config/supabase', () => ({
  supabase: {
    from: (...args: any[]) => mockFrom(...args),
  },
}));

import { courseService } from '../services/courseService';
import { quizCodeService } from '../services/quizCodeService';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('exact user-facing error responses', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('validateBody returns specific field validation errors instead of generic invalid request data', () => {
    const schema = z.object({
      email: z.string().email('Please enter a valid email address'),
      code: z.string().length(4, 'Exam code must be 4 digits'),
    });

    const middleware = validateBody(schema);
    const req: any = { body: { email: 'not-an-email', code: '12' } };
    const res = createMockRes();
    const next = jest.fn();

    middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toContain('Please enter a valid email address');
    expect(res.body.message).toContain('Exam code must be 4 digits');
    expect(res.body.error.message).toBe(res.body.message);
    expect(res.body.error.fields).toHaveLength(2);
  });

  it('enrollByCourseCode throws a 404 client error so production errorHandler returns the exact message', async () => {
    const single = jest.fn().mockResolvedValue({ data: null, error: { code: 'PGRST116', message: 'Not found' } });
    const eq = jest.fn().mockReturnValue({ single });
    const select = jest.fn().mockReturnValue({ eq });
    mockFrom.mockReturnValue({ select });

    let thrown: any;
    try {
      await courseService.enrollByCourseCode('student-1', 'WRONG1');
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeDefined();
    expect(thrown.statusCode).toBe(404);
    expect(thrown.message).toMatch(/incorrect course code/i);

    const prevVercel = process.env.VERCEL;
    process.env.VERCEL = '1';
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = createMockRes();
      errorHandler(thrown, { method: 'POST', baseUrl: '/api/courses', route: { path: '/enroll-by-code' } } as any, res, jest.fn());
      expect(res.statusCode).toBe(404);
      expect(res.body.error.message).toMatch(/incorrect course code/i);
    } finally {
      consoleSpy.mockRestore();
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
    }
  });

  it('quizCodeService.accessByCode returns 404 for incorrect exam codes and 403 for inactive exams', async () => {
    const notFoundChain = {
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          single: jest.fn().mockResolvedValue({ data: null, error: { code: 'PGRST116' } }),
        }),
      }),
    };
    mockFrom.mockReturnValueOnce(notFoundChain);

    await expect(quizCodeService.accessByCode('9999')).rejects.toMatchObject({
      statusCode: 404,
      message: expect.stringMatching(/incorrect exam code/i),
    });

    const inactiveChain = {
      select: jest.fn().mockReturnValue({
        eq: jest.fn().mockReturnValue({
          single: jest.fn().mockResolvedValue({
            data: { id: 'q-1', title: 'Exam', access_code: '1234', is_active: false },
            error: null,
          }),
        }),
      }),
    };
    mockFrom.mockReturnValueOnce(inactiveChain);

    await expect(quizCodeService.accessByCode('1234')).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/inactive/i),
    });
  });
});
