import type { NextFunction, Request, Response } from 'express';

export class HttpError extends Error {
  statusCode: number;
  details?: unknown;

  constructor(statusCode: number, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function httpError(statusCode: number, message: string, details?: unknown) {
  return new HttpError(statusCode, message, details);
}

export function asyncHandler<T extends Request>(
  handler: (req: T, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: T, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(httpError(404, `Route not found: ${req.method} ${req.originalUrl}`));
}

export function errorHandler(error: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (error instanceof HttpError) {
    res.status(error.statusCode).json({
      error: {
        message: error.message,
        details: error.details
      }
    });
    return;
  }

  const kind = (error as {type?: string} | null)?.type;
  if (kind === 'entity.parse.failed' || kind === 'entity.too.large') {
    const large = kind === 'entity.too.large';
    res.status(large ? 413 : 400).json({ error: { message: large ? 'Payload too large' : 'Invalid JSON' } });
    return;
  }
  res.status(500).json({ error: { message: 'Unexpected server error' } });
}

