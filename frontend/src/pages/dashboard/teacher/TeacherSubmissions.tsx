import { useCallback, useMemo, useRef, useState } from 'react';
import { useLiveRefresh } from '../../../hooks/useLiveRefresh';
import api from '../../../services/api';
import { downloadQuizMarks, type MarksExportFormat } from '../../../services/marksExport';
import { hasTeacherGrade, submissionErrorMessage } from '../../../services/submissionView';
import toast from 'react-hot-toast';
import {
  MagnifyingGlassIcon,
  EyeIcon,
  CheckCircleIcon,
  ClockIcon,
  UserIcon,
  AcademicCapIcon,
  ExclamationTriangleIcon,
  PencilSquareIcon,
  ArrowDownTrayIcon,
} from '@heroicons/react/24/outline';

interface Violation {
  type?: string;
  violation_type?: string;
  timestamp: string;
  details?: unknown;
  severity?: string;
  detectionMethod?: string;
  detection_method?: string;
}

const eventLabel = (event: Violation) => {
  const type = String(event.type || event.violation_type || 'unknown').toLowerCase();
  return ({ tab_change: 'Tab change', tab_switch: 'Tab change', no_face: 'No face detected', face_away: 'Face away', focus_loss: 'Focus lost', fullscreen_exit: 'Fullscreen exited', window_resize: 'Window resized' } as Record<string, string>)[type]
    || type.replace(/[_-]+/g, ' ').replace(/\b\w/g, char => char.toUpperCase()) || 'Unrecognized monitoring event';
};
const detailSummary = (details: unknown) => {
  if (details == null || details === '') return 'No additional details recorded.';
  if (typeof details === 'string') {
    try { return detailSummary(JSON.parse(details)); } catch { return details; }
  }
  if (typeof details === 'object' && !Array.isArray(details)) {
    const value = details as Record<string, unknown>;
    for (const key of ['alertMessage', 'focus_state', 'key_name', 'detectionMethod']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key];
    }
  }
  return 'Additional event context recorded.';
};
const rawDetails = (details: unknown) => typeof details === 'string' ? details : JSON.stringify(details ?? {}, null, 2);

const isShortAnswerQuestion = (question: any): boolean =>
  question?.questionType === 'shortAnswer' || !Array.isArray(question?.options) || question.options.length === 0;

const questionPointValue = (question: any): number =>
  typeof question?.points === 'number' && Number.isInteger(question.points) && question.points > 0
    ? question.points
    : 1;

const roundMarks = (value: number): number => Math.round(value * 100) / 100;

const autoSubmittedReasonText = (reason?: string, violationLimit?: number): string => {
  if (reason === 'time_expired') {
    return 'This exam was automatically submitted when the student’s time expired. MCQ marks are pre-filled from the answer key for your review; short questions must be marked manually.';
  }
  if (reason === 'excessive_violations') {
    const limitLabel = typeof violationLimit === 'number' && violationLimit > 0
      ? ` (${violationLimit} violation${violationLimit === 1 ? '' : 's'})`
      : '';
    return `This exam was automatically submitted after reaching the violation limit${limitLabel}. MCQ marks are pre-filled from the answer key for your review; short questions must be marked manually.`;
  }
  return 'This exam was automatically submitted by the system. MCQ marks are pre-filled from the answer key for your review; short questions must be marked manually.';
};

interface SubmissionAnswer {
  questionId: string;
  selectedAnswer: number | string | null;
  isCorrect: boolean | null;
  questionType?: 'multipleChoice' | 'shortAnswer';
  awardedPoints?: number | null;
  // Teacher-only MCQ auto-grade suggestion. Never a released grade.
  autoGradedPoints?: number | null;
  manuallyGraded?: boolean;
}

interface Submission {
  id: string;
  quizId: string;
  quizTitle: string;
  studentId: string;
  studentName: string;
  studentEmail: string;
  score: number;
  obtainedMarks?: number | null;
  teacherMarks?: number | null;
  maxScore: number;
  totalQuestions?: number;
  gradedQuestionCount?: number;
  isGraded?: boolean;
  status: string;
  startedAt: string;
  completedAt: string;
  teacherGrade?: number | null;
  teacherFeedback?: string;
  answers: SubmissionAnswer[];
  quizQuestions?: any[];
  violations?: Violation[];
  violationLimit?: number;
  autoSubmitted?: boolean;
  submissionReason?: string;
}

interface QuizDetails {
  id: string;
  title: string;
  violationLimit?: number;
  questions: any[];
}

const isSubmissionGraded = (sub: Submission): boolean =>
  sub.isGraded === true ||
  (typeof sub.obtainedMarks === 'number' && Number.isFinite(sub.obtainedMarks)) ||
  hasTeacherGrade(sub.teacherGrade);

