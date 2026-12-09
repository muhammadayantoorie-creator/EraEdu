import WorkspaceHero from "../../../components/shared/WorkspaceHero";
import { useState, useCallback } from 'react';
import { useLiveRefresh } from '../../../hooks/useLiveRefresh';
import { Link } from 'react-router-dom';
import { useAuthStore } from '../../../store/authStore';
import { StatCard } from '../../../components/shared';
import api from '../../../services/api';
import {
  downloadCourseMarks,
  downloadQuizMarks,
  type MarksExportFormat,
} from '../../../services/marksExport';
import toast from 'react-hot-toast';
import { getErrorMessage } from '../../../utils/errorMessage';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Legend,
} from 'recharts';

interface TeacherStats {
  totalCourses: number;
  totalStudents: number;
  totalQuestions: number;
  totalTopics: number;
  avgStudentScore: number | null;
  passRate: number | null;
  avgMarks?: number | null;
  avgMaxMarks?: number | null;
  reviewedAttempts?: number;
  pendingReviews: number;
  activeEnrollments: number;
}

interface CoursePerformance {
  courseName: string;
  avgScore: number | null;
  avgMarks?: number | null;
  avgMaxMarks?: number | null;
  completedAttempts?: number;
  completionRate: number;
  enrollments: number;
}

interface TeacherActivity {
  id: string;
  type: 'enrollment' | 'submission' | 'topic';
  text: string;
  occurredAt: string;
  href: string;
}

interface ExportCourseOption {
  _id: string;
  title: string;
}

interface ExportQuizOption {
  _id: string;
  title: string;
  courseTitle?: string;
  accessCode?: string;
}

const Stroke = ({ d, size = 18 }: { d: string; size?: number }) => (
  <svg
    viewBox="0 0 24 24"
    width={size}
    height={size}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <path d={d} />
  </svg>
);

