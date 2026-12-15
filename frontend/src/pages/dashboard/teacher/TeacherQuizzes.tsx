import { useEffect, useRef, useState } from 'react';
import { DataTable, DurationInput, QuizOpeningConfirmationModal } from '../../../components/shared';
import api from '../../../services/api';
import { ExamSaveSession } from '../../../services/examSaveSession';
import {
  buildExamPayload,
  calculateTotalPoints,
  MAX_EXAM_MINUTES,
  MAX_QUESTION_SECONDS,
  MIN_QUESTION_SECONDS,
  type AssessmentQuestionType,
  type ExamTimingMode,
  type LateJoinPolicy,
} from '../../../services/questionAssessment';
import { downloadQuizMarks } from '../../../services/marksExport';
import { getErrorMessage } from '../../../utils/errorMessage';
import toast from 'react-hot-toast';
import {
  PlusIcon,
  MagnifyingGlassIcon,
  PencilIcon,
  TrashIcon,
  ClipboardDocumentIcon,
  CheckCircleIcon,
  ClockIcon,
  ArrowDownTrayIcon,
} from '@heroicons/react/24/outline';

interface Quiz {
  _id: string;
  title: string;
  description: string;
  courseId?: string;
  courseTitle?: string;
  questions: QuestionItem[];
  timeLimit?: number;
  timingMode?: ExamTimingMode;
  scheduledStart?: string;
  latePolicy?: LateJoinPolicy;
  joinDeadline?: string | null;
  cameraMonitoring?: boolean;
  createdAt: string;
  accessCode: string;
  className?: string;
  section?: string;
  totalMarks?: number;
  passingPercentage?: number;
  attemptsAllowed?: number;
  scheduledEnd?: string;
  shuffleQuestions?: boolean;
  randomOptions?: boolean;
  negativeMarking?: boolean;
  aiGenerated?: boolean;
  status?: string;
  violationLimit?: number;
}

interface TeacherCourse {
  _id: string;
  title: string;
}

interface BankQuestion {
  _id: string;
  text: string;
  questionType: string;
  topicId: string | null;
  topicName: string;
  courseId: string | null;
  createdBy: string;
  timeLimit: number;
  points?: number;
}

interface QuestionItem {
  text: string;
  questionType: AssessmentQuestionType;
  options: string[];
  correctAnswer: number;
  difficulty: string;
  explanation?: string;
  timeLimit: number; // in seconds
  points: number;
  answerText?: string;
}

const emptySchedule = {
  scheduledDate: '',
  scheduledHour: '12',
  scheduledMinute: '00',
  scheduledPeriod: 'AM' as 'AM' | 'PM',
};

const scheduleToFields = (value?: string) => {
  if (!value) return emptySchedule;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return emptySchedule;
  const hours = date.getHours();
  return {
    scheduledDate: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
    scheduledHour: String(hours % 12 || 12),
    scheduledMinute: String(date.getMinutes()).padStart(2, '0'),
    scheduledPeriod: hours >= 12 ? 'PM' as const : 'AM' as const,
  };
};

const emptyJoin = { joinDate: '', joinHour: '12', joinMinute: '00', joinPeriod: 'AM' as 'AM' | 'PM' };

const joinToFields = (value?: string | null) => {
  const fields = scheduleToFields(value || undefined);
  return { joinDate: fields.scheduledDate, joinHour: fields.scheduledHour, joinMinute: fields.scheduledMinute, joinPeriod: fields.scheduledPeriod };
};

const shortDateTime = (ms: number) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const LATE_JOIN_OPTIONS: ReadonlyArray<readonly [LateJoinPolicy, string, string]> = [
  ['fullDuration', 'Full Duration for Every Student', 'Each student gets the full exam time, starting when they click Start Exam.'],
  ['commonDeadline', 'Common Exam Deadline', 'Everyone finishes at the scheduled start + exam duration; late students get only the remaining time.'],
];

const selectClass = 'w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500';

function DateTimeFields({ label, date, hour, minute, period, onChange }: {
  label: string; date: string; hour: string; minute: string; period: 'AM' | 'PM';
  onChange: (field: 'date' | 'hour' | 'minute' | 'period', value: string) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1.5fr_0.7fr_0.7fr_0.7fr]">
      <input type="date" value={date} onChange={(e) => onChange('date', e.target.value)} aria-label={`${label} date`} className={selectClass} />
      <select value={hour} onChange={(e) => onChange('hour', e.target.value)} aria-label={`${label} hour`} className={selectClass}>
        {Array.from({ length: 12 }, (_, index) => index + 1).map((h) => <option key={h} value={h}>{h}</option>)}
      </select>
      <select value={minute} onChange={(e) => onChange('minute', e.target.value)} aria-label={`${label} minute`} className={selectClass}>
        {Array.from({ length: 60 }, (_, m) => String(m).padStart(2, '0')).map((m) => <option key={m} value={m}>:{m}</option>)}
      </select>
      <select value={period} onChange={(e) => onChange('period', e.target.value)} aria-label={`${label} AM or PM`} className={selectClass}>
        <option value="AM">AM</option>
        <option value="PM">PM</option>
      </select>
    </div>
  );
}

const scheduleToIso = (date: string, hour: string, minute: string, period: 'AM' | 'PM') => {
  if (!date) return null;
  const twelveHour = Number(hour);
  const hour24 = (twelveHour % 12) + (period === 'PM' ? 12 : 0);
  return new Date(`${date}T${String(hour24).padStart(2, '0')}:${minute}:00`).toISOString();
};

