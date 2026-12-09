import { useAnalytics } from '../../hooks/useAnalytics';
import { useLiveRefresh } from '../../hooks/useLiveRefresh';

export default function AnalyticsPage() {
  const { stats, loading, error, fetchDashboardStats } = useAnalytics();
  useLiveRefresh(fetchDashboardStats);
  if (loading) return <p role="status" className="p-6">Loading analytics…</p>;
  if (error) return <div role="alert" className="p-6 text-red-800">
    <p>{error}</p><button className="mt-3 underline focus-visible:ring-2" onClick={() => void fetchDashboardStats()}>Retry</button>
  </div>;
  return <main className="mx-auto max-w-5xl space-y-6 p-6">
    <h1 className="text-2xl font-bold text-gray-900">Your exam analytics</h1>
    <p className="text-gray-700">Marks reflect teacher-graded exams and completed topic practice quizzes. Teacher-assigned exams await manual grading before marks appear.</p>
    <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div className="rounded-lg border bg-white p-6"><dt>Enrolled courses</dt><dd className="text-2xl font-semibold">{stats?.coursesEnrolled ?? '—'}</dd></div>
      <div className="rounded-lg border bg-white p-6"><dt>Submitted exams</dt><dd className="text-2xl font-semibold">{stats?.quizzesCompleted ?? '—'}</dd></div>
      <div className="rounded-lg border bg-white p-6"><dt>Average marks</dt><dd className="text-2xl font-semibold">{stats?.avgMarks != null && stats?.avgMaxMarks != null ? `${stats.avgMarks} / ${stats.avgMaxMarks}` : 'Pending review'}</dd></div>
      <div className="rounded-lg border bg-white p-6"><dt>Total marks earned</dt><dd className="text-2xl font-semibold">{(stats?.reviewedAttempts || 0) > 0 ? `${stats?.totalMarksObtained ?? 0} / ${stats?.totalMarksPossible ?? 0}` : 'Pending review'}</dd></div>
    </dl>
    {!!stats?.pendingReviews && <p role="status" className="rounded bg-amber-50 p-4 text-amber-900">{stats.pendingReviews} submission(s) pending teacher grading.</p>}
  </main>;
}