const TeacherOverview = () => {
  const { user } = useAuthStore();
  const [stats, setStats] = useState<TeacherStats | null>(null);
  const [coursePerformance, setCoursePerformance] = useState<CoursePerformance[]>([]);
  const [loading, setLoading] = useState(true);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [activity, setActivity] = useState<TeacherActivity[]>([]);
  const [activityLoading, setActivityLoading] = useState(true);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportScope, setExportScope] = useState<'quiz' | 'course'>('quiz');
  const [exportFormat, setExportFormat] = useState<MarksExportFormat>('xlsx');
  const [exportOptionsLoading, setExportOptionsLoading] = useState(false);
  const [exportQuizzes, setExportQuizzes] = useState<ExportQuizOption[]>([]);
  const [exportCourses, setExportCourses] = useState<ExportCourseOption[]>([]);
  const [selectedExportQuizId, setSelectedExportQuizId] = useState('');
  const [selectedExportCourseId, setSelectedExportCourseId] = useState('');

  const openExportModal = useCallback(async () => {
    setExportModalOpen(true);
    setExportOptionsLoading(true);
    try {
      const [quizzesRes, coursesRes] = await Promise.all([
        api.get('/quizzes/teacher/my-quizzes'),
        api.get('/courses/teacher/my-courses'),
      ]);
      const quizzes: ExportQuizOption[] = Array.isArray(quizzesRes.data?.data) ? quizzesRes.data.data : [];
      const courses: ExportCourseOption[] = Array.isArray(coursesRes.data?.data) ? coursesRes.data.data : [];
      setExportQuizzes(quizzes);
      setExportCourses(courses);
      setSelectedExportQuizId((prev) => (prev && quizzes.some((q) => q._id === prev) ? prev : (quizzes[0]?._id || '')));
      setSelectedExportCourseId((prev) => (prev && courses.some((c) => c._id === prev) ? prev : (courses[0]?._id || '')));
    } catch (error) {
      toast.error(getErrorMessage(error, 'Could not load your quizzes and courses for export. Please retry.'));
    } finally {
      setExportOptionsLoading(false);
    }
  }, []);

  const handleExportMarks = useCallback(async () => {
    setExporting(true);
    try {
      if (exportScope === 'quiz') {
        const selectedQuiz = exportQuizzes.find((q) => q._id === selectedExportQuizId);
        if (!selectedQuiz) {
          toast.error('Please select a quiz to export.');
          return;
        }
        const result = await downloadQuizMarks(selectedQuiz._id, selectedQuiz.title, exportFormat);
        if (result.rowCount === 0) {
          toast(`No completed student submissions found for "${selectedQuiz.title}" yet.`);
          return;
        }
        toast.success(`Downloaded "${selectedQuiz.title}" marks (${exportFormat.toUpperCase()})!`);
        setExportModalOpen(false);
        return;
      }

      const selectedCourse = exportCourses.find((c) => c._id === selectedExportCourseId);
      if (!selectedCourse) {
        toast.error('Please select a course to export.');
        return;
      }
      const result = await downloadCourseMarks(selectedCourse._id, selectedCourse.title, exportFormat);
      if (result.rowCount === 0) {
        toast(`No completed student submissions found for "${selectedCourse.title}" yet.`);
        return;
      }
      toast.success(`Downloaded "${selectedCourse.title}" marks (${exportFormat.toUpperCase()})!`);
      setExportModalOpen(false);
    } catch (error: any) {
      toast.error(getErrorMessage(error, 'Failed to export marks. Please try again.'));
    } finally {
      setExporting(false);
    }
  }, [exportScope, exportFormat, exportQuizzes, exportCourses, selectedExportQuizId, selectedExportCourseId]);

  const difficultyDistribution = [
    { name: 'Beginner', value: 35, color: '#10B981' },
    { name: 'Intermediate', value: 45, color: '#06B6D4' },
    { name: 'Advanced', value: 20, color: '#047857' },
  ];

  const fetchActivity = useCallback(async () => {
    setActivityError(null);
    try {
      const { data } = await api.get('/analytics/teacher/recent-activity');
      if (!Array.isArray(data.data)) throw new Error('Recent activity response is incomplete. Please retry.');
      setActivity(data.data);
    } catch (error: any) {
      setActivity([]);
      setActivityError(getErrorMessage(error, 'Could not load recent activity.'));
    } finally {
      setActivityLoading(false);
    }
  }, []);

  const fetchTeacherStats = useCallback(async () => {
    setStatsError(null);
    try {
      const [statsRes, performanceRes] = await Promise.all([
        api.get('/analytics/teacher/stats'),
        api.get('/analytics/teacher/course-performance'),
      ]);
      if (!Number.isSafeInteger(statsRes.data.data?.totalStudents) || statsRes.data.data.totalStudents < 0 || !Array.isArray(performanceRes.data.data)) {
        throw new Error('Teacher analytics response is incomplete. Please retry.');
      }
      setStats(statsRes.data.data);
      setCoursePerformance(performanceRes.data.data);
    } catch (error: any) {
      setStats(null);
      setCoursePerformance([]);
      setStatsError(getErrorMessage(error, 'Could not load teacher analytics.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useLiveRefresh(fetchTeacherStats);
  useLiveRefresh(fetchActivity, { intervalMs: 30000 });

  if (loading) {
    return (
      <div className="flex justify-center items-center h-[60vh]">
        <div className="relative h-12 w-12">
          <span className="absolute inset-0 animate-spin rounded-full border-2 border-primary-200 border-t-primary-600" />
        </div>
      </div>
    );
  }

  if (statsError || !stats) {
    return <div role="alert" className="mx-auto max-w-7xl rounded-2xl border border-red-200 bg-red-50 p-6 text-red-800">
      <p>{statsError || 'Teacher analytics are unavailable.'}</p>
      <button type="button" onClick={() => void fetchTeacherStats()} className="mt-3 rounded-lg bg-primary-700 px-4 py-2 text-sm font-semibold text-white">Retry</button>
    </div>;
  }

  return (
    <div className="mx-auto max-w-7xl space-y-8">
      {/* HERO — Shared illustrated workspace */}
<WorkspaceHero role="teacher" greeting="Welcome," name={user?.name} description="Create assessments, manage your courses, and give students useful feedback." >
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                onClick={() => void openExportModal()}
                disabled={exporting}
                className="
                  group inline-flex items-center gap-2 rounded-full
                  bg-ink-50 ring-1 ring-ink-900/10 pl-5 pr-1.5 py-1.5
                  text-[13px] font-medium text-ink-700
                  transition-all duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]
                  hover:bg-ink-100 active:scale-[0.98] disabled:opacity-50
                "
              >
                {exporting ? 'Exporting…' : 'Export Marks'}
                <span
                  className="
                    flex h-8 w-8 items-center justify-center rounded-full
                    bg-ink-900/5 ring-1 ring-ink-900/5
                    transition-all duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]
                    group-hover:translate-x-0.5 group-hover:-translate-y-[1px] group-hover:bg-ink-100
                  "
                >
                  {exporting ? (
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border border-ink-900/40 border-t-ink-900" />
                  ) : (
                    <Stroke d="M12 4v12 M6 12l6 6 6-6 M5 21h14" size={13} />
                  )}
                </span>
              </button>

              <Link
                to="/dashboard/teacher/quizzes"
                className="
                  group inline-flex items-center gap-2 rounded-full
                  bg-white pl-5 pr-1.5 py-1.5
                  text-[13px] font-semibold text-ink-900
                  transition-all duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]
                  hover:bg-primary-50 active:scale-[0.98]
                  shadow-[0_8px_30px_-10px_rgba(16,185,129,0.6)]
                "
              >
                New Exam
                <span
                  className="
                    flex h-8 w-8 items-center justify-center rounded-full
                    bg-ink-900/5 ring-1 ring-ink-900/5
                    transition-all duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]
                    group-hover:translate-x-0.5 group-hover:-translate-y-[1px] group-hover:bg-primary-100
                  "
                >
                  <Stroke d="M12 5v14 M5 12h14" size={13} />
                </span>
              </Link>

              <Link
                to="/dashboard/teacher/questions"
                className="
                  group inline-flex items-center gap-2 rounded-full
                  bg-ink-50 ring-1 ring-ink-900/10 pl-5 pr-1.5 py-1.5
                  text-[13px] font-medium text-ink-700
                  transition-all duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]
                  hover:bg-ink-100 active:scale-[0.98]
                "
              >
                Add Question
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-ink-900/5 ring-1 ring-ink-900/5 transition-all duration-500 group-hover:translate-x-0.5 group-hover:-translate-y-[1px]">
                  <Stroke d="M5 12h14 M12 5l7 7-7 7" size={12} />
                </span>
              </Link>
            </div>

      </WorkspaceHero>

      {/* Stats — Bento */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <StatCard
          icon={<Stroke d="M4 5a2 2 0 0 1 2-2h11v17H6a2 2 0 0 1-2-2V5z M9 3v17 M17 7H9 M17 11H9" />}
          label="Total Courses"
          value={stats?.totalCourses || 0}
          color="primary"
        />
        <StatCard
          icon={<Stroke d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M22 21v-2a4 4 0 0 0-3-3.9 M16 3.1a4 4 0 0 1 0 7.8" />}
          label="Total Students"
          value={stats.totalStudents}
          color="blue"
        />
        <StatCard
          icon={<Stroke d="M9 9a3 3 0 1 1 4.3 2.7c-.8.4-1.3 1-1.3 2V14 M12 18h.01 M3 12a9 9 0 1 1 18 0 9 9 0 0 1-18 0z" />}
          label="Questions Created"
          value={stats?.totalQuestions || 0}
          color="purple"
        />
        <StatCard
          icon={<Stroke d="M3 21h18 M6 17V9 M11 17V5 M16 17v-7 M21 17v-3" />}
          label="Avg. Student Marks"
          value={stats.avgMarks != null && stats.avgMaxMarks != null ? `${stats.avgMarks} / ${stats.avgMaxMarks}` : 'Pending'}
          color="orange"
        />
        <StatCard
          icon={<Stroke d="m9 12 2 2 4-4 M3 12a9 9 0 1 1 18 0 9 9 0 0 1-18 0z" />}
          label="Pending Grading"
          value={stats.pendingReviews || 0}
          color="green"
        />
      </section>
      <p className="text-xs text-ink-500">Total Students counts each learner once across your assigned courses. Marks reflect manually graded teacher exams only. {stats.pendingReviews > 0 && `${stats.pendingReviews} submission(s) await grading.`}</p>

      {/* Charts — Asymmetrical */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Course performance */}
        <div className="lg:col-span-2 rounded-[1.5rem] p-1.5 bg-ink-900/[0.03] ring-1 ring-ink-900/5">
          <div className="rounded-[calc(1.5rem-0.375rem)] bg-white p-6 sm:p-7 shadow-[inset_0_1px_0_rgba(255,255,255,0.6)]">
            <div className="mb-5 flex items-center justify-between">
              <div>
                <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-ink-400">
                  Cohort Pulse
                </span>
                <h3 className="mt-1 font-display text-[20px] tracking-tightest text-ink-900">
                  Course Performance
                </h3>
              </div>
              <span className="hidden sm:inline-flex items-center gap-3 text-[11px] text-ink-500">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-primary-500" /> Avg Marks
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-accent-500" /> Submissions
                </span>
              </span>
            </div>
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={coursePerformance} layout="vertical">
                  <CartesianGrid strokeDasharray="3 3" stroke="#EFF1F3" />
                  <XAxis type="number" stroke="#7E8896" fontSize={11} />
                  <YAxis
                    type="category"
                    dataKey="courseName"
                    stroke="#7E8896"
                    fontSize={11}
                    width={130}
                    tick={{ fill: '#3A434F' }}
                  />
                  <Tooltip
                    formatter={(value: any, name: any, payload: any) => {
                      if (name === 'Avg Marks') {
                        const max = payload?.payload?.avgMaxMarks;
                        return [max ? `${value} / ${max} marks` : `${value} marks`, 'Avg Marks'];
                      }
                      return [`${value} submissions`, 'Submissions'];
                    }}
                    contentStyle={{
                      backgroundColor: '#fff',
                      border: '1px solid rgba(15,23,42,0.06)',
                      borderRadius: '14px',
                      boxShadow: '0 24px 60px -20px rgba(15,23,42,0.18)',
                      fontSize: 12,
                    }}
                  />
                  <Bar dataKey="avgMarks" fill="#10B981" name="Avg Marks" radius={[0, 8, 8, 0]} />
                  <Bar dataKey="completedAttempts" fill="#06B6D4" name="Submissions" radius={[0, 8, 8, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        {/* Difficulty */}
        <div className="rounded-[1.5rem] p-1.5 bg-ink-900/[0.03] ring-1 ring-ink-900/5">
          <div className="rounded-[calc(1.5rem-0.375rem)] bg-white p-6 sm:p-7 shadow-[inset_0_1px_0_rgba(255,255,255,0.6)]">
            <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-ink-400">
              Distribution
            </span>
            <h3 className="mt-1 font-display text-[20px] tracking-tightest text-ink-900">
              Question Difficulty
            </h3>
            <div className="h-64 mt-2">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={difficultyDistribution}
                    cx="50%"
                    cy="50%"
                    innerRadius={52}
                    outerRadius={84}
                    paddingAngle={3}
                    dataKey="value"
                    stroke="#fff"
                    strokeWidth={3}
                  >
                    {difficultyDistribution.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#fff',
                      border: '1px solid rgba(15,23,42,0.06)',
                      borderRadius: '14px',
                      fontSize: 12,
                    }}
                  />
                  <Legend iconType="circle" wrapperStyle={{ fontSize: 11 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </section>

      {/* Activity + Quick actions */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Activity */}
        <div className="rounded-[1.5rem] p-1.5 bg-ink-900/[0.03] ring-1 ring-ink-900/5">
          <div className="rounded-[calc(1.5rem-0.375rem)] bg-white p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.6)]">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-ink-400">
                  Recently recorded
                </span>
                <h3 className="mt-1 font-display text-[20px] tracking-tightest text-ink-900">
                  Recent Activity
                </h3>
              </div>
              <button type="button" onClick={() => void fetchActivity()} disabled={activityLoading}
                className="text-[12px] font-medium text-primary-700 hover:text-primary-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-700 disabled:opacity-50">
                Refresh
              </button>
            </div>
            {activityLoading ? <p className="text-sm text-ink-500">Loading recent activity…</p>
              : activityError ? <div role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700">{activityError} <button type="button" onClick={() => void fetchActivity()} className="font-semibold underline">Retry</button></div>
                : activity.length === 0 ? <p className="rounded-xl bg-ink-50/60 p-4 text-sm text-ink-500">No recent activity has been recorded for your courses or exams.</p>
                  : <ul className="space-y-2">{activity.map((event) => (
                <li key={event.id}>
                  <Link to={event.href} className="flex items-start gap-3 rounded-2xl bg-ink-50/60 ring-1 ring-ink-900/[0.04] px-4 py-3 transition-colors duration-500 hover:bg-ink-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-700">
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary-50 text-primary-700 ring-1 ring-primary-100">
                    <Stroke d="M3 17l6-6 4 4 8-8 M14 7h7v7" size={14} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13.5px] text-ink-800">{event.text}</p>
                    <p className="mt-0.5 text-[10px] text-ink-400">{new Date(event.occurredAt).toLocaleString()}</p>
                  </div>
                  </Link>
                </li>
              ))}</ul>}
          </div>
        </div>

        {/* Quick actions */}
        <div className="rounded-[1.5rem] p-1.5 bg-ink-900/[0.03] ring-1 ring-ink-900/5">
          <div className="rounded-[calc(1.5rem-0.375rem)] bg-white p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.6)]">
            <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-ink-400">
              Shortcuts
            </span>
            <h3 className="mt-1 font-display text-[20px] tracking-tightest text-ink-900">Quick Actions</h3>

            <div className="mt-5 grid grid-cols-1 gap-3">
              {[
                {
                  to: '/dashboard/teacher/quizzes',
                  title: 'Create a Exam',
                  desc: 'Build assessments with timing & proctoring',
                  d: 'M9 11l3 3 7-7 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h10',
                },
                {
                  to: '/dashboard/teacher/questions',
                  title: 'Manage Questions',
                  desc: 'Author MCQs, tag topics, set difficulty',
                  d: 'M9 9a3 3 0 1 1 4.3 2.7c-.8.4-1.3 1-1.3 2V14 M12 18h.01 M3 12a9 9 0 1 1 18 0 9 9 0 0 1-18 0z',
                },
                {
                  to: '/dashboard/teacher/analytics',
                  title: 'View Analytics',
                  desc: 'Cohort trends, completion rates, hotspots',
                  d: 'M3 21h18 M6 17V9 M11 17V5 M16 17v-7 M21 17v-3',
                },
              ].map((a) => (
                <Link
                  key={a.to}
                  to={a.to}
                  className="
                    group flex items-center gap-4 rounded-2xl
                    bg-ink-50/60 ring-1 ring-ink-900/[0.04] px-4 py-3.5
                    transition-all duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]
                    hover:bg-white hover:ring-primary-200 hover:shadow-[0_24px_60px_-30px_rgba(16,185,129,0.4)]
                    active:scale-[0.99]
                  "
                >
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white ring-1 ring-ink-900/5 text-primary-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.8)]">
                    <Stroke d={a.d} size={16} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-semibold text-ink-900">{a.title}</p>
                    <p className="text-[12px] text-ink-500">{a.desc}</p>
                  </div>
                  <span
                    className="
                      flex h-8 w-8 items-center justify-center rounded-full
                      bg-ink-900/[0.04] ring-1 ring-ink-900/5 text-ink-500
                      transition-all duration-500 ease-[cubic-bezier(0.32,0.72,0,1)]
                      group-hover:translate-x-0.5 group-hover:-translate-y-[1px]
                      group-hover:bg-primary-50 group-hover:text-primary-700 group-hover:ring-primary-200
                    "
                  >
                    <Stroke d="M5 12h14 M12 5l7 7-7 7" size={12} />
                  </span>
                </Link>
              ))}
            </div>
          </div>
        </div>
      </section>

      {exportModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="export-marks-title" className="w-full max-w-md rounded-2xl border border-ink-200 bg-white p-6 shadow-xl">
            <h3 id="export-marks-title" className="font-display text-lg font-semibold text-ink-900">
              Export Student Marks
            </h3>
            <p className="mt-1 text-sm text-ink-500">
              Download an Excel (.xlsx) or CSV mark sheet for a specific quiz or an entire course.
            </p>

            <div className="mt-5 space-y-4">
              <div>
                <span className="block text-sm font-medium text-ink-700 mb-2">Export By</span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setExportScope('quiz')}
                    className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                      exportScope === 'quiz'
                        ? 'border-primary-600 bg-primary-50 text-primary-700'
                        : 'border-ink-200 bg-white text-ink-700 hover:bg-ink-50'
                    }`}
                  >
                    Specific Quiz
                  </button>
                  <button
                    type="button"
                    onClick={() => setExportScope('course')}
                    className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                      exportScope === 'course'
                        ? 'border-primary-600 bg-primary-50 text-primary-700'
                        : 'border-ink-200 bg-white text-ink-700 hover:bg-ink-50'
                    }`}
                  >
                    Whole Course
                  </button>
                </div>
              </div>

              {exportScope === 'quiz' ? (
                <div>
                  <label htmlFor="export-quiz-select" className="block text-sm font-medium text-ink-700 mb-1">
                    Quiz / Exam
                  </label>
                  {exportOptionsLoading ? (
                    <p className="text-sm text-ink-500 py-2">Loading your quizzes…</p>
                  ) : exportQuizzes.length === 0 ? (
                    <p className="rounded-lg border border-ink-200 bg-ink-50 p-3 text-sm text-ink-600">
                      You do not have any quizzes yet.
                    </p>
                  ) : (
                    <select
                      id="export-quiz-select"
                      value={selectedExportQuizId}
                      onChange={(e) => setSelectedExportQuizId(e.target.value)}
                      className="w-full rounded-lg border border-ink-300 px-3 py-2 text-sm text-ink-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500"
                    >
                      {exportQuizzes.map((quiz) => (
                        <option key={quiz._id} value={quiz._id}>
                          {quiz.title}{quiz.courseTitle ? ` (${quiz.courseTitle})` : ''}{quiz.accessCode ? ` · #${quiz.accessCode}` : ''}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ) : (
                <div>
                  <label htmlFor="export-course-select" className="block text-sm font-medium text-ink-700 mb-1">
                    Course
                  </label>
                  {exportOptionsLoading ? (
                    <p className="text-sm text-ink-500 py-2">Loading your courses…</p>
                  ) : exportCourses.length === 0 ? (
                    <p className="rounded-lg border border-ink-200 bg-ink-50 p-3 text-sm text-ink-600">
                      You do not have any courses yet.
                    </p>
                  ) : (
                    <select
                      id="export-course-select"
                      value={selectedExportCourseId}
                      onChange={(e) => setSelectedExportCourseId(e.target.value)}
                      className="w-full rounded-lg border border-ink-300 px-3 py-2 text-sm text-ink-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500"
                    >
                      {exportCourses.map((course) => (
                        <option key={course._id} value={course._id}>
                          {course.title}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}

              <div>
                <span className="block text-sm font-medium text-ink-700 mb-2">File Format</span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setExportFormat('xlsx')}
                    className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                      exportFormat === 'xlsx'
                        ? 'border-primary-600 bg-primary-50 text-primary-700'
                        : 'border-ink-200 bg-white text-ink-700 hover:bg-ink-50'
                    }`}
                  >
                    Excel (.xlsx)
                  </button>
                  <button
                    type="button"
                    onClick={() => setExportFormat('csv')}
                    className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                      exportFormat === 'csv'
                        ? 'border-primary-600 bg-primary-50 text-primary-700'
                        : 'border-ink-200 bg-white text-ink-700 hover:bg-ink-50'
                    }`}
                  >
                    CSV (.csv)
                  </button>
                </div>
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-3 border-t border-ink-100 pt-4">
              <button
                type="button"
                disabled={exporting}
                onClick={() => setExportModalOpen(false)}
                className="rounded-lg px-4 py-2 text-sm font-medium text-ink-600 hover:text-ink-800 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  exporting
                  || exportOptionsLoading
                  || (exportScope === 'quiz' ? !selectedExportQuizId : !selectedExportCourseId)
                }
                onClick={() => void handleExportMarks()}
                className="rounded-lg bg-primary-700 px-4 py-2 text-sm font-semibold text-white hover:bg-primary-800 disabled:opacity-50"
              >
                {exporting ? 'Exporting…' : `Download ${exportFormat === 'xlsx' ? 'Excel (.xlsx)' : 'CSV (.csv)'}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TeacherOverview;
