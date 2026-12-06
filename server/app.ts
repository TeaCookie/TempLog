import express from 'express';
import pg from 'pg';
import type { Request, Response, NextFunction } from 'express';
import { createPushRouter } from './push/router.js';
import { createReadingsRouter } from './readings/router.js';
import { createAuthService, type AuthService, type AuthUser } from './auth.js';

const { Pool } = pg;
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let fixedTime: Date | undefined;
const clock = {
  now() {
    return new Date(fixedTime ?? Date.now());
  },
  set(value: string) {
    fixedTime = new Date(value);
  },
};

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return undefined;
  return authorization.slice('Bearer '.length).trim() || undefined;
}

export function requireUser(auth: AuthService) {
  return async (request: Request, response: Response, next: NextFunction) => {
    const token = bearerToken(request);
    if (!token) {
      response.status(401).json({ error: 'Sign-in is required' });
      return;
    }
    const user = await auth.verify(token);
    if (!user) {
      response.status(401).json({ error: 'Your sign-in has expired or is invalid' });
      return;
    }
    request.authUser = user;
    next();
  };
}

export function requireAdmin(auth: AuthService) {
  const requireAuthenticatedUser = requireUser(auth);
  return async (request: Request, response: Response, next: NextFunction) => {
    await requireAuthenticatedUser(request, response, (error?: unknown) => {
      if (error) return next(error);
      if (request.authUser?.role !== 'admin') {
        response.status(403).json({ error: 'Admin access is required' });
        return;
      }
      next();
    });
  };
}

export function createApp(auth: AuthService, database = pool) {
  const app = express();
  const requireAuthenticatedUser = requireUser(auth);

  app.use(express.json());
  app.use('/api/push', createPushRouter(database));
  app.use('/api/readings', createReadingsRouter(database, requireAdmin(auth)));

  app.post('/api/auth/login', async (request, response) => {
    if (!auth.signIn) {
      response.status(404).json({ error: 'Use Firebase Auth to sign in' });
      return;
    }
    const body = request.body as { email?: unknown; password?: unknown } | undefined;
    if (typeof body?.email !== 'string' || typeof body.password !== 'string') {
      response.status(400).json({ error: 'Email and password are required' });
      return;
    }
    try {
      response.json(await auth.signIn(body.email, body.password));
    } catch {
      response.status(401).json({ error: 'Invalid email or password' });
    }
  });

  app.get('/api/auth/me', requireAuthenticatedUser, (request, response) => {
    response.json({ user: request.authUser });
  });

  app.post('/api/recorders', requireAdmin(auth), async (request, response) => {
    if (!auth.createRecorder) {
      response.status(501).json({ error: 'Recorder account creation is not available' });
      return;
    }
    const body = request.body as { email?: unknown; password?: unknown; phoneNumber?: unknown } | undefined;
    if (typeof body?.email !== 'string' || !/^\S+@\S+\.\S+$/.test(body.email.trim()) ||
        typeof body.password !== 'string' || body.password.length < 6 ||
        typeof body.phoneNumber !== 'string' || !/^\+[1-9]\d{7,14}$/.test(body.phoneNumber.trim())) {
      response.status(400).json({ error: 'Enter a valid email, a password of at least 6 characters, and a phone number in E.164 format' });
      return;
    }
    try {
      const result = await auth.createRecorder(body.email, body.password, body.phoneNumber.trim());
      response.set('Cache-Control', 'no-store').status(201).json(result);
    } catch (error) {
      if ((error as { reason?: string })?.reason === 'already-exists') {
        response.status(409).json({ error: 'An account already uses that email or phone number' });
        return;
      }
      if ((error as { reason?: string })?.reason === 'invalid') {
        response.status(400).json({ error: 'Firebase rejected the account details' });
        return;
      }
      response.status(500).json({ error: 'Could not create recorder account' });
    }
  });

  app.get('/api/sessions', requireAdmin(auth), (_request, response) => {
    response.json({ sessions: [] });
  });

  app.get('/api/health', async (_request, response) => {
    try {
      await database.query('SELECT 1');
      response.json({ status: 'ok', database: 'Postgres', currentTime: clock.now().toISOString() });
    } catch {
      response.status(503).json({ status: 'unavailable', database: 'Postgres' });
    }
  });

  if (process.env.NODE_ENV === 'test') {
    app.put('/api/test/clock', (request, response) => {
      const value = request.body?.currentTime;
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        response.status(400).json({ error: 'currentTime must be a valid date string' });
        return;
      }
      clock.set(value);
      response.json({ currentTime: clock.now().toISOString() });
    });
  }
  return app;
}

export const app = createApp(createAuthService());
