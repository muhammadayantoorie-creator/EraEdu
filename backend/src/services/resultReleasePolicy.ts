// Topic exams release on completion. Teacher exams always require manual
// teacher grading before releasing marks or question-by-question feedback.
// A legacy premature grade never releases an active attempt.
function hasValidTeacherMarks(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0;
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 0;
  }
  return false;
}

export function canReleaseStudentResult(attempt: {
  status?: string;
  topic_id?: unknown;
  teacher_grade?: unknown;
  teacher_marks?: unknown;
}): boolean {
  return attempt.status === 'completed' && (
    Boolean(attempt.topic_id)
    || hasValidTeacherMarks(attempt.teacher_marks)
    || (typeof attempt.teacher_grade === 'number' && Number.isFinite(attempt.teacher_grade))
  );
}
