import { useEffect, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import api from '../../services/api';
import { CheckCircleIcon, TrophyIcon, ArrowLeftIcon } from '@heroicons/react/24/solid';
import { ClockIcon, ExclamationTriangleIcon, PencilSquareIcon } from '@heroicons/react/24/outline';
import { PostQuizFeedbackModal } from '../../components/shared';
import { useAuthStore } from '../../store/authStore';
import { getErrorMessage } from '../../utils/errorMessage';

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
  return ({ tab_change: 'Tab change', tab_switch: 'Tab change', no_face: 'No face detected', face_away: 'Face away', focus_loss: 'Focus lost', fullscreen_exit: 'Fullscreen exited' } as Record<string, string>)[type]
    || type.replace(/[_-]+/g, ' ').replace(/\b\w/g, char => char.toUpperCase()) || 'Unrecognized monitoring event';
};
const detailsText = (details: unknown) => {
  if (details == null || details === '') return 'No additional details recorded.';
  if (typeof details === 'string') { try { return detailsText(JSON.parse(details)); } catch { return details; } }
  if (typeof details === 'object' && !Array.isArray(details)) {
    const value = details as Record<string, unknown>;
    for (const key of ['alertMessage', 'focus_state', 'key_name']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key];
    }
  }
  return 'Additional event context recorded.';
};

interface AttemptResult {
  id: string;
  score?: number;
  obtainedMarks?: number | null;
  teacherMarks?: number | null;
  maxScore?: number;
  totalQuestions?: number;
  status: string;
  startedAt: string;
  completedAt: string;
  answers: {
    questionId: string;
    selectedAnswer: number | string | null;
    isCorrect: boolean | null;
    questionType?: 'multipleChoice' | 'shortAnswer';
    awardedPoints?: number | null;
    manuallyGraded?: boolean;
  }[];
  violations?: Violation[];
  reviewPending?: boolean;
  reviewStatus?: 'pending' | 'reviewed';
  autoSubmitted?: boolean;
  submissionReason?: string | null;
  quiz: {
    title: string;
    description: string;
    questions: {
      text: string;
      options: string[];
      correctAnswer?: number;
      explanation?: string;
      questionType?: 'multipleChoice' | 'shortAnswer';
      points?: number;
    }[];
  };
  teacherFeedback?: string;
  teacherGrade?: number;
  studentName?: string;
  studentEmail?: string;
}

