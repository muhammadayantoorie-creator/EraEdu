process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'isolated-marks-export-test-secret-minimum-32-chars';
process.env.SUPABASE_URL = 'https://placeholder.supabase.co';
process.env.SUPABASE_KEY = 'placeholder-key';

import zlib from 'zlib';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const mockFrom = jest.fn();
jest.mock('../config/supabase', () => ({ supabase: { from: mockFrom } }));

import analyticsRoutes from '../routes/analytics';
import { errorHandler } from '../middleware/errorHandler';

function extractZipFiles(zipBuffer: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    if (zipBuffer.readUInt32LE(offset) !== 0x04034b50) break;
    const compression = zipBuffer.readUInt16LE(offset + 8);
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const nameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuffer.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const rawData = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    const content = compression === 8 ? zlib.inflateRawSync(rawData) : rawData;
    files.set(name, content.toString('utf8'));
    offset = dataStart + compressedSize;
  }
  return files;
}

const mixedQuestions = [
  { text: 'What is an LLM?', options: ['Language model', 'Database'], correctAnswer: 0, questionType: 'multipleChoice', points: 2 },
  { text: 'Explain the role of LLM in Agents', options: [], correctAnswer: -1, questionType: 'shortAnswer', points: 3 },
];

const mcqQuestions = [
  { text: 'SQL SELECT?', options: ['Query', 'Drop'], correctAnswer: 0, questionType: 'multipleChoice', points: 5 },
];

type TableRow = Record<string, any>;

function createDbFixture() {
  const tables: Record<string, TableRow[]> = {
    users: [
      { id: 'teacher-1', name: 'Prof. Ali', email: 'ali@eraedu.test', role: 'teacher', is_suspended: false },
      { id: 'teacher-2', name: 'Prof. Sara', email: 'sara@eraedu.test', role: 'teacher', is_suspended: false },
      { id: 'student-1', name: 'Waqar Ahmed', email: 'waqar@eraedu.test', role: 'student', is_suspended: false },
      { id: 'student-2', name: 'Ayesha Khan', email: 'ayesha@eraedu.test', role: 'student', is_suspended: false },
    ],
    courses: [
      { id: 'course-ai', title: 'Agentic AI', created_by: 'teacher-1' },
      { id: 'course-db', title: 'Database Systems', created_by: 'teacher-1' },
      { id: 'course-other', title: 'Physics 101', created_by: 'teacher-2' },
    ],
    teacher_quizzes: [
      {
        id: 'quiz-ai-1',
        title: 'Agentic AI Quiz 1',
        teacher_id: 'teacher-1',
        course_id: 'course-ai',
        access_code: '4821',
        questions: mixedQuestions,
      },
      {
        id: 'quiz-db-1',
        title: 'SQL Basics',
        teacher_id: 'teacher-1',
        course_id: 'course-db',
        access_code: '9104',
        questions: mcqQuestions,
      },
      {
        id: 'quiz-other',
        title: 'Kinematics Test',
        teacher_id: 'teacher-2',
        course_id: 'course-other',
        access_code: '7777',
        questions: mcqQuestions,
      },
    ],
    quiz_attempts: [
      {
        id: 'att-1',
        quiz_id: 'quiz-ai-1',
        user_id: 'student-1',
        status: 'completed',
        score: 0,
        max_score: 5,
        teacher_marks: 4.5,
        teacher_grade: 90,
        teacher_feedback: 'Strong answer on agents',
        completed_at: '2026-12-08T10:30:00.000Z',
        teacher_quiz_snapshot: { id: 'quiz-ai-1', title: 'Agentic AI Quiz 1', questions: mixedQuestions },
        answers: [
          { questionId: 'quiz-ai-1-q0', selectedAnswer: 0, isCorrect: null, questionType: 'multipleChoice', awardedPoints: 2, manuallyGraded: true, answerVersion: 2 },
          { questionId: 'quiz-ai-1-q1', selectedAnswer: 'LLM plans tasks', isCorrect: null, questionType: 'shortAnswer', awardedPoints: 2.5, manuallyGraded: true, answerVersion: 2 },
        ],
      },
      {
        id: 'att-2',
        quiz_id: 'quiz-ai-1',
        user_id: 'student-2',
        status: 'completed',
        score: 0,
        max_score: 5,
        teacher_marks: null,
        teacher_grade: null,
        teacher_feedback: null,
        completed_at: '2026-12-08T11:00:00.000Z',
        teacher_quiz_snapshot: { id: 'quiz-ai-1', title: 'Agentic AI Quiz 1', questions: mixedQuestions },
        answers: [
          { questionId: 'quiz-ai-1-q0', selectedAnswer: 0, isCorrect: null, questionType: 'multipleChoice', answerVersion: 2 },
          { questionId: 'quiz-ai-1-q1', selectedAnswer: 'Handles tool calls', isCorrect: null, questionType: 'shortAnswer', answerVersion: 2 },
        ],
      },
      {
        id: 'att-3',
        quiz_id: 'quiz-db-1',
        user_id: 'student-1',
        status: 'completed',
        score: 0,
        max_score: 5,
        teacher_marks: null,
        teacher_grade: null,
        teacher_feedback: null,
        completed_at: '2026-12-08T12:00:00.000Z',
        teacher_quiz_snapshot: { id: 'quiz-db-1', title: 'SQL Basics', questions: mcqQuestions },
        answers: [
          { questionId: 'quiz-db-1-q0', selectedAnswer: 0, isCorrect: null, questionType: 'multipleChoice', answerVersion: 2 },
        ],
      },
    ],
    cheating_violations: [
      { id: 'v-1', quiz_attempt_id: 'att-1' },
      { id: 'v-2', quiz_attempt_id: 'att-1' },
    ],
  };

  mockFrom.mockImplementation((table: string) => {
    const filters: Array<(row: TableRow) => boolean> = [];
    const execute = () => {
      const data = (tables[table] || []).filter((row) => filters.every((fn) => fn(row)));
      return { data, error: null };
    };
    const query: any = {
      select: () => query,
      eq: (col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return query;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((row) => vals.includes(row[col]));
        return query;
      },
      order: () => query,
      single: async () => {
        const { data } = execute();
        if (!data.length) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
        return { data: data[0], error: null };
      },
      maybeSingle: async () => {
        const { data } = execute();
        return { data: data[0] ?? null, error: null };
      },
      then: (resolve: any, reject: any) => Promise.resolve(execute()).then(resolve, reject),
    };
    return query;
  });
}

