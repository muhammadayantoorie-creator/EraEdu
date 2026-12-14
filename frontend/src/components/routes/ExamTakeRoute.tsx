import { Navigate, useParams } from 'react-router-dom';
import { useAuthStore } from '../../store/authStore';
import { hasOfflineExamMarker } from '../../services/examOfflineStore';

const safeLocalStorage = (): Storage | null => {
  try { return window.localStorage; } catch { return null; }
};

// Same rules as ProtectedRoute + StudentRoute, with one addition: when the
// account check cannot reach the server (offline) and this browser holds this
// exam's saved copy, the exam page opens from that copy. It talks to the
// server again only after the account check succeeds.
const ExamTakeRoute = ({ children }: { children: JSX.Element }) => {
  const { attemptId } = useParams<{ attemptId: string }>();
  const { user, isAuthenticated, isAuthChecking, authCheckError, checkAuth } = useAuthStore();
  const offlineCopy = !isAuthenticated && !!authCheckError && !!attemptId
    && !!hasOfflineExamMarker(safeLocalStorage(), attemptId);

  if (offlineCopy) return children;
  if (isAuthChecking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-600"></div>
      </div>
    );
  }
  if (authCheckError) {
    return <div role="alert" className="flex min-h-screen flex-col items-center justify-center gap-4 p-6 text-center text-ink-900">
      <p>{authCheckError}</p>
      <button type="button" onClick={() => void checkAuth()} className="rounded-lg bg-primary-700 px-4 py-2 font-semibold text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-700">Retry account check</button>
    </div>;
  }
  if (!isAuthenticated || !user) return <Navigate to="/login" replace />;
  if (user.role !== 'student') {
    return <Navigate to={user.role === 'teacher' ? '/dashboard/teacher' : '/dashboard'} replace />;
  }
  return children;
};

export default ExamTakeRoute;
