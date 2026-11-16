import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({ imapManager: { connectAccount: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('../services/connectionPolicy.js', () => ({
  getConnectionPolicy: vi.fn().mockResolvedValue({ allowPrivateHosts: false, allowInsecureTls: false, allowNonstandardPorts: false }),
}));

import express from 'express';
import accountRoutes, { SAFE_FIELDS } from './accounts.js';
import { query } from '../services/db.js';

const ID = '55555555-5555-5555-5555-555555555555';

describe('archive structure setting', () => {
  let server, base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/accounts', accountRoutes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/accounts`;
  });
  afterAll(async () => { await new Promise(resolve => server.close(resolve)); });
  beforeEach(() => { query.mockReset(); });

  const put = body => fetch(`${base}/${ID}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('is returned with the account', () => {
    expect(SAFE_FIELDS).toContain('archive_granularity');
  });

  for (const value of ['none', 'year', 'month']) {
    it(`saves archive_granularity=${value}`, async () => {
      query.mockResolvedValueOnce({ rows: [{ id: ID }] });
      query.mockResolvedValueOnce({ rows: [{ id: ID, archive_granularity: value }] });
      const response = await put({ archive_granularity: value });
      expect(response.status).toBe(200);
      expect((await response.json()).archive_granularity).toBe(value);
      expect(query.mock.calls[1][0]).toContain('archive_granularity = $1');
      expect(query.mock.calls[1][1]).toEqual([value, ID]);
    });
  }

  for (const value of ['decade', '', null, 1]) {
    it(`rejects archive_granularity=${JSON.stringify(value)} before updating the account`, async () => {
      query.mockResolvedValueOnce({ rows: [{ id: ID }] });
      const response = await put({ archive_granularity: value });
      expect(response.status).toBe(400);
      expect(query).toHaveBeenCalledTimes(1);
    });
  }
});
