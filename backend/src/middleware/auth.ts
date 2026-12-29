import type { NextFunction, Request, RequestHandler, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import type { ActorRole, AuthTokenPayload } from '../models/types';
import { httpError } from './error';

export function verifySession(token: string): AuthTokenPayload {
  const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  if (typeof claims === 'string' || typeof claims.sub !== 'string' || !claims.sub.trim() ||
      !['user', 'worker', 'admin'].includes(claims.role) || claims.purpose !== undefined ||
      typeof claims.exp !== 'number') {
    throw new Error('Expected a signed session');
  }
  return claims as AuthTokenPayload;
}

export const authenticate: RequestHandler = (req: Request, _res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;

  if (!token) {
    next(httpError(401, 'Missing bearer token'));
    return;
  }

  try {
    req.auth = verifySession(token);
    next();
  } catch {
    next(httpError(401, 'Invalid or expired token'));
  }
};

export function requireRole(...roles: ActorRole[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      next(httpError(401, 'Authentication required'));
      return;
    }

    if (!roles.includes(req.auth.role)) {
      next(httpError(403, 'Insufficient permissions'));
      return;
    }

    next();
  };
}

