import api from './api';

export type MarksExportFormat = 'xlsx' | 'csv';

function slugifyExportTitle(title: string, fallback = 'marks'): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return slug || fallback;
}

function isXlsxZipBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const view = new Uint8Array(buffer, 0, 4);
  return view[0] === 0x50 && view[1] === 0x4b && view[2] === 0x03 && view[3] === 0x04;
}

function decodeErrorMessage(data: unknown, fallback: string): string {
  if (data instanceof ArrayBuffer) {
    try {
      const text = new TextDecoder('utf-8').decode(data);
      const parsed = JSON.parse(text);
      const msg = parsed?.error?.message || parsed?.message;
      if (typeof msg === 'string' && msg.trim()) return msg;
    } catch {
      // Fall through to default message
    }
  } else if (data && typeof data === 'object') {
    const payload = data as { error?: { message?: unknown }; message?: unknown };
    const msg = payload?.error?.message ?? payload?.message;
    if (typeof msg === 'string' && msg.trim()) return msg;
  }
  return fallback;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Keep object URL alive briefly so browsers never cancel the download mid-flight.
  window.setTimeout(() => window.URL.revokeObjectURL(url), 5000);
}

async function downloadScopedMarks(
  params: { quizId?: string; courseId?: string },
  title: string,
  fallbackSlug: string,
  format: MarksExportFormat = 'xlsx',
): Promise<{ rowCount: number; filename: string }> {
  try {
    const response = await api.get<ArrayBuffer>('/analytics/teacher/export-marks', {
      params: { ...params, format },
      responseType: 'arraybuffer',
    });

    const rowCountHeader = response.headers?.['x-export-row-count'];
    const rowCount = rowCountHeader !== undefined ? Number(rowCountHeader) : -1;
    if (rowCount === 0) {
      return { rowCount: 0, filename: '' };
    }

    const rawBuffer = response.data;
    if (format === 'xlsx' && rawBuffer instanceof ArrayBuffer && !isXlsxZipBuffer(rawBuffer)) {
      const maybeError = decodeErrorMessage(rawBuffer, '');
      if (maybeError) throw new Error(maybeError);
      throw new Error('The server did not return a valid Excel (.xlsx) file. Please retry after deployment finishes.');
    }

    const mimeType = format === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'text/csv;charset=utf-8';
    const dateStamp = new Date().toISOString().split('T')[0];
    const filename = `${slugifyExportTitle(title, fallbackSlug)}_marks_${dateStamp}.${format}`;
    const blob = new Blob([rawBuffer], { type: mimeType });

    triggerBrowserDownload(blob, filename);
    return { rowCount, filename };
  } catch (error: any) {
    const fallback = 'Failed to export marks. Please try again.';
    const message = error?.response?.data
      ? decodeErrorMessage(error.response.data, fallback)
      : (typeof error?.message === 'string' && error.message.trim() ? error.message : fallback);
    throw new Error(message);
  }
}

export function downloadQuizMarks(
  quizId: string,
  quizTitle: string,
  format: MarksExportFormat = 'xlsx',
): Promise<{ rowCount: number; filename: string }> {
  if (!quizId) {
    return Promise.reject(new Error('Please select a quiz before exporting marks.'));
  }
  return downloadScopedMarks({ quizId }, quizTitle, 'quiz', format);
}

export function downloadCourseMarks(
  courseId: string,
  courseTitle: string,
  format: MarksExportFormat = 'xlsx',
): Promise<{ rowCount: number; filename: string }> {
  if (!courseId) {
    return Promise.reject(new Error('Please select a course before exporting marks.'));
  }
  return downloadScopedMarks({ courseId }, courseTitle, 'course', format);
}