const TeacherSubmissions = () => {
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedQuizId, setSelectedQuizId] = useState<string>('all');
  const [exportingFormat, setExportingFormat] = useState<MarksExportFormat | null>(null);
  const [selectedSubmission, setSelectedSubmission] = useState<Submission | null>(null);
  const [quizDetails, setQuizDetails] = useState<QuizDetails | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const reviewRequest = useRef(0);
  const [feedbackInput, setFeedbackInput] = useState('');
  const [questionMarks, setQuestionMarks] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState<'all' | 'pending' | 'graded'>('all');

  const fetchSubmissions = useCallback(async () => {
    setLoadError(null);
    try {
      const response = await api.get('/quizzes/teacher/submissions');
      if (!Array.isArray(response.data?.data)) {
        throw new Error('Invalid submission response');
      }
      setSubmissions(response.data.data);
    } catch (error) {
      console.error('Error fetching submissions:', error);
      setSubmissions([]);
      setLoadError(submissionErrorMessage(error, 'Student submissions could not be loaded. Please retry.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useLiveRefresh(fetchSubmissions, { enabled: !selectedSubmission });

  const quizOptions = useMemo(() => {
    const map = new Map<string, { id: string; title: string; count: number }>();
    for (const sub of submissions) {
      if (!sub.quizId) continue;
      const existing = map.get(sub.quizId);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(sub.quizId, { id: sub.quizId, title: sub.quizTitle || 'Untitled Exam', count: 1 });
      }
    }
    return [...map.values()].sort((a, b) => a.title.localeCompare(b.title));
  }, [submissions]);

  const activeExportQuiz = useMemo(() => {
    if (selectedQuizId !== 'all') {
      return quizOptions.find((q) => q.id === selectedQuizId) || null;
    }
    if (quizOptions.length === 1) {
      return quizOptions[0];
    }
    return null;
  }, [quizOptions, selectedQuizId]);

  const handleExportSelectedQuiz = async (format: MarksExportFormat) => {
    if (!activeExportQuiz) {
      toast.error('Select a specific quiz from the Exam dropdown to download its marks.');
      return;
    }
    setExportingFormat(format);
    try {
      const result = await downloadQuizMarks(activeExportQuiz.id, activeExportQuiz.title, format);
      if (result.rowCount === 0) {
        toast(`No completed submissions found for "${activeExportQuiz.title}" yet.`);
        return;
      }
      toast.success(`Downloaded "${activeExportQuiz.title}" marks (${format.toUpperCase()})!`);
    } catch (error: any) {
      toast.error(error?.message || 'Failed to download quiz marks.');
    } finally {
      setExportingFormat(null);
    }
  };

  const reviewQuestions = useMemo(() => {
    if (selectedSubmission?.quizQuestions && selectedSubmission.quizQuestions.length > 0) {
      return selectedSubmission.quizQuestions;
    }
    return quizDetails?.questions || [];
  }, [selectedSubmission, quizDetails]);

  const reviewBreakdown = useMemo(() => {
    if (!selectedSubmission) {
      return {
        totalQuestions: 0,
        gradedCount: 0,
        awardedTotal: 0,
        totalMaxScore: 0,
      };
    }

    let gradedCount = 0;
    let awardedTotal = 0;
    let totalMaxScore = 0;

    reviewQuestions.forEach((question: any, qIndex: number) => {
      const pts = questionPointValue(question);
      totalMaxScore += pts;
      const qKey = `${selectedSubmission.quizId}-q${qIndex}`;
      const raw = questionMarks[qKey];
      if (raw !== undefined && raw.trim() !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= pts) {
          gradedCount += 1;
          awardedTotal += parsed;
        }
      }
    });

    const fallbackMax = reviewQuestions.length > 0 ? totalMaxScore : (selectedSubmission.maxScore || 0);
    return {
      totalQuestions: reviewQuestions.length,
      gradedCount,
      awardedTotal: roundMarks(awardedTotal),
      totalMaxScore: fallbackMax,
    };
  }, [selectedSubmission, reviewQuestions, questionMarks]);

  const openReviewModal = async (submission: Submission) => {
    const requestId = ++reviewRequest.current;
    setSelectedSubmission(submission);
    setQuizDetails(null);
    setReviewError(null);
    setReviewLoading(true);

    // Saved teacher marks win. Otherwise MCQs are pre-filled with their
    // auto-grade for the teacher to review; short questions stay blank and are
    // always marked manually. Nothing reaches the student until Save.
    const initialMarks: Record<string, string> = {};
    for (const ans of submission.answers || []) {
      if (typeof ans.awardedPoints === 'number' && Number.isFinite(ans.awardedPoints)) {
        initialMarks[ans.questionId] = String(ans.awardedPoints);
      } else if (ans.questionType !== 'shortAnswer' && typeof ans.autoGradedPoints === 'number' && Number.isFinite(ans.autoGradedPoints)) {
        initialMarks[ans.questionId] = String(ans.autoGradedPoints);
      }
    }
    setQuestionMarks(initialMarks);
    setFeedbackInput(submission.teacherFeedback || '');

    // Fetch quiz details and violations
    try {
      const [quizResponse, violationsResponse] = await Promise.all([
        api.get(`/quizzes/teacher/quiz/${submission.quizId}`),
        api.get(`/quizzes/attempts/${submission.id}/violations`),
      ]);
      if (requestId !== reviewRequest.current) return;

      if (!Array.isArray(quizResponse.data?.data?.questions) || !Array.isArray(violationsResponse.data?.data)) {
        throw new Error('Invalid review response');
      }
      setQuizDetails(quizResponse.data.data);
      setSelectedSubmission(prev => prev ? {
        ...prev,
        violations: violationsResponse.data.data,
      } : null);
    } catch (error) {
      if (requestId !== reviewRequest.current) return;
      console.error('Error fetching details:', error);
      setReviewError(submissionErrorMessage(error, 'The exam or its monitoring records could not be loaded. Please retry.'));
    } finally {
      if (requestId === reviewRequest.current) setReviewLoading(false);
    }
  };

  const closeModal = () => {
    reviewRequest.current++;
    setSelectedSubmission(null);
    setQuizDetails(null);
    setReviewError(null);
    setReviewLoading(false);
    setFeedbackInput('');
    setQuestionMarks({});
  };

  const handleQuestionMarkChange = (qIndex: number, rawValue: string) => {
    if (!selectedSubmission) return;
    const qKey = `${selectedSubmission.quizId}-q${qIndex}`;
    setQuestionMarks((prev) => ({ ...prev, [qKey]: rawValue }));
  };

  const handleSaveMarks = async () => {
    if (!selectedSubmission || reviewLoading || reviewError || reviewQuestions.length === 0) return;

    const questionGrades: Record<string, number> = {};
    let totalAwarded = 0;

    for (let qIndex = 0; qIndex < reviewQuestions.length; qIndex += 1) {
      const question = reviewQuestions[qIndex];
      const qKey = `${selectedSubmission.quizId}-q${qIndex}`;
      const raw = questionMarks[qKey];
      const maxPts = questionPointValue(question);
      if (raw === undefined || raw.trim() === '') {
        toast.error(`Question ${qIndex + 1}: assign marks (0 to ${maxPts}) before saving.`);
        return;
      }
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxPts) {
        toast.error(`Question ${qIndex + 1}: enter marks between 0 and ${maxPts}.`);
        return;
      }
      const rounded = roundMarks(parsed);
      questionGrades[qKey] = rounded;
      totalAwarded += rounded;
    }

    const finalMarks = roundMarks(totalAwarded);
    const totalMax = reviewBreakdown.totalMaxScore;
    const derivedGrade = totalMax > 0 ? Math.min(100, Math.max(0, Math.round((finalMarks / totalMax) * 100))) : 0;

    setSaving(true);
    try {
      await api.put(`/quizzes/submissions/${selectedSubmission.id}/grade`, {
        marks: finalMarks,
        feedback: feedbackInput,
        questionGrades,
      });

      toast.success(`Saved ${finalMarks} / ${totalMax} marks and notified the student!`);

      setSubmissions(current => current.map(s => {
        if (s.id !== selectedSubmission.id) return s;
        const existingByKey = new Map((s.answers || []).map((ans) => [ans.questionId, ans]));
        const updatedAnswers: SubmissionAnswer[] = reviewQuestions.map((question: any, qIndex: number) => {
          const qId = `${s.quizId}-q${qIndex}`;
          const prev = existingByKey.get(qId);
          const isShort = isShortAnswerQuestion(question);
          return {
            questionId: qId,
            selectedAnswer: prev?.selectedAnswer ?? null,
            isCorrect: null,
            questionType: isShort ? 'shortAnswer' : 'multipleChoice',
            awardedPoints: questionGrades[qId],
            manuallyGraded: true,
          };
        });

        return {
          ...s,
          isGraded: true,
          obtainedMarks: finalMarks,
          teacherMarks: finalMarks,
          score: finalMarks,
          maxScore: totalMax,
          gradedQuestionCount: reviewQuestions.length,
          teacherGrade: derivedGrade,
          teacherFeedback: feedbackInput,
          answers: updatedAnswers,
        };
      }));

      closeModal();
    } catch (error) {
      toast.error(submissionErrorMessage(error, 'Failed to save marks. Please retry.'));
    } finally {
      setSaving(false);
    }
  };

  const filteredSubmissions = submissions.filter(sub => {
    const matchesQuiz = selectedQuizId === 'all' || sub.quizId === selectedQuizId;
    const matchesSearch =
      (sub.studentName || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
      (sub.studentEmail || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
      (sub.quizTitle || '').toLowerCase().includes(searchTerm.toLowerCase());

    if (!matchesQuiz || !matchesSearch) return false;
    if (filter === 'pending') return !isSubmissionGraded(sub);
    if (filter === 'graded') return isSubmissionGraded(sub);
    return true;
  });

  const pendingCount = submissions.filter(s => !isSubmissionGraded(s)).length;
  const activeViolationLimit = quizDetails?.violationLimit ?? selectedSubmission?.violationLimit ?? 3;

  return (
    <div className="space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Student Submissions</h1>
          <p className="text-sm text-gray-500 mt-1">
            Review every student answer, assign marks per question, and download per-quiz Excel mark sheets
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pendingCount > 0 && (
            <div className="inline-flex items-center gap-2 px-3.5 py-2 bg-orange-100 text-orange-700 rounded-lg text-sm">
              <ClockIcon className="h-4 w-4" />
              <span className="font-medium">{pendingCount} pending grading</span>
            </div>
          )}
          <button
            type="button"
            onClick={() => void handleExportSelectedQuiz('xlsx')}
            disabled={exportingFormat !== null || quizOptions.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 bg-primary-700 text-white rounded-lg text-sm font-medium hover:bg-primary-800 disabled:opacity-50 transition-colors"
            title={activeExportQuiz ? `Download Excel mark sheet for ${activeExportQuiz.title}` : 'Select a quiz below to download its Excel mark sheet'}
          >
            <ArrowDownTrayIcon className="h-4 w-4" />
            {exportingFormat === 'xlsx'
              ? 'Downloading…'
              : activeExportQuiz
                ? `Excel: ${activeExportQuiz.title.slice(0, 22)}${activeExportQuiz.title.length > 22 ? '…' : ''}`
                : 'Download Quiz Excel'}
          </button>
          <button
            type="button"
            onClick={() => void handleExportSelectedQuiz('csv')}
            disabled={exportingFormat !== null || quizOptions.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 border border-gray-300 bg-white text-gray-700 rounded-lg text-sm font-medium hover:bg-gray-50 disabled:opacity-50 transition-colors"
            title={activeExportQuiz ? `Download CSV mark sheet for ${activeExportQuiz.title}` : 'Select a quiz below to download its CSV mark sheet'}
          >
            <ArrowDownTrayIcon className="h-4 w-4" />
            {exportingFormat === 'csv' ? 'Exporting…' : 'CSV'}
          </button>
        </div>
      </header>

      {/* Filters */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
        <div className="flex flex-col lg:flex-row gap-3">
          <div className="relative flex-1">
            <MagnifyingGlassIcon className="h-5 w-5 text-gray-400 absolute left-3 top-1/2 transform -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search by student, email, or exam..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
            />
          </div>
          <select
            aria-label="Filter by exam"
            value={selectedQuizId}
            onChange={(e) => setSelectedQuizId(e.target.value)}
            className="px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 bg-white focus:ring-2 focus:ring-primary-500 focus:border-primary-500 lg:w-64"
          >
            <option value="all">All Exams ({submissions.length})</option>
            {quizOptions.map((quiz) => (
              <option key={quiz.id} value={quiz.id}>
                {quiz.title} ({quiz.count})
              </option>
            ))}
          </select>
          <div className="flex gap-2">
            <button
              onClick={() => setFilter('all')}
              className={`px-4 py-2 rounded-lg font-medium transition-colors ${
                filter === 'all' ? 'bg-primary-700 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
              }`}
            >
              All
            </button>
            <button
              onClick={() => setFilter('pending')}
              className={`px-4 py-2 rounded-lg font-medium transition-colors ${
                filter === 'pending' ? 'bg-orange-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
              }`}
            >
              Pending
            </button>
            <button
              onClick={() => setFilter('graded')}
              className={`px-4 py-2 rounded-lg font-medium transition-colors ${
                filter === 'graded' ? 'bg-green-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
              }`}
            >
              Graded
            </button>
          </div>
        </div>
      </div>

      {/* Submissions List */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200">
        {loading ? (
          <div className="p-8 text-center">
            <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary-600 mx-auto"></div>
          </div>
        ) : loadError ? (
          <div role="alert" className="p-8 text-center text-red-800">
            <p>{loadError}</p>
            <button
              type="button"
              onClick={fetchSubmissions}
              className="mt-3 font-semibold text-primary-700 underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Retry
            </button>
          </div>
        ) : filteredSubmissions.length === 0 ? (
          <div className="p-8 text-center text-gray-500">
            <AcademicCapIcon className="h-12 w-12 mx-auto text-gray-300 mb-4" />
            <p>No submissions found</p>
          </div>
        ) : (
          <div className="divide-y divide-gray-200">
            {filteredSubmissions.map((submission) => {
              const graded = isSubmissionGraded(submission);
              const questionCount = submission.totalQuestions ?? submission.quizQuestions?.length ?? 0;
              const displayedMarks = typeof submission.obtainedMarks === 'number'
                ? submission.obtainedMarks
                : submission.score;

              return (
                <div key={submission.id} className="p-4 hover:bg-gray-50 transition-colors">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-4">
                      <div className="h-10 w-10 bg-primary-100 rounded-full flex items-center justify-center">
                        <UserIcon className="h-5 w-5 text-primary-700" />
                      </div>
                      <div>
                        <p className="font-medium text-gray-900">{submission.studentName}</p>
                        <p className="text-sm text-gray-500">{submission.studentEmail}</p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-6">
                      <div className="text-center">
                        <p className="text-sm text-gray-500">Exam</p>
                        <p className="font-medium text-gray-900">{submission.quizTitle}</p>
                        {questionCount > 0 && (
                          <p className="text-xs text-gray-400">
                            {questionCount} {questionCount === 1 ? 'question' : 'questions'}
                          </p>
                        )}
                      </div>

                      <div className="text-center">
                        <p className="text-sm text-gray-500">Marks</p>
                        {graded ? (
                          <p className="font-semibold text-green-700">
                            {displayedMarks} / {submission.maxScore}
                          </p>
                        ) : (
                          <p className="font-medium text-amber-700">
                            Pending / {submission.maxScore}
                          </p>
                        )}
                      </div>

                      <div className="text-center">
                        <p className="text-sm text-gray-500">Status</p>
                        {graded ? (
                          <span className="inline-flex items-center rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-semibold text-green-700">
                            Graded
                          </span>
                        ) : (
                          <span className="inline-flex items-center rounded-full bg-orange-100 px-2.5 py-0.5 text-xs font-semibold text-orange-700">
                            Pending Review
                          </span>
                        )}
                      </div>

                      <div className="text-center">
                        <p className="text-sm text-gray-500">Submitted</p>
                        <p className="font-medium text-gray-900">
                          {new Date(submission.completedAt).toLocaleDateString()}
                        </p>
                        {submission.autoSubmitted && (
                          <p className="text-xs font-medium text-amber-700">
                            {submission.submissionReason === 'time_expired' ? 'Time expired' : 'Auto-submitted'}
                          </p>
                        )}
                      </div>

                      {submission.violations && submission.violations.length > 0 && (
                        <div className="text-center">
                          <p className="text-sm text-gray-500">Violations</p>
                          <p className="font-medium text-red-600 flex items-center gap-1">
                            <ExclamationTriangleIcon className="h-4 w-4" />
                            {submission.violations.length}
                          </p>
                        </div>
                      )}

                      <button
                        onClick={() => openReviewModal(submission)}
                        className="inline-flex items-center gap-2 px-4 py-2 bg-primary-700 text-white rounded-lg hover:bg-primary-800 transition-colors"
                      >
                        <EyeIcon className="h-4 w-4" />
                        {graded ? 'View / Edit Marks' : 'Grade'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Review & Grading Modal */}
      {selectedSubmission && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 overflow-y-auto p-4">
          <div className="bg-white rounded-xl max-w-4xl w-full max-h-[90vh] overflow-y-auto">
            <div className="sticky top-0 bg-white border-b px-6 py-4 flex items-center justify-between z-20">
              <div>
                <h3 className="text-lg font-semibold text-gray-900">Review &amp; Grade Submission</h3>
                <p className="text-sm text-gray-500">
                  {selectedSubmission.studentName} — {selectedSubmission.quizTitle}
                </p>
              </div>
              <button onClick={closeModal} className="text-gray-400 hover:text-gray-600">
                <span className="text-2xl">&times;</span>
              </button>
            </div>

            <div className="p-6">
              {/* Marks Summary (No percentages, no auto-grading) */}
              <div className="mb-6 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div className="bg-green-50 rounded-lg p-4 text-center">
                    <p className="text-3xl font-bold text-green-700">
                      {reviewBreakdown.gradedCount > 0
                        ? `${reviewBreakdown.awardedTotal} / ${reviewBreakdown.totalMaxScore}`
                        : `Pending / ${reviewBreakdown.totalMaxScore}`}
                    </p>
                    <p className="text-sm text-gray-600">Total Marks</p>
                  </div>
                  <div className="bg-primary-50 rounded-lg p-4 text-center">
                    <p className="text-3xl font-bold text-primary-700">
                      {reviewBreakdown.gradedCount} / {reviewBreakdown.totalQuestions}
                    </p>
                    <p className="text-sm text-gray-600">Questions Graded</p>
                  </div>
                  <div className="bg-gray-50 rounded-lg p-4 text-center">
                    <p className="text-sm font-semibold text-gray-900 mt-1">
                      {new Date(selectedSubmission.completedAt).toLocaleString()}
                    </p>
                    <p className="text-xs text-gray-500 mt-1">
                      {selectedSubmission.autoSubmitted
                        ? selectedSubmission.submissionReason === 'time_expired'
                          ? 'Auto-submitted (Time Expired)'
                          : 'Auto-submitted by System'
                        : 'Submitted by Student'}
                    </p>
                  </div>
                </div>
                <p className="text-xs text-gray-500">
                  No questions are auto-graded. Review the student&apos;s answer for each question below and assign marks from 0 up to the question&apos;s maximum marks.
                </p>
              </div>

              {/* Questions & Answers Grading Section */}
              {reviewQuestions.length > 0 && (
                <div className="mb-6">
                  <h4 className="font-medium text-gray-900 mb-4">Questions &amp; Answers — Assign Marks per Question</h4>
                  <div className="space-y-4">
                    {reviewQuestions.map((question: any, qIndex: number) => {
                      const qKey = `${selectedSubmission.quizId}-q${qIndex}`;
                      const answer = selectedSubmission.answers.find((a) =>
                        a.questionId?.endsWith(`-q${qIndex}`),
                      );
                      const selectedIndex = typeof answer?.selectedAnswer === 'number' ? answer.selectedAnswer : -1;
                      const isShortAnswer = isShortAnswerQuestion(question);
                      const pts = questionPointValue(question);
                      const rawManualMark = questionMarks[qKey] ?? '';
                      const parsedManualMark = rawManualMark.trim() !== '' ? Number(rawManualMark) : null;
                      const hasValidManualMark = parsedManualMark !== null && Number.isFinite(parsedManualMark) && parsedManualMark >= 0 && parsedManualMark <= pts;
                      const autoGraded = !isShortAnswer && typeof answer?.autoGradedPoints === 'number' ? answer.autoGradedPoints : null;
                      const isUnsavedAutoGrade = autoGraded !== null
                        && !(typeof answer?.awardedPoints === 'number' && Number.isFinite(answer.awardedPoints))
                        && parsedManualMark === autoGraded;

                      return (
                        <div key={qIndex} className="border border-gray-200 rounded-lg p-4">
                          <div className="flex items-start gap-3 mb-3">
                            {hasValidManualMark ? (
                              <CheckCircleIcon className="h-6 w-6 text-green-600 flex-shrink-0" title="Marks assigned" />
                            ) : (
                              <span
                                className="h-6 w-6 rounded-full flex-shrink-0 flex items-center justify-center bg-amber-100 text-amber-700"
                                title="Awaiting teacher marks"
                              >
                                <PencilSquareIcon className="h-4 w-4" />
                              </span>
                            )}
                            <div className="flex-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="font-medium text-gray-900">Q{qIndex + 1}: {question.text}</p>
                                <div className="flex items-center gap-1.5">
                                  <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
                                    {isShortAnswer ? 'Short Question' : 'MCQ'}
                                  </span>
                                  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                                    hasValidManualMark
                                      ? 'bg-green-100 text-green-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}>
                                    {hasValidManualMark
                                      ? `Assigned: ${parsedManualMark} / ${pts} ${pts === 1 ? 'mark' : 'marks'}`
                                      : `Pending (${pts} ${pts === 1 ? 'mark' : 'marks'})`}
                                  </span>
                                  {isUnsavedAutoGrade && (
                                    <span
                                      className="inline-flex items-center rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-800"
                                      title="Auto-graded from the answer key. Review and change if needed, then save."
                                    >
                                      Auto-graded – review
                                    </span>
                                  )}
                                </div>
                              </div>

                              {/* Student Answer Display */}
                              {isShortAnswer ? (
                                <div className="mt-3 space-y-2.5">
                                  <div className="rounded bg-gray-50 p-3 text-sm text-gray-800 whitespace-pre-wrap">
                                    <span className="font-medium text-gray-900">Student response:</span>{' '}
                                    {typeof answer?.selectedAnswer === 'string' && answer.selectedAnswer.trim()
                                      ? answer.selectedAnswer
                                      : <span className="italic text-gray-400">No response submitted</span>}
                                  </div>
                                  {typeof question.answerText === 'string' && question.answerText.trim() && (
                                    <div className="rounded bg-blue-50 border border-blue-100 p-2.5 text-xs text-blue-800">
                                      <span className="font-semibold">Reference answer (teacher only):</span> {question.answerText}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="mt-3 space-y-1.5">
                                  {selectedIndex === -1 && (
                                    <p className="text-xs italic text-gray-500 mb-1">Student did not select an option.</p>
                                  )}
                                  {(question.options || []).map((opt: string, oIndex: number) => {
                                    const isStudentChoice = oIndex === selectedIndex;
                                    const isKeyReference = oIndex === question.correctAnswer;
                                    return (
                                      <div
                                        key={oIndex}
                                        className={`p-2.5 rounded text-sm flex flex-wrap items-center justify-between gap-2 border ${
                                          isStudentChoice
                                            ? 'bg-primary-50 border-primary-300 text-gray-900 font-medium'
                                            : 'bg-gray-50 border-transparent text-gray-700'
                                        }`}
                                      >
                                        <span>
                                          {String.fromCharCode(65 + oIndex)}. {opt}
                                        </span>
                                        <span className="flex items-center gap-1.5 text-xs">
                                          {isStudentChoice && (
                                            <span className="rounded-full bg-primary-700 px-2 py-0.5 font-semibold text-white">
                                              Student&apos;s Answer
                                            </span>
                                          )}
                                          {isKeyReference && (
                                            <span className="rounded-full bg-gray-200 px-2 py-0.5 font-medium text-gray-700">
                                              Answer Key (Ref)
                                            </span>
                                          )}
                                        </span>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}

                              {/* Per-question marks: MCQs pre-filled by auto-grade for review, short questions manual */}
                              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2">
                                <label htmlFor={`question-mark-${qIndex}`} className="text-xs font-semibold text-gray-700">
                                  Marks Awarded (0 – {pts}):
                                </label>
                                <div className="flex flex-wrap items-center gap-2">
                                  <input
                                    id={`question-mark-${qIndex}`}
                                    type="number"
                                    min="0"
                                    max={pts}
                                    step="0.5"
                                    value={rawManualMark}
                                    onChange={(e) => handleQuestionMarkChange(qIndex, e.target.value)}
                                    placeholder={`0–${pts}`}
                                    className="w-24 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-sm font-medium text-gray-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500"
                                  />
                                  <span className="text-xs text-gray-500">/ {pts} {pts === 1 ? 'mark' : 'marks'}</span>
                                  <div className="flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => handleQuestionMarkChange(qIndex, '0')}
                                      className="rounded border border-gray-300 bg-white px-2 py-0.5 text-xs font-medium text-gray-700 hover:bg-gray-100"
                                    >
                                      0
                                    </button>
                                    {pts >= 2 && (
                                      <button
                                        type="button"
                                        onClick={() => handleQuestionMarkChange(qIndex, String(Math.round((pts / 2) * 10) / 10))}
                                        className="rounded border border-gray-300 bg-white px-2 py-0.5 text-xs font-medium text-gray-700 hover:bg-gray-100"
                                      >
                                        {Math.round((pts / 2) * 10) / 10}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => handleQuestionMarkChange(qIndex, String(pts))}
                                      className="rounded border border-primary-300 bg-primary-50 px-2 py-0.5 text-xs font-medium text-primary-700 hover:bg-primary-100"
                                    >
                                      Full ({pts})
                                    </button>
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Violations Section */}
              <div className="mb-6 border-t pt-6">
                <div className="flex items-center justify-between mb-4">
                  <h4 className="font-medium text-gray-900">Security &amp; Rule Violations</h4>
                  <div className={`px-3 py-1 rounded-full text-sm font-bold ${
                    reviewError || reviewLoading ? 'bg-amber-100 text-amber-900' :
                    (selectedSubmission.violations?.length || 0) >= activeViolationLimit ? 'bg-red-100 text-red-700' :
                    (selectedSubmission.violations?.length || 0) > 0 ? 'bg-orange-100 text-orange-700' :
                    'bg-green-100 text-green-700'
                  }`}>
                    {reviewLoading ? 'Loading monitoring records…' : reviewError ? 'Monitoring unavailable' : `${selectedSubmission.violations?.length || 0} Total Violations`}
                  </div>
                </div>

                {reviewLoading ? <p role="status" className="text-sm text-gray-600">Loading review details…</p> : reviewError ? (
                  <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
                    <p>{reviewError}</p>
                    <button
                      type="button"
                      onClick={() => void openReviewModal(selectedSubmission)}
                      className="mt-2 font-semibold underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      Retry loading review details
                    </button>
                  </div>
                ) : (
                  <>
                    {selectedSubmission.autoSubmitted && (
                      <div className="mb-4 bg-amber-50 border border-amber-300 text-amber-900 px-4 py-3 rounded relative" role="alert">
                        <div className="flex items-center gap-2">
                          <ExclamationTriangleIcon className="h-5 w-5 text-amber-700" />
                          <strong className="font-bold">Auto-Submitted (Not Auto-Graded)</strong>
                        </div>
                        <span className="block sm:inline ml-7 text-sm">
                          {autoSubmittedReasonText(selectedSubmission.submissionReason, activeViolationLimit)}
                        </span>
                      </div>
                    )}

                    {selectedSubmission.violations && selectedSubmission.violations.length > 0 ? (
                      <div className="bg-gray-50 rounded-lg p-4 border border-gray-200">
                        <p className="text-sm font-medium text-gray-500 mb-3">Violation Timeline</p>
                        <div className="space-y-3 max-h-60 overflow-y-auto pr-2">
                          {selectedSubmission.violations.map((v, i) => (
                            <div key={i} className="flex gap-4 relative">
                              {i !== (selectedSubmission.violations?.length || 0) - 1 && (
                                <div className="absolute left-[11px] top-6 bottom-[-12px] w-[2px] bg-gray-200"></div>
                              )}

                              <div className={`h-6 w-6 rounded-full flex-shrink-0 z-10 flex items-center justify-center ${
                                (v.type || v.violation_type || '').includes('tab') ? 'bg-orange-500' :
                                (v.type || v.violation_type || '').includes('copy') ? 'bg-red-500' :
                                'bg-primary-500'
                              }`}>
                                <ExclamationTriangleIcon className="h-4 w-4 text-white" />
                              </div>

                              <div className="flex-1 pb-4">
                                <div className="flex items-center justify-between">
                                  <p className="text-sm font-bold text-gray-900">{eventLabel(v)}</p>
                                  <span className="text-xs text-gray-500">
                                    {new Date(v.timestamp).toLocaleTimeString()}
                                  </span>
                                </div>
                                <p className="text-xs text-gray-600 mt-1">{detailSummary(v.details)}</p>
                                <p className="text-xs text-gray-500 mt-1">Severity: {v.severity || 'low'} · Detection: {v.detectionMethod || v.detection_method || 'unknown'}</p>
                                {Boolean(v.details) && <details className="mt-1 text-xs text-gray-500"><summary className="cursor-pointer">Technical event data</summary><pre className="mt-1 whitespace-pre-wrap break-words">{rawDetails(v.details)}</pre></details>}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="bg-green-50 text-green-700 p-4 rounded-lg text-sm flex items-center gap-2">
                        <CheckCircleIcon className="h-5 w-5" />
                        No violations detected during this attempt.
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Total Marks & Feedback Corner (No percentage input) */}
              <div className="border-t pt-6">
                <h4 className="font-medium text-gray-900 mb-4">Total Marks &amp; Feedback</h4>
                <div className="space-y-4">
                  <div className="rounded-lg border border-primary-200 bg-primary-50/70 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wide text-primary-700">Calculated Total Marks</p>
                      <p className="text-xs text-gray-600 mt-0.5">
                        Automatically summed from the per-question marks assigned above ({reviewBreakdown.gradedCount} of {reviewBreakdown.totalQuestions} questions graded).
                      </p>
                    </div>
                    <p className="text-2xl font-bold text-primary-800">
                      {reviewBreakdown.awardedTotal} / {reviewBreakdown.totalMaxScore} marks
                    </p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Feedback for Student
                    </label>
                    <textarea
                      value={feedbackInput}
                      onChange={(e) => setFeedbackInput(e.target.value)}
                      rows={3}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                      placeholder="Write feedback for the student..."
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="sticky bottom-0 bg-gray-50 border-t px-6 py-4 flex justify-end gap-3 z-20">
              <button
                onClick={closeModal}
                className="px-4 py-2 text-gray-600 hover:text-gray-800"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveMarks}
                disabled={saving || reviewLoading || !!reviewError || reviewQuestions.length === 0}
                className="px-6 py-2 bg-primary-700 text-white rounded-lg hover:bg-primary-800 disabled:opacity-50 flex items-center gap-2"
              >
                {saving ? (
                  <>
                    <span className="animate-spin h-4 w-4 border-2 border-white border-t-transparent rounded-full"></span>
                    Saving...
                  </>
                ) : (
                  <>
                    <CheckCircleIcon className="h-5 w-5" />
                    Save Marks
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TeacherSubmissions;
