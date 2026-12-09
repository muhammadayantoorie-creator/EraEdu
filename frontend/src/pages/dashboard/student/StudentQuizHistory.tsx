import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { DataTable } from '../../../components/shared';
import api from '../../../services/api';
import {
  CheckCircleIcon,
  ClockIcon,
  AcademicCapIcon,
} from '@heroicons/react/24/outline';

interface QuizHistoryItem {
  _id: string;
  quizId: string;
  score: number | null;
  obtainedMarks?: number | null;
  maxScore?: number;
  questionCount?: number;
  totalQuestions: number;
  correctAnswers: number | null;
  timeTaken: number;
  isCompleted: boolean;
  attemptedAt: string;
  quizTitle?: string;
  topicTitle?: string;
  courseTitle?: string;
  teacherMarks?: number | null;
  teacherGrade?: number | null;
  teacherFeedback?: string;
  reviewStatus?: 'pending' | 'reviewed';
  autoSubmitted?: boolean;
  submissionReason?: string | null;
}

const StudentQuizHistory = () => {
  const [attempts, setAttempts] = useState<QuizHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState<'all' | 'graded' | 'pending'>('all');

  useEffect(() => {
    fetchQuizHistory();
  }, []);

  const fetchQuizHistory = async () => {
    setLoading(true);
    setError(false);
    try {
      const response = await api.get('/quizzes/history');
      if (!Array.isArray(response.data?.data)) throw new Error('Invalid exam history response');
      setAttempts(response.data.data);
    } catch {
      setAttempts([]);
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  const obtainedMarksFor = (attempt: QuizHistoryItem): number | null => {
    if (attempt.reviewStatus !== 'reviewed') return null;
    if (typeof attempt.obtainedMarks === 'number' && Number.isFinite(attempt.obtainedMarks)) return attempt.obtainedMarks;
    if (typeof attempt.teacherMarks === 'number' && Number.isFinite(attempt.teacherMarks)) return attempt.teacherMarks;
    if (typeof attempt.correctAnswers === 'number' && Number.isFinite(attempt.correctAnswers)) return attempt.correctAnswers;
    return null;
  };

  const maxMarksFor = (attempt: QuizHistoryItem): number =>
    typeof attempt.maxScore === 'number' && Number.isFinite(attempt.maxScore)
      ? attempt.maxScore
      : Number(attempt.totalQuestions || 0);

  const filteredAttempts = attempts.filter((attempt) => {
    const isGraded = attempt.reviewStatus === 'reviewed' && obtainedMarksFor(attempt) !== null;
    if (filter === 'graded') return isGraded;
    if (filter === 'pending') return !isGraded;
    return true;
  });

  const formatDate = (dateString: string) => {
    return new Date(dateString).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const columns = [
    {
      key: 'quizTitle' as keyof QuizHistoryItem,
      header: 'Exam',
      render: (attempt: QuizHistoryItem) => (
        <div>
          <p className="font-medium text-gray-900">{attempt.quizTitle || 'Untitled Exam'}</p>
          {attempt.topicTitle && <p className="text-sm text-gray-500">{attempt.topicTitle}</p>}
        </div>
      ),
    },
    {
      key: 'courseTitle' as keyof QuizHistoryItem,
      header: 'Course',
      render: (attempt: QuizHistoryItem) => (
        <span className="text-gray-700">{attempt.courseTitle || 'General'}</span>
      ),
    },
    {
      key: 'questionCount' as keyof QuizHistoryItem,
      header: 'Questions',
      render: (attempt: QuizHistoryItem) => {
        const count = attempt.questionCount ?? 0;
        return (
          <span className="text-gray-600">
            {count > 0 ? `${count} ${count === 1 ? 'question' : 'questions'}` : '—'}
          </span>
        );
      },
    },
    {
      key: 'obtainedMarks' as keyof QuizHistoryItem,
      header: 'Marks',
      render: (attempt: QuizHistoryItem) => {
        const obtained = obtainedMarksFor(attempt);
        const max = maxMarksFor(attempt);
        return obtained !== null ? (
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-sm font-semibold bg-green-100 text-green-800">
            {obtained} / {max}
          </span>
        ) : (
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800">
            Pending / {max}
          </span>
        );
      },
    },
    {
      key: 'reviewStatus' as keyof QuizHistoryItem,
      header: 'Status',
      render: (attempt: QuizHistoryItem) => (
        attempt.reviewStatus === 'reviewed' ? (
          <span className="inline-flex items-center gap-1 text-sm font-medium text-green-700">
            <CheckCircleIcon className="h-4 w-4" />
            Graded
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-sm font-medium text-amber-700">
            <ClockIcon className="h-4 w-4" />
            Pending Review
          </span>
        )
      ),
    },
    {
      key: 'attemptedAt' as keyof QuizHistoryItem,
      header: 'Submitted',
      render: (attempt: QuizHistoryItem) => (
        <div className="text-sm">
          <p className="text-gray-900">{formatDate(attempt.attemptedAt)}</p>
          {attempt.autoSubmitted && (
            <p className="text-xs text-amber-700">
              {attempt.submissionReason === 'time_expired' ? 'Auto-submitted (time expired)' : 'Auto-submitted'}
            </p>
          )}
        </div>
      ),
    },
    {
      key: '_id' as keyof QuizHistoryItem,
      header: 'Actions',
      render: (attempt: QuizHistoryItem) => (
        <div className="flex gap-2">
          <Link
            to={`/quiz/teacher-results/${attempt._id}`}
            className="text-primary-700 hover:text-primary-900 text-sm font-medium"
          >
            {attempt.reviewStatus === 'reviewed' ? 'View Marks' : 'View Status'}
          </Link>
        </div>
      ),
    },
  ];

  // Calculate mark-based stats (no percentages)
  const totalAttempts = attempts.length;
  const gradedAttempts = attempts.filter((a) => obtainedMarksFor(a) !== null);
  const pendingAttempts = totalAttempts - gradedAttempts.length;
  const totalObtained = Math.round(gradedAttempts.reduce((sum, a) => sum + (obtainedMarksFor(a) || 0), 0) * 100) / 100;
  const totalPossible = Math.round(gradedAttempts.reduce((sum, a) => sum + maxMarksFor(a), 0) * 100) / 100;

  if (loading) return <div role="status" className="p-8 text-center text-gray-600">Loading exam history...</div>;
  if (error) return (
    <div role="alert" className="mx-auto max-w-xl rounded-xl border border-red-200 bg-red-50 p-6 text-red-900">
      Exam history could not be loaded. Please retry.
      <button type="button" onClick={fetchQuizHistory} className="ml-3 font-semibold underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">Retry</button>
    </div>
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <header>
        <h1 className="text-2xl font-bold text-gray-900">Exam History</h1>
        <p className="text-sm text-gray-500 mt-1">View your submitted exams, total marks, and per-question marks assigned by your teacher.</p>
      </header>

      {/* Stats Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-primary-100 rounded-lg">
              <AcademicCapIcon className="h-6 w-6 text-primary-700" />
            </div>
            <div>
              <p className="text-sm text-gray-500">Total Attempts</p>
              <p className="text-2xl font-bold text-gray-900">{totalAttempts}</p>
            </div>
          </div>
        </div>
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-green-100 rounded-lg">
              <CheckCircleIcon className="h-6 w-6 text-green-600" />
            </div>
            <div>
              <p className="text-sm text-gray-500">Graded Exams</p>
              <p className="text-2xl font-bold text-gray-900">
                {gradedAttempts.length}{' '}
                <span className="text-sm font-normal text-gray-500">
                  ({pendingAttempts} pending)
                </span>
              </p>
            </div>
          </div>
        </div>
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-primary-100 rounded-lg">
              <ClockIcon className="h-6 w-6 text-primary-700" />
            </div>
            <div>
              <p className="text-sm text-gray-500">Total Marks Earned</p>
              <p className="text-2xl font-bold text-gray-900">
                {gradedAttempts.length > 0 ? `${totalObtained} / ${totalPossible}` : 'Pending'}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200">
        <div className="border-b border-gray-200">
          <nav className="flex -mb-px">
            {(['all', 'graded', 'pending'] as const).map((tab) => (
              <button
                key={tab}
                onClick={() => setFilter(tab)}
                className={`px-6 py-3 text-sm font-medium border-b-2 ${
                  filter === tab
                    ? 'border-primary-500 text-primary-700'
                    : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                }`}
              >
                {tab.charAt(0).toUpperCase() + tab.slice(1)}
                <span className="ml-2 text-xs bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">
                  {tab === 'all'
                    ? totalAttempts
                    : tab === 'graded'
                    ? gradedAttempts.length
                    : pendingAttempts}
                </span>
              </button>
            ))}
          </nav>
        </div>

        {/* Quiz Table */}
        <div className="p-4">
          <DataTable
            columns={columns}
            data={filteredAttempts}
            isLoading={loading}
            emptyMessage="No exam attempts found"
          />
        </div>
      </div>
    </div>
  );
};

export default StudentQuizHistory;
