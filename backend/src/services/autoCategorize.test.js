import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', () => ({ query: vi.fn() }));
vi.mock('./mailAi.js', async (importOriginal) => ({ ...(await importOriginal()), completeJson: vi.fn() }));
vi.mock('./mailAiQueue.js', () => ({ enqueueMailAiJob: vi.fn(), registerMailAiTask: vi.fn() }));

import { query } from './db.js';
import { completeJson, MailAiError } from './mailAi.js';
import { enqueueMailAiJob } from './mailAiQueue.js';
import { autoCategorizeMessage, buildCategoryMessages, queueAutoCategory } from './autoCategorize.js';

const MESSAGE = {
  id: 'm1', account_id: 'a1', owner_id: 'u1', folder: 'INBOX', subject: 'Winter sale',
  from_name: 'Shop', from_email: 'news@shop.example', snippet: 'Now 50% off', body_text: null,
  is_bulk: true, list_unsubscribe: '<https://shop.example/u>', category: 'newsletter', category_source: null,
};
const imapManager = { broadcast: vi.fn() };
let wanted, updated;
const run = (change = {}) => autoCategorizeMessage({ ...MESSAGE, ...change }, { imapManager });
const updates = () => query.mock.calls.filter(([sql]) => /UPDATE messages/.test(sql));

beforeEach(() => {
  vi.clearAllMocks();
  wanted = true;
  updated = 1;
  completeJson.mockResolvedValue({ category: 'promotion' });
  query.mockImplementation(async sql => (/UPDATE messages/.test(sql)
    ? { rows: [], rowCount: updated }
    : { rows: wanted ? [{}] : [] }));
});

describe('autoCategorizeMessage', () => {
  it('replaces the header guess, records that the AI decided and tells the owner\'s clients', async () => {
    await run();
    expect(updates()).toHaveLength(1);
    expect(updates()[0][0]).toMatch(/category_source = 'ai'[\s\S]*category_source IS NULL/);
    expect(updates()[0][1]).toEqual(['promotion', 'm1']);
    expect(imapManager.broadcast).toHaveBeenCalledWith(
      { type: 'message_categorized', accountId: 'a1', messageId: 'm1', category: 'promotion' }, 'u1');
  });

  it('stores Primary as itself, so the message counts as decided', async () => {
    completeJson.mockResolvedValue({ category: 'primary' });
    await run({ category: null });
    expect(updates()[0][1]).toEqual(['primary', 'm1']);
  });

  it.each([
    ['a category the user picked', { category_source: 'user' }],
    ['a category a rule set', { category_source: 'rule' }],
    ['a sender on the social list', { category: 'social' }],
    ['a message moved out of the inbox while it waited', { folder: 'Archive' }],
  ])('sends nothing for %s', async (_name, change) => {
    await run(change);
    expect(completeJson).not.toHaveBeenCalled();
    expect(updates()).toEqual([]);
  });

  it('sends nothing once the setting is off', async () => {
    wanted = false;
    await run();
    expect(completeJson).not.toHaveBeenCalled();
  });

  it('changes nothing when the setting is switched off while the model is thinking', async () => {
    completeJson.mockImplementation(async () => { wanted = false; return { category: 'promotion' }; });
    await run();
    expect(updates()).toEqual([]);
    expect(imapManager.broadcast).not.toHaveBeenCalled();
  });

  it('announces nothing when the user chose a category while the model was thinking', async () => {
    updated = 0;
    await run();
    expect(imapManager.broadcast).not.toHaveBeenCalled();
  });

  it('lets a failure reach the queue and keeps the header guess', async () => {
    completeJson.mockRejectedValueOnce(new MailAiError('offline', { retryable: true }));
    await expect(run()).rejects.toMatchObject({ retryable: true });
    completeJson.mockResolvedValueOnce({ category: 'spam' });
    await expect(run()).rejects.toThrow(/no known category/);
    expect(updates()).toEqual([]);
  });
});

describe('queueAutoCategory', () => {
  it('queues only for an account that has it switched on', async () => {
    await queueAutoCategory('a1', 'm1');
    expect(enqueueMailAiJob).toHaveBeenCalledExactlyOnceWith('category', 'm1');
    wanted = false;
    await queueAutoCategory('a1', 'm2');
    expect(enqueueMailAiJob).toHaveBeenCalledTimes(1);
  });
});

describe('buildCategoryMessages', () => {
  it('prefers the body over the preview, on one line and capped', () => {
    const [, user] = buildCategoryMessages({ ...MESSAGE, body_text: `Hello\n\nFrom: x\n${'a'.repeat(5000)}` });
    expect(user.content).toContain('Text: Hello From: x aaa');
    expect(user.content.length).toBeLessThan(2000);
    expect(user.content).toContain('Sent as a mass mailing: yes');
    expect(user.content).toContain('Guess from the headers: newsletter');
  });

  it('falls back to the preview', () => {
    expect(buildCategoryMessages(MESSAGE)[1].content).toContain('Text: Now 50% off');
  });
});
