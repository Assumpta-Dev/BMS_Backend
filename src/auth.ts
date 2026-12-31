import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';

export type Role = 'SYSTEM_ADMIN' | 'MANAGER' | 'RECEPTION' | 'SALES' | 'KITCHEN' | 'STORE_MANAGER';
export interface AuthUser { id: string; role: Role; businessId: string | null; name: string }

declare global {
  namespace Express { interface Request { user?: AuthUser } }
}

const ROLES: readonly Role[] = ['SYSTEM_ADMIN', 'MANAGER', 'RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER'];

const secret = () => {
  const value = process.env.JWT_SECRET;
  if (!value || value === 'dev-secret-change-me') {
    throw new Error('JWT_SECRET must be configured with a private value');
  }
  return value;
};

export const sign = (u: AuthUser) => jwt.sign(u, secret(), { expiresIn: '12h', algorithm: 'HS256' });

export const err = (status: number, message: string) => Object.assign(new Error(message), { status });

function normalizeOrigin(value: string, allowPath = false): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    if (!allowPath && (url.pathname !== '/' || url.search || url.hash)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Browser-origin check for API requests. The API authenticates with explicit
 * Bearer tokens, not ambient cookies, so non-browser clients without Origin or
 * Referer headers remain compatible and are not exposed to cookie-based CSRF.
 */
export const csrfOrigin = (req: Request, _res: Response, next: NextFunction) => {
  if (req.method === 'OPTIONS') return next();

  const originHeader = req.get('origin');
  const refererHeader = req.get('referer');
  if (!originHeader && !refererHeader) return next();

  const requestOrigin = originHeader
    ? normalizeOrigin(originHeader)
    : normalizeOrigin(refererHeader!, true);
  const allowedOrigins = new Set(
    (process.env.CLIENT_URL || '')
      .split(',')
      .map((value) => normalizeOrigin(value.trim(), true))
      .filter((value): value is string => value !== null)
  );
  const host = req.get('host');
  if (host) {
    const serverOrigin = normalizeOrigin(`${req.protocol}://${host}`);
    if (serverOrigin) allowedOrigins.add(serverOrigin);
  }

  if (!requestOrigin || !allowedOrigins.has(requestOrigin)) {
    return next(err(403, 'Request origin is not allowed'));
  }
  return next();
};

export const auth = (req: Request, _res: Response, next: NextFunction) => {
  const authorization = req.get('authorization') || '';
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(authorization);
  if (!bearer) return next(err(401, 'Please log in again'));
  try {
    const p = jwt.verify(bearer[1], secret(), { algorithms: ['HS256'] });
    if (typeof p === 'string' || typeof p.id !== 'string' || typeof p.name !== 'string' ||
        !ROLES.includes(p.role as Role) ||
        (p.businessId !== null && typeof p.businessId !== 'string')) {
      return next(err(401, 'Please log in again'));
    }
    req.user = { id: p.id, role: p.role, businessId: p.businessId, name: p.name };
    return next();
  } catch {
    return next(err(401, 'Please log in again'));
  }
};

export const allow = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) =>
  roles.includes(req.user!.role) ? next() : next(err(403, 'You do not have access to this'));

export const h = (fn: (req: Request, res: Response) => Promise<any>) =>
  (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
