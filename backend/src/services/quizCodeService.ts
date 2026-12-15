import { examWindowSeconds, lateJoinPolicyFromRow } from './quizService';
import { supabase } from '../config/supabase';
import crypto from 'crypto';

// Generate a unique 4-digit numeric code
function generateCode(): string {
  return crypto.randomInt(1000, 10000).toString();
}

export const quizCodeService = {
  // Generate a new quiz code
  async generateCode(quizId: string, courseId: string, teacherId: string, maxAttempts?: number, expiresAt?: Date) {
    // A code is an access-control credential, so its creator must own the
    // quiz and the supplied course must match the quiz's course.
    const { data: quiz, error: quizError } = await supabase
      .from('teacher_quizzes')
      .select('teacher_id, course_id')
      .eq('id', quizId)
      .single();
    if (quizError || !quiz) throw Object.assign(new Error('Exam not found'), { statusCode: 404 });
    if (quiz.teacher_id !== teacherId || quiz.course_id !== courseId) {
      throw Object.assign(new Error('Not authorized to manage access codes for this exam'), { statusCode: 403 });
    }

    // Generate unique code
    let code = generateCode();
    let attempts = 0;
    const maxCodeAttempts = 10;

    // Ensure code is unique
    while (attempts < maxCodeAttempts) {
      const { data: existing } = await supabase
        .from('quiz_codes')
        .select('id')
        .eq('code', code)
        .single();

      if (!existing) break;
      code = generateCode();
      attempts++;
    }

    if (attempts >= maxCodeAttempts) {
      throw new Error('Failed to generate unique code. Please try again.');
    }

    const { data, error } = await supabase
      .from('quiz_codes')
      .insert([{
        quiz_id: quizId,
         course_id: courseId || null,
        created_by: teacherId,
        code,
        expires_at: expiresAt || null,
        is_active: true,
        access_count: 0,
        max_attempts: maxAttempts || null
      }])
      .select()
      .single();

    if (error) throw new Error(error.message);
    return data;
  },

  // Get quiz by code (for students) - now uses 4-digit code from teacher_quizzes
  async accessByCode(code: string, userId?: string, userRole?: string) {
    // First try to find quiz by access_code in teacher_quizzes
    const { data: quiz, error } = await supabase
      .from('teacher_quizzes')
      .select('*')
      .eq('access_code', code)
      .single();

    if (error || !quiz) {
      throw Object.assign(
        new Error('Incorrect exam code. Please check the 4-digit code from your teacher and try again.'),
        { statusCode: 404 }
      );
    }

    if (quiz.is_active === false) {
      throw Object.assign(
        new Error('This exam is currently inactive. Please contact your teacher.'),
        { statusCode: 403 }
      );
    }

    // If quiz is tied to a course, only enrolled students can access it
    if (quiz.course_id && userId && userRole === 'student') {
      const { data: enrollment, error: enrollmentError } = await supabase
        .from('enrollments')
        .select('id')
        .eq('user_id', userId)
        .eq('course_id', quiz.course_id)
        .maybeSingle();

      if (enrollmentError) {
        throw Object.assign(new Error('Unable to verify course access. Please retry.'), { statusCode: 503 });
      }
      if (!enrollment) {
        throw Object.assign(new Error('Join this exam\'s course from My Courses using the 6-character course code, then try the 4-digit exam code again.'), { statusCode: 403 });
      }
    }

    // Let the join screen clearly show a completed submission instead of
    // offering a second attempt. startQuizByCode enforces this again.
    let completedAttemptId: string | null = null;
    let hasActiveAttempt = false;
    if (userId && userRole === 'student') {
      // A student who already started may always resume, even after joining
      // closes; their attempt ends at its own stored deadline.
      const { data: activeAttempt, error: activeError } = await supabase
        .from('quiz_attempts')
        .select('id')
        .eq('user_id', userId)
        .eq('quiz_id', quiz.id)
        .eq('status', 'in-progress')
        .maybeSingle();
      if (activeError) throw new Error(activeError.message);
      hasActiveAttempt = Boolean(activeAttempt);
      const { data: completedAttempt, error: attemptError } = await supabase
        .from('quiz_attempts')
        .select('id')
        .eq('user_id', userId)
        .eq('quiz_id', quiz.id)
        .eq('status', 'completed')
        .maybeSingle();
      if (attemptError) throw new Error(attemptError.message);
      completedAttemptId = completedAttempt?.id || null;
    }

    let courseTitle = 'General';
    if (quiz.course_id) {
      const { data: course, error: courseError } = await supabase
        .from('courses')
        .select('title')
        .eq('id', quiz.course_id)
        .maybeSingle();
      if (courseError) {
        throw Object.assign(new Error('Unable to verify course access. Please retry.'), { statusCode: 503 });
      }
      if (!course) {
        throw Object.assign(new Error('Ask your teacher to verify the course linked to this exam. Course access is unavailable.'), { statusCode: 403 });
      }
      // Course publication controls catalog/content visibility. A teacher-code
      // exam is available to enrolled students independently of that setting.
      // start_teacher_attempt enforces enrollment again when starting/resuming.
      courseTitle = course?.title || courseTitle;
    }

    // When new attempts stop being accepted (start_teacher_attempt enforces
    // the same rule): the teacher's last joining time and, with a common
    // deadline, the exam end (scheduled start + duration), whichever is first.
    const latePolicy = lateJoinPolicyFromRow(quiz);
    const durationMinutes = Math.ceil(examWindowSeconds(quiz.time_limit, quiz.questions) / 60);
    const startMs = quiz.scheduled_start ? Date.parse(quiz.scheduled_start) : NaN;
    const examEndsAt = !Number.isNaN(startMs) && latePolicy === 'commonDeadline'
      ? new Date(startMs + examWindowSeconds(quiz.time_limit, quiz.questions) * 1000).toISOString()
      : null;
    const joinDeadline: string | null = quiz.join_deadline ?? null;
    const closingTimes = [joinDeadline, examEndsAt]
      .filter((value): value is string => Boolean(value) && !Number.isNaN(Date.parse(value as string)))
      .map((value) => Date.parse(value));
    const expiresAt = closingTimes.length ? new Date(Math.min(...closingTimes)).toISOString() : null;
    const isExpired = !hasActiveAttempt && expiresAt !== null && Date.now() > Date.parse(expiresAt);

    const totalPoints = Array.isArray(quiz.questions)
      ? quiz.questions.reduce((sum: number, q: any) => {
          const pts = Number(q?.points);
          return sum + (Number.isInteger(pts) && pts >= 1 && pts <= 1000 ? pts : 1);
        }, 0)
      : 0;

    return {
      quiz: {
        _id: quiz.id,
        title: quiz.title,
        description: quiz.description,
        courseId: quiz.course_id || null,
        courseTitle,
        timeLimit: quiz.time_limit,
        questionCount: quiz.questions?.length || 0,
        totalPoints,
        scheduledStart: quiz.scheduled_start,
        cameraMonitoring: quiz.camera_monitoring !== false,
        // expiresAt: when joining closes (kept under its old name for clients).
        expiresAt: hasActiveAttempt ? null : expiresAt,
        isExpired,
        latePolicy,
        joinDeadline,
        examEndsAt,
        durationMinutes,
        hasActiveAttempt,
        alreadySubmitted: Boolean(completedAttemptId),
        completedAttemptId,
      },
      code: quiz.access_code
    };
  },

  // Get all codes for a quiz (teacher view)
  async getCodesForQuiz(quizId: string, teacherId: string) {
    const { data, error } = await supabase
      .from('quiz_codes')
      .select('*')
      .eq('quiz_id', quizId)
      .eq('created_by', teacherId)
      .order('created_at', { ascending: false });

    if (error) throw new Error(error.message);
    return data || [];
  },

  // Toggle code active status
  async toggleCode(code: string, teacherId: string, isActive: boolean) {
    const { data, error } = await supabase
      .from('quiz_codes')
      .update({ is_active: isActive })
      .eq('code', code.toUpperCase())
      .eq('created_by', teacherId)
      .select()
      .single();

    if (error) throw new Error(error.message);
    return data;
  },

  // Delete a code
  async deleteCode(code: string, teacherId: string) {
    const { error } = await supabase
      .from('quiz_codes')
      .delete()
      .eq('code', code.toUpperCase())
      .eq('created_by', teacherId);

    if (error) throw new Error(error.message);
    return { success: true };
  }
};
