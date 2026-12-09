import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { DataTable } from '../../../components/shared';
import api from '../../../services/api';
import { downloadCourseMarks, type MarksExportFormat } from '../../../services/marksExport';
import { useAuthStore } from '../../../store/authStore';
import toast from 'react-hot-toast';
import { parseCourseCapacity } from '../../../utils/courseCapacity';
import { parseCourseCategory, MAX_COURSE_CATEGORY_LENGTH } from '../../../utils/courseCategory';
import { getErrorMessage } from '../../../utils/errorMessage';
import {
  PlusIcon,
  MagnifyingGlassIcon,
  PencilIcon,
  TrashIcon,
  EyeIcon,
  UserGroupIcon,
  ClipboardDocumentIcon,
  ArrowDownTrayIcon,
} from '@heroicons/react/24/outline';

interface TeacherCourse {
  _id: string;
  title: string;
  description: string;
  category: string;
  difficulty: string;
  courseCode?: string;
  thumbnail?: string;
  topics: string[];
  createdBy: string;
  enrollmentCount?: number;
  maxStudents?: number | null;
  avgScore?: number;
  isPublished?: boolean;
}

interface EditForm {
  title: string;
  description: string;
  category: string;
  difficulty: string;
  maxStudents: string;
  isPublished: boolean;
}

