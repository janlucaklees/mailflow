import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({ imapManager: {
  connectAccount: vi.fn().mockResolvedValue(undefined),
  disconnectAccount: vi.fn().mockResolvedValue(undefined),
  clearConnectCooldown: vi.fn(),
} }));
vi.mock('../services/connectionPolicy.js', () => ({
  getConnectionPolicy: vi.fn().mockResolvedValue({ allowPrivateHosts: true, allowInsecureTls: false, allowNonstandardPorts: false }),
}));
vi.mock('../services/encryption.js', () => ({ encrypt: (v) => v }));
vi.mock('../services/hostValidation.js', () => ({ validateHost: vi.fn(async () => null) }));

import express from 'express';
import accountRoutes from './accounts.js';
import { query } from '../services/db.js';
import { imapManager } from '../index.js';

const ID = '55555555-5555-4555-8555-555555555555';
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

describe('PUT /api/accounts/:id ai_categorization_enabled', () => {
  let server;
  let base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/accounts', accountRoutes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/accounts`;
  });
  afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
  beforeEach(() => {
    imapManager.connectAccount.mockClear();
    imapManager.disconnectAccount.mockClear();
    query.mockReset().mockImplementation(async (sql) => {
      if (/^SELECT id, oauth_provider/.test(sql)) return { rows: [{ id: ID, oauth_provider: null }] };
      if (/^UPDATE email_accounts/.test(sql)) return { rows: [{ id: ID, protocol: 'imap', enabled: true, ai_categorization_enabled: true }] };
      if (/^SELECT \* FROM email_accounts/.test(sql)) return { rows: [{ id: ID, protocol: 'imap', enabled: true, ai_categorization_enabled: true }] };
      return { rows: [] };
    });
  });

  const put = (body) => fetch(`${base}/${ID}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('writes the column and returns it', async () => {
    const res = await put({ ai_categorization_enabled: true });
    expect(res.status).toBe(200);
    expect((await res.json()).ai_categorization_enabled).toBe(true);
    const sql = query.mock.calls.find(([q]) => /^UPDATE email_accounts/.test(q))?.[0] || '';
    expect(sql).toContain('ai_categorization_enabled = $1');
  });

  it('rejects a nonboolean without a write', async () => {
    expect((await put({ ai_categorization_enabled: 'yes' })).status).toBe(400);
    expect((await put({ advanced_spam_enabled: null })).status).toBe(400);
    expect(query.mock.calls.some(([q]) => /^UPDATE email_accounts/.test(q))).toBe(false);
  });

  // The queue reads the column fresh for every message, so the connection stays up.
  it('does not reconnect the account', async () => {
    expect((await put({ ai_categorization_enabled: true })).status).toBe(200);
    await tick();
    expect(imapManager.disconnectAccount).not.toHaveBeenCalled();
    expect(imapManager.connectAccount).not.toHaveBeenCalled();
  });
});
