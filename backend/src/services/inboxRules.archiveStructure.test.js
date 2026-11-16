import { describe, it, expect, vi, beforeEach } from 'vitest';

// An inbox rule's archive action files the message where the account's archive structure puts
// it. Where that is, is planArchiveDestinations' job (archiveDestination.test.js); here it is
// stubbed so only the rule's use of the answer is under test.
vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('../utils/mailUtils.js', () => ({
  resolveArchiveFolder: vi.fn(),
  isAllMailFolder: vi.fn(),
  resolveTrashFolder: vi.fn(),
  resolveAllTrashPaths: vi.fn(),
  getDeleteStrategy: vi.fn(),
  adjustFolderCounts: vi.fn(),
}));
vi.mock('./ruleForwarder.js', () => ({ forwardRuleMessage: vi.fn() }));
vi.mock('./archiveDestination.js', () => ({ planArchiveDestinations: vi.fn() }));

const { query } = await import('./db.js');
const { resolveArchiveFolder, isAllMailFolder, adjustFolderCounts } = await import('../utils/mailUtils.js');
const { planArchiveDestinations } = await import('./archiveDestination.js');
import { applyInboxRules } from './inboxRules.js';

const account = { id: 'acc-1', user_id: 'user-1', folder_mappings: {} };
const msg = { id: 'msg-1', uid: 100, folder: 'INBOX', account_id: 'acc-1', fromEmail: 'sender@example.com', fromName: 'Sender',
  to: [], subject: 'Test', is_read: false, hasAttachments: false, parsedHeaders: {} };
const rule = { id: 'rule-1', user_id: 'user-1', account_id: null, enabled: true, stop_processing: false, condition_logic: 'AND',
  conditions: [{ field: 'from', operator: 'contains', value: 'sender@' }], actions: [{ type: 'archive', value: '' }] };
const imap = { bulkMoveMessages: vi.fn(), setFlag: vi.fn(), _guardMoveUid: vi.fn(), _unguardMoveUid: vi.fn(), syncFolderOnDemand: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  query.mockResolvedValueOnce({ rows: [rule] }).mockResolvedValue({ rows: [] });
  resolveArchiveFolder.mockResolvedValue('Archive');
  isAllMailFolder.mockResolvedValue(false);
  imap.bulkMoveMessages.mockResolvedValue({ failed: [], uidMap: new Map([[100, 200]]) });
});

describe('applyInboxRules — archive structure', () => {
  it('moves the message into the subfolder the plan names', async () => {
    planArchiveDestinations.mockImplementation(async (_imap, _account, _folder, msgs) => ({ groups: new Map([['Archive/2025', msgs]]), failed: [] }));

    const result = await applyInboxRules([{ ...msg }], account, imap);

    expect(planArchiveDestinations).toHaveBeenCalledWith(imap, account, 'Archive', [expect.objectContaining({ id: 'msg-1' })], { allMail: false });
    expect(imap.bulkMoveMessages).toHaveBeenCalledWith(account, [100], 'INBOX', 'Archive/2025');
    expect(query).toHaveBeenCalledWith('UPDATE messages SET folder = $1, uid = $2 WHERE id = $3', ['Archive/2025', 200, 'msg-1']);
    expect(adjustFolderCounts).toHaveBeenCalledWith('acc-1', 'Archive/2025', 1, 1);
    expect(result.remaining).toHaveLength(0);
  });

  it('leaves the message in the inbox when its subfolder cannot be created', async () => {
    planArchiveDestinations.mockImplementation(async (_imap, _account, _folder, msgs) => ({ groups: new Map(), failed: msgs }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await applyInboxRules([{ ...msg }], account, imap);

    expect(imap.bulkMoveMessages).not.toHaveBeenCalled();
    expect(result.remaining).toHaveLength(1);
    errors.mockRestore();
  });
});
