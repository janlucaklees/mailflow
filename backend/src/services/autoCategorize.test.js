import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./mailAi.js', async (importOriginal) => ({ ...(await importOriginal()), askDecisions: vi.fn() }));
vi.mock('./mailAiQueue.js', () => ({ registerMailAiTask: vi.fn() }));

import { query } from './db.js';
import { askDecisions, MailAiError } from './mailAi.js';
import { autoCategorizeMessage } from './autoCategorize.js';

const MESSAGE = {
  id: 'm1', account_id: 'a1', owner_id: 'u1', folder: 'INBOX', subject: 'Winter sale',
  from_name: 'Shop', from_email: 'news@shop.example', snippet: 'Now 50% off', body_text: null,
  is_bulk: true, list_unsubscribe: '<https://shop.example/u>', category: 'newsletter', category_source: null,
};
const chances = (winner) => ({ category: { primary: 0.1, newsletter: 0.1, promotion: 0.1, automated: 0.1, social: 0.1, [winner]: 0.6 } });
let wanted;
const imapManager = { broadcast: vi.fn() };
const run = (change = {}) => autoCategorizeMessage({ ...MESSAGE, ...change }, { imapManager });
const updates = () => query.mock.calls.filter(([sql]) => /UPDATE messages/.test(sql));

beforeEach(() => {
  vi.clearAllMocks();
  wanted = true;
  askDecisions.mockResolvedValue(chances('promotion'));
  query.mockImplementation(async sql => (/UPDATE messages/.test(sql)
    ? { rows: [], rowCount: 1 }
    : { rows: wanted ? [{}] : [] }));
});

describe('autoCategorizeMessage', () => {
  // Hours after it arrived, on the nightly run: what the user has read is sorted as well.
  it.each([false, true])('replaces the header guess, and records that the AI decided (read: %s)', async (isRead) => {
    await run({ is_read: isRead });
    expect(updates()).toHaveLength(1);
    expect(updates()[0][0]).toMatch(/category_source = 'ai'[\s\S]*category_source IS NULL AND folder = \$3 AND is_deleted = false/);
    expect(updates()[0][1]).toEqual(['promotion', 'm1', 'INBOX']);
  });

  it('tells open windows, so the message changes tab without a reload', async () => {
    await run();
    expect(imapManager.broadcast).toHaveBeenCalledWith({ type: 'folder_updated', folder: 'INBOX', accountId: 'a1' }, 'u1');
  });

  it('tells nobody when the category stays the same', async () => {
    askDecisions.mockResolvedValue(chances('newsletter'));
    await run();
    expect(imapManager.broadcast).not.toHaveBeenCalled();
  });

  it('stores Primary as itself, so the message counts as decided', async () => {
    askDecisions.mockResolvedValue(chances('primary'));
    await run({ category: null });
    expect(updates()[0][1]).toEqual(['primary', 'm1', 'INBOX']);
  });

  it.each([
    ['a category the user picked', { category_source: 'user' }],
    ['a category a rule set', { category_source: 'rule' }],
    ['a sender on the social list', { category: 'social' }],
    ['a message moved out of the inbox while it waited', { folder: 'Archive' }],
  ])('sends nothing for %s', async (_name, change) => {
    await run(change);
    expect(askDecisions).not.toHaveBeenCalled();
    expect(updates()).toEqual([]);
  });

  it('sends nothing once the setting is off', async () => {
    wanted = false;
    await run();
    expect(askDecisions).not.toHaveBeenCalled();
  });

  it('changes nothing when the setting is switched off while the model is thinking', async () => {
    askDecisions.mockImplementation(async () => { wanted = false; return chances('promotion'); });
    await run();
    expect(updates()).toEqual([]);
  });

  it('lets a failure reach the queue and keeps the header guess', async () => {
    askDecisions.mockRejectedValueOnce(new MailAiError('offline', { retryable: true }));
    await expect(run()).rejects.toMatchObject({ retryable: true });
    expect(updates()).toEqual([]);
  });
});

it('puts the same readable text to the model as the spam check, HTML-only mail included', async () => {
  await run({ body_html: '<p>Now <b>50%</b> off</p><a href="https://shop.example/sale">Shop now</a>' });
  const { state, questions } = askDecisions.mock.calls[0][0];
  expect(state).toBe('From: Shop <news@shop.example>\nSubject: Winter sale\nMass mailing with unsubscribe link: yes\n\nNow 50% off\n[Shop now](https://shop.example/sale)');
  expect(Object.keys(questions.category.criteria)).toEqual(['primary', 'newsletter', 'promotion', 'automated', 'social']);
});
