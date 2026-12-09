import { Request, Response } from 'express';
import { asyncHandler } from '../middleware/errorHandler';
import { exportService, slugifyFilename } from '../services/exportService';

export const exportMarksCSV = asyncHandler(async (req: Request, res: Response) => {
  const teacherId = req.user!._id.toString();
  const role = req.user!.role;
  const quizId = typeof req.query.quizId === 'string' ? req.query.quizId.trim() : '';
  const courseId = typeof req.query.courseId === 'string' ? req.query.courseId.trim() : '';
  const rawFormat = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'xlsx';

  if (rawFormat !== 'xlsx' && rawFormat !== 'csv') {
    res.status(400).json({
      success: false,
      error: { message: 'Unsupported export format. Use "xlsx" or "csv".' },
    });
    return;
  }

  const exportData = await exportService.getTeacherMarksData(teacherId, {
    quizId: quizId || undefined,
    courseId: courseId || undefined,
    requesterRole: role,
  });

  const dateStamp = new Date().toISOString().split('T')[0];
  const fileBase = `${slugifyFilename(exportData.title, exportData.scope)}_marks_${dateStamp}`;

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Export-Row-Count', String(exportData.rows.length));
  res.setHeader('X-Export-Title', encodeURIComponent(exportData.title));
  res.setHeader('X-Export-Course-Title', encodeURIComponent(exportData.courseTitle));
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Disposition, X-Export-Row-Count, X-Export-Title, X-Export-Course-Title',
  );

  if (rawFormat === 'csv') {
    const csv = Buffer.from(`\uFEFF${exportService.generateCSV(exportData.rows, exportData.questionHeaders)}`, 'utf8');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileBase}.csv"`);
    res.setHeader('Content-Length', String(csv.length));
    res.status(200).end(csv);
    return;
  }

  const workbook = exportService.generateXLSX(exportData);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileBase}.xlsx"`);
  res.setHeader('Content-Length', String(workbook.length));
  res.status(200).end(workbook);
});