const TeacherQuizResultsPage = () => {
  const { attemptId } = useParams<{ attemptId: string }>();
  const navigate = useNavigate();
  const role = useAuthStore(state => state.user?.role);
  const isStudent = role === 'student';
  const dashboardPath = `/dashboard/${role || 'student'}`;
  const historyPath = isStudent ? '/dashboard/student/quiz-history' : `${dashboardPath}/submissions`;
  const [result, setResult] = useState<AttemptResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!attemptId) {
      setError('The exam attempt is missing from this URL.');
      setLoading(false);
      return;
    }

    let active = true;
    const fetchResults = async () => {
      setLoading(true);
      setError(null);
      try {
        const response = await api.get(`/quizzes/attempt/${attemptId}/results`);
        if (!response.data?.data) throw new Error('Invalid exam result response');
        if (active) setResult(response.data.data);
      } catch (err: unknown) {
        if (active) setError(getErrorMessage(err, 'Failed to load results.'));
      } finally {
        if (active) setLoading(false);
      }
    };

    void fetchResults();
    return () => { active = false; };
  }, [attemptId]);

  if (loading) {
    return (
      <div className="app-workspace era-assessment min-h-screen flex items-center justify-center bg-gray-50">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-primary-600"></div>
      </div>
    );
  }

  if (error || !result) {
    return (
      <div className="app-workspace era-assessment min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <p className="text-red-500 mb-4">{error || 'Results not found'}</p>
          <Link to={dashboardPath} className="text-primary-600 hover:text-primary-500">
            Return to Dashboard
          </Link>
        </div>
      </div>
    );
  }

  const isPendingReview = result.reviewStatus === 'pending' || !!result.reviewPending;
  const maxScore = result.maxScore ?? 0;
  const obtainedMarks = typeof result.obtainedMarks === 'number' && Number.isFinite(result.obtainedMarks)
    ? result.obtainedMarks
    : typeof result.teacherMarks === 'number' && Number.isFinite(result.teacherMarks)
      ? result.teacherMarks
      : (result.score ?? 0);
  const totalQuestions = result.totalQuestions ?? result.quiz?.questions?.length ?? 0;
  const showViolations = Array.isArray(result.violations);

  if (isPendingReview) {
    return (
      <div className="app-workspace era-assessment min-h-screen bg-gradient-to-br from-primary-50 to-primary-50 py-8 px-4">
        {isStudent && <PostQuizFeedbackModal attemptId={attemptId} />}
        <div className="max-w-3xl mx-auto">
          <div className="bg-white rounded-xl shadow-sm border p-8 text-center">
            <div className="inline-flex items-center justify-center h-16 w-16 rounded-full bg-amber-100 mb-4">
              <ClockIcon className="h-8 w-8 text-amber-600" />
            </div>
            <h1 className="text-2xl font-bold text-gray-900 mb-2">{isStudent ? 'Submission Received' : 'Awaiting teacher grading'}</h1>
            <p className="text-gray-600 mb-6">
              {isStudent ? (
                <>
                  Your exam has been submitted and sent to your teacher for manual grading.
                  No questions are auto-graded — your total marks and question-by-question marks will appear here once your teacher finishes grading.
                </>
              ) : (
                <>
                  Student: {result.studentName || 'Unknown student'}{result.studentEmail ? ` (${result.studentEmail})` : ''}. This submission is awaiting manual teacher grading.
                </>
              )}
            </p>
            <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 text-left mb-6">
              <p className="text-sm text-amber-800">
                <span className="font-medium">Exam:</span> {result.quiz?.title || 'Exam'}
              </p>
              <p className="text-sm text-amber-800 mt-1">
                <span className="font-medium">Submitted at:</span>{' '}
                {result.completedAt ? new Date(result.completedAt).toLocaleString() : 'N/A'}
              </p>
              {result.autoSubmitted && (
                <p className="text-sm text-amber-800 mt-1">
                  <span className="font-medium">Submission note:</span> Automatically submitted when the exam timer ended; saved answers were preserved for manual teacher grading.
                </p>
              )}
            </div>
            <div className="flex justify-center gap-4">
              <button
                onClick={() => navigate(dashboardPath)}
                className="inline-flex items-center gap-2 px-6 py-3 border border-gray-300 rounded-lg text-gray-700 bg-white hover:bg-gray-50"
              >
                <ArrowLeftIcon className="h-5 w-5" />
                Back to Dashboard
              </button>
              <Link
                to={historyPath}
                className="inline-flex items-center gap-2 px-6 py-3 bg-primary-700 text-white rounded-lg hover:bg-primary-800"
              >
                {isStudent ? 'View Exam History' : 'View Submissions'}
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-workspace era-assessment min-h-screen bg-gradient-to-br from-primary-50 to-primary-50 py-8 px-4">
      {isStudent && <PostQuizFeedbackModal attemptId={attemptId} />}
      <div className="max-w-3xl mx-auto">
        {/* Graded Banner (No percentages) */}
        <div className="rounded-2xl p-8 text-center mb-6 bg-primary-700 text-white">
          <div className="inline-flex items-center justify-center h-20 w-20 rounded-full bg-white/20 mb-4">
            <TrophyIcon className="h-10 w-10" />
          </div>
          <h1 className="text-3xl font-bold mb-2">
            {isStudent ? 'Exam Graded' : 'Student Exam Result'}
          </h1>
          <p className="text-white/90 text-lg font-medium">
            Total Marks: {obtainedMarks} / {maxScore}
          </p>
        </div>

        {/* Marks Card */}
        <div className="bg-white rounded-xl shadow-sm border p-6 mb-6">
          <h2 className="text-xl font-semibold text-gray-900 mb-2">{result.quiz.title}</h2>
          {result.studentName && (
            <p className="mb-4 text-sm text-gray-600">
              Student: {result.studentName}{result.studentEmail ? ` (${result.studentEmail})` : ''} · Assessment: {result.quiz.title}
            </p>
          )}

          <div className={`grid gap-4 mb-6 ${showViolations ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-1 sm:grid-cols-3'}`}>
            <div className="text-center p-4 bg-green-50 rounded-lg">
              <p className="text-3xl font-bold text-green-700">{obtainedMarks} / {maxScore}</p>
              <p className="text-sm text-gray-600">Total Marks</p>
            </div>
            <div className="text-center p-4 bg-primary-50 rounded-lg">
              <p className="text-3xl font-bold text-primary-700">{totalQuestions}</p>
              <p className="text-sm text-gray-600">Questions</p>
            </div>
            {showViolations && (
              <div className={`text-center p-4 rounded-lg ${
                (result.violations?.length || 0) > 0 ? 'bg-red-50' : 'bg-gray-50'
              }`}>
                <p className={`text-3xl font-bold ${
                  (result.violations?.length || 0) > 0 ? 'text-red-600' : 'text-gray-400'
                }`}>{result.violations?.length || 0}</p>
                <p className="text-sm text-gray-500">Violations</p>
              </div>
            )}
            <div className="text-center p-4 bg-gray-50 rounded-lg">
              <div className="flex items-center justify-center gap-1">
                <ClockIcon className="h-6 w-6 text-primary-600" />
              </div>
              <p className="text-sm font-medium text-gray-700 mt-1">
                {result.completedAt ? new Date(result.completedAt).toLocaleString() : 'N/A'}
              </p>
              <p className="text-xs text-gray-500">Submitted</p>
            </div>
          </div>

          {/* Violations Section (Teachers/Admins only) */}
          {showViolations && (
            result.violations && result.violations.length > 0 ? (
              <div className="bg-red-50 border border-red-200 rounded-lg p-4 mb-6">
                <h3 className="font-medium text-red-800 mb-3 flex items-center gap-2">
                  <ExclamationTriangleIcon className="h-5 w-5" />
                  Rule Violations ({result.violations.length})
                </h3>
                <div className="space-y-2 max-h-40 overflow-y-auto">
                  {result.violations.map((v, i) => (
                    <div key={i} className="bg-white p-3 rounded text-sm">
                      <span className={`px-2 py-1 text-xs font-medium rounded ${
                        v.type === 'tab_switch' ? 'bg-orange-100 text-orange-700' :
                        v.type === 'copy_attempt' ? 'bg-red-100 text-red-700' :
                        v.type === 'paste_attempt' ? 'bg-amber-100 text-amber-800' :
                        'bg-gray-100 text-gray-700'
                      }`}>
                        {eventLabel(v)}
                      </span>
                      <span className="text-xs text-gray-500 ml-2">{new Date(v.timestamp).toLocaleString()} · {v.severity || 'low'} · {v.detectionMethod || v.detection_method || 'unknown'}</span>
                      <p className="mt-1 text-xs text-gray-600">{detailsText(v.details)}</p>
                      {Boolean(v.details) && <details className="mt-1 text-xs text-gray-500"><summary className="cursor-pointer">Technical event data</summary><pre className="mt-1 whitespace-pre-wrap break-words">{typeof v.details === 'string' ? v.details : JSON.stringify(v.details, null, 2)}</pre></details>}
                    </div>
                  ))}
                </div>
              </div>
            ) : <div className="mb-6 rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-800">No monitoring events were recorded for this attempt.</div>
          )}

          {/* Teacher Feedback */}
          {result.teacherFeedback && (
            <div className="bg-primary-50 border border-primary-200 rounded-lg p-4 mb-6">
              <h3 className="font-medium text-primary-900 mb-2">Teacher Feedback</h3>
              <p className="text-primary-800 whitespace-pre-wrap">{result.teacherFeedback}</p>
              <p className="mt-2 text-sm text-primary-700">
                Total Marks Assigned: <span className="font-bold">{obtainedMarks} / {maxScore}</span>
              </p>
            </div>
          )}

          {/* Question-by-Question Marks Breakdown */}
          <h3 className="text-lg font-semibold text-gray-900 mb-4">Question-by-Question Marks</h3>
          <div className="space-y-4">
            {result.quiz.questions.map((question, qIndex) => {
              const userAnswer = result.answers.find(
                a => a.questionId === `${result.id.split('-')[0]}-q${qIndex}` ||
                     a.questionId.endsWith(`-q${qIndex}`)
              );
              const selectedIndex = typeof userAnswer?.selectedAnswer === 'number' ? userAnswer.selectedAnswer : -1;
              const isShortAnswer = question.questionType === 'shortAnswer' || !question.options?.length;
              const pts = typeof question.points === 'number' && question.points > 0 ? question.points : 1;
              const hasAwardedPoints = typeof userAnswer?.awardedPoints === 'number' && Number.isFinite(userAnswer.awardedPoints);

              return (
                <div key={qIndex} className="border border-gray-200 rounded-lg p-4">
                  <div className="flex items-start gap-3 mb-3">
                    {hasAwardedPoints ? (
                      <CheckCircleIcon className="h-6 w-6 text-green-600 flex-shrink-0" />
                    ) : (
                      <span className="h-6 w-6 rounded-full bg-primary-100 text-primary-700 flex items-center justify-center flex-shrink-0">
                        <PencilSquareIcon className="h-4 w-4" />
                      </span>
                    )}
                    <div className="flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-medium text-gray-900">Question {qIndex + 1}</p>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
                            {isShortAnswer ? 'Short Question' : 'MCQ'}
                          </span>
                          <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                            hasAwardedPoints
                              ? 'bg-green-100 text-green-800'
                              : 'bg-primary-50 text-primary-700'
                          }`}>
                            {hasAwardedPoints
                              ? `Marks: ${userAnswer!.awardedPoints} / ${pts}`
                              : `Max: ${pts} ${pts === 1 ? 'mark' : 'marks'}`}
                          </span>
                        </div>
                      </div>
                      <p className="text-gray-700 mt-1">{question.text}</p>
                    </div>
                  </div>

                  {isShortAnswer ? (
                    <div className="ml-9 rounded-lg bg-gray-50 p-3 text-sm text-gray-700 whitespace-pre-wrap">
                      <span className="font-medium text-gray-900">{isStudent ? 'Your answer' : 'Student response'}:</span>{' '}
                      {typeof userAnswer?.selectedAnswer === 'string' && userAnswer.selectedAnswer.trim()
                        ? userAnswer.selectedAnswer
                        : 'No response submitted'}
                    </div>
                  ) : (
                    <div className="ml-9 space-y-2">
                      {selectedIndex === -1 && (
                        <p className="text-xs italic text-gray-500">No option selected</p>
                      )}
                      {question.options.map((option, oIndex) => {
                        const isSelected = oIndex === selectedIndex;
                        return (
                          <div
                            key={oIndex}
                            className={`p-2.5 rounded-lg text-sm flex items-center justify-between gap-2 border ${
                              isSelected
                                ? 'bg-primary-50 text-gray-900 border-primary-300 font-medium'
                                : 'bg-gray-50 text-gray-600 border-transparent'
                            }`}
                          >
                            <span>
                              <span className="font-medium mr-2">{String.fromCharCode(65 + oIndex)}.</span>
                              {option}
                            </span>
                            {isSelected && (
                              <span className="rounded-full bg-primary-700 px-2 py-0.5 text-xs font-semibold text-white">
                                {isStudent ? 'Your Answer' : "Student's Answer"}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {question.explanation && (
                    <div className="ml-9 mt-3 p-3 bg-blue-50 rounded-lg">
                      <p className="text-sm text-blue-800">
                        <span className="font-medium">Explanation:</span> {question.explanation}
                      </p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Actions */}
        <div className="flex justify-center gap-4">
          <button
            onClick={() => navigate(dashboardPath)}
            className="inline-flex items-center gap-2 px-6 py-3 border border-gray-300 rounded-lg text-gray-700 bg-white hover:bg-gray-50"
          >
            <ArrowLeftIcon className="h-5 w-5" />
            Back to Dashboard
          </button>
          <Link
            to={isStudent ? '/dashboard/student/join-quiz' : historyPath}
            className="inline-flex items-center gap-2 px-6 py-3 bg-primary-700 text-white rounded-lg hover:bg-primary-800"
          >
            {isStudent ? 'Take Another Exam' : 'View Submissions'}
          </Link>
        </div>
      </div>
    </div>
  );
};

export default TeacherQuizResultsPage;
