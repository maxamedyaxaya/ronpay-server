import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';

import { env } from './lib/env.ts';
import { reviver } from './lib/json.ts';
import { errorHandler, notFound, sendJson } from './middleware/errors.ts';
import { generalLimit } from './middleware/limits.ts';
import { adminRoutes } from './routes/admin.ts';
import { authRoutes } from './routes/auth.ts';
import { memberRoutes } from './routes/member.ts';

/** The Express app (no listening here, so the tests can use it with Supertest). */
export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGINS.split(',').map((o) => o.trim()), credentials: true, exposedHeaders: ['X-Admin-Token'] }));
  app.use(express.json({ limit: '100kb', reviver }));
  app.use(cookieParser());
  app.use(sendJson);
  app.use(generalLimit);

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  app.use(authRoutes);
  app.use(memberRoutes);
  app.use(adminRoutes);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