function token(userId: string, role = 'teacher') {
  return `Bearer ${jwt.sign({ id: userId, role }, process.env.JWT_SECRET!)}`;
}

const app = express();
app.use('/api/analytics', analyticsRoutes);
app.use(errorHandler);

describe('per-quiz and per-course Excel (.xlsx) & CSV marks export (marks only, no percentages)', () => {
  beforeEach(() => {
    mockFrom.mockReset();
    createDbFixture();
  });

  it('rejects requests without quizId or courseId and unsupported formats', async () => {
    const missing = await request(app)
      .get('/api/analytics/teacher/export-marks')
      .set('Authorization', token('teacher-1'));
    expect(missing.status).toBe(400);

    const badFormat = await request(app)
      .get('/api/analytics/teacher/export-marks?quizId=quiz-ai-1&format=pdf')
      .set('Authorization', token('teacher-1'));
    expect(badFormat.status).toBe(400);
  });

  it('blocks teachers from exporting another teacher quiz or course', async () => {
    const otherQuiz = await request(app)
      .get('/api/analytics/teacher/export-marks?quizId=quiz-other&format=xlsx')
      .set('Authorization', token('teacher-1'));
    expect(otherQuiz.status).toBe(403);

    const otherCourse = await request(app)
      .get('/api/analytics/teacher/export-marks?courseId=course-other&format=xlsx')
      .set('Authorization', token('teacher-1'));
    expect(otherCourse.status).toBe(403);
  });

  it('exports a valid multi-sheet Excel (.xlsx) workbook for a specific quiz with per-question marks and no percentages', async () => {
    const res = await request(app)
      .get('/api/analytics/teacher/export-marks?quizId=quiz-ai-1&format=xlsx')
      .set('Authorization', token('teacher-1'))
      .buffer(true)
      .parse((resStream, callback) => {
        const chunks: Buffer[] = [];
        resStream.on('data', (chunk: Buffer) => chunks.push(chunk));
        resStream.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toMatch(/agentic_ai_quiz_1_marks_\d{4}-\d{2}-\d{2}\.xlsx/);
    expect(res.headers['x-export-row-count']).toBe('2');

    const zipBuffer = res.body as Buffer;
    expect(zipBuffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

    const files = extractZipFiles(zipBuffer);
    expect(files.has('[Content_Types].xml')).toBe(true);
    expect(files.has('xl/workbook.xml')).toBe(true);
    expect(files.has('xl/worksheets/sheet1.xml')).toBe(true);
    expect(files.has('xl/worksheets/sheet2.xml')).toBe(true);

    expect(files.get('xl/workbook.xml')).toContain('name="Agentic AI Quiz 1"');
    expect(files.get('xl/workbook.xml')).toContain('name="Summary"');

    const sheet1 = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet1).toContain('Sr. No.');
    expect(sheet1).toContain('Student Name');
    expect(sheet1).toContain('Student Email');
    expect(sheet1).toContain('Q1 (2 marks)');
    expect(sheet1).toContain('Q2 (3 marks)');
    expect(sheet1).toContain('Waqar Ahmed');
    expect(sheet1).toContain('waqar@eraedu.test');
    expect(sheet1).toContain('Ayesha Khan');
    expect(sheet1).toContain('ayesha@eraedu.test');
    expect(sheet1).toContain('4821');
    expect(sheet1).toContain('<v>4.5</v>');
    expect(sheet1).toContain('Pending Review');
    expect(sheet1).toContain('Strong answer on agents');
    expect(sheet1).not.toContain('Percentage');
    expect(sheet1).not.toContain('Auto-Graded');
    expect(sheet1).not.toContain('SQL Basics');

    const sheet2 = files.get('xl/worksheets/sheet2.xml')!;
    expect(sheet2).toContain('Agentic AI Quiz 1');
    expect(sheet2).toContain('4.5 / 5');
    expect(sheet2).not.toContain('Percentage');
    expect(sheet2).not.toContain('Pass Rate');
  });

  it('exports per-quiz CSV with proper student details, per-question marks, and zero percentages', async () => {
    const res = await request(app)
      .get('/api/analytics/teacher/export-marks?quizId=quiz-ai-1&format=csv')
      .set('Authorization', token('teacher-1'));

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/i);
    expect(res.headers['x-export-row-count']).toBe('2');
    expect(res.text).toContain('Sr. No.,Student Name,Student Email,Course,Quiz Title,Access Code,Total Questions,Q1 (2 marks),Q2 (3 marks),Marks Obtained,Total Marks,Grading Status,Violations,Submitted At,Teacher Feedback');
    expect(res.text).toContain('1,Ayesha Khan,ayesha@eraedu.test,Agentic AI,Agentic AI Quiz 1,4821,2,Pending,Pending,Pending,5,Pending Review,0,2026-12-08 11:00,');
    expect(res.text).toContain('2,Waqar Ahmed,waqar@eraedu.test,Agentic AI,Agentic AI Quiz 1,4821,2,2,2.5,4.5,5,Graded,2,2026-12-08 10:30,Strong answer on agents');
    expect(res.text).not.toContain('Percentage');
    expect(res.text).not.toContain('SQL Basics');
  });

  it('exports per-course Excel workbook strictly scoped to the selected course with Pending Review for ungraded MCQs', async () => {
    const res = await request(app)
      .get('/api/analytics/teacher/export-marks?courseId=course-db&format=xlsx')
      .set('Authorization', token('teacher-1'))
      .buffer(true)
      .parse((resStream, callback) => {
        const chunks: Buffer[] = [];
        resStream.on('data', (chunk: Buffer) => chunks.push(chunk));
        resStream.on('end', () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers['x-export-row-count']).toBe('1');
    const files = extractZipFiles(res.body as Buffer);
    const sheet1 = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet1).toContain('SQL Basics');
    expect(sheet1).toContain('Pending Review');
    expect(sheet1).not.toContain('Auto-Graded');
    expect(sheet1).not.toContain('Percentage');
    expect(sheet1).not.toContain('Agentic AI Quiz 1');
  });
});
