import { useCallback, useState } from 'react';
import { useLiveRefresh } from '../../../hooks/useLiveRefresh';
import { StatCard } from '../../../components/shared';
import api from '../../../services/api';
import {
  UserGroupIcon,
  AcademicCapIcon,
  ChartBarIcon,
  ClockIcon,
} from '@heroicons/react/24/outline';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
  LineChart,
  Line,
  Legend,
} from 'recharts';

interface AnalyticsData {
  totalStudents: number;
  totalQuizzes: number;
  totalAttempts: number;
  avgScore: number | null;
  passRate: number | null;
  avgMarks?: number | null;
  avgMaxMarks?: number | null;
  totalMarksObtained?: number;
  totalMarksPossible?: number;
  reviewedAttempts: number;
  pendingReviews: number;
  scoreDistribution: { range: string; count: number; color: string }[];
  weeklyData: { date: string; attempts: number; avgMarks?: number | null; avgMaxMarks?: number | null; avgScore: number | null }[];
  courseParticipation: {
    courseId: string;
    courseName: string;
    enrolledStudents: number;
    attemptedStudents: number;
    participationPercentage: number;
  }[];
}

const TeacherAnalytics = () => {
  const [analytics, setAnalytics] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchAnalytics = useCallback(async () => {
    setError(null);
    try {
      const response = await api.get('/quizzes/teacher/analytics');
      if (!Number.isSafeInteger(response.data.data?.totalStudents) || response.data.data.totalStudents < 0) {
        throw new Error('Teacher analytics response is incomplete. Please retry.');
      }
      setAnalytics(response.data.data);
    } catch (caught: any) {
      setAnalytics(null);
      setError(caught.response?.data?.error?.message || caught.message || 'Could not load teacher analytics.');
    } finally {
      setLoading(false);
    }
  }, []);

  useLiveRefresh(fetchAnalytics);

  if (loading) {
    return (
      <div className="flex justify-center items-center h-64">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-primary-600"></div>
      </div>
    );
  }

  if (error || !analytics) {
    return <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-5 text-red-700">
      <p>{error || 'Teacher analytics are unavailable.'}</p>
      <button type="button" onClick={() => void fetchAnalytics()} className="mt-2 underline">Retry</button>
    </div>;
  }

  const hasData = !!analytics && (
    analytics.totalAttempts > 0 ||
    (analytics.courseParticipation && analytics.courseParticipation.length > 0)
  );
  const hasGradedMarks = analytics.avgMarks != null && analytics.avgMaxMarks != null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <header>
        <h1 className="text-2xl font-bold text-gray-900">Analytics Dashboard</h1>
        <p className="text-sm text-gray-500 mt-1">Track student marks, submissions, and course engagement</p>
        <p className="text-xs text-gray-500 mt-1">Total Students counts each learner once across your assigned courses.</p>
        <p className="text-xs text-gray-500 mt-1">
          Average marks are calculated strictly from manually graded submissions.{' '}
          {analytics.pendingReviews > 0 && `${analytics.pendingReviews} submission(s) await grading.`}
        </p>
      </header>

      {/* Stats Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          icon={<UserGroupIcon className="h-6 w-6" />}
          label="Total Students"
          value={analytics.totalStudents}
          color="blue"
        />
        <StatCard
          icon={<AcademicCapIcon className="h-6 w-6" />}
          label="Exam Submissions"
          value={analytics?.totalAttempts || 0}
          color="green"
        />
        <StatCard
          icon={<ChartBarIcon className="h-6 w-6" />}
          label="Average Marks"
          value={hasGradedMarks ? `${analytics.avgMarks} / ${analytics.avgMaxMarks}` : 'Pending'}
          color="primary"
        />
        <StatCard
          icon={<ClockIcon className="h-6 w-6" />}
          label="Graded Submissions"
          value={`${analytics.reviewedAttempts} / ${analytics.totalAttempts}`}
          color="orange"
        />
      </div>

      {!hasData ? (
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-12 text-center">
          <AcademicCapIcon className="h-16 w-16 mx-auto text-gray-300 mb-4" />
          <h3 className="text-lg font-medium text-gray-900 mb-2">No Exam Data Yet</h3>
          <p className="text-gray-500">
            Create exams and have students submit them to see analytics data here.
          </p>
        </div>
      ) : (
        <>
          {/* Charts Row */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Weekly Marks Trend */}
            <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6">
              <h3 className="text-lg font-semibold text-gray-900 mb-4">Weekly Average Marks</h3>
              <div className="h-72">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={analytics?.weeklyData || []}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                    <XAxis dataKey="date" stroke="#6b7280" fontSize={12} />
                    <YAxis stroke="#6b7280" fontSize={12} />
                    <Tooltip
                      formatter={(value: any, _name: any, payload: any) => {
                        const max = payload?.payload?.avgMaxMarks;
                        return [max ? `${value} / ${max} marks` : `${value} marks`, 'Avg Marks'];
                      }}
                      contentStyle={{
                        backgroundColor: '#fff',
                        border: '1px solid #e5e7eb',
                        borderRadius: '8px',
                      }}
                    />
                    <Line
                      type="monotone"
                      dataKey="avgMarks"
                      stroke="#4ca1af"
                      strokeWidth={2}
                      dot={{ fill: '#4ca1af' }}
                      name="Avg Marks"
                    />
                    <Legend />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            {/* Marks Tier Distribution */}
            <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6">
              <h3 className="text-lg font-semibold text-gray-900 mb-4">Marks Performance Tiers</h3>
              <div className="h-72">
                {(analytics?.scoreDistribution || []).length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={analytics?.scoreDistribution || []}
                      margin={{ top: 10, right: 10, left: 0, bottom: 20 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" vertical={false} />
                      <XAxis
                        dataKey="range"
                        stroke="#6b7280"
                        fontSize={12}
                        tick={{ fill: '#374151' }}
                        label={{ value: 'Performance Tier', position: 'insideBottom', offset: -10, fill: '#6b7280', fontSize: 12 }}
                      />
                      <YAxis
                        stroke="#6b7280"
                        fontSize={12}
                        allowDecimals={false}
                        label={{ value: 'Submissions', angle: -90, position: 'insideLeft', fill: '#6b7280', fontSize: 12 }}
                      />
                      <Tooltip
                        formatter={(value: any) => [`${value} submission${value !== 1 ? 's' : ''}`, 'Count']}
                        contentStyle={{
                          backgroundColor: '#fff',
                          border: '1px solid #e5e7eb',
                          borderRadius: '8px',
                          boxShadow: '0 4px 6px -1px rgba(0,0,0,0.1)',
                        }}
                      />
                      <Bar dataKey="count" name="Submissions" radius={[6, 6, 0, 0]}>
                        {(analytics?.scoreDistribution || []).map((entry, index) => (
                          <Cell key={`cell-${index}`} fill={entry.color || '#4ca1af'} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="flex items-center justify-center h-full text-gray-400">
                    <p>No graded marks data available yet</p>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Quiz Attempts by Week */}
          <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6">
            <h3 className="text-lg font-semibold text-gray-900 mb-4">Weekly Exam Submissions</h3>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={analytics?.weeklyData || []}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis dataKey="date" stroke="#6b7280" fontSize={12} />
                  <YAxis stroke="#6b7280" fontSize={12} allowDecimals={false} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#fff',
                      border: '1px solid #e5e7eb',
                      borderRadius: '8px',
                    }}
                  />
                  <Bar dataKey="attempts" fill="#4ca1af" name="Submissions" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Course Participation (Student counts, no percentages) */}
          <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6">
            <h3 className="text-lg font-semibold text-gray-900 mb-4">Course Participation (Students)</h3>
            <div className="h-80">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={analytics?.courseParticipation || []} layout="vertical" margin={{ left: 20, right: 20 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                  <XAxis type="number" stroke="#6b7280" fontSize={12} allowDecimals={false} />
                  <YAxis type="category" dataKey="courseName" stroke="#6b7280" fontSize={12} width={140} />
                  <Tooltip
                    formatter={(value: any, _name: any, payload: any) => {
                      const course = payload?.payload;
                      return [
                        `${value} / ${course?.enrolledStudents || 0} students submitted`,
                        'Participation',
                      ];
                    }}
                    contentStyle={{
                      backgroundColor: '#fff',
                      border: '1px solid #e5e7eb',
                      borderRadius: '8px',
                    }}
                  />
                  <Bar dataKey="attemptedStudents" name="Participating Students" fill="#4ca1af" radius={[0, 6, 6, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-gradient-to-br from-green-500 to-emerald-600 rounded-xl p-6 text-white">
              <h4 className="text-lg font-semibold mb-2">Average Marks</h4>
              <p className="text-4xl font-bold">
                {hasGradedMarks ? `${analytics.avgMarks} / ${analytics.avgMaxMarks}` : 'Pending'}
              </p>
              <p className="text-green-100 mt-2">
                {hasGradedMarks
                  ? `${analytics.reviewedAttempts} submission${analytics.reviewedAttempts === 1 ? '' : 's'} graded so far.`
                  : 'Grade submissions to see average marks.'}
              </p>
            </div>
            <div className="bg-gradient-to-br from-primary-700 to-primary-700 rounded-xl p-6 text-white">
              <h4 className="text-lg font-semibold mb-2">Total Exams</h4>
              <p className="text-4xl font-bold">{analytics?.totalQuizzes || 0}</p>
              <p className="text-white/90 mt-2">Exams created and available</p>
            </div>
            <div className="bg-gradient-to-br from-orange-500 to-red-500 rounded-xl p-6 text-white">
              <h4 className="text-lg font-semibold mb-2">Pending Grading</h4>
              <p className="text-4xl font-bold">{analytics?.pendingReviews || 0}</p>
              <p className="text-orange-100 mt-2">Submissions waiting for teacher marks</p>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export default TeacherAnalytics;
