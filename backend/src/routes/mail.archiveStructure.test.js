import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The archive action with a yearly or monthly archive structure: each message is moved into the
// subfolder its date puts it in, one IMAP move per destination, and every destination is
// re-homed, counted and announced on its own. The planner itself is tested in
// archiveDestination.test.js; here it runs for real against a fake folders table.
vi.mock('../services/db.js', () => ({ query: vi.fn() }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: (req, _res, next) => { req.session = { userId: 'user-1' }; next(); },
}));
vi.mock('../index.js', () => ({
  imapManager: {
    _guardMoveUid: vi.fn(), _unguardMoveUid: vi.fn(), bulkMoveMessages: vi.fn(), ensureFolder: vi.fn(),
    syncFolderOnDemand: vi.fn(), broadcast: vi.fn(), scheduleCountRefresh: vi.fn(),
  },
}));
vi.mock('../services/ownership.js', async (importOriginal) => ({ ...await importOriginal(), findOwnedMessages: vi.fn() }));
vi.mock('../utils/mailUtils.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveArchiveFolder: vi.fn(async () => 'Archive'),
  isAllMailFolder: vi.fn(async () => false),
  adjustFolderCounts: vi.fn(async () => {}),
}));

import express from 'express';
import mailRoutes from './mail.js';
import { query } from '../services/db.js';
import { imapManager } from '../index.js';
import { findOwnedMessages } from '../services/ownership.js';
import { adjustFolderCounts } from '../utils/mailUtils.js';

const ACCOUNT_ID = 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1';
const ID = n => `b2b2b2b2-2222-4222-8222-00000000000${n}`;
const local = (y, m) => new Date(y, m - 1, 15, 12);
const message = (n, date, uid) => ({
  id: ID(n), account_id: ACCOUNT_ID, folder: 'INBOX', uid, is_read: false, thread_key: `t${n}`, date,
  user_id: 'user-1', folder_mappings: {},
});

let granularity, folders;

describe('bulk-archive into an archive structure', () => {
  let server, base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/mail', mailRoutes);
    await new Promise(resolve => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}/api/mail`;
  });
  afterAll(async () => { await new Promise(resolve => server.close(resolve)); });

  beforeEach(() => {
    vi.clearAllMocks();
    folders = new Set(['INBOX', 'Archive']);
    query.mockImplementation(async (sql, params) => {
      if (/SELECT \* FROM email_accounts/.test(sql)) {
        return { rows: [{ id: ACCOUNT_ID, user_id: 'user-1' }] };
      }
      if (/SELECT archive_granularity FROM email_accounts/.test(sql)) return { rows: [{ archive_granularity: granularity }] };
      if (/SELECT delimiter FROM folders/.test(sql)) return { rows: [{ delimiter: '/' }] };
      if (/SELECT path FROM folders WHERE account_id = \$1 AND path = \$2/.test(sql)) {
        return { rows: folders.has(params[1]) ? [{ path: params[1] }] : [] };
      }
      if (/INSERT INTO folders/.test(sql)) { folders.add(params[1]); return { rows: [] }; }
      return { rows: [] };
    });
    imapManager.ensureFolder.mockImplementation(async (_account, path) => ({ path, created: true }));
    imapManager.bulkMoveMessages.mockImplementation(async (_account, uids) => ({
      uidMap: new Map(uids.map(uid => [Number(uid), Number(uid) + 1000])), succeeded: uids, failed: [],
    }));
  });

  const archive = ids => fetch(`${base}/messages/bulk-archive`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
  });
  const moves = () => imapManager.bulkMoveMessages.mock.calls.map(([, uids, from, to]) => ({ uids, from, to }));

  it('moves each year into its own folder, creating the missing one', async () => {
    granularity = 'year';
    folders.add('Archive/2024');
    findOwnedMessages.mockResolvedValue([message(1, local(2024, 5), 11), message(2, local(2025, 1), 12), message(3, local(2024, 9), 13)]);

    const response = await archive([ID(1), ID(2), ID(3)]);
    expect(response.status).toBe(200);
    expect((await response.json()).archived.sort()).toEqual([ID(1), ID(2), ID(3)]);
    expect(moves()).toEqual([
      { uids: [11, 13], from: 'INBOX', to: 'Archive/2024' },
      { uids: [12], from: 'INBOX', to: 'Archive/2025' },
    ]);
    expect(imapManager.ensureFolder.mock.calls.map(c => c[1])).toEqual(['Archive/2025']);
    expect(adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'Archive/2024', 2, 2);
    expect(adjustFolderCounts).toHaveBeenCalledWith(ACCOUNT_ID, 'Archive/2025', 1, 1);
    const announced = imapManager.broadcast.mock.calls.map(c => c[0]).filter(e => e.type === 'folder_updated').map(e => e.folder);
    expect(announced.sort()).toEqual(['Archive/2024', 'Archive/2025']);
  });

  it('nests the month under the year', async () => {
    granularity = 'month';
    findOwnedMessages.mockResolvedValue([message(1, local(2025, 3), 11)]);
    expect((await archive([ID(1)])).status).toBe(200);
    expect(moves()).toEqual([{ uids: [11], from: 'INBOX', to: 'Archive/2025/03' }]);
  });

  it('archives into the single folder as before', async () => {
    granularity = 'none';
    findOwnedMessages.mockResolvedValue([message(1, local(2024, 5), 11), message(2, local(2025, 1), 12)]);
    expect((await archive([ID(1), ID(2)])).status).toBe(200);
    expect(moves()).toEqual([{ uids: [11, 12], from: 'INBOX', to: 'Archive' }]);
    expect(imapManager.ensureFolder).not.toHaveBeenCalled();
  });

  it('leaves a message in place when its folder cannot be created, and archives the rest', async () => {
    granularity = 'year';
    imapManager.ensureFolder.mockImplementation(async (_account, path) => {
      if (path.endsWith('2024')) throw new Error('NO [CANNOT]');
      return { path, created: true };
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    findOwnedMessages.mockResolvedValue([message(1, local(2024, 5), 11), message(2, local(2025, 1), 12)]);

    const response = await archive([ID(1), ID(2)]);
    expect((await response.json()).archived).toEqual([ID(2)]);
    expect(moves()).toEqual([{ uids: [12], from: 'INBOX', to: 'Archive/2025' }]);
    expect(adjustFolderCounts).not.toHaveBeenCalledWith(ACCOUNT_ID, 'INBOX', -2, -2);
    errors.mockRestore();
  });
});
