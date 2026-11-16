import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));

import { query } from './db.js';
import { archiveSubpath, planArchiveDestinations } from './archiveDestination.js';

const ACCOUNT_ID = 'acct-1';
let granularity;
// The account object carries no setting on purpose: the planner must read it from the database.
const account = value => { granularity = value; return { id: ACCOUNT_ID, user_id: 'user-1' }; };
const local = (y, m, d) => new Date(y, m - 1, d, 12);

// A fake folders table plus an engine whose ensureFolder joins with the server's delimiter.
function setup({ delimiter = '/', rows = ['Archive'], failOn = null } = {}) {
  const folders = new Set(rows);
  const dates = new Map();
  query.mockImplementation(async (sql, params) => {
    if (/SELECT archive_granularity FROM email_accounts/.test(sql)) return { rows: [{ archive_granularity: granularity }] };
    if (/SELECT id, date FROM messages/.test(sql)) {
      return { rows: params[0].map(id => ({ id, date: dates.get(id) ?? null })) };
    }
    if (/SELECT delimiter FROM folders/.test(sql)) return { rows: [{ delimiter }] };
    if (/SELECT path FROM folders WHERE account_id = \$1 AND path = \$2/.test(sql)) {
      return { rows: folders.has(params[1]) ? [{ path: params[1] }] : [] };
    }
    if (/INSERT INTO folders/.test(sql)) { folders.add(params[1]); return { rows: [] }; }
    throw new Error(`unexpected query: ${sql}`);
  });
  const imapManager = {
    broadcast: vi.fn(),
    ensureFolder: vi.fn(async (_account, requested) => {
      if (failOn && requested.endsWith(failOn)) throw new Error('NO [CANNOT] not allowed');
      return { path: requested.split('/').join(delimiter), created: true };
    }),
  };
  return { folders, dates, imapManager };
}

const ids = groups => Object.fromEntries([...groups].map(([dest, msgs]) => [dest, msgs.map(m => m.id)]));

describe('archiveSubpath', () => {
  it('names the year, or the year and zero-padded month', () => {
    expect(archiveSubpath(local(2025, 3, 14), 'year')).toBe('2025');
    expect(archiveSubpath(local(2025, 3, 14), 'month')).toBe('2025/03');
    expect(archiveSubpath(local(2025, 12, 1).toISOString(), 'month')).toBe('2025/12');
  });

  it('has no subfolder for a single folder, an unknown setting or a missing date', () => {
    expect(archiveSubpath(local(2025, 3, 14), 'none')).toBeNull();
    expect(archiveSubpath(local(2025, 3, 14), 'decade')).toBeNull();
    expect(archiveSubpath(null, 'year')).toBeNull();
    expect(archiveSubpath('not a date', 'year')).toBeNull();
  });
});

describe('planArchiveDestinations', () => {
  beforeEach(() => { query.mockReset(); });

  it('leaves a single-folder account exactly as today, without touching IMAP', async () => {
    const { imapManager } = setup();
    const msgs = [{ id: 'a', date: local(2024, 1, 1) }];
    const { groups, failed } = await planArchiveDestinations(imapManager, account('none'), 'Archive', msgs);
    expect(ids(groups)).toEqual({ Archive: ['a'] });
    expect(failed).toEqual([]);
    expect(imapManager.ensureFolder).not.toHaveBeenCalled();
  });

  it('ignores the setting when the archive is Gmail All Mail', async () => {
    const { imapManager } = setup();
    const msgs = [{ id: 'a', date: local(2024, 1, 1) }];
    const { groups } = await planArchiveDestinations(imapManager, account('year'), '[Gmail]/All Mail', msgs, { allMail: true });
    expect(ids(groups)).toEqual({ '[Gmail]/All Mail': ['a'] });
    expect(imapManager.ensureFolder).not.toHaveBeenCalled();
  });

  it('groups by year, creates each folder once and records it', async () => {
    const { imapManager, folders } = setup();
    const msgs = [
      { id: 'a', date: local(2024, 5, 1) },
      { id: 'b', date: local(2025, 1, 2) },
      { id: 'c', date: local(2024, 11, 30) },
    ];
    const { groups, failed } = await planArchiveDestinations(imapManager, account('year'), 'Archive', msgs);
    expect(ids(groups)).toEqual({ 'Archive/2024': ['a', 'c'], 'Archive/2025': ['b'] });
    expect(failed).toEqual([]);
    expect(imapManager.ensureFolder).toHaveBeenCalledTimes(2);
    expect(imapManager.ensureFolder).toHaveBeenCalledWith(expect.anything(), 'Archive/2024', { resolvePath: true });
    expect(folders.has('Archive/2024') && folders.has('Archive/2025')).toBe(true);
    expect(imapManager.broadcast).toHaveBeenCalledWith({ type: 'folders_synced', accountId: ACCOUNT_ID }, 'user-1');
  });

  it('nests the month under the year on the server delimiter', async () => {
    const { imapManager } = setup({ delimiter: '.', rows: ['INBOX.Archive'] });
    const msgs = [{ id: 'a', date: local(2025, 3, 14) }];
    const { groups } = await planArchiveDestinations(imapManager, account('month'), 'INBOX.Archive', msgs);
    expect(ids(groups)).toEqual({ 'INBOX.Archive.2025.03': ['a'] });
    expect(imapManager.ensureFolder.mock.calls.map(c => c[1])).toEqual(['INBOX.Archive/2025', 'INBOX.Archive.2025/03']);
  });

  it('uses a folder that is already known without asking the server', async () => {
    const { imapManager } = setup({ rows: ['Archive', 'Archive/2025'] });
    const { groups } = await planArchiveDestinations(imapManager, account('year'), 'Archive', [{ id: 'a', date: local(2025, 6, 1) }]);
    expect(ids(groups)).toEqual({ 'Archive/2025': ['a'] });
    expect(imapManager.ensureFolder).not.toHaveBeenCalled();
    expect(imapManager.broadcast).not.toHaveBeenCalled();
  });

  it('reads dates the caller did not load', async () => {
    const { imapManager, dates } = setup();
    dates.set('a', local(2023, 2, 2));
    const { groups } = await planArchiveDestinations(imapManager, account('year'), 'Archive', [{ id: 'a' }]);
    expect(ids(groups)).toEqual({ 'Archive/2023': ['a'] });
  });

  it('files a message without a date in the archive folder itself', async () => {
    const { imapManager } = setup();
    const { groups } = await planArchiveDestinations(imapManager, account('year'), 'Archive', [{ id: 'a', date: null }]);
    expect(ids(groups)).toEqual({ Archive: ['a'] });
  });

  it('reports the messages whose folder could not be created, and moves nothing of theirs elsewhere', async () => {
    const { imapManager } = setup({ failOn: '2024' });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const msgs = [{ id: 'a', date: local(2024, 5, 1) }, { id: 'b', date: local(2025, 5, 1) }];
    const { groups, failed } = await planArchiveDestinations(imapManager, account('year'), 'Archive', msgs);
    expect(ids(groups)).toEqual({ 'Archive/2025': ['b'] });
    expect(failed.map(m => m.id)).toEqual(['a']);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });
});
