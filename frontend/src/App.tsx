import { useEffect, lazy, Suspense } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useAuthStore } from './store/authStore';
import { SESSION_EXPIRED_EVENT } from './services/api';
import IntegrityReportSync from './components/shared/IntegrityReportSync';
import { usePreferencesStore } from './store/preferencesStore';

// Layouts
import MainLayout from './components/layout/MainLayout';
import AuthLayout from './components/layout/AuthLayout';
import { DashboardLayout } from './components/shared';

// Route Guards
import { StudentRoute, TeacherRoute, AdminRoute } from './components/routes';
import ExamTakeRoute from './components/routes/ExamTakeRoute';

// Lazy-loaded pages to reduce initial bundle size
const LandingPage = lazy(() => import('./pages/LandingPage'));
const PrivacyPage = lazy(() => import('./pages/PrivacyPage'));
const TermsPage = lazy(() => import('./pages/TermsPage'));
const ContactPage = lazy(() => import('./pages/ContactPage'));
const LoginPage = lazy(() => import('./pages/auth/LoginPage'));
const RegisterPage = lazy(() => import('./pages/auth/RegisterPage'));
const ForgotPasswordPage = lazy(() => import('./pages/auth/ForgotPasswordPage'));
const ResetPasswordPage = lazy(() => import('./pages/auth/ResetPasswordPage'));

const CourseDetailPage = lazy(() => import('./pages/courses/CourseDetailPage'));
const TopicPage = lazy(() => import('./pages/courses/TopicPage'));
const QuizStartPage = lazy(() => import('./pages/quiz/QuizStartPage'));
const QuizPage = lazy(() => import('./pages/quiz/QuizPage'));
const QuizResultsPage = lazy(() => import('./pages/quiz/QuizResultsPage'));
const AccessByCodePage = lazy(() => import('./pages/quiz/AccessByCodePage'));
const QuizTakePage = lazy(() => import('./pages/quiz/QuizTakePage'));
const TeacherQuizResultsPage = lazy(() => import('./pages/quiz/TeacherQuizResultsPage'));
const AnalyticsPage = lazy(() => import('./pages/analytics/AnalyticsPage'));
const ProfilePage = lazy(() => import('./pages/profile/ProfilePage'));
const SettingsPage = lazy(() => import('./pages/profile/SettingsPage'));
const CreateQuestionPage = lazy(() => import('./pages/dashboard/CreateQuestionPage'));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'));

const StudentOverview = lazy(() => import('./pages/dashboard/student/StudentOverview'));
const StudentCourses = lazy(() => import('./pages/dashboard/student/StudentCourses'));
const StudentQuizHistory = lazy(() => import('./pages/dashboard/student/StudentQuizHistory'));
const StudentRecommendations = lazy(() => import('./pages/dashboard/student/StudentRecommendations'));
const JoinQuizPage = lazy(() => import('./pages/dashboard/student/JoinQuizPage'));

const TeacherOverview = lazy(() => import('./pages/dashboard/teacher/TeacherOverview'));
const TeacherCourses = lazy(() => import('./pages/dashboard/teacher/TeacherCourses'));
const TeacherTopics = lazy(() => import('./pages/dashboard/teacher/TeacherTopics'));
const TeacherQuestions = lazy(() => import('./pages/dashboard/teacher/TeacherQuestions'));
const TeacherAnalytics = lazy(() => import('./pages/dashboard/teacher/TeacherAnalytics'));
const CreateCoursePage = lazy(() => import('./pages/dashboard/teacher/CreateCoursePage'));
const TeacherQuizzes = lazy(() => import('./pages/dashboard/teacher/TeacherQuizzes'));
const TeacherSubmissions = lazy(() => import('./pages/dashboard/teacher/TeacherSubmissions'));
const AdminOverview = lazy(() => import('./pages/dashboard/admin/AdminOverview'));
const AdminCoursesPage = lazy(() => import('./pages/dashboard/admin/AdminCoursesPage'));
const AdminAttemptsPage = lazy(() => import('./pages/dashboard/admin/AdminAttemptsPage'));
const AdminIntegrityEventsPage = lazy(() => import('./pages/dashboard/admin/AdminIntegrityEventsPage'));
const AdminLearningActivityPage = lazy(() => import('./pages/dashboard/admin/AdminLearningActivityPage'));

