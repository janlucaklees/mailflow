import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';

const mocks = vi.hoisted(() => ({ user: {} }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'u1' }; next(); },
  requireAdmin: (_req, _res, next) => next(),
}));
vi.mock('../services/db.js', () => ({ query: vi.fn(async () => ({ rows: [mocks.user] })) }));
vi.mock('../services/mailAi.js', () => ({
  getMailAiConfig: async () => ({ baseUrl: 'x', model: 'm' }),
  completeJson: vi.fn(), getPublicMailAiConfig: vi.fn(), saveMailAiConfig: vi.fn(),
}));
vi.mock('../services/mailAiQueue.js', () => ({
  getMailAiQueueStatus: async () => ({ waiting: 0, paused: false, lastError: null }), resumeMailAiQueue: vi.fn(),
}));

import routes from './mailAi.js';

describe('GET /api/mail-ai/status', () => {
  let server;
  beforeAll(async () => {
    const app = express();
    app.use('/api/mail-ai', routes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));

  // Without this the Categories switch looks usable to a user whose mail is never sorted.
  it.each([true, false])('tells a user whether the admin allows them AI (%s)', async (allowed) => {
    mocks.user = { is_admin: false, ai_enabled: allowed };
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/mail-ai/status`);
    expect(await response.json()).toMatchObject({ configured: true, allowed });
  });
});
