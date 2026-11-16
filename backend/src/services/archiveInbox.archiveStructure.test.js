import { beforeEach, describe, expect, it, vi } from 'vitest';

// archiveInboxCopy (GTD's Done) files the copy where the account's archive structure puts it.
// The plan itself is archiveDestination.test.js's subject and is stubbed here.
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./messageRowsDeleted.js', () => ({ notifyMessageRowsDeleted: vi.fn() }));
vi.mock('./archiveDestination.js', () => ({ planArchiveDestinations: vi.fn() }));
vi.mock('../utils/mailUtils.js', () => ({
  resolveArchiveFolder: vi.fn(async () => 'Archive'),
  isAllMailFolder: vi.fn(async () => false),
  adjustFolderCounts: vi.fn(async () => {}),
}));

import { query } from './db.js';
import { planArchiveDestinations } from './archiveDestination.js';
import { adjustFolderCounts } from '../utils/mailUtils.js';
import { archiveInboxCopy } from './archiveInbox.js';

const account = { id: 'acc-1', user_id: 'user-1', folder_mappings: {} };
const copy = { id: 'msg-1', uid: 7, folder: 'INBOX' };
const imap = { _guardMoveUid: vi.fn(), _unguardMoveUid: vi.fn(), moveMessage: vi.fn(), syncFolderOnDemand: vi.fn() };

describe('archiveInboxCopy — archive structure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    imap.moveMessage.mockResolvedValue(70);
    query.mockResolvedValue({ rowCount: 1, rows: [{ is_read: false }] });
  });

  it('moves the copy into the subfolder the plan names and repoints its row there', async () => {
    planArchiveDestinations.mockImplementation(async (_imap, _account, _folder, msgs) => ({ groups: new Map([['Archive/2025/03', msgs]]), failed: [] }));

    const result = await archiveInboxCopy(imap, account, copy);

    expect(result).toEqual({ archived: true, noArchiveFolder: false, uidKnown: true });
    expect(planArchiveDestinations).toHaveBeenCalledWith(imap, account, 'Archive', [copy], { allMail: false });
    expect(imap.moveMessage).toHaveBeenCalledWith(account, 7, 'INBOX', 'Archive/2025/03');
    expect(query.mock.calls[0][1]).toEqual(['Archive/2025/03', 70, 'msg-1', 'INBOX']);
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'Archive/2025/03', 1, 1);
  });

  it('throws, moving nothing, when the subfolder cannot be created', async () => {
    planArchiveDestinations.mockImplementation(async (_imap, _account, _folder, msgs) => ({ groups: new Map(), failed: msgs }));

    await expect(archiveInboxCopy(imap, account, copy)).rejects.toThrow(/no archive folder/);
    expect(imap.moveMessage).not.toHaveBeenCalled();
    expect(imap._guardMoveUid).not.toHaveBeenCalled();
  });
});