// Protected Route Component
const ProtectedRoute = ({ children }: { children: JSX.Element }) => {
  const { isAuthenticated, isAuthChecking, authCheckError, checkAuth } = useAuthStore();

  if (isAuthChecking) {
    return <div className="flex items-center justify-center h-screen">Loading...</div>;
  }
  if (authCheckError) {
    return <div role="alert" className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center text-ink-900">
      <p>{authCheckError}</p>
      <button type="button" onClick={() => void checkAuth()} className="rounded-lg bg-primary-700 px-4 py-2 font-semibold text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-700">Retry account check</button>
    </div>;
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  return children;
};

// Guest Route Component (redirect to dashboard if already logged in)
const GuestRoute = ({ children }: { children: JSX.Element }) => {
  const { isAuthenticated, isAuthChecking, user } = useAuthStore();

  if (isAuthChecking) {
    return <div className="flex items-center justify-center h-screen">Loading...</div>;
  }

  if (isAuthenticated) {
    // Redirect to role-specific dashboard
    if (user?.role === 'admin') {
      return <Navigate to="/dashboard/admin" replace />;
    }
    if (user?.role === 'teacher') {
      return <Navigate to="/dashboard/teacher" replace />;
    }
    return <Navigate to="/dashboard/student" replace />;
  }

  return children;
};

// Role-based dashboard redirect
const DashboardRedirect = () => {
  const { user } = useAuthStore();

  if (user?.role === 'admin') {
    return <Navigate to="/dashboard/admin" replace />;
  }
  if (user?.role === 'teacher') {
    return <Navigate to="/dashboard/teacher" replace />;
  }
  return <Navigate to="/dashboard/student" replace />;
};

// Shared bookmarks must resolve to reports for the signed-in account's role.
const AnalyticsRoute = () => {
  const role = useAuthStore((state) => state.user?.role);
  if (role === 'admin') return <Navigate to="/dashboard/admin/analytics" replace />;
  if (role === 'teacher') return <Navigate to="/dashboard/teacher/analytics" replace />;
  return <AnalyticsPage />;
};

function App() {
  const { checkAuth, expireSession } = useAuthStore();
  const theme = usePreferencesStore((state) => state.theme);
  const motionPaused = usePreferencesStore((state) => state.motionPaused);

  useEffect(() => { document.documentElement.dataset.motion = motionPaused ? "paused" : "running"; }, [motionPaused]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Check auth on app mount
  useEffect(() => {
    const onSessionExpired = (event: Event) => expireSession((event as CustomEvent<{ code?: string }>).detail?.code);
    window.addEventListener(SESSION_EXPIRED_EVENT, onSessionExpired);
    void checkAuth();
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onSessionExpired);
  }, [checkAuth, expireSession]);

  return (
    <div className="era-ui"><IntegrityReportSync /><Suspense fallback={<div className="flex items-center justify-center h-screen">Loading page...</div>}>
    <Routes>
      {/* Public Routes */}
      <Route path="/" element={<LandingPage />} />
      <Route path="/privacy" element={<PrivacyPage />} />
      <Route path="/terms" element={<TermsPage />} />
      <Route path="/contact" element={<ContactPage />} />

      {/* Auth Routes - redirect if already authenticated */}
      <Route element={
        <GuestRoute>
          <AuthLayout />
        </GuestRoute>
      }>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
      </Route>

      {/* Protected Routes */}
      <Route element={
        <ProtectedRoute>
          <MainLayout />
        </ProtectedRoute>
      }>
        <Route path="/dashboard" element={<DashboardRedirect />} />
        <Route path="/dashboard-old" element={<DashboardRedirect />} />

        <Route path="/courses/:courseId" element={<CourseDetailPage />} />
        <Route path="/courses/:courseId/topics/:topicId" element={<TopicPage />} />
        <Route path="/analytics" element={<AnalyticsRoute />} />
        <Route path="/profile" element={<ProfilePage />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>

      {/* Student Dashboard Routes */}
      <Route element={<StudentRoute />}>
        <Route path="/dashboard/student" element={<DashboardLayout role="student" />}>
          <Route index element={<StudentOverview />} />
          <Route path="join-quiz" element={<JoinQuizPage />} />
          <Route path="quiz-history" element={<StudentQuizHistory />} />
          <Route path="courses" element={<StudentCourses />} />
          <Route path="recommendations" element={<StudentRecommendations />} />
        </Route>
      </Route>

      {/* Teacher Dashboard Routes */}
      <Route element={<TeacherRoute />}>
        <Route path="/dashboard/teacher" element={<DashboardLayout role="teacher" />}>
          <Route index element={<TeacherOverview />} />
          <Route path="quizzes" element={<TeacherQuizzes />} />
          <Route path="submissions" element={<TeacherSubmissions />} />
          <Route path="analytics" element={<TeacherAnalytics />} />
          <Route path="courses" element={<TeacherCourses />} />
          <Route path="courses/new" element={<CreateCoursePage />} />
          <Route path="topics" element={<TeacherTopics />} />
          <Route path="questions" element={<TeacherQuestions />} />
        </Route>
      </Route>

      {/* Admin Dashboard Routes */}
      <Route element={<AdminRoute />}>
        <Route path="/dashboard/admin" element={<DashboardLayout role="admin" />}>
          <Route index element={<AdminOverview />} />
          <Route path="users" element={<AdminOverview />} />
          <Route path="courses" element={<AdminCoursesPage />} />
          <Route path="attempts" element={<AdminAttemptsPage />} />
          <Route path="integrity-events" element={<AdminIntegrityEventsPage />} />
          <Route path="courses/new" element={<CreateCoursePage />} />
          <Route path="quizzes" element={<Navigate to="/dashboard/admin/attempts" replace />} />
          <Route path="submissions" element={<AdminLearningActivityPage view="submissions" />} />
          <Route path="analytics" element={<AdminLearningActivityPage view="analytics" />} />
        </Route>
      </Route>

      {/* Taking an exam is a student action, including direct/bookmarked URLs. */}
      <Route element={<ProtectedRoute><StudentRoute /></ProtectedRoute>}>
        <Route path="/quiz/start/:topicId" element={<QuizStartPage />} />
        <Route path="/quiz/:quizId/attempt/:attemptId" element={<QuizPage />} />
        <Route path="/quiz/access-by-code" element={<AccessByCodePage />} />
      </Route>
      {/* Same student-only rules; also reopens a saved exam copy while offline. */}
      <Route path="/quiz/take/:attemptId" element={<ExamTakeRoute><QuizTakePage /></ExamTakeRoute>} />

      {/* Reviewing student results remains available to authorized staff. */}
      <Route path="/quiz/results/:attemptId" element={
        <ProtectedRoute>
          <QuizResultsPage />
        </ProtectedRoute>
      } />
      <Route path="/quiz/teacher-results/:attemptId" element={
        <ProtectedRoute>
          <TeacherQuizResultsPage />
        </ProtectedRoute>
      } />

      {/* Question Creation Route */}
      <Route element={<TeacherRoute />}>
        <Route path="/dashboard/teacher/courses/:courseId/topics/:topicId/create-question" element={<CreateQuestionPage />} />
      </Route>

      {/* 404 */}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
    </Suspense></div>
  );
}

export default App;