const TeacherCourses = () => {
  const navigate = useNavigate();
  const { user } = useAuthStore();
  const coursesPath = user?.role === 'admin'
    ? '/dashboard/admin/courses'
    : '/dashboard/teacher/courses';
  const [courses, setCourses] = useState<TeacherCourse[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [courseToDelete, setCourseToDelete] = useState<TeacherCourse | null>(null);
  const [editingCourse, setEditingCourse] = useState<TeacherCourse | null>(null);
  const [editForm, setEditForm] = useState<EditForm>({
    title: '', description: '', category: 'Other', difficulty: 'Beginner', maxStudents: '', isPublished: false,
  });
  const [savingEdit, setSavingEdit] = useState(false);
  const [exportCourse, setExportCourse] = useState<TeacherCourse | null>(null);
  const [exportingFormat, setExportingFormat] = useState<MarksExportFormat | null>(null);

  const handleExportCourseMarks = async (course: TeacherCourse, format: MarksExportFormat) => {
    setExportingFormat(format);
    try {
      const result = await downloadCourseMarks(course._id, course.title, format);
      if (result.rowCount === 0) {
        toast(`No completed exam submissions found for "${course.title}" yet.`);
        return;
      }
      toast.success(`Exported ${course.title} marks (${format.toUpperCase()})!`);
      setExportCourse(null);
    } catch (error: any) {
      toast.error(getErrorMessage(error, 'Failed to export course marks.'));
    } finally {
      setExportingFormat(null);
    }
  };

  useEffect(() => {
    fetchCourses();
  }, []);

  const fetchCourses = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      // Teacher endpoint returns enrollmentCount + maxStudents for the
      // signed-in teacher's own courses; the public list does not.
      const response = await api.get('/courses/teacher/my-courses');
      setCourses(response.data.data || []);
    } catch (error: any) {
      console.error('Error fetching courses:', error);
      const message = getErrorMessage(error, 'Failed to load courses. Please retry.');
      setLoadError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  const openEditModal = (course: TeacherCourse) => {
    setEditingCourse(course);
    setEditForm({
      title: course.title || '',
      description: course.description || '',
      category: course.category || '',
      difficulty: course.difficulty || 'Beginner',
      maxStudents: course.maxStudents != null ? String(course.maxStudents) : '',
      isPublished: course.isPublished === true,
    });
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCourse) return;
    if (!editForm.title.trim()) {
      toast.error('Title is required');
      return;
    }
    let maxStudentsValue: number | null;
    let category: string;
    try {
      maxStudentsValue = parseCourseCapacity(editForm.maxStudents);
      category = parseCourseCategory(editForm.category);
    } catch (error) {
      toast.error((error as Error).message);
      return;
    }
    setSavingEdit(true);
    try {
      await api.put(`/courses/${editingCourse._id}`, {
        title: editForm.title.trim(),
        description: editForm.description,
        category,
        difficulty: editForm.difficulty,
        maxStudents: maxStudentsValue,
        isPublished: editForm.isPublished,
      });
      toast.success('Course updated');
      setEditingCourse(null);
      await fetchCourses();
    } catch (error: any) {
      toast.error(getErrorMessage(error, 'Failed to update course.'));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDelete = async (course: TeacherCourse) => {
    setCourseToDelete(course);
    setDeleteModalOpen(true);
  };

  const confirmDelete = async () => {
    if (!courseToDelete) return;
    
    try {
      await api.delete(`/courses/${courseToDelete._id}`);
      toast.success('Course deleted successfully');
      setCourses(courses.filter((c) => c._id !== courseToDelete._id));
    } catch (error: any) {
      toast.error(getErrorMessage(error, 'Failed to delete course.'));
    } finally {
      setDeleteModalOpen(false);
      setCourseToDelete(null);
    }
  };

  const normalizedSearch = searchTerm.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  const filteredCourses = courses.filter(
    (course) =>
      course.title.toLocaleLowerCase().includes(normalizedSearch) ||
      (course.category || '').replace(/\s+/g, ' ').toLocaleLowerCase().includes(normalizedSearch)
  );

  const getDifficultyBadge = (difficulty: string) => {
    const styles: Record<string, string> = {
      beginner: 'bg-green-100 text-green-800',
      intermediate: 'bg-yellow-100 text-yellow-800',
      advanced: 'bg-red-100 text-red-800',
    };
    return (
      <span className={`px-2 py-1 rounded-full text-xs font-medium ${styles[difficulty] || 'bg-gray-100 text-gray-800'}`}>
        {difficulty.charAt(0).toUpperCase() + difficulty.slice(1)}
      </span>
    );
  };

  const columns = [
    {
      key: 'title' as keyof TeacherCourse,
      header: 'Course',
      render: (course: TeacherCourse) => (
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 bg-gradient-to-br from-primary-100 to-primary-200 rounded-lg flex items-center justify-center">
            <span className="text-lg font-bold text-primary-700">
              {course.title.charAt(0)}
            </span>
          </div>
          <div>
            <p className="font-medium text-gray-900">{course.title}</p>
            <p className="text-sm text-gray-500">{course.category}</p>
          </div>
        </div>
      ),
    },
    {
      key: 'difficulty' as keyof TeacherCourse,
      header: 'Difficulty',
      render: (course: TeacherCourse) => getDifficultyBadge(course.difficulty),
    },
    {
      key: 'courseCode' as keyof TeacherCourse,
      header: 'Course Code',
      render: (course: TeacherCourse) => (
        <button
          onClick={() => {
            if (course.courseCode) {
              navigator.clipboard.writeText(course.courseCode);
              toast.success(`Code "${course.courseCode}" copied!`);
            }
          }}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-primary-50 text-primary-700 rounded-md font-mono text-sm font-semibold hover:bg-primary-100 transition-colors"
          title="Click to copy"
        >
          {course.courseCode || '—'}
          <ClipboardDocumentIcon className="h-3.5 w-3.5" />
        </button>
      ),
    },
    {
      key: 'topics' as keyof TeacherCourse,
      header: 'Topics',
      render: (course: TeacherCourse) => (
        <span className="text-gray-600">{course.topics?.length || 0} topics</span>
      ),
    },
    {
      key: 'enrollmentCount' as keyof TeacherCourse,
      header: 'Students',
      render: (course: TeacherCourse) => (
        <div className="flex items-center gap-1 text-gray-600">
          <UserGroupIcon className="h-4 w-4" />
          <span>
            {course.enrollmentCount || 0}
            {course.maxStudents ? ` / ${course.maxStudents}` : ''}
          </span>
        </div>
      ),
    },
    {
      key: 'avgScore' as keyof TeacherCourse,
      header: 'Avg Marks',
      render: (course: TeacherCourse) => (
        <span className="font-medium text-gray-600">
          {typeof (course as any).avgMarks === 'number' && typeof (course as any).avgMaxMarks === 'number'
            ? `${(course as any).avgMarks} / ${(course as any).avgMaxMarks}`
            : '—'}
        </span>
      ),
    },
    {
      key: 'isPublished' as keyof TeacherCourse,
      header: 'Status',
      render: (course: TeacherCourse) => (
        <span className={`px-2 py-1 rounded-full text-xs font-medium ${
          course.isPublished ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'
        }`}>
          {course.isPublished ? 'Published' : 'Draft'}
        </span>
      ),
    },
    {
      key: '_id' as keyof TeacherCourse,
      header: 'Actions',
      render: (course: TeacherCourse) => (
        <div className="flex items-center gap-2">
          <button
            onClick={() => navigate(`/courses/${course._id}`)}
            className="p-1.5 text-gray-500 hover:text-primary-700 hover:bg-primary-50 rounded-lg transition-colors"
            title="View"
          >
            <EyeIcon className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={() => setExportCourse(course)}
            className="p-1.5 text-gray-500 hover:text-primary-700 hover:bg-primary-50 rounded-lg transition-colors"
            title="Export Course Marks (Excel / CSV)"
          >
            <ArrowDownTrayIcon className="h-5 w-5" />
          </button>
          <button
            onClick={() => openEditModal(course)}
            className="p-1.5 text-gray-500 hover:text-primary-700 hover:bg-primary-50 rounded-lg transition-colors"
            title="Edit"
          >
            <PencilIcon className="h-5 w-5" />
          </button>
          <button
            onClick={() => handleDelete(course)}
            className="p-1.5 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
            title="Delete"
          >
            <TrashIcon className="h-5 w-5" />
          </button>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">My Courses</h1>
          <p className="text-sm text-gray-500 mt-1">
            Manage your courses, topics, and content
          </p>
        </div>
        <Link
          to={`${coursesPath}/new`}
          className="inline-flex items-center gap-2 px-4 py-2 bg-primary-700 text-white rounded-lg font-medium hover:bg-primary-800 transition-colors"
        >
          <PlusIcon className="h-5 w-5" />
          Create Course
        </Link>
      </header>

      {/* Search & Filters */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
        <div className="flex flex-col sm:flex-row gap-4">
          <div className="flex-1 relative">
            <MagnifyingGlassIcon className="h-5 w-5 text-gray-400 absolute left-3 top-1/2 transform -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search courses..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
            />
          </div>
        </div>
      </div>

      {/* Courses Table */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200">
        {loadError ? (
          <div role="alert" className="p-6 text-sm text-red-700">
            <p>{loadError}</p>
            <button type="button" onClick={() => void fetchCourses()} className="mt-2 font-medium underline">Retry</button>
          </div>
        ) : (
          <DataTable
            columns={columns}
            data={filteredCourses}
            isLoading={loading}
            emptyMessage="No courses found. Create your first course to get started!"
          />
        )}
      </div>

      {/* Edit Course Modal */}
      {editingCourse && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <form
            onSubmit={handleEditSubmit}
            className="bg-white rounded-xl p-6 max-w-lg w-full space-y-4 max-h-[90vh] overflow-y-auto"
          >
            <h3 className="text-lg font-semibold text-gray-900">Edit Course</h3>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Title</label>
              <input
                type="text"
                value={editForm.title}
                onChange={(e) => setEditForm({ ...editForm, title: e.target.value })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500"
                required
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Description</label>
              <textarea
                value={editForm.description}
                onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
                rows={3}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Category *</label>
                <input
                  type="text"
                  value={editForm.category}
                  onChange={(e) => setEditForm({ ...editForm, category: e.target.value })}
                  maxLength={MAX_COURSE_CATEGORY_LENGTH + 20}
                  required
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Difficulty</label>
                <select
                  value={editForm.difficulty}
                  onChange={(e) => setEditForm({ ...editForm, difficulty: e.target.value })}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500"
                >
                  <option value="Beginner">Beginner</option>
                  <option value="Intermediate">Intermediate</option>
                  <option value="Advanced">Advanced</option>
                </select>
              </div>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Max Students
                <span className="text-gray-400 font-normal ml-1">(blank = unlimited)</span>
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={editForm.maxStudents}
                onChange={(e) => setEditForm({ ...editForm, maxStudents: e.target.value })}
                placeholder="e.g. 50"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500"
              />
              <p className="mt-1 text-xs text-gray-500">
                Currently enrolled: {editingCourse.enrollmentCount || 0}
              </p>
            </div>
            <label className="flex items-start gap-3 rounded-lg border border-gray-200 p-3 text-sm text-gray-700">
              <input type="checkbox" checked={editForm.isPublished} onChange={(event) => setEditForm({ ...editForm, isPublished: event.target.checked })} className="mt-1" />
              <span><span className="block font-medium">Published course</span>Unpublishing blocks new course-based exam starts and keeps existing attempts and results.</span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingCourse(null)}
                className="px-4 py-2 text-gray-600 hover:text-gray-800 font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="px-4 py-2 bg-primary-700 text-white rounded-lg font-medium hover:bg-primary-800 disabled:opacity-50"
              >
                {savingEdit ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Export Course Marks Modal */}
      {exportCourse && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="course-export-title" className="bg-white rounded-2xl border border-gray-200 p-6 max-w-md w-full shadow-xl">
            <h3 id="course-export-title" className="text-lg font-semibold text-gray-900">
              Export Marks — {exportCourse.title}
            </h3>
            <p className="mt-1 text-sm text-gray-500">
              Download student marks for <span className="font-medium text-gray-700">{exportCourse.title}</span>.
            </p>
            <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => void handleExportCourseMarks(exportCourse, 'xlsx')}
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary-800 disabled:opacity-50"
              >
                <ArrowDownTrayIcon className="h-4 w-4" />
                {exportingFormat === 'xlsx' ? 'Exporting…' : 'Excel (.xlsx)'}
              </button>
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => void handleExportCourseMarks(exportCourse, 'csv')}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                <ArrowDownTrayIcon className="h-4 w-4" />
                {exportingFormat === 'csv' ? 'Exporting…' : 'CSV (.csv)'}
              </button>
            </div>
            <div className="mt-5 flex justify-end border-t border-gray-100 pt-3">
              <button
                type="button"
                disabled={exportingFormat !== null}
                onClick={() => setExportCourse(null)}
                className="px-4 py-1.5 text-sm font-medium text-gray-600 hover:text-gray-800 disabled:opacity-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteModalOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl p-6 max-w-md w-full mx-4">
            <h3 className="text-lg font-semibold text-gray-900 mb-2">Delete Course</h3>
            <p className="text-gray-600 mb-4">
              Are you sure you want to delete "{courseToDelete?.title}"? This action cannot be undone.
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setDeleteModalOpen(false)}
                className="px-4 py-2 text-gray-600 hover:text-gray-800 font-medium"
              >
                Cancel
              </button>
              <button
                onClick={confirmDelete}
                className="px-4 py-2 bg-red-600 text-white rounded-lg font-medium hover:bg-red-700"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TeacherCourses;
