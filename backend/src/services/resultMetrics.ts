export interface ResultAttempt {
  status?: string;
  topic_id?: unknown;
  teacher_grade?: unknown;
  teacher_marks?: unknown;
  score?: unknown;
  max_score?: unknown;
  answers?: unknown;
  teacher_quiz_snapshot?: unknown;
}

export interface ResultMarks {
  obtainedMarks: number;
  maxMarks: number;
}

export function roundMarks(value: number): number {
  return Math.round(value * 100) / 100;
}

export function parseTeacherMarks(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return roundMarks(value);
  }
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return roundMarks(parsed);
  }
  return null;
}

function expectedSnapshotMaxScore(questions: unknown[]): number | null {
  let total = 0;
  for (const question of questions) {
    if (!question || typeof question !== 'object') return null;
    const rawPoints = (question as { points?: unknown }).points;
    if (rawPoints === undefined || rawPoints === null) {
      total += 1;
      continue;
    }
    if (typeof rawPoints !== 'number' || !Number.isInteger(rawPoints) || rawPoints < 1 || rawPoints > 1000) {
      return null;
    }
    total += rawPoints;
  }
  return total;
}

export function sumAwardedAnswerMarks(answers: unknown): number | null {
  if (!Array.isArray(answers) || answers.length === 0) return null;
  let total = 0;
  let count = 0;
  for (const entry of answers) {
    if (!entry || typeof entry !== 'object') continue;
    const awarded = (entry as { awardedPoints?: unknown }).awardedPoints;
    if (typeof awarded === 'number' && Number.isFinite(awarded) && awarded >= 0) {
      total += awarded;
      count += 1;
    }
  }
  return count > 0 ? roundMarks(total) : null;
}

export function attemptMaxMarks(attempt: ResultAttempt): number {
  if (typeof attempt.max_score === 'number' && Number.isFinite(attempt.max_score) && attempt.max_score > 0) {
    return roundMarks(attempt.max_score);
  }
  const snapshot = attempt.teacher_quiz_snapshot;
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    const questions = (snapshot as { questions?: unknown }).questions;
    if (Array.isArray(questions) && questions.length > 0) {
      const expected = expectedSnapshotMaxScore(questions);
      if (expected !== null && expected > 0) return expected;
    }
  }
  return 0;
}

// Teacher-assigned exams are NEVER auto-graded. Every teacher exam remains
// pending until the teacher manually grades it and saves marks. Topic
// self-practice exams continue to report their earned marks on completion.
export function finalResultMarks(attempt: ResultAttempt): ResultMarks | null {
  if (attempt.status !== 'completed') return null;
  const maxMarks = attemptMaxMarks(attempt);

  if (attempt.topic_id) {
    const { score } = attempt;
    return typeof score === 'number' && Number.isFinite(score) && score >= 0 && maxMarks > 0 && score <= maxMarks
      ? { obtainedMarks: roundMarks(score), maxMarks }
      : null;
  }

  if (attempt.teacher_marks !== null && attempt.teacher_marks !== undefined) {
    const parsedMarks = parseTeacherMarks(attempt.teacher_marks);
    if (parsedMarks === null) return null;
    if (maxMarks > 0 && parsedMarks > maxMarks) return null;
    return { obtainedMarks: parsedMarks, maxMarks };
  }

  const grade = attempt.teacher_grade;
  if (typeof grade === 'number' && Number.isFinite(grade) && grade >= 0 && grade <= 100) {
    const awardedFromAnswers = sumAwardedAnswerMarks(attempt.answers);
    if (awardedFromAnswers !== null && (maxMarks === 0 || awardedFromAnswers <= maxMarks)) {
      return { obtainedMarks: awardedFromAnswers, maxMarks };
    }
    const derivedMarks = maxMarks > 0 ? roundMarks((grade / 100) * maxMarks) : 0;
    return { obtainedMarks: derivedMarks, maxMarks };
  }

  return null;
}

// Internal ratio helper (0..100) derived strictly from teacher-graded attempts
// (or topic practice exams). Ungraded teacher exams ALWAYS return null.
export function finalResultPercentage(attempt: ResultAttempt): number | null {
  if (attempt.status !== 'completed') return null;

  if (attempt.topic_id) {
    const { score, max_score: maxScore } = attempt;
    return typeof score === 'number' && Number.isFinite(score) && score >= 0
      && typeof maxScore === 'number' && Number.isFinite(maxScore) && maxScore > 0 && score <= maxScore
      ? (score / maxScore) * 100
      : null;
  }

  if (attempt.teacher_marks !== null && attempt.teacher_marks !== undefined) {
    const parsedMarks = parseTeacherMarks(attempt.teacher_marks);
    if (parsedMarks === null) return null;
    const maxMarks = attemptMaxMarks(attempt);
    if (maxMarks > 0) {
      return parsedMarks <= maxMarks ? (parsedMarks / maxMarks) * 100 : null;
    }
    return parsedMarks === 0 ? 0 : null;
  }

  const grade = attempt.teacher_grade;
  if (typeof grade === 'number' && Number.isFinite(grade) && grade >= 0 && grade <= 100) {
    return grade;
  }
  return null;
}

export function summarizeResults(attempts: ResultAttempt[]) {
  const completed = attempts.filter((attempt) => attempt.status === 'completed');
  const markEntries = completed
    .map((attempt) => ({ marks: finalResultMarks(attempt), pct: finalResultPercentage(attempt) }))
    .filter((entry): entry is { marks: ResultMarks; pct: number } => entry.marks !== null && entry.pct !== null);

  const scores = markEntries.map((entry) => entry.pct);
  const reviewedAttempts = markEntries.length;
  const totalMarksObtained = roundMarks(markEntries.reduce((sum, entry) => sum + entry.marks.obtainedMarks, 0));
  const totalMarksPossible = roundMarks(markEntries.reduce((sum, entry) => sum + entry.marks.maxMarks, 0));
  const passedAttempts = scores.filter((score) => score >= 60).length;
  const round1 = (value: number) => Math.round(value * 10) / 10;

  return {
    scores,
    reviewedAttempts,
    pendingReviews: completed.length - reviewedAttempts,
    totalMarksObtained,
    totalMarksPossible,
    avgMarks: reviewedAttempts > 0 ? roundMarks(totalMarksObtained / reviewedAttempts) : null,
    avgMaxMarks: reviewedAttempts > 0 ? roundMarks(totalMarksPossible / reviewedAttempts) : null,
    passedAttempts,
    avgScore: scores.length ? round1(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null,
    passRate: scores.length ? round1((passedAttempts / scores.length) * 100) : null,
  };
}
