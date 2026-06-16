import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AuthTokenPayload, ID, User } from '../types';
import { IStore } from '../store';

const JWT_SECRET = process.env.JWT_SECRET || 'kanban-dev-secret-change-me-please';
const TOKEN_EXPIRES_IN = '7d';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthTokenPayload & { user: User };
    }
  }
}

export function signToken(user: { id: ID; name: string }): string {
  return jwt.sign(
    { userId: user.id, name: user.name },
    JWT_SECRET,
    { expiresIn: TOKEN_EXPIRES_IN }
  );
}

export function verifyToken(token: string): AuthTokenPayload | null {
  try {
    return jwt.verify(token, JWT_SECRET) as AuthTokenPayload;
  } catch {
    return null;
  }
}

export function createAuthMiddleware(store: IStore) {
  return function authMiddleware(req: Request, res: Response, next: NextFunction) {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : (req.query.token as string) || (req.body?.token);

    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const payload = verifyToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    const user = store.getUserOrCreate(payload.userId, payload.name);
    req.auth = { ...payload, user };
    next();
  };
}

export function createAuthRoutes(store: IStore) {
  const router = require('express').Router();

  router.post('/auth/login', async (req: Request, res: Response) => {
    const { userId, name } = req.body || {};
    if (!userId || !name) {
      res.status(400).json({ error: 'userId and name are required' });
      return;
    }
    const user = store.getUserOrCreate(userId, name);
    user.name = name;
    store.saveUser(user);
    const token = signToken({ id: userId, name });
    res.json({ token, user });
  });

  router.post('/auth/register', async (req: Request, res: Response) => {
    const { name } = req.body || {};
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const { v4: uuidv4 } = require('uuid');
    const userId = uuidv4();
    const user = store.getUserOrCreate(userId, name);
    store.saveUser(user);
    const token = signToken({ id: userId, name });
    res.status(201).json({ token, user });
  });

  return router;
}
