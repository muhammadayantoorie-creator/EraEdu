import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCourses } from '../../../hooks/useCourses';
import { useLiveRefresh } from '../../../hooks/useLiveRefresh';
import { CourseCard } from '../../../components/shared';
import { Course } from '../../../types';
import api from '../../../services/api';
import toast from 'react-hot-toast';
import { getErrorMessage } from '../../../utils/errorMessage';
import {
  MagnifyingGlassIcon,
  AdjustmentsHorizontalIcon,
  BookOpenIcon,
  PlusIcon,
  XMarkIcon,
  AcademicCapIcon,
  ExclamationCircleIcon,
} from '@heroicons/react/24/outline';

const StudentCourses = () => {
  const navigate = useNavigate();
  const { courses: enrolledCourses, loading, error, fetchEnrolledCourses } = useCourses();
  const [searchTerm, setSearchTerm] = useState('');
  const [filter, setFilter] = useState<'all' | 'in-progress' | 'completed'>('all');
  const [filteredCourses, setFilteredCourses] = useState<Course[]>([]);

  // Join Course modal state
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [courseCode, setCourseCode] = useState('');
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const refreshCourses = useCallback(() => fetchEnrolledCourses(true), [fetchEnrolledCourses]);
  useLiveRefresh(refreshCourses);

  useEffect(() => {
    let result = enrolledCourses;

    if (searchTerm) {
      result = result.filter(
        (course) =>
          course.title.toLowerCase().includes(searchTerm.toLowerCase()) ||
          course.description.toLowerCase().includes(searchTerm.toLowerCase()) ||
          (course.category || '').toLowerCase().includes(searchTerm.toLowerCase())
      );
    }

    if (filter === 'completed') {
      result = result.filter((course) => (course as any).progress === 100);
    } else if (filter === 'in-progress') {
      result = result.filter((course) => ((course as any).progress || 0) < 100);
    }

    setFilteredCourses(result);
  }, [enrolledCourses, searchTerm, filter]);

  const handleJoinCourse = async () => {
    const code = courseCode.trim().toUpperCase();
    if (!code) {
      const msg = 'Please enter a 6-character course code.';
      setJoinError(msg);
      toast.error(msg);
      return;
    }
    if (code.length < 6) {
      const msg = 'Course code must be 6 characters long. Please check the code from your teacher.';
      setJoinError(msg);
      toast.error(msg);
      return;
    }

    setJoining(true);
    setJoinError(null);
    try {
      const response = await api.post('/courses/join-by-code', { courseCode: code });
      const result = response.data.data;
      if (result?.alreadyEnrolled) {
        toast.success(result.message || 'You are already enrolled in this course.');
      } else {
        toast.success(result?.message || 'Enrolled successfully!');
      }
      setShowJoinModal(false);
      setCourseCode('');
      setJoinError(null);
      fetchEnrolledCourses();
    } catch (error: any) {
      const message = getErrorMessage(error, 'Incorrect course code. Please check the code and try again.');
      setJoinError(message);
      toast.error(message);
    } finally {
      setJoining(false);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center items-center h-64">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-primary-600"></div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">My Courses</h1>
          <p className="text-sm text-gray-500 mt-1">
            {enrolledCourses.length} course{enrolledCourses.length !== 1 ? 's' : ''} enrolled
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => setShowJoinModal(true)}
            className="inline-flex items-center gap-2 px-4 py-2 bg-primary-700 text-white text-sm font-medium rounded-lg hover:bg-primary-800 transition-colors shadow-sm"
          >
            <PlusIcon className="h-5 w-5" />
            Join Course
          </button>

        </div>
      </header>

      {/* Filters */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
        <div className="flex flex-col sm:flex-row gap-4">
          <div className="flex-1 relative">
            <MagnifyingGlassIcon className="h-5 w-5 text-gray-400 absolute left-3 top-1/2 transform -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search enrolled courses..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
            />
          </div>
          <div className="flex items-center gap-2">
            <AdjustmentsHorizontalIcon className="h-5 w-5 text-gray-400" />
            <select
              value={filter}
              onChange={(e) => setFilter(e.target.value as 'all' | 'in-progress' | 'completed')}
              className="border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
            >
              <option value="all">All Courses</option>
              <option value="in-progress">In Progress</option>
              <option value="completed">Completed</option>
            </select>
          </div>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          <p>{error}</p>
          <button className="mt-2 font-medium underline" onClick={() => fetchEnrolledCourses()}>Retry</button>
        </div>
      )}

      {/* Enrolled Courses heading */}
      <div>
        <h2 className="text-lg font-semibold text-gray-900 mb-4">Enrolled Courses</h2>
      </div>

      {/* Course Grid */}
      {error ? null : filteredCourses.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {filteredCourses.map((course) => (
            <CourseCard
              key={course._id}
              course={course}
              progress={(course as any).progress}
              onContinue={() => navigate(`/courses/${course._id}`)}
            />
          ))}
        </div>
      ) : enrolledCourses.length === 0 ? (
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-12 text-center">
          <BookOpenIcon className="h-12 w-12 text-gray-300 mx-auto mb-4" />
          <h3 className="text-lg font-medium text-gray-900 mb-2">No Courses Yet</h3>
          <p className="text-gray-500 mb-4">
            Ask your teacher for a course code, then select Join Course above to get started.
          </p>
        </div>
      ) : (
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-12 text-center">
          <MagnifyingGlassIcon className="h-12 w-12 text-gray-300 mx-auto mb-4" />
          <h3 className="text-lg font-medium text-gray-900 mb-2">No courses found</h3>
          <p className="text-gray-500">Try adjusting your search or filter criteria.</p>
        </div>
      )}

      {/* Join Course Modal */}
      {showJoinModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-xl max-w-md w-full overflow-hidden">
            {/* Modal header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-primary-100 rounded-lg">
                  <AcademicCapIcon className="h-5 w-5 text-primary-700" />
                </div>
                <h3 className="text-lg font-semibold text-gray-900">Join Course</h3>
              </div>
              <button
                onClick={() => { setShowJoinModal(false); setCourseCode(''); }}
                className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors"
              >
                <XMarkIcon className="h-5 w-5" />
              </button>
            </div>

            {/* Modal body */}
            <div className="px-6 py-5 space-y-4">
              <p className="text-sm text-gray-600">
                Enter the 6-character course code provided by your teacher to enroll in the course.
              </p>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Course Code</label>
                <input
                  type="text"
                  value={courseCode}
                  onChange={(e) => {
                    setCourseCode(e.target.value.toUpperCase().slice(0, 6));
                    if (joinError) setJoinError(null);
                  }}
                  placeholder="e.g. AB3K7X"
                  maxLength={6}
                  className="w-full px-4 py-3 text-center text-2xl font-mono font-bold tracking-[0.3em] border-2 border-gray-300 rounded-xl focus:ring-2 focus:ring-primary-500 focus:border-primary-500 placeholder:text-gray-300 placeholder:tracking-[0.3em] placeholder:text-lg uppercase"
                  autoFocus
                  onKeyDown={(e) => { if (e.key === 'Enter') void handleJoinCourse(); }}
                />
              </div>
              {joinError && (
                <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                  <ExclamationCircleIcon className="h-5 w-5 flex-shrink-0 text-red-500" />
                  <span>{joinError}</span>
                </div>
              )}
            </div>

            {/* Modal footer */}
            <div className="px-6 py-4 bg-gray-50 border-t border-gray-100 flex justify-end gap-3">
              <button
                onClick={() => { setShowJoinModal(false); setCourseCode(''); setJoinError(null); }}
                className="px-4 py-2 text-sm font-medium text-gray-700 hover:text-gray-900"
              >
                Cancel
              </button>
              <button
                onClick={handleJoinCourse}
                disabled={joining}
                className="px-6 py-2 bg-primary-700 text-white rounded-lg font-medium text-sm hover:bg-primary-800 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 transition-colors"
              >
                {joining ? (
                  <>
                    <span className="animate-spin h-4 w-4 border-2 border-white border-t-transparent rounded-full" />
                    Joining...
                  </>
                ) : (
                  'Join Course'
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default StudentCourses;
