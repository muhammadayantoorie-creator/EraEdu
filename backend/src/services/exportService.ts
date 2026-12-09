import { supabase } from '../config/supabase';
import { buildXlsxWorkbookFromSheets, type XlsxCellValue } from '../utils/xlsxBuilder';
import {
  answersForReview,
  finalizeExpiredTeacherAttempts,
  isShortAnswerQuizQuestion,
  questionPoints,
  resolveAttemptMarks,
  reviewQuizForAttempt,
  totalQuestionPoints,
} from './quizService';

export interface MarkRow {
  serialNumber: number;
  studentName: string;
  studentEmail: string;
  courseTitle: string;
  quizTitle: string;
  accessCode: string;
  totalQuestions: number;
  questionMarks: Array<number | string>;
  marksObtained: number | string;
  totalMarks: number;
  gradingStatus: 'Graded' | 'Pending Review';
  violations: number;
  submittedAt: string;
  teacherFeedback: string;
}

export interface MarksExportSummary {
  scope: 'quiz' | 'course';
  title: string;
  courseTitle: string;
  accessCode?: string;
  totalQuestions?: number;
  mcqCount?: number;
  shortAnswerCount?: number;
  totalMarks?: number;
  quizCount?: number;
}

export interface MarksExportResult {
  scope: 'quiz' | 'course';
  title: string;
  courseTitle: string;
  quizId?: string;
  courseId?: string | null;
  questionHeaders: string[];
  summary: MarksExportSummary;
  rows: MarkRow[];
}

export const EXPORT_HEADERS_PREFIX = [
  'Sr. No.',
  'Student Name',
  'Student Email',
  'Course',
  'Quiz Title',
  'Access Code',
  'Total Questions',
];

export const EXPORT_HEADERS_SUFFIX = [
  'Marks Obtained',
  'Total Marks',
  'Grading Status',
  'Violations',
  'Submitted At',
  'Teacher Feedback',
];

export const EXPORT_HEADERS = [...EXPORT_HEADERS_PREFIX, ...EXPORT_HEADERS_SUFFIX];

function exportError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

export function slugifyFilename(title: string, fallback = 'marks'): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return slug || fallback;
}

