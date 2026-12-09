import { NextFunction, Request, Response } from 'express';
import { ZodType } from 'zod';

const formatFieldLabel = (path: readonly PropertyKey[]): string => {
  if (!path.length) return '';
  const raw = String(path[path.length - 1]);
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase());
};

export const validateBody = <T>(schema: ZodType<T>) => (req: Request, res: Response, next: NextFunction) => {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => ({
      field: issue.path.join('.') || 'body',
      message: issue.message,
    }));
    const readable = result.error.issues
      .slice(0, 2)
      .map((issue) => {
        const label = formatFieldLabel(issue.path);
        if (!label || issue.message.toLowerCase().includes(label.toLowerCase())) {
          return issue.message;
        }
        return `${label}: ${issue.message}`;
      })
      .join('; ');
    const message = readable || 'Invalid request data';
    return res.status(400).json({
      success: false,
      message,
      error: { message, fields },
    });
  }
  req.body = result.data;
  next();
};
