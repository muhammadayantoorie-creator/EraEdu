import { lazy, Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import api from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { INTEGRITY_SAVED, queueIntegrityEvent } from '../../services/integrityOutbox';
import toast from 'react-hot-toast';
import { ClockIcon, CheckCircleIcon, ExclamationTriangleIcon, ShieldCheckIcon } from '@heroicons/react/24/outline';
import { getErrorMessage } from '../../utils/errorMessage';
import {
  ExamOfflineStore, createExamKeyValue, hasOfflineExamMarker, newUpdateId, purgeStaleOfflineExams,
  type OfflineExamRecord,
} from '../../services/examOfflineStore';
import { ExamAnswerSync, type SyncSnapshot } from '../../services/examAnswerSync';
import ExamSyncStatus from '../../components/shared/ExamSyncStatus';
import { registerExamOfflineShell } from '../../services/examOfflineShell';

// Face models are large. Load them only for quizzes where monitoring is on,
// so normal quizzes become ready without downloading ML code.
const FaceDetectionCamera = lazy(() => import('../../components/shared/FaceDetectionCamera'));

interface Question {
  _id: string;
  text: string;
  options: string[];
  difficulty: string;
  timeLimit: number;
  points?: number;
  questionType?: 'multipleChoice' | 'shortAnswer';
  answerText?: string;
}

interface QuizData {
  attemptId: string;
  quiz: {
    _id: string;
    title: string;
    description: string;
    timeLimit: number;
    // 'overall': every question shares the exam deadline (one countdown,
    // free navigation). Otherwise each question has its own timer.
    timingMode?: 'perQuestion' | 'overall';
    totalPoints?: number;
    cameraMonitoring?: boolean;
    violationLimit?: number;
    questions: Question[];
  };
  code: string;
}

interface QuestionDeadline {
  activatedAt?: string;
  deadlineAt?: string;
}

interface ActiveTeacherAttempt {
  attemptId: string;
  status: string;
  serverNow?: string;
  quiz?: QuizData['quiz'];
  questionStates?: Record<string, QuestionDeadline>;
  savedAnswers?: Record<string, number | string>;
  answerVersions?: Record<string, number>;
  autoSubmitted?: boolean;
  submissionReason?: string | null;
}

interface PendingAnswer {
  questionId: string;
  questionIndex: number;
  selectedAnswer: number | string;
}

const isShortAnswerQuestion = (question: Question) =>
  question.questionType === 'shortAnswer' || !question.options?.length;

const formatTime = (seconds: number) => {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

const apiErrorMessage = (error: unknown, fallback: string) =>
  getErrorMessage(error, fallback);

// No HTTP response at all: the device is offline or the server is unreachable.
const isNetworkFailure = (error: any) => !!error && !error.response;

const safeLocalStorage = (): Storage | null => {
  try { return window.localStorage; } catch { return null; }
};

type ExamTabMessage =
  | { type: 'hello' | 'here' | 'bye' | 'closed'; tabId: string }
  | { type: 'answer'; tabId: string; questionIndex: number; value: number | string; seq: number }
  | { type: 'activated'; tabId: string; questionId: string; activatedAt?: string; deadlineAt: string };

function isTabMessage(value: any): value is ExamTabMessage {
  if (!value || typeof value !== 'object' || typeof value.tabId !== 'string') return false;
  if (['hello', 'here', 'bye', 'closed'].includes(value.type)) return true;
  if (value.type === 'answer') {
    return Number.isInteger(value.questionIndex) && Number.isSafeInteger(value.seq)
      && (typeof value.value === 'string' || Number.isInteger(value.value));
  }
  return value.type === 'activated' && typeof value.questionId === 'string' && typeof value.deadlineAt === 'string';
}

type ViolationType =
  | 'TAB_SWITCH'
  | 'SYSTEM_FOCUS_LOST'
  | 'RESTRICTED_KEY'
  | 'FACE_AWAY'
  | 'NO_FACE'
  | 'WINDOW_RESIZE'
  | 'FULLSCREEN_EXIT'
  | 'PICTURE_IN_PICTURE'
  | 'CLIPBOARD_ATTEMPT'
  | 'AUTOMATION_DETECTED';

interface ViolationPayload {
  event_id: string;
  violation_type: ViolationType;
  alert_message: string;
  event_timestamp: string;
  duration_seconds?: number;
  meta_data: {
    ip: string;
    user_agent: string;
    key_name?: string;
    focus_state?: string;
    viewport?: string;
    screen_extended?: boolean;
  };
}

const QuizTakePage = () => {
  const { attemptId } = useParams<{ attemptId: string }>();
  const navigate = useNavigate();
  const authUserId = useAuthStore(state => state.user?._id);
  const authCheckError = useAuthStore(state => state.authCheckError);
  // Offline refresh: the account check cannot reach the server, but this
  // browser holds this student's saved copy of the attempt. Nothing is sent to
  // the server until the session is confirmed again.
  const offlineUserId = !authUserId && authCheckError && attemptId
    ? hasOfflineExamMarker(safeLocalStorage(), attemptId)
    : null;
  const userId = authUserId ?? offlineUserId ?? undefined;

  const [quizData,             setQuizData]             = useState<QuizData | null>(null);
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
  const [selectedAnswers,      setSelectedAnswers]      = useState<Record<number, number | string>>({});
  const [timeLeft,             setTimeLeft]             = useState<number>(0);
  const [questionDeadlines,    setQuestionDeadlines]    = useState<Record<string, QuestionDeadline>>({});
  const [serverClockOffsetMs,  setServerClockOffsetMs]  = useState(0);
  const [activatingQuestion,   setActivatingQuestion]   = useState(false);
  const [savingLocally,        setSavingLocally]        = useState(false);
  const [online,               setOnline]               = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const [syncState,            setSyncState]            = useState<SyncSnapshot | null>(null);
  const [storageDurable,       setStorageDurable]       = useState(true);
  const [otherTabOpen,         setOtherTabOpen]         = useState(false);
  const [waitingForConnection, setWaitingForConnection] = useState(false);
  const [timeExpired,          setTimeExpired]          = useState(false);
  const [statusNow,            setStatusNow]            = useState(() => Date.now());
  const [storeGeneration,      setStoreGeneration]      = useState(0);
  const [loadError,            setLoadError]            = useState<string | null>(null);
  const [activationError,      setActivationError]      = useState<string | null>(null);
  const [activationRetry,      setActivationRetry]      = useState(0);
  const [answerWriteError,     setAnswerWriteError]     = useState<string | null>(null);
  const [loadRetry,            setLoadRetry]            = useState(0);
  const [submitting,           setSubmitting]           = useState(false);
  const [showWarning,          setShowWarning]          = useState(false);
  const [warningMessage,       setWarningMessage]       = useState('');
  const [violationWriteError,  setViolationWriteError]  = useState<string | null>(null);
  const [secureModeReady,      setSecureModeReady]      = useState(
    () => typeof document === 'undefined' || !document.documentElement.requestFullscreen || !!document.fullscreenElement,
  );

  // Anti-cheating state
  const unqueuedReports = useRef(new Map<string, ViolationPayload>());
  const tabHiddenRef           = useRef(false);
  // Prevents blur + visibilitychange from double-counting the same event
  const violationCooldownRef   = useRef(false);
  const lastViolationAtRef     = useRef<Record<string, number>>({});
  const focusLossEpisodeRef    = useRef(false);
  const resizeEpisodeRef       = useRef(false);
  // Face monitoring can be delivered by a remount or a delayed detector frame;
  // submit an attempt at most once from that source.
  const faceAutoSubmitRef      = useRef(false);
  const submittingRef          = useRef(false);
  const autoAdvancedDeadlineRef = useRef(new Set<string>());
  const previousTimerRef = useRef<{ questionId: string; remaining: number } | null>(null);
  const shortAnswerSaveRef     = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedAnswersRef     = useRef<Record<number, number | string>>({});
  const quizDataRef            = useRef<QuizData | null>(null);
  const currentQuestionIndexRef = useRef(0);
  const savedAnswersRef        = useRef<Record<number, number | string>>({});
  const storeRef               = useRef<ExamOfflineStore | null>(null);
  const syncRef                = useRef<ExamAnswerSync | null>(null);
  const channelRef             = useRef<BroadcastChannel | null>(null);
  const tabIdRef               = useRef(newUpdateId());
  const answerSeqByIndexRef    = useRef<Record<number, number>>({});
  const questionDeadlinesRef   = useRef<Record<string, QuestionDeadline>>({});
  const automaticSubmitRef     = useRef(false);
  const closedHandledRef       = useRef(false);
  const fullscreenEnteredRef   = useRef(!!document.fullscreenElement);
  const viewportBaselineRef    = useRef({
    width: window.innerWidth,
    height: window.innerHeight,
    area: window.innerWidth * window.innerHeight,
  });

  // -----------------------------------------------------------------------
  // Prevent accidental navigation away from quiz
  // -----------------------------------------------------------------------
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!submitting) {
        e.preventDefault();
        e.returnValue = 'Your exam is in progress. Leaving will not submit your answers.';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [submitting]);

  useEffect(() => {
    selectedAnswersRef.current = selectedAnswers;
  }, [selectedAnswers]);

  useEffect(() => {
    quizDataRef.current = quizData;
  }, [quizData]);

  useEffect(() => {
    questionDeadlinesRef.current = questionDeadlines;
  }, [questionDeadlines]);

  useEffect(() => {
    currentQuestionIndexRef.current = currentQuestionIndex;
  }, [currentQuestionIndex]);

  useEffect(() => () => {
    if (shortAnswerSaveRef.current) clearTimeout(shortAnswerSaveRef.current);
  }, []);

  // -----------------------------------------------------------------------
  // Build a violation payload
  // -----------------------------------------------------------------------
  const createViolationPayload = useCallback((
    violationType: ViolationType,
    alertMessage: string,
    options?: { durationSeconds?: number; keyName?: string; focusState?: string },
  ): ViolationPayload => ({
    event_id: typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    violation_type: violationType,
    alert_message: alertMessage,
    event_timestamp: new Date().toISOString(),
    ...(typeof options?.durationSeconds === 'number' ? { duration_seconds: options.durationSeconds } : {}),
    meta_data: {
      ip: 'N/A',
      user_agent: navigator.userAgent,
      ...(options?.keyName    ? { key_name:    options.keyName    } : {}),
      ...(options?.focusState ? { focus_state: options.focusState } : {}),
    },
  }), []);

  // -----------------------------------------------------------------------
  // Report a violation to backend
  // -----------------------------------------------------------------------
  const saveViolation = useCallback((payload: ViolationPayload) => {
    if (!userId || !attemptId) return;
    const backendViolationType =
      payload.violation_type === 'TAB_SWITCH'       ? 'tab_change'        :
      payload.violation_type === 'SYSTEM_FOCUS_LOST' ? 'focus_loss'        :
      payload.violation_type === 'FACE_AWAY'         ? 'face_away'         :
      payload.violation_type === 'NO_FACE'           ? 'no_face'           :
      payload.violation_type === 'WINDOW_RESIZE'     ? 'window_resize'     :
      payload.violation_type === 'FULLSCREEN_EXIT'   ? 'fullscreen_exit'   :
      payload.violation_type === 'PICTURE_IN_PICTURE'? 'picture_in_picture':
      payload.violation_type === 'CLIPBOARD_ATTEMPT' ? 'copy_attempt'      :
      payload.violation_type === 'AUTOMATION_DETECTED' ? 'automation_detected' :
      'keyboard_shortcut';


    try {
      queueIntegrityEvent(userId, {
        attemptId,
        body: {
          ...payload,
          violation_type: backendViolationType,
          detectionMethod: payload.violation_type === 'FACE_AWAY' || payload.violation_type === 'NO_FACE'
            ? 'camera_face_detection' : 'browser_event',
        },
      });
      unqueuedReports.current.delete(payload.event_id);
      setViolationWriteError(unqueuedReports.current.size ? 'Some reports are not saved locally. Keep this tab open and retry.' : null);
    } catch {
      unqueuedReports.current.set(payload.event_id, payload);
      setViolationWriteError('This monitoring report could not be saved locally. Keep this tab open, allow browser storage, and retry.');
    }
  }, [userId, attemptId]);

  const reportViolation = useCallback(async (payload: ViolationPayload) => {
    if (!quizData || submittingRef.current) return;
    const now = Date.now();
    const lastReportedAt = lastViolationAtRef.current[payload.violation_type] || 0;
    if (now - lastReportedAt < 1_200) return;
    lastViolationAtRef.current[payload.violation_type] = now;
    setWarningMessage(payload.alert_message);
    setShowWarning(true);
    setTimeout(() => setShowWarning(false), 2000);
    // Persist before any network call; the app-level sender survives routing.
    saveViolation(payload);
  }, [quizData, saveViolation]);

  useEffect(() => {
    const confirmed = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.attemptId !== attemptId || submittingRef.current) return;
      if (detail.result?.autoSubmitted || detail.result?.alreadySubmitted) {
        submittingRef.current = true;
        setSubmitting(true);
        sessionStorage.removeItem('currentQuiz');
        if (detail.result.autoSubmitted) toast.error('Exam automatically submitted at the configured monitoring threshold.');
        navigate(`/quiz/teacher-results/${attemptId}`);
      }
    };
    window.addEventListener(INTEGRITY_SAVED, confirmed);
    return () => window.removeEventListener(INTEGRITY_SAVED, confirmed);
  }, [attemptId, navigate]);

  const enterSecureMode = useCallback(async () => {
    if (typeof document.documentElement.requestFullscreen !== 'function') {
      setSecureModeReady(true);
      return;
    }
    try {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      fullscreenEnteredRef.current = true;
      viewportBaselineRef.current = {
        width: window.innerWidth,
        height: window.innerHeight,
        area: window.innerWidth * window.innerHeight,
      };
      setSecureModeReady(true);
    } catch {
      toast.error('Secure fullscreen is required to continue this exam.');
    }
  }, []);

  // -----------------------------------------------------------------------
  // Browser anti-cheat event listeners
  // -----------------------------------------------------------------------
  useEffect(() => {
    // Save as soon as the page is hidden. Waiting until it becomes visible
    // loses the report if the student leaves the tab or closes the browser.
    let visibilityTimer: ReturnType<typeof setTimeout>;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        violationCooldownRef.current = true; // block blur handler
        clearTimeout(visibilityTimer);
        if (!tabHiddenRef.current) {
          tabHiddenRef.current = true;
          void reportViolation(createViolationPayload(
            'TAB_SWITCH',
            'Exam tab became hidden',
            { focusState: 'document_hidden' },
          ));
        }
        return;
      }
      if (document.visibilityState === 'visible') {
        tabHiddenRef.current = false;
        focusLossEpisodeRef.current = false;
        visibilityTimer = setTimeout(() => { violationCooldownRef.current = false; }, 500);
      }
    };

    // Window blur is a focus signal, not evidence of any particular app.
    // A 300 ms debounce avoids double-counting with visibilitychange
    let blurTimer: ReturnType<typeof setTimeout>;
    const handleBlur = () => {
      if (violationCooldownRef.current) return;
      blurTimer = setTimeout(() => {
        if (document.visibilityState === 'visible' && !violationCooldownRef.current && !focusLossEpisodeRef.current) {
          focusLossEpisodeRef.current = true;
          reportViolation(createViolationPayload(
            'SYSTEM_FOCUS_LOST',
            'Browser window focus changed',
            { focusState: 'window_blur' },
          ));
        }
      }, 300);
    };
    const handleFocus = () => {
      clearTimeout(blurTimer);
      focusLossEpisodeRef.current = false;
    };

    // Restricted keys
    const handleRestrictedKeys = (e: KeyboardEvent) => {
      let keyName = '';
      if (e.key === 'Meta' || e.key === 'OS') keyName = 'Windows/Meta key';
      else if (e.altKey && e.key === 'Tab')    keyName = 'Alt+Tab';
      else if (e.key === 'PrintScreen')         keyName = 'PrintScreen';
      else if (e.key === 'F12')                  keyName = 'F12 developer tools';
      else if ((e.ctrlKey || e.metaKey) && ['l', 't', 'n', 'w', 'r', 'u'].includes(e.key.toLowerCase())) {
        keyName = `${e.ctrlKey ? 'Ctrl' : 'Meta'}+${e.key.toUpperCase()}`;
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'j', 'c', 'n'].includes(e.key.toLowerCase())) {
        keyName = `${e.ctrlKey ? 'Ctrl' : 'Meta'}+Shift+${e.key.toUpperCase()}`;
      }
      if (!keyName) return;
      e.preventDefault();
      reportViolation(createViolationPayload('RESTRICTED_KEY', 'Restricted Key Violation', { keyName }));
    };

    const handleClipboard = (event: ClipboardEvent) => {
      event.preventDefault();
      reportViolation(createViolationPayload('CLIPBOARD_ATTEMPT', 'Clipboard access blocked'));
    };

    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      reportViolation(createViolationPayload('RESTRICTED_KEY', 'Right-click menu blocked', { keyName: 'Context menu' }));
    };

    const handleFullscreenChange = () => {
      if (document.fullscreenElement) {
        fullscreenEnteredRef.current = true;
        setSecureModeReady(true);
        viewportBaselineRef.current = {
          width: window.innerWidth,
          height: window.innerHeight,
          area: window.innerWidth * window.innerHeight,
        };
        return;
      }
      if (fullscreenEnteredRef.current && !submitting) {
        setSecureModeReady(false);
        reportViolation(createViolationPayload('FULLSCREEN_EXIT', 'Secure fullscreen exited'));
      }
    };

    let resizeTimer: ReturnType<typeof setTimeout>;
    const handleResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const baseline = viewportBaselineRef.current;
        const currentArea = window.innerWidth * window.innerHeight;
        const compactViewport =
          window.innerWidth < baseline.width * 0.85 ||
          window.innerHeight < baseline.height * 0.85 ||
          currentArea < baseline.area * 0.75 ||
          window.outerWidth < window.screen.availWidth * 0.82 ||
          window.outerHeight < window.screen.availHeight * 0.82;

        if (compactViewport && !resizeEpisodeRef.current) {
          resizeEpisodeRef.current = true;
          reportViolation(createViolationPayload(
            'WINDOW_RESIZE',
            'Suspicious small or side-by-side window detected',
            { focusState: 'viewport_compromised' },
          ));
        } else if (!compactViewport) {
          resizeEpisodeRef.current = false;
        }
      }, 600);
    };

    const handlePictureInPicture = () => {
      reportViolation(createViolationPayload('PICTURE_IN_PICTURE', 'Document Picture-in-Picture entered'));
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('keydown', handleRestrictedKeys);
    document.addEventListener('copy', handleClipboard);
    document.addEventListener('cut', handleClipboard);
    document.addEventListener('paste', handleClipboard);
    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('enterpictureinpicture', handlePictureInPicture as EventListener);
    window.addEventListener('resize', handleResize);

    if ((window.screen as Screen & { isExtended?: boolean }).isExtended) {
      reportViolation(createViolationPayload(
        'WINDOW_RESIZE',
        'Multiple-display environment detected',
        { focusState: 'extended_display' },
      ));
    }

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('keydown', handleRestrictedKeys);
      document.removeEventListener('copy', handleClipboard);
      document.removeEventListener('cut', handleClipboard);
      document.removeEventListener('paste', handleClipboard);
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('enterpictureinpicture', handlePictureInPicture as EventListener);
      window.removeEventListener('resize', handleResize);
      clearTimeout(blurTimer);
      clearTimeout(resizeTimer);
      clearTimeout(visibilityTimer);
    };
  }, [createViolationPayload, reportViolation, submitting]);

  // Extensions cannot be reliably identified by a web page (and attempting
  // to do so causes false positives). We do record clear browser automation
  // signals, which a teacher can review alongside the other integrity events.
  useEffect(() => {
    const userAgent = navigator.userAgent;
    if (navigator.webdriver || /HeadlessChrome|PhantomJS|selenium/i.test(userAgent)) {
      reportViolation(createViolationPayload(
        'AUTOMATION_DETECTED',
        'Automated or modified browser environment detected',
        { focusState: 'automation_signal' },
      ));
    }
  }, [createViolationPayload, reportViolation]);

  // Disable text selection during quiz
  useEffect(() => {
    document.body.style.userSelect = 'none';
    (document.body.style as any).webkitUserSelect = 'none';
    return () => {
      document.body.style.userSelect = '';
      (document.body.style as any).webkitUserSelect = '';
    };
  }, []);

  // -----------------------------------------------------------------------
  // Teacher-code attempts are always recovered from the server. Session
  // storage only remembers the currently viewed question as a convenience;
  // it never supplies questions, answers, or a new timer.
  // -----------------------------------------------------------------------
  const updateServerClock = useCallback((serverNow?: string) => {
    const serverTime = serverNow ? Date.parse(serverNow) : Number.NaN;
    if (!Number.isNaN(serverTime)) setServerClockOffsetMs(serverTime - Date.now());
  }, []);

  const navigateToResults = useCallback(() => {
    if (!attemptId) return;
    submittingRef.current = true;
    setSubmitting(true);
    sessionStorage.removeItem('currentQuiz');
    sessionStorage.removeItem(`currentExamQuestion:${attemptId}`);
    navigate(`/quiz/teacher-results/${attemptId}`);
  }, [attemptId, navigate]);

  const setAnswerAt = useCallback((questionIndex: number, selectedAnswer: number | string) => {
    const next = { ...selectedAnswersRef.current, [questionIndex]: selectedAnswer };
    selectedAnswersRef.current = next;
    setSelectedAnswers(next);
  }, []);

  // Every answer change is written to this device first (IndexedDB), then
  // the sync queue sends it. A slow or missing connection never loses it.
  const persistAnswer = useCallback(async (pending: PendingAnswer): Promise<boolean> => {
    const store = storeRef.current;
    const sync = syncRef.current;
    if (!attemptId || !store || !sync) return false;
    setSavingLocally(true);
    try {
      const saved = await store.recordAnswer(pending.questionId, pending.questionIndex, pending.selectedAnswer);
      savedAnswersRef.current[pending.questionIndex] = pending.selectedAnswer;
      answerSeqByIndexRef.current[pending.questionIndex] = saved.seq;
      setAnswerWriteError(null);
      channelRef.current?.postMessage({
        type: 'answer', tabId: tabIdRef.current, questionIndex: pending.questionIndex, value: pending.selectedAnswer, seq: saved.seq,
      } satisfies ExamTabMessage);
      void sync.flush();
      return true;
    } catch {
      // Device storage refused the write (e.g. quota). Fall back to sending
      // the answer directly so it is still saved while the server is reachable.
      setStorageDurable(false);
      try {
        await api.post(`/quizzes/attempt/${attemptId}/answer`, {
          questionId: pending.questionId,
          selectedAnswer: pending.selectedAnswer,
        });
        savedAnswersRef.current[pending.questionIndex] = pending.selectedAnswer;
        setAnswerWriteError(null);
        return true;
      } catch (error: any) {
        setAnswerWriteError(apiErrorMessage(error, 'This answer could not be saved on this device or on the server. Keep this tab open and try again.'));
        return false;
      }
    } finally {
      setSavingLocally(false);
    }
  }, [attemptId]);

  const flushShortAnswer = useCallback(async (questionIndex = currentQuestionIndexRef.current) => {
    if (shortAnswerSaveRef.current) {
      clearTimeout(shortAnswerSaveRef.current);
      shortAnswerSaveRef.current = null;
    }
    const data = quizDataRef.current;
    const question = data?.quiz.questions[questionIndex];
    const selectedAnswer = selectedAnswersRef.current[questionIndex];
    if (!question || !isShortAnswerQuestion(question) || typeof selectedAnswer !== 'string'
      || savedAnswersRef.current[questionIndex] === selectedAnswer) {
      return true;
    }
    return persistAnswer({ questionId: question._id, questionIndex, selectedAnswer });
  }, [persistAnswer]);

  // Apply an attempt (from the server, merged with this device's unsent
  // changes, or from this device alone while offline) to the page.
  const applyAttemptRecord = useCallback((record: OfflineExamRecord) => {
    const quiz = record.quiz as QuizData['quiz'];
    const restoredAnswers: Record<number, number | string> = {};
    const seqs: Record<number, number> = {};
    quiz.questions.forEach((question, index) => {
      const saved = record.answers[question._id];
      if (saved && saved.status !== 'rejected') {
        restoredAnswers[index] = saved.value;
        seqs[index] = saved.seq;
      }
    });
    selectedAnswersRef.current = restoredAnswers;
    savedAnswersRef.current = { ...restoredAnswers };
    answerSeqByIndexRef.current = seqs;
    setAnswerWriteError(null);
    setSelectedAnswers(restoredAnswers);
    questionDeadlinesRef.current = record.questionStates || {};
    setQuestionDeadlines(record.questionStates || {});
    setServerClockOffsetMs(record.serverClockOffsetMs);
    const storedIndex = Number(sessionStorage.getItem(`currentExamQuestion:${record.attemptId}`));
    const initialIndex = Number.isInteger(storedIndex) && storedIndex >= 0 && storedIndex < quiz.questions.length
      ? storedIndex
      : Math.min(Math.max(0, record.currentIndex), quiz.questions.length - 1);
    currentQuestionIndexRef.current = initialIndex;
    setCurrentQuestionIndex(initialIndex);
    setQuizData({ attemptId: record.attemptId, quiz, code: '' });
  }, []);

  // -----------------------------------------------------------------------
  // Offline store and answer sync for this attempt and student.
  // -----------------------------------------------------------------------
  useEffect(() => {
    if (!attemptId || !userId) return;
    const { kv, durable } = createExamKeyValue();
    setStorageDurable(durable);
    void purgeStaleOfflineExams(kv).catch(() => undefined);
    const store = new ExamOfflineStore(kv, userId, attemptId, safeLocalStorage());
    const activateForSync = async (questionId: string) => {
      const response = await api.post(`/quizzes/attempt/${attemptId}/activate`, { questionId });
      const result = response.data?.data;
      if (result?.status === 'in-progress' && typeof result.deadlineAt === 'string') {
        await store.setQuestionState(questionId, { activatedAt: result.activatedAt, deadlineAt: result.deadlineAt });
      }
      return result;
    };
    const sync = new ExamAnswerSync(store, {
      send: async (answer) => {
        const post = () => api.post(`/quizzes/attempt/${attemptId}/answer`, {
          questionId: answer.questionId,
          selectedAnswer: answer.value,
          clientSeq: answer.seq,
          clientUpdateId: answer.updateId,
        });
        let response: any;
        try {
          response = await post();
        } catch (error: any) {
          if (isNetworkFailure(error)) setOnline(false);
          // Whole-exam timing lets a student answer a question first opened
          // while offline; the server opens it now with the exam's original
          // deadline, then the answer is checked against that deadline.
          if (error?.response?.status === 400 && /not been activated/i.test(apiErrorMessage(error, ''))) {
            const activated = await activateForSync(answer.questionId);
            if (activated?.status && activated.status !== 'in-progress') return { kind: 'closed' };
            response = await post();
          } else {
            throw error;
          }
        }
        setOnline(true);
        const result = response.data?.data || {};
        if (result.status && result.status !== 'in-progress') return { kind: 'closed' };
        return { kind: 'confirmed', confirmedSeq: typeof result.confirmedSeq === 'number' ? result.confirmedSeq : null };
      },
      submit: async () => {
        try {
          await api.post(`/quizzes/${attemptId}/submit-all`, { answers: [] });
        } catch (error) {
          if (isNetworkFailure(error)) setOnline(false);
          throw error;
        }
        setOnline(true);
        return { kind: 'done' };
      },
      onChange: (snapshot) => setSyncState(snapshot),
      withLock: typeof navigator !== 'undefined' && navigator.locks?.request
        ? async (fn) => Boolean(await navigator.locks.request(`eraedu-exam-sync:${attemptId}`, { ifAvailable: true }, async (lock) => {
          if (!lock) return false;
          await fn();
          return true;
        }))
        : undefined,
    });
    storeRef.current = store;
    syncRef.current = sync;
    closedHandledRef.current = false;
    setStoreGeneration(value => value + 1);
    void registerExamOfflineShell();
    return () => {
      sync.stop();
      if (storeRef.current === store) storeRef.current = null;
      if (syncRef.current === sync) syncRef.current = null;
    };
  }, [attemptId, userId]);

  // The server closed the attempt (confirmed submission, expiry, or another
  // tab submitted): drop this device's copy and show the results.
  useEffect(() => {
    if (!syncState?.closed || closedHandledRef.current) return;
    closedHandledRef.current = true;
    if (syncState.submission === 'confirmed') {
      toast.success(
        automaticSubmitRef.current
          ? 'Time expired — your saved answers have been submitted for teacher grading.'
          : 'Exam submitted successfully! Your teacher will grade your answers.',
      );
    }
    channelRef.current?.postMessage({ type: 'closed', tabId: tabIdRef.current } satisfies ExamTabMessage);
    void storeRef.current?.remove().catch(() => undefined);
    navigateToResults();
  }, [navigateToResults, syncState]);

  // Connection changes: resend at once when it returns; count down retries.
  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      void syncRef.current?.retryNow();
      setActivationRetry(value => value + 1);
      if (!useAuthStore.getState().user) void useAuthStore.getState().checkAuth();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    const tick = window.setInterval(() => setStatusNow(Date.now()), 1000);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      window.clearInterval(tick);
    };
  }, []);

  // Same exam in several tabs: detect it, share answers, and close together.
  // Tabs cannot change a deadline; every deadline comes from the server.
  useEffect(() => {
    if (!attemptId || typeof BroadcastChannel === 'undefined') return;
    const tabId = tabIdRef.current;
    const channel = new BroadcastChannel(`eraedu-exam:${attemptId}`);
    channelRef.current = channel;
    const peers = new Set<string>();
    channel.onmessage = (event: MessageEvent) => {
      const message = event.data;
      if (!isTabMessage(message) || message.tabId === tabId) return;
      if (message.type === 'hello' || message.type === 'here') {
        peers.add(message.tabId);
        setOtherTabOpen(true);
        if (message.type === 'hello') channel.postMessage({ type: 'here', tabId } satisfies ExamTabMessage);
      } else if (message.type === 'bye') {
        peers.delete(message.tabId);
        setOtherTabOpen(peers.size > 0);
      } else if (message.type === 'answer') {
        const known = answerSeqByIndexRef.current[message.questionIndex] ?? -1;
        if (message.seq > known) {
          answerSeqByIndexRef.current[message.questionIndex] = message.seq;
          savedAnswersRef.current[message.questionIndex] = message.value;
          const next = { ...selectedAnswersRef.current, [message.questionIndex]: message.value };
          selectedAnswersRef.current = next;
          setSelectedAnswers(next);
        }
        void syncRef.current?.refreshCounts();
      } else if (message.type === 'activated') {
        const next = { ...questionDeadlinesRef.current, [message.questionId]: { activatedAt: message.activatedAt, deadlineAt: message.deadlineAt } };
        questionDeadlinesRef.current = next;
        setQuestionDeadlines(next);
      } else if (message.type === 'closed') {
        closedHandledRef.current = true;
        navigateToResults();
      }
    };
    channel.postMessage({ type: 'hello', tabId } satisfies ExamTabMessage);
    const sayBye = () => channel.postMessage({ type: 'bye', tabId } satisfies ExamTabMessage);
    window.addEventListener('pagehide', sayBye);
    return () => {
      sayBye();
      window.removeEventListener('pagehide', sayBye);
      channel.close();
      if (channelRef.current === channel) channelRef.current = null;
    };
  }, [attemptId, navigateToResults]);

  useEffect(() => {
    if (!attemptId) {
      navigate('/dashboard/student/join-quiz');
      return;
    }
    if (!storeGeneration) return;
    let cancelled = false;
    const loadAttempt = async () => {
      setLoadError(null);
      setQuizData(null);
      const store = storeRef.current;
      try {
        // A signed-out offline session never calls the server; it waits for
        // the account check to succeed when the connection returns.
        if (!authUserId) throw Object.assign(new Error('Offline'), { offlineSession: true });
        const response = await api.get(`/quizzes/attempt/${attemptId}/active`);
        const active = response.data?.data as ActiveTeacherAttempt | undefined;
        if (cancelled) return;
        if (!active?.attemptId || !active.status) throw new Error('Invalid exam response');
        setOnline(true);
        if (active.status !== 'in-progress') {
          await store?.remove().catch(() => undefined);
          navigateToResults();
          return;
        }
        if (!active.quiz?.questions?.length) throw new Error('The exam has no usable questions');
        const serverTime = active.serverNow ? Date.parse(active.serverNow) : Number.NaN;
        const offset = Number.isNaN(serverTime) ? 0 : serverTime - Date.now();
        let record: OfflineExamRecord | null = null;
        if (store) {
          try {
            record = await store.reconcileWithServer({
              quiz: active.quiz,
              questionStates: active.questionStates,
              savedAnswers: active.savedAnswers,
              answerVersions: active.answerVersions,
              serverClockOffsetMs: offset,
            });
          } catch {
            setStorageDurable(false);
          }
        }
        if (cancelled) return;
        if (!record) {
          // Device storage unavailable: run from the server copy only.
          const answers: OfflineExamRecord['answers'] = {};
          active.quiz.questions.forEach((question, index) => {
            const saved = active.savedAnswers?.[question._id];
            if (saved !== undefined) {
              answers[question._id] = { questionId: question._id, questionIndex: index, value: saved, seq: 0, updateId: 'server', status: 'synced' };
            }
          });
          record = {
            version: 1, attemptId: active.attemptId, userId: userId || '', savedAt: Date.now(),
            quiz: active.quiz as OfflineExamRecord['quiz'], questionStates: active.questionStates || {},
            serverClockOffsetMs: offset, currentIndex: 0, lastSeq: 0, answers,
          };
        }
        applyAttemptRecord(record);
        if (record.submission) {
          automaticSubmitRef.current = record.submission.automatic;
          submittingRef.current = true;
          setSubmitting(true);
          void syncRef.current?.requestSubmission(record.submission.automatic);
        } else {
          void syncRef.current?.flush();
        }
      } catch (error: any) {
        if (cancelled) return;
        if ((isNetworkFailure(error) || error?.offlineSession) && store) {
          // Offline refresh, crash recovery, or reopening without a connection:
          // continue from this device's copy. Deadlines in it came from the
          // server, so no time is added.
          const record = await store.load().catch(() => null);
          if (cancelled) return;
          if (record) {
            setOnline(false);
            applyAttemptRecord(record);
            await syncRef.current?.refreshCounts();
            if (record.submission) {
              automaticSubmitRef.current = record.submission.automatic;
              submittingRef.current = true;
              setSubmitting(true);
              void syncRef.current?.requestSubmission(record.submission.automatic);
            }
            return;
          }
        }
        setLoadError(apiErrorMessage(error, 'Could not load this exam. Please retry.'));
      }
    };
    void loadAttempt();
    return () => { cancelled = true; };
  }, [applyAttemptRecord, attemptId, authUserId, loadRetry, navigate, navigateToResults, storeGeneration, userId]);

  useEffect(() => {
    if (!quizData || !attemptId) return;
    sessionStorage.setItem(`currentExamQuestion:${attemptId}`, String(currentQuestionIndex));
    void storeRef.current?.setCurrentIndex(currentQuestionIndex).catch(() => undefined);
  }, [attemptId, currentQuestionIndex, quizData]);

  // Keep the last known server clock offset so a refresh while offline still
  // counts down against the server's deadline, not a fresh local guess.
  useEffect(() => {
    if (!quizData) return;
    void storeRef.current?.setServerClockOffset(serverClockOffsetMs).catch(() => undefined);
  }, [quizData, serverClockOffsetMs]);

  const activeQuestion = quizData?.quiz.questions[currentQuestionIndex];
  const activeQuestionId = activeQuestion?._id;
  const activeDeadline = activeQuestionId ? questionDeadlines[activeQuestionId]?.deadlineAt : undefined;

  // Activating a question is idempotent. The server returns its original
  // deadline after a refresh, question switch, or second-tab request.
  useEffect(() => {
    if (!attemptId || !activeQuestionId || !quizData || !secureModeReady || submitting) return;
    let cancelled = false;
    const activate = async () => {
      setActivatingQuestion(true);
      setActivationError(null);
      try {
        // Signed-out offline session: wait for the account check to pass.
        if (!authUserId) throw Object.assign(new Error('Offline'), { offlineSession: true });
        const response = await api.post(`/quizzes/attempt/${attemptId}/activate`, { questionId: activeQuestionId });
        const result = response.data?.data;
        if (cancelled) return;
        setOnline(true);
        setWaitingForConnection(false);
        updateServerClock(result?.serverNow);
        if (!result || result.status !== 'in-progress') {
          void storeRef.current?.remove().catch(() => undefined);
          navigateToResults();
          return;
        }
        if (result.questionId !== activeQuestionId || typeof result.deadlineAt !== 'string') {
          throw new Error('The server did not return a valid question deadline.');
        }
        setQuestionDeadlines(current => ({
          ...current,
          [activeQuestionId]: { activatedAt: result.activatedAt, deadlineAt: result.deadlineAt },
        }));
        void storeRef.current?.setQuestionState(activeQuestionId, { activatedAt: result.activatedAt, deadlineAt: result.deadlineAt })
          .catch(() => undefined);
        channelRef.current?.postMessage({
          type: 'activated', tabId: tabIdRef.current, questionId: activeQuestionId, activatedAt: result.activatedAt, deadlineAt: result.deadlineAt,
        } satisfies ExamTabMessage);
      } catch (error: any) {
        if (cancelled) return;
        if (isNetworkFailure(error) || error?.offlineSession) {
          setOnline(false);
          const known = questionDeadlinesRef.current[activeQuestionId]?.deadlineAt;
          if (known) {
            // Already opened before: its original server deadline still applies.
            setWaitingForConnection(false);
          } else if (quizDataRef.current?.quiz.timingMode === 'overall') {
            // Whole-exam timing: every question shares the exam deadline the
            // server already issued, so the student can keep working offline.
            const examDeadline = Object.values(questionDeadlinesRef.current)
              .map(state => state.deadlineAt)
              .find((deadline): deadline is string => typeof deadline === 'string');
            if (examDeadline) {
              setQuestionDeadlines(current => ({ ...current, [activeQuestionId]: { deadlineAt: examDeadline } }));
              setWaitingForConnection(false);
            } else {
              setWaitingForConnection(true);
            }
          } else {
            // Individual timing: the question's clock starts only when the
            // server opens it, so it stays closed (and costs no time) until
            // the connection returns.
            setWaitingForConnection(true);
          }
          return;
        }
        setActivationError(apiErrorMessage(error, 'Could not activate this question. Retry to continue.'));
      } finally {
        if (!cancelled) setActivatingQuestion(false);
      }
    };
    void activate();
    return () => { cancelled = true; };
  }, [activeQuestionId, activationRetry, attemptId, authUserId, navigateToResults, quizData, secureModeReady, submitting, updateServerClock]);

  // While a question waits for the connection, keep trying in the background.
  useEffect(() => {
    if (!waitingForConnection) return;
    const timer = window.setInterval(() => setActivationRetry(value => value + 1), 5000);
    return () => window.clearInterval(timer);
  }, [waitingForConnection]);

  // Derive elapsed time from the server deadline on every tick. A background
  // tab can delay this interval, but it cannot grant extra time on return.
  useEffect(() => {
    if (!activeDeadline) {
      setTimeLeft(0);
      return;
    }
    const updateRemaining = () => {
      const deadline = Date.parse(activeDeadline);
      const remaining = Number.isNaN(deadline)
        ? 0
        : Math.max(0, Math.ceil((deadline - (Date.now() + serverClockOffsetMs)) / 1000));
      setTimeLeft(remaining);
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 500);
    return () => window.clearInterval(timer);
  }, [activeDeadline, serverClockOffsetMs]);

  // The submission request is saved on this device first, then sent after
  // every saved answer. Offline, it waits and is sent when the connection
  // returns; the server makes repeated submissions harmless.
  const handleSubmitQuiz = useCallback(async (automatic = false) => {
    const data = quizDataRef.current;
    const sync = syncRef.current;
    if (!data || !attemptId || submittingRef.current) return;

    submittingRef.current = true;
    setSubmitting(true);
    automaticSubmitRef.current = automatic;
    await flushShortAnswer();
    if (sync) {
      try {
        await sync.requestSubmission(automatic);
        return;
      } catch {
        // Device storage failed; fall through to a direct submission.
      }
    }
    try {
      await api.post(`/quizzes/${attemptId}/submit-all`, { answers: [] });
      toast.success(
        automatic
          ? 'Time expired — your saved answers have been submitted for teacher grading.'
          : 'Exam submitted successfully! Your teacher will grade your answers.',
      );
      navigateToResults();
    } catch (error: any) {
      const message = apiErrorMessage(error, 'Failed to submit exam. Please try again or contact your teacher.');
      if (error?.response?.status === 409 && /already submitted|no longer active/i.test(message)) {
        navigateToResults();
        return;
      }
      toast.error(message);
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [attemptId, flushShortAnswer, navigateToResults]);

  const handleAutoNext = useCallback(async () => {
    const data = quizDataRef.current;
    const index = currentQuestionIndexRef.current;
    const question = data?.quiz.questions[index];
    const deadline = question ? questionDeadlines[question._id]?.deadlineAt : undefined;
    const deadlineKey = `${question?._id}:${deadline}`;
    if (!data || !question || !deadline || autoAdvancedDeadlineRef.current.has(deadlineKey) || submittingRef.current) return;
    autoAdvancedDeadlineRef.current.add(deadlineKey);

    // Flush a typed short response if possible, but a server deadline remains
    // authoritative and an unanswered short answer must never prevent timeout.
    await flushShortAnswer(index);
    if (data.quiz.timingMode === 'overall') {
      setTimeExpired(true);
      toast.error('Exam time is up. Submitting your saved answers for teacher grading...', { duration: 3000 });
      await handleSubmitQuiz(true);
      return;
    }
    if (index === data.quiz.questions.length - 1) {
      setTimeExpired(true);
      toast.error('Time is up for the last question. Submitting exam for teacher grading...', { duration: 3000 });
      await handleSubmitQuiz(true);
      return;
    }
    toast.error('Time is up. Moving to the next question.', { duration: 2000 });
    setCurrentQuestionIndex(index + 1);
  }, [flushShortAnswer, handleSubmitQuiz, questionDeadlines]);

  // Proactively flush typed short answers right before the question timer reaches 0
  // so work typed at the last second is safely stored before the deadline closes.
  useEffect(() => {
    if (submittingRef.current) return;
    if (timeLeft > 0 && timeLeft <= 2) {
      void flushShortAnswer(currentQuestionIndexRef.current);
    }
  }, [flushShortAnswer, timeLeft]);

  useEffect(() => {
    if (!activeQuestionId || !activeDeadline || activatingQuestion) return;
    const previous = previousTimerRef.current;
    // A revisit/refresh of an expired question stays at zero for review. Only
    // a visible countdown crossing the deadline automatically advances it.
    const expired = Date.parse(activeDeadline) <= Date.now() + serverClockOffsetMs;
    if (expired && previous?.questionId === activeQuestionId && previous.remaining > 0 && timeLeft === 0) {
      void handleAutoNext();
    }
    previousTimerRef.current = { questionId: activeQuestionId, remaining: expired ? 0 : timeLeft };
  }, [activeDeadline, activeQuestionId, activatingQuestion, handleAutoNext, serverClockOffsetMs, timeLeft]);

  const handleSelectAnswer = (questionIndex: number, optionIndex: number) => {
    const question = quizDataRef.current?.quiz.questions[questionIndex];
    if (!question || submittingRef.current || timeLeft === 0 || activatingQuestion) return;
    setAnswerAt(questionIndex, optionIndex);
    void persistAnswer({ questionId: question._id, questionIndex, selectedAnswer: optionIndex });
  };

  const handleTextAnswer = (questionIndex: number, value: string) => {
    const question = quizDataRef.current?.quiz.questions[questionIndex];
    if (!question || submittingRef.current || timeLeft === 0 || activatingQuestion) return;
    setAnswerAt(questionIndex, value);
    if (shortAnswerSaveRef.current) clearTimeout(shortAnswerSaveRef.current);
    shortAnswerSaveRef.current = setTimeout(() => {
      void flushShortAnswer(questionIndex);
    }, 300);
  };

  const moveToQuestion = useCallback(async (targetIndex: number) => {
    const data = quizDataRef.current;
    if (!data || submittingRef.current || activatingQuestion) return;
    const nextIndex = Math.min(data.quiz.questions.length - 1, Math.max(0, targetIndex));
    if (nextIndex === currentQuestionIndexRef.current) return;
    await flushShortAnswer(currentQuestionIndexRef.current);
    setCurrentQuestionIndex(nextIndex);
  }, [activatingQuestion, flushShortAnswer]);

  const handleNextQuestion = () => {
    void moveToQuestion(currentQuestionIndexRef.current + 1);
  };

  const handleJumpToQuestion = (targetIndex: number) => {
    void moveToQuestion(targetIndex);
  };


  const handleFaceViolation = useCallback((kind: 'face_away' | 'no_face') => {
    void reportViolation(createViolationPayload(
      kind === 'face_away' ? 'FACE_AWAY' : 'NO_FACE',
      kind === 'face_away' ? 'Face Away Violation' : 'No Face Detected Violation',
    ));
  }, [createViolationPayload, reportViolation]);

  const handleFaceAutoSubmit = useCallback(async () => {
    if (faceAutoSubmitRef.current || submittingRef.current) return;
    faceAutoSubmitRef.current = true;
    toast.error('Exam auto-submitted: You looked away for more than 60 seconds.', { duration: 5000 });
    await handleSubmitQuiz(true);
    if (!submittingRef.current) faceAutoSubmitRef.current = false;
  }, [handleSubmitQuiz]);

  if (!quizData) {
    return (
      <div className="app-workspace era-assessment min-h-screen flex items-center justify-center">
        <div className="text-center max-w-lg p-6">
          {loadError ? <>
            <p role="alert" className="text-red-700">{loadError}</p>
            <button type="button" onClick={() => setLoadRetry(value => value + 1)} className="mt-4 rounded bg-primary-700 px-4 py-2 text-white focus-visible:ring-4">Retry loading exam</button>
          </> : <>
            <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-primary-600 mx-auto" />
            <p className="mt-4 text-gray-600 text-sm">Loading exam...</p>
          </>}
        </div>
      </div>
    );
  }

  const currentQuestion = quizData.quiz.questions[currentQuestionIndex];
  const totalQuestions  = quizData.quiz.questions.length;
  const answeredCount   = Object.values(selectedAnswers).filter(answer => typeof answer === 'number' ? answer >= 0 : answer.trim().length > 0).length;
  const rejectedQuestionNumbers = (syncState?.rejected ?? [])
    .map(answer => quizData.quiz.questions.findIndex(question => question._id === answer.questionId) + 1)
    .filter(number => number > 0)
    .sort((a, b) => a - b);
  const canAnswer = !submitting && !activatingQuestion && !activationError && !waitingForConnection && secureModeReady
    && !!activeDeadline && Date.parse(activeDeadline) > Date.now() + serverClockOffsetMs && timeLeft > 0;

  return (
    <div className="app-workspace era-assessment min-h-screen bg-gray-50 select-none">
      {!secureModeReady && typeof document.documentElement.requestFullscreen === 'function' && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/90 p-4 backdrop-blur-xl">
          <div role="dialog" aria-modal="true" aria-labelledby="secure-mode-title" className="w-full max-w-md rounded-3xl border border-white/15 bg-white p-8 text-center shadow-2xl">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-100 text-emerald-700">
              <ShieldCheckIcon className="h-9 w-9" />
            </div>
            <h2 id="secure-mode-title" className="mt-5 text-2xl font-bold text-slate-950">Secure exam mode required</h2>
            <p className="mt-3 text-sm leading-6 text-slate-600">
              Continue in fullscreen. Exiting fullscreen, opening system overlays, shrinking the window, or using another app is recorded as a violation.
            </p>
            <button type="button" onClick={enterSecureMode} className="mt-6 w-full rounded-xl bg-emerald-600 px-5 py-3 font-semibold text-white shadow-lg transition hover:bg-emerald-700 focus:outline-none focus:ring-4 focus:ring-emerald-200">
              Enter secure fullscreen
            </button>
          </div>
        </div>
      )}

      {/* Face Detection Camera — only when the teacher enabled monitoring for this quiz */}
      {quizData?.quiz.cameraMonitoring !== false && (
        <Suspense fallback={null}>
          <FaceDetectionCamera
            enabled
            onViolation={handleFaceViolation}
            onAutoSubmit={handleFaceAutoSubmit}
          />
        </Suspense>
      )}

      {/* Violation Warning Banner */}
      {showWarning && (
        <div className="fixed top-0 left-0 right-0 bg-red-500 text-white py-3 px-4 z-50 flex items-center justify-center gap-2 animate-pulse">
          <ExclamationTriangleIcon className="h-5 w-5 flex-shrink-0" />
          <span className="font-medium">{warningMessage}</span>
        </div>
      )}
      {violationWriteError && (
        <div className="fixed top-14 left-0 right-0 bg-amber-600 text-white py-2 px-4 z-50 text-center text-sm">
          {violationWriteError}
          <button type="button" className="ml-3 underline focus-visible:ring-2" onClick={() => unqueuedReports.current.forEach(saveViolation)}>Retry saving reports</button>
        </div>
      )}

      {/* Header */}
      <div className="bg-white shadow-sm border-b sticky top-0 z-10">
        <div className="max-w-4xl mx-auto px-4 py-4">
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-lg font-semibold text-gray-900">{quizData.quiz.title}</h1>
              <p className="text-sm text-gray-500">
                Question {currentQuestionIndex + 1} of {totalQuestions}
                {typeof quizData.quiz.totalPoints === 'number' && quizData.quiz.totalPoints > 0 && (
                  <> · {quizData.quiz.totalPoints} {quizData.quiz.totalPoints === 1 ? 'point' : 'points'} total</>
                )}
              </p>
            </div>
            <div className={`flex items-center gap-2 px-4 py-2 rounded-lg ${
              timeLeft < 10 ? 'bg-red-100 text-red-700 animate-pulse' : 'bg-primary-100 text-primary-700'
            }`}>
              <ClockIcon className="h-5 w-5" />
              <span className="sr-only">{quizData.quiz.timingMode === 'overall' ? 'Exam time left' : 'Question time left'}</span>
              <span className="font-mono font-bold text-lg">{formatTime(timeLeft)}</span>
              <span className="text-xs font-medium">{quizData.quiz.timingMode === 'overall' ? 'exam' : 'question'}</span>
            </div>
          </div>

          {/* Progress bar */}
          <div className="mt-4 h-2 bg-gray-200 rounded-full overflow-hidden">
            <div
              className="h-full bg-primary-700 transition-all duration-300"
              style={{ width: `${((currentQuestionIndex + 1) / totalQuestions) * 100}%` }}
            />
          </div>
          <ExamSyncStatus
            online={online}
            savingLocally={savingLocally}
            sync={syncState}
            timeExpired={timeExpired || (quizData.quiz.timingMode === 'overall' && !!activeDeadline && timeLeft === 0)}
            submitting={submitting}
            storageDurable={storageDurable}
            otherTabOpen={otherTabOpen}
            now={statusNow}
            onRetry={() => void syncRef.current?.retryNow()}
          />
        </div>
      </div>

      {/* Question Card */}
      <div className="max-w-4xl mx-auto px-4 py-8">
        {activationError && <div role="alert" className="mb-4 rounded border border-red-200 bg-red-50 p-4 text-red-800">
          <p>{activationError}</p>
          <button type="button" onClick={() => setActivationRetry(value => value + 1)} className="mt-2 underline focus-visible:ring-2">Retry question activation</button>
        </div>}
        {answerWriteError && <div role="alert" className="mb-4 rounded border border-amber-300 bg-amber-50 p-4 text-amber-900">
          <p>{answerWriteError} Expired answers cannot be changed; only saved answers will be graded.</p>
        </div>}
        {rejectedQuestionNumbers.length > 0 && <div className="mb-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {rejectedQuestionNumbers.length === 1 ? 'An answer' : 'Some answers'} reached the server after the time had ended and {rejectedQuestionNumbers.length === 1 ? 'was' : 'were'} not accepted
          (question {rejectedQuestionNumbers.join(', ')}). Only answers the server accepted in time are graded.
        </div>}
        <p className="mb-3 text-sm text-gray-700">
          {activatingQuestion && !waitingForConnection ? 'Loading the original question deadline…' : activeDeadline && timeLeft === 0 ? 'This question has expired. Its saved answer is locked.' : 'Answers are saved on this device first, then sent to the server.'}
        </p>
        <div className="bg-white rounded-xl shadow-sm border p-6">
          <div className="mb-6 flex flex-wrap items-center gap-2">
            <span className={`inline-block px-3 py-1 rounded-full text-sm font-medium ${
              currentQuestion.difficulty === 'Easy'   ? 'bg-green-100 text-green-700'  :
              currentQuestion.difficulty === 'Medium' ? 'bg-yellow-100 text-yellow-700':
                                                        'bg-red-100 text-red-700'
            }`}>
              {currentQuestion.difficulty}
            </span>
            <span className="inline-block px-3 py-1 rounded-full text-sm font-medium bg-ink-100 text-ink-700">
              {isShortAnswerQuestion(currentQuestion) ? 'Short Question' : 'MCQ'}
            </span>
            <span className="inline-block px-3 py-1 rounded-full text-sm font-semibold bg-primary-50 text-primary-700">
              {currentQuestion.points && currentQuestion.points > 0 ? currentQuestion.points : 1}{' '}
              {(currentQuestion.points && currentQuestion.points > 0 ? currentQuestion.points : 1) === 1 ? 'point' : 'points'}
            </span>
          </div>

          {waitingForConnection ? (
            <div role="status" className="rounded-lg border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900">
              <p className="font-medium">Waiting for the connection to open this question.</p>
              <p className="mt-1">
                This question&apos;s timer starts only when the server opens it, so you are not losing any time.
                It opens automatically as soon as the connection returns. Your earlier answers are saved on this device.
              </p>
            </div>
          ) : (<>
          <h2 className="text-xl font-medium text-gray-900 mb-6">
            {currentQuestion.text}
          </h2>

          {isShortAnswerQuestion(currentQuestion) ? (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">Your Answer</label>
              <textarea
                disabled={!canAnswer}
                value={String(selectedAnswers[currentQuestionIndex] ?? '')}
                onChange={e => handleTextAnswer(currentQuestionIndex, e.target.value)}
                rows={4}
                className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                placeholder="Type your answer here"
              />
            </div>
          ) : (
            <div className="space-y-3">
              {currentQuestion.options.map((option, index) => (
                <button
                  key={index}
                  disabled={!canAnswer}
                  onClick={() => handleSelectAnswer(currentQuestionIndex, index)}
                  className={`w-full text-left p-4 rounded-lg border-2 transition-all ${
                    selectedAnswers[currentQuestionIndex] === index
                      ? 'border-primary-500 bg-primary-50'
                      : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <span className={`flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium ${
                      selectedAnswers[currentQuestionIndex] === index
                        ? 'bg-primary-500 text-white'
                        : 'bg-gray-100 text-gray-600'
                    }`}>
                      {String.fromCharCode(65 + index)}
                    </span>
                    <span className="text-gray-900">{option}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
          </>)}
        </div>

        {/* Proctoring notice */}
        <div className="mt-4 bg-yellow-50 border border-yellow-200 rounded-lg p-3 text-sm text-yellow-800">
          <ExclamationTriangleIcon className="h-4 w-4 inline mr-1" />
          This exam is monitored. All violations are recorded and shared with your teacher.
        </div>

        {/* Navigation */}
        <div className="mt-6 flex items-center justify-between">
          <button
            onClick={() => void moveToQuestion(currentQuestionIndex - 1)}
            disabled={currentQuestionIndex === 0 || submitting || activatingQuestion}
            className="px-4 py-2 text-gray-600 hover:text-gray-900 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Previous
          </button>

          {/* Question jump dots */}
          <div className="flex items-center gap-2 flex-wrap justify-center">
            {quizData.quiz.questions.map((_, index) => (
              <button
                key={index}
                disabled={submitting || activatingQuestion}
                onClick={() => handleJumpToQuestion(index)}
                className={`w-8 h-8 rounded-full text-sm font-medium transition-all ${
                  index === currentQuestionIndex
                    ? 'bg-primary-700 text-white'
                    : selectedAnswers[index] !== undefined
                    ? 'bg-green-100 text-green-700'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                {index + 1}
              </button>
            ))}
          </div>

          {currentQuestionIndex === totalQuestions - 1 ? (
            <button
              onClick={() => void handleSubmitQuiz()}
              disabled={submitting}
              className="px-6 py-2 bg-green-600 text-white rounded-lg font-medium hover:bg-green-700 disabled:opacity-50 flex items-center gap-2"
            >
              {submitting ? (
                <>
                  <span className="animate-spin h-4 w-4 border-2 border-white border-t-transparent rounded-full" />
                  Submitting...
                </>
              ) : (
                <>
                  <CheckCircleIcon className="h-5 w-5" />
                  Submit ({answeredCount}/{totalQuestions})
                </>
              )}
            </button>
          ) : (
            <button
              onClick={handleNextQuestion}
              disabled={submitting || activatingQuestion}
              className="px-4 py-2 bg-primary-700 text-white rounded-lg font-medium hover:bg-primary-800"
            >
              Next
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default QuizTakePage;