function formatSubmittedTimestamp(value: unknown): string {
  if (!value) return 'N/A';
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return 'N/A';
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}`;
}

async function buildRowsForQuizzes(
  quizzes: any[],
  courseTitleById: Map<string, string>,
  includePerQuestionColumns: boolean,
  quizQuestionCount: number,
): Promise<MarkRow[]> {
  if (!quizzes.length) return [];

  const quizIds = quizzes.map((q) => q.id);
  const quizMap = new Map(quizzes.map((q) => [q.id, q]));

  // Auto-submit any expired in-progress attempts (without auto-grading) so
  // students who timed out are included in the downloaded mark sheet.
  await finalizeExpiredTeacherAttempts({ quizIds });

  const { data: attempts, error: attemptsError } = await supabase
    .from('quiz_attempts')
    .select('*')
    .in('quiz_id', quizIds)
    .eq('status', 'completed')
    .order('completed_at', { ascending: false });

  if (attemptsError) {
    throw exportError('Unable to load student submissions for export. Please retry.', 503);
  }
  if (!attempts || attempts.length === 0) return [];

  const userIds = [...new Set(attempts.map((a: any) => a.user_id).filter((id: unknown) => typeof id === 'string' && id.trim()))];
  const { data: users, error: usersError } = userIds.length
    ? await supabase
        .from('users')
        .select('id, name, email')
        .in('id', userIds)
    : { data: [], error: null };

  if (usersError) {
    throw exportError('Unable to load student details for export. Please retry.', 503);
  }

  const attemptIds = attempts.map((a: any) => a.id).filter(Boolean);
  const { data: violations } = attemptIds.length
    ? await supabase
        .from('cheating_violations')
        .select('quiz_attempt_id')
        .in('quiz_attempt_id', attemptIds)
    : { data: [] };

  const violationCountByAttempt = new Map<string, number>();
  for (const row of violations || []) {
    const key = (row as any).quiz_attempt_id;
    if (key) violationCountByAttempt.set(key, (violationCountByAttempt.get(key) || 0) + 1);
  }

  const userMap = new Map((users || []).map((u: any) => [u.id, u]));

  const unsortedRows = attempts.map((attempt: any) => {
    const user = userMap.get(attempt.user_id) || { name: 'Unknown', email: '' };
    const liveQuiz = quizMap.get(attempt.quiz_id);
    const reviewQuiz = reviewQuizForAttempt(attempt, liveQuiz);
    const questions = Array.isArray(reviewQuiz?.questions) ? reviewQuiz.questions : [];
    const reviewAnswers = reviewQuiz ? answersForReview(attempt, reviewQuiz) : [];
    const resolved = resolveAttemptMarks(attempt, questions, reviewAnswers);

    const questionMarks: Array<number | string> = [];
    if (includePerQuestionColumns && quizQuestionCount > 0) {
      for (let qIndex = 0; qIndex < quizQuestionCount; qIndex += 1) {
        const answer = reviewAnswers.find((entry) => entry.questionId?.endsWith(`-q${qIndex}`));
        if (typeof answer?.awardedPoints === 'number' && Number.isFinite(answer.awardedPoints)) {
          questionMarks.push(answer.awardedPoints);
        } else {
          questionMarks.push(resolved.isGraded ? '-' : 'Pending');
        }
      }
    }

    const marksObtained: number | string = resolved.isGraded && resolved.obtainedMarks !== null
      ? resolved.obtainedMarks
      : 'Pending';
    const gradingStatus: MarkRow['gradingStatus'] = resolved.isGraded ? 'Graded' : 'Pending Review';

    const courseId = liveQuiz?.course_id || null;
    const courseTitle = courseId ? (courseTitleById.get(courseId) || 'General') : 'General';
    const violationCount = violationCountByAttempt.has(attempt.id)
      ? (violationCountByAttempt.get(attempt.id) || 0)
      : (Number(attempt.violation_count) || 0);

    return {
      studentName: user.name || 'Unknown',
      studentEmail: user.email || '',
      courseTitle,
      quizTitle: reviewQuiz?.title || liveQuiz?.title || 'Unknown Exam',
      accessCode: liveQuiz?.access_code || '',
      totalQuestions: resolved.totalQuestions,
      questionMarks,
      marksObtained,
      totalMarks: resolved.maxScore,
      gradingStatus,
      violations: violationCount,
      submittedAt: formatSubmittedTimestamp(attempt.completed_at),
      teacherFeedback: typeof attempt.teacher_feedback === 'string' ? attempt.teacher_feedback.trim() : '',
    };
  });

  unsortedRows.sort((a, b) => {
    const byQuiz = a.quizTitle.localeCompare(b.quizTitle);
    if (byQuiz !== 0) return byQuiz;
    return a.studentName.localeCompare(b.studentName);
  });

  return unsortedRows.map((row, index) => ({
    serialNumber: index + 1,
    ...row,
  }));
}

function headersForExport(exportData: Pick<MarksExportResult, 'questionHeaders'>): string[] {
  return [
    ...EXPORT_HEADERS_PREFIX,
    ...(exportData.questionHeaders || []),
    ...EXPORT_HEADERS_SUFFIX,
  ];
}

export const exportService = {
  async getQuizMarksData(
    teacherId: string,
    quizId: string,
    requesterRole: string = 'teacher',
    expectedCourseId?: string,
  ): Promise<MarksExportResult> {
    const trimmedQuizId = typeof quizId === 'string' ? quizId.trim() : '';
    if (!trimmedQuizId) {
      throw exportError('Select a quiz to export marks.', 400);
    }

    const { data: quiz, error: quizError } = await supabase
      .from('teacher_quizzes')
      .select('id, title, teacher_id, course_id, access_code, questions')
      .eq('id', trimmedQuizId)
      .single();

    if (quizError && quizError.code !== 'PGRST116') {
      throw exportError('Unable to load the selected quiz. Please retry.', 503);
    }
    if (!quiz) {
      throw exportError('Quiz not found', 404);
    }
    if (requesterRole !== 'admin' && quiz.teacher_id !== teacherId) {
      throw exportError('You can only export marks for your own quizzes', 403);
    }
    if (expectedCourseId && quiz.course_id !== expectedCourseId) {
      throw exportError('Selected quiz does not belong to the selected course', 400);
    }

    let courseTitle = 'General';
    const courseTitleById = new Map<string, string>();
    if (quiz.course_id) {
      const { data: course } = await supabase
        .from('courses')
        .select('id, title')
        .eq('id', quiz.course_id)
        .single();
      if (course?.title) {
        courseTitle = course.title;
        courseTitleById.set(course.id, course.title);
      }
    }

    const questions = Array.isArray(quiz.questions) ? quiz.questions : [];
    const shortAnswerCount = questions.filter((q: any) => isShortAnswerQuizQuestion(q)).length;
    const mcqCount = questions.length - shortAnswerCount;
    const questionHeaders = questions.map((q: any, idx: number) => {
      const pts = questionPoints(q?.points);
      return `Q${idx + 1} (${pts} ${pts === 1 ? 'mark' : 'marks'})`;
    });
    const rows = await buildRowsForQuizzes([quiz], courseTitleById, true, questions.length);

    return {
      scope: 'quiz',
      title: quiz.title,
      courseTitle,
      quizId: quiz.id,
      courseId: quiz.course_id || null,
      questionHeaders,
      summary: {
        scope: 'quiz',
        title: quiz.title,
        courseTitle,
        accessCode: quiz.access_code || '',
        totalQuestions: questions.length,
        mcqCount,
        shortAnswerCount,
        totalMarks: totalQuestionPoints(questions),
      },
      rows,
    };
  },

  async getCourseMarksData(
    teacherId: string,
    courseId: string,
    requesterRole: string = 'teacher',
  ): Promise<MarksExportResult> {
    const trimmedCourseId = typeof courseId === 'string' ? courseId.trim() : '';
    if (!trimmedCourseId) {
      throw exportError('Select a quiz or course to export marks.', 400);
    }

    const { data: course, error: courseError } = await supabase
      .from('courses')
      .select('id, title, created_by')
      .eq('id', trimmedCourseId)
      .single();

    if (courseError && courseError.code !== 'PGRST116') {
      throw exportError('Unable to verify the selected course. Please retry.', 503);
    }
    if (!course) {
      throw exportError('Course not found', 404);
    }
    if (requesterRole !== 'admin' && course.created_by !== teacherId) {
      throw exportError('You can only export marks for your own courses', 403);
    }

    let quizQuery = supabase
      .from('teacher_quizzes')
      .select('id, title, teacher_id, course_id, access_code, questions')
      .eq('course_id', trimmedCourseId);
    if (requesterRole !== 'admin') {
      quizQuery = quizQuery.eq('teacher_id', teacherId);
    }

    const { data: quizzes, error: quizError } = await quizQuery;
    if (quizError) {
      throw exportError('Unable to load course exams for export. Please retry.', 503);
    }

    const courseTitleById = new Map<string, string>([[course.id, course.title]]);
    const rows = await buildRowsForQuizzes(quizzes || [], courseTitleById, false, 0);

    return {
      scope: 'course',
      title: course.title,
      courseTitle: course.title,
      courseId: course.id,
      questionHeaders: [],
      summary: {
        scope: 'course',
        title: course.title,
        courseTitle: course.title,
        quizCount: (quizzes || []).length,
      },
      rows,
    };
  },

  async getTeacherMarksData(
    teacherId: string,
    options: { quizId?: string; courseId?: string; requesterRole?: string },
  ): Promise<MarksExportResult> {
    const role = options.requesterRole || 'teacher';
    const quizId = typeof options.quizId === 'string' ? options.quizId.trim() : '';
    const courseId = typeof options.courseId === 'string' ? options.courseId.trim() : '';

    if (quizId) {
      return this.getQuizMarksData(teacherId, quizId, role, courseId || undefined);
    }
    if (courseId) {
      return this.getCourseMarksData(teacherId, courseId, role);
    }
    throw exportError('Select a quiz or course to export marks.', 400);
  },

  generateCSV(rows: MarkRow[], questionHeaders: string[] = []): string {
    const escapeCsvField = (field: string | number) => {
      const str = String(field);
      const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
      if (neutralized.includes(',') || neutralized.includes('"') || neutralized.includes('\n') || neutralized.includes('\r')) {
        return `"${neutralized.replace(/"/g, '""')}"`;
      }
      return neutralized;
    };

    const headers = headersForExport({ questionHeaders });
    const csvLines = [headers.map(escapeCsvField).join(',')];

    for (const row of rows) {
      const qCells = questionHeaders.map((_, idx) => escapeCsvField(row.questionMarks[idx] ?? 'Pending'));
      csvLines.push([
        row.serialNumber,
        escapeCsvField(row.studentName),
        escapeCsvField(row.studentEmail),
        escapeCsvField(row.courseTitle),
        escapeCsvField(row.quizTitle),
        escapeCsvField(row.accessCode),
        row.totalQuestions,
        ...qCells,
        escapeCsvField(row.marksObtained),
        row.totalMarks,
        escapeCsvField(row.gradingStatus),
        row.violations,
        escapeCsvField(row.submittedAt),
        escapeCsvField(row.teacherFeedback),
      ].join(','));
    }

    return csvLines.join('\n');
  },

  generateXLSX(exportData: MarksExportResult): Buffer {
    const { rows, summary, title, questionHeaders } = exportData;
    const headers = headersForExport(exportData);
    const dataRows: XlsxCellValue[][] = rows.map((row) => [
      row.serialNumber,
      row.studentName,
      row.studentEmail,
      row.courseTitle,
      row.quizTitle,
      row.accessCode,
      row.totalQuestions,
      ...questionHeaders.map((_, idx) => row.questionMarks[idx] ?? 'Pending'),
      row.marksObtained,
      row.totalMarks,
      row.gradingStatus,
      row.violations,
      row.submittedAt,
      row.teacherFeedback,
    ]);

    const gradedRows = rows.filter(
      (row): row is MarkRow & { marksObtained: number } =>
        row.gradingStatus === 'Graded' && typeof row.marksObtained === 'number',
    );
    const pendingCount = rows.length - gradedRows.length;
    const avgMarks = gradedRows.length > 0
      ? Math.round((gradedRows.reduce((sum, r) => sum + r.marksObtained, 0) / gradedRows.length) * 100) / 100
      : null;
    const highestMarks = gradedRows.length > 0 ? Math.max(...gradedRows.map((r) => r.marksObtained)) : null;
    const lowestMarks = gradedRows.length > 0 ? Math.min(...gradedRows.map((r) => r.marksObtained)) : null;

    const formatMetric = (value: number | null) => {
      if (value === null) return 'Pending';
      if (summary.scope === 'quiz' && typeof summary.totalMarks === 'number' && summary.totalMarks > 0) {
        return `${value} / ${summary.totalMarks}`;
      }
      return value;
    };

    const summaryRows: XlsxCellValue[][] = [
      [summary.scope === 'quiz' ? 'Quiz Title' : 'Course Title', summary.title],
      ['Course', summary.courseTitle],
      ...(summary.scope === 'quiz'
        ? [
            ['Access Code', summary.accessCode || 'N/A'],
            ['Total Questions', summary.totalQuestions ?? 0],
            ['MCQ Questions', summary.mcqCount ?? 0],
            ['Short Questions', summary.shortAnswerCount ?? 0],
            ['Total Marks', summary.totalMarks ?? 0],
          ]
        : [['Total Quizzes', summary.quizCount ?? 0]]),
      ['Total Submissions', rows.length],
      ['Graded Submissions', gradedRows.length],
      ['Pending Review', pendingCount],
      ['Average Marks (Graded)', formatMetric(avgMarks)],
      ['Highest Marks (Graded)', formatMetric(highestMarks)],
      ['Lowest Marks (Graded)', formatMetric(lowestMarks)],
      ['Exported On', new Date().toISOString().split('T')[0]],
    ];

    return buildXlsxWorkbookFromSheets([
      {
        name: title,
        headers,
        rows: dataRows,
      },
      {
        name: 'Summary',
        headers: ['Metric', 'Value'],
        rows: summaryRows,
      },
    ]);
  },
};
