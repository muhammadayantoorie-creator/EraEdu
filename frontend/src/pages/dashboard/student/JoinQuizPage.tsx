import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../../../services/api';
import { getErrorMessage } from '../../../utils/errorMessage';
import toast from 'react-hot-toast';
import {
  KeyIcon,
  ArrowRightIcon,
  ExclamationCircleIcon,
  ClockIcon,
  DocumentTextIcon,
  CalendarIcon,
} from '@heroicons/react/24/outline';
import CameraPermissionModal from '../../../components/shared/CameraPermissionModal';

const JoinQuizPage = () => {
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quizDetails, setQuizDetails] = useState<any>(null);
  const [timeUntilStart, setTimeUntilStart] = useState<string | null>(null);
  const [canStart, setCanStart] = useState(true);
  const [isExpired, setIsExpired] = useState(false);
  const [showCameraModal, setShowCameraModal] = useState(false);
  const [showViolationNotice, setShowViolationNotice] = useState(false);
  const [rulesAcknowledged, setRulesAcknowledged] = useState(false);

  // Check if quiz can be started based on scheduled time and expiration
  useEffect(() => {
    if (quizDetails?.quiz) {
      // Check if already marked as expired
      if (quizDetails.quiz.isExpired) {
        setIsExpired(true);
        setCanStart(false);
        return;
      }

      const checkTime = () => {
        const now = new Date();
        
        // Check expiration time
        if (quizDetails.quiz.expiresAt) {
          const expiryTime = new Date(quizDetails.quiz.expiresAt);
          if (now > expiryTime) {
            setIsExpired(true);
            setCanStart(false);
            setTimeUntilStart(null);
            return;
          }
        }

        // Check scheduled start time
        if (quizDetails.quiz.scheduledStart) {
          const scheduledTime = new Date(quizDetails.quiz.scheduledStart);
          const diff = scheduledTime.getTime() - now.getTime();
          
          if (diff <= 0) {
            setCanStart(true);
            setTimeUntilStart(null);
          } else {
            setCanStart(false);
            const minutes = Math.floor(diff / 60000);
            const seconds = Math.floor((diff % 60000) / 1000);
            if (minutes > 60) {
              const hours = Math.floor(minutes / 60);
              setTimeUntilStart(`${hours}h ${minutes % 60}m`);
            } else {
              setTimeUntilStart(`${minutes}m ${seconds}s`);
            }
          }
        } else {
          setCanStart(true);
          setTimeUntilStart(null);
        }
      };
      
      checkTime();
      const interval = setInterval(checkTime, 1000);
      return () => clearInterval(interval);
    } else {
      setCanStart(true);
      setTimeUntilStart(null);
      setIsExpired(false);
    }
  }, [quizDetails]);

  const handleCodeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value.replace(/[^0-9]/g, '').slice(0, 4);
    setCode(value);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (code.length !== 4) {
      const msg = 'Please enter a valid 4-digit exam code.';
      setError(msg);
      toast.error(msg);
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const response = await api.get(`/quizzes/access-by-code/${code}`);
      setQuizDetails(response.data.data);
      toast.success('Exam found!');
    } catch (err: any) {
      const message = getErrorMessage(
        err,
        'Incorrect exam code. Please check the 4-digit code from your teacher and try again.'
      );
      setError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  const requestQuizStart = () => {
    if (quizDetails?.quiz?.cameraMonitoring === false) {
      handleCameraAllowed();
      return;
    }
    setShowCameraModal(true);
  };

  // Joining closed at the teacher's last joining time (not the exam's end).
  const joinClosedByTeacher = Boolean(quizDetails?.quiz?.joinDeadline
    && quizDetails.quiz.expiresAt
    && Date.parse(quizDetails.quiz.expiresAt) === Date.parse(quizDetails.quiz.joinDeadline));

  const handleStartQuiz = () => {
    if (quizDetails?.quiz?.alreadySubmitted) {
      toast.error('You have already submitted this exam. Each student has one attempt.');
      return;
    }

    if (isExpired) {
      toast.error('This exam has expired and is no longer accessible.');
      return;
    }

    if (!canStart) {
      toast.error('Exam has not started yet. Please wait.');
      return;
    }

    setRulesAcknowledged(false);
    setShowViolationNotice(true);
  };

  const handleRulesContinue = () => {
    setShowViolationNotice(false);
    requestQuizStart();
  };

  // Called after camera permission is granted
  const handleCameraAllowed = async () => {
    setShowCameraModal(false);
    setStarting(true);
    try {
      const response = await api.post(`/quizzes/start-by-code/${code}`);
      const { attemptId, quiz } = response.data.data;
      
      // Store quiz data in sessionStorage for the quiz page
      sessionStorage.setItem('currentQuiz', JSON.stringify({
        attemptId,
        quiz,
        code
      }));
      
      navigate(`/quiz/take/${attemptId}`);
    } catch (err: any) {
      const message = getErrorMessage(err, 'Failed to start exam. Please try again.');
      
      // Check if quiz has expired
      if (message === 'QUIZ_EXPIRED' || message.toLowerCase().includes('expired')) {
        setIsExpired(true);
        setCanStart(false);
        const expiredMsg = 'This exam has expired and is no longer accessible.';
        toast.error(expiredMsg);
        setError(expiredMsg);
      } else {
        toast.error(message);
        setError(message);
      }
    } finally {
      setStarting(false);
    }
  };

  const handleCameraCancel = () => {
    setShowCameraModal(false);
  };

  const handleTryAnother = () => {
    setCode('');
    setQuizDetails(null);
    setError(null);
    setIsExpired(false);
    setCanStart(true);
    setTimeUntilStart(null);
    setShowCameraModal(false);
    setShowViolationNotice(false);
    setRulesAcknowledged(false);
  };

  return (
    <div className="max-w-2xl mx-auto">
      <header className="mb-8">
        <h1 className="text-2xl font-bold text-gray-900">Join Exam</h1>
        <p className="text-sm text-gray-500 mt-1">
          Enter the exam code provided by your teacher to start an exam
        </p>
      </header>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-8">
        {error && (
          <div role="alert" className="mb-5 rounded-lg bg-red-50 p-4 flex items-start gap-3">
            <ExclamationCircleIcon className="h-5 w-5 text-red-400 mt-0.5" />
            <p className="text-sm text-red-700">{error}</p>
          </div>
        )}
        {!quizDetails ? (
          <>
            <div className="flex justify-center mb-6">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary-100">
                <KeyIcon className="h-8 w-8 text-primary-700" />
              </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-6">
              <div>
                <label htmlFor="code" className="block text-sm font-medium text-gray-700 mb-2 text-center">
                  Enter Exam Code
                </label>
                <input
                  id="code"
                  name="code"
                  type="text"
                  inputMode="numeric"
                  value={code}
                  onChange={handleCodeChange}
                  placeholder="1234"
                  className="w-full rounded-xl border border-gray-300 px-4 py-4 text-center font-mono text-4xl tracking-[0.5em] focus:border-primary-500 focus:ring-2 focus:ring-primary-500"
                  maxLength={4}
                  autoComplete="off"
                />
                <p className="mt-2 text-sm text-gray-500 text-center">
                  {code.length}/4 digits
                </p>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full flex justify-center items-center py-3 px-4 border border-transparent rounded-xl text-base font-medium text-white bg-primary-700 hover:bg-primary-800 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {loading ? (
                  <span className="animate-spin h-5 w-5 border-2 border-white border-t-transparent rounded-full" />
                ) : (
                  <>
                    Access Exam
                    <ArrowRightIcon className="ml-2 h-5 w-5" />
                  </>
                )}
              </button>
            </form>

            <div className="mt-8 pt-6 border-t border-gray-200">
              <h4 className="text-sm font-medium text-gray-700 mb-3">How it works:</h4>
              <ul className="space-y-2 text-sm text-gray-500">
                <li className="flex items-start gap-2">
                  <span className="inline-flex items-center justify-center h-5 w-5 bg-primary-100 text-primary-700 rounded-full text-xs font-medium">1</span>
                  Get the 4-digit code from your teacher
                </li>
                <li className="flex items-start gap-2">
                  <span className="inline-flex items-center justify-center h-5 w-5 bg-primary-100 text-primary-700 rounded-full text-xs font-medium">2</span>
                  Enter the code above and click "Access Exam"
                </li>
                <li className="flex items-start gap-2">
                  <span className="inline-flex items-center justify-center h-5 w-5 bg-primary-100 text-primary-700 rounded-full text-xs font-medium">3</span>
                  Review exam details and start when ready
                </li>
              </ul>
            </div>
          </>
        ) : (
          <div className="space-y-6">
            <div className="text-center">
              <div className="inline-flex items-center justify-center h-16 w-16 bg-green-100 rounded-full mb-4">
                <DocumentTextIcon className="h-8 w-8 text-green-600" />
              </div>
              <h3 className="text-xl font-semibold text-gray-900">Exam Found!</h3>
            </div>

            <div className="bg-gray-50 rounded-lg p-4 space-y-3">
              <div>
                <p className="text-sm text-gray-500">Exam Title</p>
                <p className="font-medium text-gray-900">{quizDetails.quiz?.title || 'Untitled Exam'}</p>
              </div>
              {quizDetails.quiz?.description && (
                <div>
                  <p className="text-sm text-gray-500">Description</p>
                  <p className="text-gray-700">{quizDetails.quiz.description}</p>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-4">
                {quizDetails.quiz?.timeLimit && (
                  <div className="flex items-center gap-2 text-gray-600">
                    <ClockIcon className="h-5 w-5" />
                    <span>{quizDetails.quiz.timeLimit} minutes</span>
                  </div>
                )}
                {quizDetails.quiz?.questionCount && (
                  <div className="flex items-center gap-2 text-gray-600">
                    <DocumentTextIcon className="h-5 w-5" />
                    <span>{quizDetails.quiz.questionCount} questions</span>
                  </div>
                )}
                {typeof quizDetails.quiz?.totalPoints === 'number' && quizDetails.quiz.totalPoints > 0 && (
                  <div className="flex items-center gap-2 text-ink-600">
                    <span className="font-medium text-primary-700">
                      {quizDetails.quiz.totalPoints} {quizDetails.quiz.totalPoints === 1 ? 'point' : 'points'}
                    </span>
                  </div>
                )}
              </div>
              {quizDetails.quiz?.scheduledStart && (
                <div className="flex items-center gap-2 text-primary-700 font-medium">
                  <CalendarIcon className="h-5 w-5" />
                  <span>Scheduled: {new Date(quizDetails.quiz.scheduledStart).toLocaleString()}</span>
                </div>
              )}
              {!quizDetails.quiz?.alreadySubmitted && !quizDetails.quiz?.hasActiveAttempt && quizDetails.quiz?.scheduledStart && (
                <div className="space-y-1 text-sm text-ink-600">
                  {quizDetails.quiz?.expiresAt && (
                    <p>Joining closes: <span className="font-medium">{new Date(quizDetails.quiz.expiresAt).toLocaleString()}</span></p>
                  )}
                  {quizDetails.quiz?.latePolicy === 'fullDuration' ? (
                    <p>You get the full {quizDetails.quiz?.durationMinutes} minutes from when you click Start Exam.</p>
                  ) : quizDetails.quiz?.examEndsAt ? (
                    <p>Everyone finishes at {new Date(quizDetails.quiz.examEndsAt).toLocaleString()}. If you start late, you get only the remaining time.</p>
                  ) : null}
                </div>
              )}
            </div>

            {quizDetails.quiz?.alreadySubmitted ? (
              <div className="rounded-lg border border-primary-200 bg-primary-50 p-5 text-center">
                <ExclamationCircleIcon className="mx-auto mb-2 h-12 w-12 text-primary-600" />
                <p className="text-lg font-semibold text-primary-900">Exam already submitted</p>
                <p className="mt-1 text-sm text-primary-700">You have completed your one allowed attempt for this exam.</p>
                {quizDetails.quiz?.completedAttemptId && (
                  <button
                    onClick={() => navigate(`/quiz/teacher-results/${quizDetails.quiz.completedAttemptId}`)}
                    className="mt-4 rounded-xl bg-primary-700 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-primary-800"
                  >
                    View submission
                  </button>
                )}
              </div>
            ) : isExpired && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-4 text-center">
                <ExclamationCircleIcon className="h-12 w-12 text-red-500 mx-auto mb-2" />
                <p className="text-lg font-semibold text-red-700">{joinClosedByTeacher ? 'Joining Has Closed' : 'Exam Has Expired'}</p>
                <p className="text-sm text-red-600 mt-1">
                  {joinClosedByTeacher
                    ? 'The joining period for this exam has ended, so a new attempt cannot be started.'
                    : 'This exam is no longer accessible. The submission window has closed.'}
                </p>
                {quizDetails.quiz?.expiresAt && (
                  <p className="text-xs text-red-500 mt-2">
                    {joinClosedByTeacher ? 'Joining closed at' : 'Expired at'}: {new Date(quizDetails.quiz.expiresAt).toLocaleString()}
                  </p>
                )}
              </div>
            )}

            {!quizDetails.quiz?.alreadySubmitted && !isExpired && !canStart && timeUntilStart && (
              <div className="bg-primary-50 rounded-lg p-4 text-center">
                <p className="text-sm text-primary-800 mb-2">Exam starts in:</p>
                <p className="text-3xl font-bold text-primary-700">{timeUntilStart}</p>
              </div>
            )}

            {!quizDetails.quiz?.alreadySubmitted && <div className="bg-yellow-50 rounded-lg p-4">
              <p className="text-sm text-yellow-700">
                <strong>Important:</strong> Once you start the exam, the timer will begin.
                Do not switch tabs or windows during the exam.
              </p>
            </div>}

            {!quizDetails.quiz?.alreadySubmitted && <div className="flex gap-3">
              <button
                onClick={handleTryAnother}
                disabled={starting}
                className="flex-1 py-3 px-4 border border-gray-300 rounded-xl text-base font-medium text-gray-700 bg-white hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary-500 transition-colors disabled:opacity-50"
              >
                Try Another Code
              </button>
              <button
                onClick={handleStartQuiz}
                disabled={!canStart || starting || isExpired}
                className={`flex-1 py-3 px-4 border border-transparent rounded-xl text-base font-medium text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                  isExpired 
                    ? 'bg-gray-400 cursor-not-allowed' 
                    : 'bg-primary-700 hover:bg-primary-800 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-primary-500'
                }`}
              >
                {starting ? (
                  <span className="flex items-center justify-center">
                    <span className="animate-spin h-5 w-5 border-2 border-white border-t-transparent rounded-full mr-2" />
                    Starting...
                  </span>
                ) : isExpired ? (
                  joinClosedByTeacher ? 'Joining Closed' : 'Exam Expired'
                ) : !canStart ? (
                  'Please Wait...'
                ) : quizDetails.quiz?.hasActiveAttempt ? (
                  'Resume Exam'
                ) : (
                  'Start Exam'
                )}
              </button>
            </div>}
          </div>
        )}
      </div>

      {/* Camera Permission Modal — shown before quiz starts */}
      {showViolationNotice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-primary-950/55 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl ring-1 ring-primary-900/10">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-amber-100 text-amber-700"><ExclamationCircleIcon className="h-6 w-6" /></div>
            <h2 className="mt-4 text-xl font-semibold text-primary-950">Before you start</h2>
            <p className="mt-2 text-sm leading-relaxed text-gray-600">This assessment records integrity events to help your teacher review the session fairly.</p>
            <ul className="mt-4 space-y-2 rounded-xl bg-primary-50 p-4 text-sm text-primary-950">
              <li>• Stay on the exam tab and avoid switching windows.</li>
              <li>• Do not copy, paste, or use unauthorised assistance.</li>
              <li>• Follow your teacher’s exam rules and instructions.</li>
              <li>• Repeated violations may be recorded and can lead to automatic submission.</li>
            </ul>
            <label className="mt-5 flex cursor-pointer items-start gap-3 text-sm text-gray-700">
              <input type="checkbox" checked={rulesAcknowledged} onChange={(event) => setRulesAcknowledged(event.target.checked)} className="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-700 focus:ring-primary-600" />
              <span>I understand the exam rules and want to continue.</span>
            </label>
            <div className="mt-6 flex gap-3">
              <button type="button" onClick={() => setShowViolationNotice(false)} className="flex-1 rounded-xl border border-primary-200 px-4 py-2.5 text-sm font-semibold text-primary-800 hover:bg-primary-50">Go back</button>
              <button type="button" onClick={handleRulesContinue} disabled={!rulesAcknowledged} className="flex-1 rounded-xl bg-primary-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary-800 disabled:cursor-not-allowed disabled:opacity-50">I understand, continue</button>
            </div>
          </div>
        </div>
      )}

      <CameraPermissionModal
        isOpen={showCameraModal}
        onAllow={handleCameraAllowed}
        onCancel={handleCameraCancel}
        quizTitle={quizDetails?.quiz?.title}
      />
    </div>
  );
};

export default JoinQuizPage;