const normalizeStoredQuestion = (q: Partial<QuestionItem>): QuestionItem => {
  const isShort = q.questionType === 'shortAnswer' || !Array.isArray(q.options) || q.options.length === 0;
  const points = typeof q.points === 'number' && Number.isInteger(q.points) && q.points >= 1 && q.points <= 1000
    ? q.points
    : 1;
  return {
    text: q.text || '',
    questionType: isShort ? 'shortAnswer' : 'multipleChoice',
    options: isShort ? ['', '', '', ''] : [...(q.options || ['', '', '', ''])],
    correctAnswer: isShort ? 0 : (typeof q.correctAnswer === 'number' && q.correctAnswer >= 0 ? q.correctAnswer : 0),
    difficulty: q.difficulty || 'Medium',
    explanation: q.explanation || '',
    timeLimit: q.timeLimit || 60,
    points,
    answerText: q.answerText || '',
  };
};

const TeacherQuizzes = () => {
  const [quizzes, setQuizzes] = useState<Quiz[]>([]);
  const [teacherCourses, setTeacherCourses] = useState<TeacherCourse[]>([]);
  const [bankQuestions, setBankQuestions] = useState<BankQuestion[]>([]);
  const [bankError, setBankError] = useState<string | null>(null);
  const [bankLoading, setBankLoading] = useState(false);
  const [selectedBankIds, setSelectedBankIds] = useState<string[]>([]);
  const [bankTopicId, setBankTopicId] = useState('all');
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const saveSession = useRef(new ExamSaveSession());
  const questionCardRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [editingQuiz, setEditingQuiz] = useState<Quiz | null>(null);
  const [quizPendingOpen, setQuizPendingOpen] = useState<Quiz | null>(null);
  const [creatingCourse, setCreatingCourse] = useState(false);
  const [newCourseTitle, setNewCourseTitle] = useState('');
  const [creatingCourseLoading, setCreatingCourseLoading] = useState(false);
  const [downloadingQuizId, setDownloadingQuizId] = useState<string | null>(null);

  const handleDownloadQuizExcel = async (quiz: Quiz) => {
    setDownloadingQuizId(quiz._id);
    try {
      const result = await downloadQuizMarks(quiz._id, quiz.title, 'xlsx');
      if (result.rowCount === 0) {
        toast(`No completed student submissions found for "${quiz.title}" yet.`);
        return;
      }
      toast.success(`Downloaded "${quiz.title}" marks (Excel)!`);
    } catch (error: any) {
      toast.error(getErrorMessage(error, 'Failed to download quiz marks.'));
    } finally {
      setDownloadingQuizId(null);
    }
  };

  const createEmptyQuestion = (questionType: AssessmentQuestionType = 'multipleChoice'): QuestionItem => ({
    text: '',
    questionType,
    options: ['', '', '', ''],
    correctAnswer: 0,
    difficulty: 'Medium',
    explanation: '',
    timeLimit: 60,
    points: 1,
    answerText: '',
  });

  const [formData, setFormData] = useState({
    title: '',
    description: '',
    courseId: '',
    timeLimit: 0,
    timingMode: 'perQuestion' as ExamTimingMode,
    overallMinutes: 0,
    ...emptySchedule,
    ...emptyJoin,
    latePolicy: '' as LateJoinPolicy | '',
    cameraMonitoring: true,
    violationLimit: 3,
    questions: [createEmptyQuestion()] as QuestionItem[],
  });

  useEffect(() => {
    fetchQuizzes();
    fetchTeacherCourses();
    fetchBankQuestions();
  }, []);

  // Calculate total time whenever questions change
  useEffect(() => {
    const totalSeconds = formData.questions.reduce((sum, q) => sum + (q.timeLimit || 0), 0)
      + bankQuestions.filter((question) => selectedBankIds.includes(question._id)).reduce((sum, question) => sum + (question.timeLimit || 60), 0);
    const totalMinutes = Math.ceil(totalSeconds / 60);
    if (formData.timeLimit !== totalMinutes) {
      setFormData(prev => ({ ...prev, timeLimit: totalMinutes }));
    }
  }, [formData.questions, selectedBankIds, bankQuestions]);

  const selectCourse = (courseId: string) => {
    setFormData((current) => ({ ...current, courseId }));
    setSelectedBankIds([]);
    setBankTopicId('all');
  };

  const courseBankQuestions = bankQuestions.filter((question) => question.courseId === formData.courseId && question.topicId);
  const visibleBankQuestions = courseBankQuestions.filter((question) => bankTopicId === 'all' || question.topicId === bankTopicId);
  const selectedBankQuestionObjects = bankQuestions.filter((question) => selectedBankIds.includes(question._id));
  const totalExamPoints = calculateTotalPoints(formData.questions, editingQuiz ? [] : selectedBankQuestionObjects);
  const totalQuestionCount = formData.questions.length + (editingQuiz ? 0 : selectedBankIds.length);
  const mcqCount = formData.questions.filter((q) => q.questionType === 'multipleChoice').length
    + (editingQuiz ? 0 : selectedBankQuestionObjects.filter((q) => q.questionType === 'multipleChoice').length);
  const shortCount = totalQuestionCount - mcqCount;

  const fetchBankQuestions = async () => {
    setBankLoading(true);
    try {
      const response = await api.get('/courses/teacher/questions');
      setBankQuestions(response.data.data || []);
      setBankError(null);
    } catch (error) {
      setBankError(getErrorMessage(error, 'Question bank could not be loaded. Please try again.'));
    } finally {
      setBankLoading(false);
    }
  };

  const toggleBankQuestion = (id: string) => {
    const adding = !selectedBankIds.includes(id);
    const next = adding ? [...selectedBankIds, id] : selectedBankIds.filter((selected) => selected !== id);
    setSelectedBankIds(next);
    if (adding && formData.questions.length === 1 && !formData.questions[0].text.trim() && formData.questions[0].options.every((option) => !option.trim())) {
      setFormData((current) => ({ ...current, questions: [] }));
    } else if (!next.length && !formData.questions.length) {
      setFormData((current) => ({ ...current, questions: [createEmptyQuestion()] }));
    }
  };

  const fetchQuizzes = async () => {
    setLoading(true);
    try {
      const response = await api.get('/quizzes/teacher/my-quizzes');
      setQuizzes(response.data.data || []);
    } catch (error: any) {
      console.error('Error fetching exams:', error);
      toast.error(getErrorMessage(error, 'Failed to load exams.'));
      setQuizzes([]);
    } finally {
      setLoading(false);
    }
  };

  const fetchTeacherCourses = async () => {
    try {
      const response = await api.get('/courses/teacher/my-courses');
      setTeacherCourses(response.data.data || []);
    } catch (error) {
      console.error('Error fetching teacher courses:', error);
      toast.error(getErrorMessage(error, 'Failed to load your courses.'));
      setTeacherCourses([]);
    }
  };

  const createCourseInline = async () => {
    const title = newCourseTitle.trim();
    if (!title) {
      toast.error('Enter a course name first');
      return;
    }
    setCreatingCourseLoading(true);
    try {
      const response = await api.post('/courses', {
        title,
        description: `Learn ${title}`,
        category: 'Other',
        difficulty: 'Beginner',
        maxStudents: null,
      });
      const course = response.data.data;
      const entry = { _id: course._id || course.id, title: course.title };
      setTeacherCourses((previous) => [...previous, entry]);
      selectCourse(entry._id);
      setNewCourseTitle('');
      setCreatingCourse(false);
      toast.success('Course created and selected');
    } catch (error: any) {
      toast.error(getErrorMessage(error, 'Unable to create the course.'));
    } finally {
      setCreatingCourseLoading(false);
    }
  };

  const handleOpenModal = (quiz?: Quiz) => {
    if (saveSession.current.isSaving) return;
    saveSession.current.reset();
    setSelectedBankIds([]);
    setBankTopicId('all');
    fetchBankQuestions();
    if (quiz) {
      setEditingQuiz(quiz);
      setFormData({
        title: quiz.title,
        description: quiz.description,
        courseId: quiz.courseId || '',
        timeLimit: quiz.timeLimit || 0,
        timingMode: quiz.timingMode === 'overall' ? 'overall' : 'perQuestion',
        overallMinutes: quiz.timingMode === 'overall' && quiz.timeLimit ? quiz.timeLimit : 0,
        ...scheduleToFields(quiz.scheduledStart),
        ...joinToFields(quiz.joinDeadline),
        // Exams saved before this option keep their real behaviour: common deadline.
        latePolicy: quiz.scheduledStart ? (quiz.latePolicy || 'commonDeadline') : (quiz.latePolicy || ''),
        cameraMonitoring: quiz.cameraMonitoring !== false,
        violationLimit: quiz.violationLimit ?? 3,
        questions: quiz.questions.length > 0
          ? quiz.questions.map(normalizeStoredQuestion)
          : [createEmptyQuestion()],
      });
    } else {
      setEditingQuiz(null);
      setFormData({
        title: '',
        description: '',
        courseId: '',
        timeLimit: 0,
        timingMode: 'perQuestion',
        overallMinutes: 0,
        ...emptySchedule,
        ...emptyJoin,
        latePolicy: '',
        cameraMonitoring: true,
        violationLimit: 3,
        questions: [createEmptyQuestion()],
      });
    }
    setModalOpen(true);
  };

  const requestQuizOpen = (quiz: Quiz) => setQuizPendingOpen(quiz);

  const editSelectedQuiz = () => {
    if (!quizPendingOpen) return;
    const quiz = quizPendingOpen;
    setQuizPendingOpen(null);
    handleOpenModal(quiz);
  };

  const openSelectedQuiz = () => {
    if (!quizPendingOpen) return;
    const quiz = quizPendingOpen;
    setQuizPendingOpen(null);
    handleOpenModal(quiz);
  };

  const insertQuestionAfter = (afterIndex: number) => {
    const insertAt = Math.max(0, Math.min(afterIndex + 1, formData.questions.length));
    setFormData((prev) => {
      const nextQuestions = [...prev.questions];
      nextQuestions.splice(insertAt, 0, createEmptyQuestion());
      return { ...prev, questions: nextQuestions };
    });
    requestAnimationFrame(() => {
      const card = questionCardRefs.current[insertAt];
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };

  const addQuestion = () => {
    setFormData((prev) => ({
      ...prev,
      questions: [...prev.questions, createEmptyQuestion()],
    }));
  };

  const removeQuestion = (index: number) => {
    if (formData.questions.length <= 1 && !selectedBankIds.length) {
      toast.error('Exam must have at least one question');
      return;
    }
    const newQuestions = [...formData.questions];
    newQuestions.splice(index, 1);
    setFormData({ ...formData, questions: newQuestions });
  };

  const updateQuestion = (index: number, field: keyof QuestionItem, value: any) => {
    const newQuestions = [...formData.questions];
    const current = { ...newQuestions[index] };
    if (field === 'questionType') {
      current.questionType = value as AssessmentQuestionType;
      if (value === 'multipleChoice' && (!Array.isArray(current.options) || current.options.length < 2)) {
        current.options = ['', '', '', ''];
        current.correctAnswer = 0;
      }
    } else {
      (current as any)[field] = value;
    }
    newQuestions[index] = current;
    setFormData({ ...formData, questions: newQuestions });
  };

  const updateOption = (qIndex: number, oIndex: number, value: string) => {
    const newQuestions = [...formData.questions];
    const updatedOptions = [...newQuestions[qIndex].options];
    updatedOptions[oIndex] = value;
    newQuestions[qIndex] = { ...newQuestions[qIndex], options: updatedOptions };
    setFormData({ ...formData, questions: newQuestions });
  };

  const examDurationMinutes = formData.timingMode === 'overall' ? formData.overallMinutes : formData.timeLimit;
  const joiningExample = (() => {
    const start = Date.parse(scheduleToIso(formData.scheduledDate, formData.scheduledHour, formData.scheduledMinute, formData.scheduledPeriod) || '');
    const join = Date.parse(scheduleToIso(formData.joinDate, formData.joinHour, formData.joinMinute, formData.joinPeriod) || '');
    const minutes = examDurationMinutes;
    if (Number.isNaN(start) || !minutes) return '';
    if (formData.latePolicy === 'fullDuration') {
      return Number.isNaN(join) ? `Every student gets the full ${minutes} min from when they start.`
        : `Example: a student who joins at the last joining time (${shortDateTime(join)}) gets the full ${minutes} min and finishes by ${shortDateTime(join + minutes * 60_000)}.`;
    }
    if (formData.latePolicy === 'commonDeadline') {
      const end = start + minutes * 60_000;
      const late = Math.min(5, minutes - 1);
      return `Everyone finishes by ${shortDateTime(end)}.` + (late > 0
        ? ` Example: a student who joins ${late} min late gets ${minutes - late} min.` : '')
        + (!Number.isNaN(join) && join >= end ? ' The last joining time must be before this end time.' : '');
    }
    return '';
  })();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saveSession.current.isSaving) return;

    let submitData;
    try {
      submitData = buildExamPayload(
        {
          title: formData.title,
          description: formData.description,
          courseId: formData.courseId,
          scheduledStart: scheduleToIso(
            formData.scheduledDate,
            formData.scheduledHour,
            formData.scheduledMinute,
            formData.scheduledPeriod,
          ),
          latePolicy: formData.latePolicy,
          joinDeadline: scheduleToIso(formData.joinDate, formData.joinHour, formData.joinMinute, formData.joinPeriod),
          timingMode: formData.timingMode,
          overallMinutes: formData.overallMinutes,
          cameraMonitoring: formData.cameraMonitoring,
          violationLimit: formData.violationLimit,
          questions: formData.questions,
        },
        selectedBankIds,
        bankQuestions,
        Boolean(editingQuiz),
      );
    } catch (validationError: any) {
      toast.error(validationError.message || 'Please complete all required fields');
      return;
    }

    try {
      const result = await saveSession.current.submit(submitData, !editingQuiz, async key => {
        setSaving(true);
        try {
          return editingQuiz ? await api.put(`/quizzes/${editingQuiz._id}`, submitData)
            : await api.post('/quizzes', submitData, { headers: { 'Idempotency-Key': key } });
        } finally { setSaving(false); }
      });
      if (!result.started) return;
      toast.success(editingQuiz ? 'Exam updated successfully' : 'Exam created successfully');
      setModalOpen(false);
      fetchQuizzes();
    } catch (error: any) {
      console.error('Save Exam Error:', error);
      toast.error(getErrorMessage(error, 'Failed to save exam.'));
    }
  };

  const handleDelete = async (quiz: Quiz) => {
    if (!confirm(`Delete exam "${quiz.title}"?`)) return;

    try {
      await api.delete(`/quizzes/${quiz._id}`);
      toast.success('Exam deleted');
      setQuizzes(quizzes.filter((q) => q._id !== quiz._id));
    } catch (error) {
      toast.error(getErrorMessage(error, 'Failed to delete exam.'));
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    toast.success('Code copied to clipboard!');
  };

  const filteredQuizzes = quizzes.filter((quiz) =>
    quiz.title.toLowerCase().includes(searchTerm.toLowerCase())
  );

  const columns = [
    {
      key: 'title' as keyof Quiz,
      header: 'Exam',
      render: (quiz: Quiz) => (
        <div>
          <p className="font-medium text-gray-900">{quiz.title}</p>
          <p className="text-sm text-gray-500 line-clamp-1">{quiz.description}</p>
        </div>
      ),
    },
    {
      key: 'accessCode' as keyof Quiz,
      header: 'Access Code',
      render: (quiz: Quiz) => (
        <div className="flex items-center gap-2">
          <span className="font-mono font-bold text-lg text-primary-600 bg-primary-50 px-3 py-1 rounded-lg">
            {quiz.accessCode}
          </span>
          <button
            onClick={(event) => { event.stopPropagation(); copyToClipboard(quiz.accessCode); }}
            className="p-1 text-gray-400 hover:text-primary-600 transition-colors"
            title="Copy code"
          >
            <ClipboardDocumentIcon className="h-4 w-4" />
          </button>
        </div>
      ),
    },
    {
      key: 'courseTitle' as keyof Quiz,
      header: 'Course',
      render: (quiz: Quiz) => (
        <span className="text-gray-700">{quiz.courseTitle || 'General'}</span>
      ),
    },
    {
      key: 'questions' as keyof Quiz,
      header: 'Questions & Points',
      render: (quiz: Quiz) => {
        const list = quiz.questions || [];
        const points = quiz.totalMarks ?? calculateTotalPoints(list);
        const shorts = list.filter((q) => q.questionType === 'shortAnswer' || !q.options?.length).length;
        const mcqs = list.length - shorts;
        const mixLabel = mcqs > 0 && shorts > 0 ? 'Mixed' : shorts > 0 ? 'Short' : 'MCQ';
        return (
          <div className="text-sm">
            <span className="text-gray-700 font-medium">{list.length} {list.length === 1 ? 'question' : 'questions'}</span>
            <span className="text-gray-500"> · {points} {points === 1 ? 'pt' : 'pts'}</span>
            {list.length > 0 && (
              <span className="ml-1.5 inline-flex items-center rounded-full bg-primary-50 px-2 py-0.5 text-xs font-medium text-primary-700">
                {mixLabel}
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: 'timeLimit' as keyof Quiz,
      header: 'Time',
      render: (quiz: Quiz) => (
        <span className="text-gray-600">{quiz.timeLimit ? `${quiz.timeLimit} min` : 'Not set'}{quiz.timeLimit && quiz.timingMode === 'overall' ? ' (whole exam)' : ''}</span>
      ),
    },
    {
      key: 'scheduledStart' as keyof Quiz,
      header: 'Scheduled',
      render: (quiz: Quiz) => (
        quiz.scheduledStart ? (
          <span className="text-primary-600 text-sm">
            {new Date(quiz.scheduledStart).toLocaleString()}
            {quiz.joinDeadline && (
              <span className="block text-xs text-gray-500">
                Join until {shortDateTime(Date.parse(quiz.joinDeadline))} · {quiz.latePolicy === 'fullDuration' ? 'Full duration' : 'Common deadline'}
              </span>
            )}
          </span>
        ) : (
          <span className="text-gray-400 text-sm">Anytime</span>
        )
      ),
    },
    {
      key: '_id' as keyof Quiz,
      header: 'Actions',
      render: (quiz: Quiz) => {
        const isDownloading = downloadingQuizId === quiz._id;
        return (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isDownloading}
              onClick={(event) => { event.stopPropagation(); void handleDownloadQuizExcel(quiz); }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-primary-700 bg-primary-50 hover:bg-primary-100 rounded-lg transition-colors disabled:opacity-50"
              title="Download quiz marks as Excel (.xlsx)"
              aria-label={`Download Excel marks for ${quiz.title}`}
            >
              <ArrowDownTrayIcon className="h-4 w-4" />
              {isDownloading ? 'Exporting…' : 'Excel'}
            </button>
            <button
              onClick={(event) => { event.stopPropagation(); requestQuizOpen(quiz); }}
              className="p-1.5 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
              title="Edit"
            >
              <PencilIcon className="h-5 w-5" />
            </button>
            <button
              onClick={(event) => { event.stopPropagation(); handleDelete(quiz); }}
              className="p-1.5 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
              title="Delete"
            >
              <TrashIcon className="h-5 w-5" />
            </button>
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">My Exams</h1>
          <p className="text-sm text-gray-500 mt-1">Create exams and share them with students via code</p>
        </div>
        <button
          onClick={() => handleOpenModal()}
          className="inline-flex items-center gap-2 px-4 py-2 bg-primary-700 text-white rounded-lg font-medium hover:bg-primary-800 transition-colors"
        >
          <PlusIcon className="h-5 w-5" />
          Create Exam
        </button>
      </header>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
        <div className="relative">
          <MagnifyingGlassIcon className="h-5 w-5 text-gray-400 absolute left-3 top-1/2 transform -translate-y-1/2" />
          <input
            type="text"
            placeholder="Search exams..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
          />
        </div>
      </div>

      <div className="bg-white rounded-xl shadow-sm border border-gray-200">
        <DataTable
          columns={columns}
          data={filteredQuizzes}
          isLoading={loading}
          emptyMessage="No exams found. Click 'Create Exam' to create your first exam!"
          onRowClick={requestQuizOpen}
        />
      </div>

      <QuizOpeningConfirmationModal
        isOpen={Boolean(quizPendingOpen)}
        quiz={quizPendingOpen ? {
          title: quizPendingOpen.title,
          course: quizPendingOpen.courseTitle,
          className: quizPendingOpen.className,
          section: quizPendingOpen.section,
          questionCount: quizPendingOpen.questions?.length || 0,
          totalMarks: quizPendingOpen.totalMarks ?? calculateTotalPoints(quizPendingOpen.questions || []),
          timeLimit: quizPendingOpen.timeLimit,
          timingMode: quizPendingOpen.timingMode,
          passingPercentage: quizPendingOpen.passingPercentage,
          attemptsAllowed: quizPendingOpen.attemptsAllowed,
          startTime: quizPendingOpen.scheduledStart,
          endTime: quizPendingOpen.scheduledEnd,
          shuffleQuestions: quizPendingOpen.shuffleQuestions,
          randomOptions: quizPendingOpen.randomOptions,
          negativeMarking: quizPendingOpen.negativeMarking,
          aiGenerated: quizPendingOpen.aiGenerated,
          status: quizPendingOpen.status || (quizPendingOpen.scheduledStart ? 'Scheduled' : 'Draft'),
          violationLimit: quizPendingOpen.violationLimit ?? 3,
          questions: quizPendingOpen.questions,
        } : null}
        onClose={() => setQuizPendingOpen(null)}
        onEdit={editSelectedQuiz}
        onOpen={openSelectedQuiz}
      />

      {/* Create/Edit Quiz Modal */}
      {modalOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 overflow-y-auto">
          <div className="bg-white rounded-xl p-6 max-w-3xl w-full mx-4 my-8 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-semibold text-gray-900 mb-4">
              {editingQuiz ? 'Edit Exam' : 'Create Exam'}
            </h3>

            <form onSubmit={handleSubmit} className="space-y-6">
              <fieldset disabled={saving} className="space-y-6" aria-busy={saving}>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Exam Title</label>
                      <input
                        type="text"
                        value={formData.title}
                        onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                        className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                        placeholder="Enter exam title"
                        required
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Course</label>
                      <select
                        value={formData.courseId}
                        onChange={(e) => selectCourse(e.target.value)}
                        className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                        required
                      >
                        <option value="">Select a course</option>
                       {teacherCourses.map((course) => (
                         <option key={course._id} value={course._id}>
                           {course.title}
                         </option>
                       ))}
                      </select>
                      <button type="button" onClick={() => setCreatingCourse((value) => !value)} className="mt-2 text-xs font-semibold text-primary-700 hover:text-primary-800">
                        {creatingCourse ? 'Cancel new course' : '+ Create a course manually'}
                      </button>
                      {creatingCourse && <div className="mt-2 flex gap-2"><input value={newCourseTitle} onChange={(event) => setNewCourseTitle(event.target.value)} placeholder="New course name" className="min-w-0 flex-1 rounded-lg border border-primary-200 px-3 py-2 text-sm focus:border-primary-500 focus:ring-primary-500" /><button type="button" onClick={createCourseInline} disabled={creatingCourseLoading} className="rounded-lg bg-primary-700 px-3 py-2 text-xs font-semibold text-white hover:bg-primary-800 disabled:opacity-60">{creatingCourseLoading ? 'Creating…' : 'Create'}</button></div>}
                    </div>
                    <div>
                      <span id="exam-timer-label" className="block text-sm font-medium text-gray-700 mb-1">Time Configuration</span>
                      <div role="radiogroup" aria-labelledby="exam-timer-label" className="flex flex-wrap gap-2">
                        {([
                          ['perQuestion', 'Individual Question Timing'],
                          ['overall', 'Whole Exam Timing'],
                        ] as const).map(([mode, label]) => (
                          <label
                            key={mode}
                            className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm ${
                              formData.timingMode === mode ? 'border-primary-500 bg-primary-50 text-primary-800' : 'border-gray-300 text-gray-700'
                            }`}
                          >
                            <input
                              type="radio"
                              name="exam-timing-mode"
                              value={mode}
                              checked={formData.timingMode === mode}
                              onChange={() => setFormData(prev => ({ ...prev, timingMode: mode }))}
                              className="text-primary-600 focus:ring-primary-500"
                            />
                            {label}
                          </label>
                        ))}
                      </div>
                      {formData.timingMode === 'overall' ? (
                        <div className="mt-2">
                          <DurationInput
                            baseUnit="minutes"
                            label="Whole exam time"
                            hideLabel
                            value={formData.overallMinutes}
                            onChange={(minutes) => setFormData(prev => ({ ...prev, overallMinutes: minutes }))}
                          />
                          <p className="mt-1 text-xs text-gray-500">Any time from 1 minute to {MAX_EXAM_MINUTES / 60} hours.</p>
                          <p className="mt-1 text-xs text-gray-500">Students can move between questions and change answers until time runs out; the exam then submits automatically.</p>
                        </div>
                      ) : (
                        <p className="mt-2 text-xs text-gray-500">
                          Each question has its own timer (set it on each question below, {MIN_QUESTION_SECONDS} sec to {MAX_QUESTION_SECONDS / 60} min). Total: {formData.timeLimit} {formData.timeLimit === 1 ? 'minute' : 'minutes'}.
                        </p>
                      )}
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Total Points</label>
                      <div className="w-full px-3 py-2 border border-gray-200 bg-gray-50 text-gray-600 rounded-lg text-sm">
                        {totalExamPoints} {totalExamPoints === 1 ? 'point' : 'points'} (sum of question points)
                      </div>
                    </div>
                  </div>

                  <fieldset className="rounded-lg border border-gray-200 p-3">
                    <legend className="px-1 text-sm font-semibold text-gray-800">Exam Scheduling &amp; Joining Policy</legend>
                    <p className="mb-3 text-xs text-gray-500">
                      Exam duration: <strong className="text-gray-700">{examDurationMinutes ? `${examDurationMinutes} ${examDurationMinutes === 1 ? 'minute' : 'minutes'}` : 'not set yet'}</strong> (set under Time Configuration above).
                    </p>
                    <div>
                      <span className="block text-sm font-medium text-gray-700 mb-1">Scheduled Start Time (Optional)</span>
                      <DateTimeFields
                        label="Scheduled start"
                        date={formData.scheduledDate}
                        hour={formData.scheduledHour}
                        minute={formData.scheduledMinute}
                        period={formData.scheduledPeriod}
                        onChange={(field, value) => setFormData(prev => ({
                          ...prev,
                          ...(field === 'date' ? { scheduledDate: value } : field === 'hour' ? { scheduledHour: value }
                            : field === 'minute' ? { scheduledMinute: value } : { scheduledPeriod: value as 'AM' | 'PM' }),
                        }))}
                      />
                      <p className="mt-1 text-xs text-gray-500">
                        Choose a date to schedule the exam. Time uses 1–12 with AM/PM.
                      </p>
                    </div>
                    {formData.scheduledDate && (
                      <>
                        <div className="mt-3">
                          <span className="block text-sm font-medium text-gray-700 mb-1">Last Joining Time</span>
                          <DateTimeFields
                            label="Last joining"
                            date={formData.joinDate}
                            hour={formData.joinHour}
                            minute={formData.joinMinute}
                            period={formData.joinPeriod}
                            onChange={(field, value) => setFormData(prev => ({
                              ...prev,
                              ...(field === 'date' ? { joinDate: value } : field === 'hour' ? { joinHour: value }
                                : field === 'minute' ? { joinMinute: value } : { joinPeriod: value as 'AM' | 'PM' }),
                            }))}
                          />
                          <p className="mt-1 text-xs text-gray-500">
                            Students can start from the scheduled start until this time (inclusive). This is when joining closes, not when the exam ends; students who already started can still finish.
                          </p>
                        </div>
                        <div className="mt-3">
                          <span id="late-join-label" className="block text-sm font-medium text-gray-700 mb-1">Late-Joining Policy</span>
                          <div role="radiogroup" aria-labelledby="late-join-label" className="grid gap-2 sm:grid-cols-2">
                            {LATE_JOIN_OPTIONS.map(([policy, label, help]) => (
                              <label
                                key={policy}
                                className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm ${
                                  formData.latePolicy === policy ? 'border-primary-500 bg-primary-50 text-primary-800' : 'border-gray-300 text-gray-700'
                                }`}
                              >
                                <input
                                  type="radio"
                                  name="late-join-policy"
                                  value={policy}
                                  checked={formData.latePolicy === policy}
                                  onChange={() => setFormData(prev => ({ ...prev, latePolicy: policy }))}
                                  className="mt-0.5 text-primary-600 focus:ring-primary-500"
                                />
                                <span>
                                  <span className="block font-medium">{label}</span>
                                  <span className="block text-xs text-gray-500">{help}</span>
                                </span>
                              </label>
                            ))}
                          </div>
                          {joiningExample && <p className="mt-2 text-xs text-gray-600">{joiningExample}</p>}
                        </div>
                      </>
                    )}
                  </fieldset>

                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Description</label>
                    <textarea
                      value={formData.description}
                      onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                      rows={2}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                      placeholder="Brief description of the exam"
                    />
                  </div>

                  <div className="flex items-start gap-3 p-3 border border-gray-200 rounded-lg bg-gray-50">
                    <input
                      id="cameraMonitoring"
                      type="checkbox"
                      checked={formData.cameraMonitoring}
                      onChange={(e) => setFormData({ ...formData, cameraMonitoring: e.target.checked })}
                      className="mt-1 h-4 w-4 text-primary-600 focus:ring-primary-500 rounded"
                    />
                    <label htmlFor="cameraMonitoring" className="text-sm text-gray-700 cursor-pointer">
                      <span className="font-medium">Require camera monitoring</span>
                      <p className="text-xs text-gray-500 mt-0.5">
                        When ON, students must enable their webcam to take this exam. When OFF, no camera is required.
                      </p>
                    </label>
                  </div>
                  <div className="rounded-xl border border-red-200 bg-red-50 p-4">
                    <label htmlFor="violationLimit" className="block text-sm font-semibold text-red-900">Automatic submission violation limit</label>
                    <div className="mt-2 flex items-center gap-3">
                      <input
                        id="violationLimit"
                        type="number"
                        min="1"
                        max="100"
                        step="1"
                        value={formData.violationLimit}
                        onChange={(e) => setFormData({ ...formData, violationLimit: Math.min(100, Math.max(1, Number(e.target.value) || 1)) })}
                        className="w-28 rounded-lg border border-red-300 bg-white px-3 py-2 text-sm font-semibold text-gray-900 focus:border-red-500 focus:ring-2 focus:ring-red-500"
                        required
                      />
                      <span className="text-sm text-red-800">violations</span>
                    </div>
                    <p className="mt-2 text-xs leading-5 text-red-700">The student's exam is automatically submitted immediately when this number of violations is reached.</p>
                  </div>

              <div className="border-t pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                  <h4 className="text-md font-semibold text-gray-900">
                    Questions ({totalQuestionCount})
                  </h4>
                  <p className="text-xs font-medium text-gray-500">
                    {mcqCount} MCQ · {shortCount} Short Question · {totalExamPoints} {totalExamPoints === 1 ? 'pt' : 'pts'} total
                  </p>
                </div>

                {!editingQuiz && (
                  <div className="mb-5 rounded-lg border border-gray-200 p-4">
                    <div className="mb-2 flex items-center justify-between gap-3">
                      <h5 className="text-sm font-semibold text-gray-900">Add from question bank</h5>
                      <button type="button" onClick={fetchBankQuestions} className="text-xs font-medium text-primary-700 hover:text-primary-900">Refresh bank</button>
                    </div>
                    {!formData.courseId ? (
                      <p className="text-sm text-gray-500">Select a course to see its bank questions.</p>
                    ) : bankLoading ? (
                      <p className="text-sm text-gray-500">Loading question bank…</p>
                    ) : bankError ? (
                      <p role="alert" className="text-sm text-red-700">{bankError}</p>
                    ) : (
                      <>
                        <label htmlFor="bank-topic" className="block text-xs font-medium text-gray-600">Topic</label>
                        <select id="bank-topic" value={bankTopicId} onChange={(event) => setBankTopicId(event.target.value)} className="mt-1 mb-3 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm">
                          <option value="all">All topics</option>
                          {[...new Map(courseBankQuestions.map((question) => [question.topicId, question.topicName])).entries()].map(([id, name]) => (
                            <option key={id} value={id || ''}>{name}</option>
                          ))}
                        </select>
                        {visibleBankQuestions.length === 0 ? (
                          <p className="text-sm text-gray-500">No bank questions in this course/topic yet. You can still write questions below.</p>
                        ) : (
                          <div className="max-h-48 space-y-2 overflow-y-auto">
                            {visibleBankQuestions.map((question) => {
                              const pts = question.points && question.points > 0 ? question.points : 1;
                              return (
                                <label key={question._id} className="flex items-start gap-2 rounded border border-gray-200 p-2 text-sm">
                                  <input type="checkbox" checked={selectedBankIds.includes(question._id)} onChange={() => toggleBankQuestion(question._id)} disabled={!['multipleChoice', 'shortAnswer'].includes(question.questionType)} className="mt-1" />
                                  <span>
                                    <span className="font-medium">{question.text}</span>
                                    <span className="block text-xs text-gray-500">
                                      {question.topicName} · {question.questionType === 'shortAnswer' ? 'Short question' : question.questionType === 'multipleChoice' ? 'MCQ' : 'Unsupported type'} · {pts} {pts === 1 ? 'pt' : 'pts'} · {question.timeLimit || 60} seconds
                                    </span>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                        {selectedBankIds.length > 0 && <p className="mt-2 text-xs text-primary-700">{selectedBankIds.length} bank question{selectedBankIds.length === 1 ? '' : 's'} selected. Their question types, points, and answers are kept when you save.</p>}
                      </>
                    )}
                  </div>
                )}

                <div className="space-y-4">
                  {formData.questions.map((question, qIndex) => {
                    const isMcq = question.questionType === 'multipleChoice';
                    return (
                      <div
                        key={qIndex}
                        ref={(el) => {
                          questionCardRefs.current[qIndex] = el;
                        }}
                        className="border border-gray-200 rounded-lg p-4 bg-gray-50"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <span className="font-medium text-gray-700">Question {qIndex + 1}</span>
                            <div
                              role="group"
                              aria-label={`Question ${qIndex + 1} type`}
                              className="inline-flex rounded-lg border border-gray-300 bg-white p-0.5"
                            >
                              <button
                                type="button"
                                aria-pressed={isMcq}
                                onClick={() => updateQuestion(qIndex, 'questionType', 'multipleChoice')}
                                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                                  isMcq ? 'bg-primary-700 text-white' : 'text-gray-600 hover:bg-gray-100'
                                }`}
                              >
                                MCQ
                              </button>
                              <button
                                type="button"
                                aria-pressed={!isMcq}
                                onClick={() => updateQuestion(qIndex, 'questionType', 'shortAnswer')}
                                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors ${
                                  !isMcq ? 'bg-primary-700 text-white' : 'text-gray-600 hover:bg-gray-100'
                                }`}
                              >
                                Short Question
                              </button>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {/* Points Section */}
                            <div className="flex items-center gap-1.5 bg-white px-2 py-1 border border-gray-300 rounded-lg">
                              <input
                                type="number"
                                min="1"
                                max="1000"
                                step="1"
                                value={question.points}
                                onChange={(e) => {
                                  const raw = parseInt(e.target.value, 10);
                                  updateQuestion(qIndex, 'points', Number.isNaN(raw) ? 1 : Math.min(1000, Math.max(1, raw)));
                                }}
                                aria-label={`Question ${qIndex + 1} points`}
                                className="w-14 text-sm border-none focus:ring-0 p-0"
                                placeholder="1"
                                required
                              />
                              <span className="text-[10px] font-bold text-gray-400 uppercase">pts</span>
                            </div>

                            {/* Time Section (per-question timer only) */}
                            {formData.timingMode !== 'overall' && (
                              <div className="flex items-center gap-1.5 bg-white px-2 py-1 border border-gray-300 rounded-lg">
                                <ClockIcon className="h-4 w-4 text-gray-400" aria-hidden="true" />
                                <DurationInput
                                  compact
                                  hideLabel
                                  baseUnit="seconds"
                                  label={`Question ${qIndex + 1} time`}
                                  value={question.timeLimit}
                                  onChange={(seconds) => updateQuestion(qIndex, 'timeLimit', seconds)}
                                />
                              </div>
                            )}

                            {/* Difficulty Section */}
                            <select
                              value={question.difficulty}
                              onChange={(e) => updateQuestion(qIndex, 'difficulty', e.target.value)}
                              aria-label={`Question ${qIndex + 1} difficulty`}
                              className="text-sm px-2 py-1 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500"
                            >
                              <option value="Easy">Easy</option>
                              <option value="Medium">Medium</option>
                              <option value="Hard">Hard</option>
                            </select>

                            {(formData.questions.length > 1 || selectedBankIds.length > 0) && (
                              <button
                                type="button"
                                onClick={() => removeQuestion(qIndex)}
                                aria-label={`Remove question ${qIndex + 1}`}
                                className="text-red-500 hover:text-red-700"
                              >
                                <TrashIcon className="h-5 w-5" />
                              </button>
                            )}
                          </div>
                        </div>

                        <textarea
                          value={question.text}
                          onChange={(e) => updateQuestion(qIndex, 'text', e.target.value)}
                          rows={2}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500 mb-3"
                          placeholder={isMcq ? 'Enter MCQ question text' : 'Enter short question text'}
                          required
                        />

                        {isMcq ? (
                          <div className="space-y-2 mb-3">
                            {question.options.map((option, oIndex) => (
                              <div key={oIndex} className="flex items-center gap-2">
                                <input
                                  type="radio"
                                  name={`correct-${qIndex}`}
                                  checked={question.correctAnswer === oIndex}
                                  onChange={() => updateQuestion(qIndex, 'correctAnswer', oIndex)}
                                  className="h-4 w-4 text-primary-600 focus:ring-primary-500"
                                />
                                <input
                                  type="text"
                                  value={option}
                                  onChange={(e) => updateOption(qIndex, oIndex, e.target.value)}
                                  className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                                  placeholder={`Option ${oIndex + 1}`}
                                  required
                                />
                                {question.correctAnswer === oIndex && (
                                  <CheckCircleIcon className="h-5 w-5 text-green-500" />
                                )}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="mb-3 p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-700">
                            Students will type their own answer. You can review and grade their submissions from the Submissions page.
                          </div>
                        )}

                        <input
                          type="text"
                          value={question.explanation || ''}
                          onChange={(e) => updateQuestion(qIndex, 'explanation', e.target.value)}
                          className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                          placeholder="Explanation (optional)"
                        />

                        {qIndex < formData.questions.length - 1 && (
                          <div className="mt-3 flex justify-end border-t border-gray-200 pt-3">
                            <button
                              type="button"
                              onClick={() => insertQuestionAfter(qIndex)}
                              className="inline-flex items-center gap-1 rounded-lg border border-primary-200 bg-white px-2.5 py-1 text-xs font-medium text-primary-700 hover:bg-primary-50 transition-colors"
                            >
                              <PlusIcon className="h-3.5 w-3.5" />
                              Insert Question Below
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={addQuestion}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-lg border-2 border-dashed border-primary-300 bg-primary-50/40 px-4 py-3 text-sm font-medium text-primary-700 hover:bg-primary-50 hover:border-primary-400 transition-colors"
                  >
                    <PlusIcon className="h-4 w-4" />
                    Add Question
                  </button>
                </div>
              </div>

              <div className="flex justify-end gap-3 pt-4 border-t">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-gray-600 hover:text-gray-800 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-primary-700 text-white rounded-lg font-medium hover:bg-primary-800 disabled:cursor-wait disabled:opacity-60"
                >
                  {saving ? 'Saving…' : editingQuiz ? 'Update Exam' : 'Create Exam'}
                </button>
              </div>
              </fieldset>
            </form>
          </div>
        </div>
      )}


    </div>
  );
};

export default TeacherQuizzes;
