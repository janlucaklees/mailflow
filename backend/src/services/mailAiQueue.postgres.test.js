import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { randomUUID } from 'crypto';
import pg from 'pg';

const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({ query: (text, params) => boundary.pool.query(text, params) }));
vi.mock('./mailAi.js', () => ({ getMailAiConfig: vi.fn(async () => ({ baseUrl: 'x', model: 'm' })) }));

const { getMailAiConfig } = await import('./mailAi.js');
const {
  drainMailAiQueue, enqueueMailAiJob, getMailAiQueueStatus, MAX_ATTEMPTS, registerMailAiTask, resumeMailAiQueue, startMailAiQueue, stopMailAiQueue,
} = await import('./mailAiQueue.js');

const MIGRATION = new URL('../../migrations/0087_mail_ai_jobs.sql', import.meta.url);

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('mail AI queue in PostgreSQL', () => {
  const schema = `mail_ai_${process.pid}_${Date.now()}`;
  const account = randomUUID();
  const imapManager = { prefetchNewMessageBodies: vi.fn() };
  let admin;
  const run = vi.fn();
  const db = (sql, params) => boundary.pool.query(sql, params);
  const jobs = async () => (await db('SELECT message_id, task, attempts FROM mail_ai_jobs')).rows;
  const dueNow = () => db(`UPDATE mail_ai_jobs SET next_at = NOW() - interval '1 second'`);
  const addMessage = async (body = 'text') => {
    const id = randomUUID();
    await db('INSERT INTO messages (id, account_id, uid, folder, body_text) VALUES ($1, $2, 7, $3, $4)', [id, account, 'INBOX', body]);
    return id;
  };

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    boundary.pool = new pg.Pool({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL, max: 4, options: `-c search_path=${schema}` });
    await db(`CREATE TABLE email_accounts (id UUID PRIMARY KEY, user_id UUID, enabled BOOLEAN DEFAULT true);
      CREATE TABLE messages (id UUID PRIMARY KEY, account_id UUID, uid BIGINT, folder TEXT, body_text TEXT, body_html TEXT, is_deleted BOOLEAN DEFAULT false)`);
    await db(readFileSync(MIGRATION, 'utf8'));
    await db('INSERT INTO email_accounts (id, user_id) VALUES ($1, $2)', [account, randomUUID()]);
    startMailAiQueue(imapManager);
    stopMailAiQueue();
    registerMailAiTask('one', run);
    registerMailAiTask('two', run);
  });
  afterAll(async () => {
    await boundary.pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  beforeEach(async () => {
    await db('TRUNCATE messages CASCADE');
    run.mockReset();
    imapManager.prefetchNewMessageBodies.mockReset();
    resumeMailAiQueue();
  });

  it('keeps one job per message and task, and removes it once it ran', async () => {
    const id = await addMessage();
    expect(await enqueueMailAiJob('one', id, { delayMs: 0 })).toBe(true);
    expect(await enqueueMailAiJob('one', id, { delayMs: 0 })).toBe(false);
    expect(await enqueueMailAiJob('two', id, { delayMs: 0 })).toBe(true);
    await drainMailAiQueue();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toMatchObject({ id, body_text: 'text', owner_id: expect.any(String) });
    expect(await jobs()).toEqual([]);
  });

  it('waits until a job is due', async () => {
    await enqueueMailAiJob('one', await addMessage());
    await drainMailAiQueue();
    expect(run).not.toHaveBeenCalled();
  });

  it('fetches a missing body first and hands the task the row with it', async () => {
    const id = await addMessage(null);
    imapManager.prefetchNewMessageBodies.mockImplementation(async (_a, [m]) => { await db('UPDATE messages SET body_text = $1 WHERE id = $2', ['fetched', m.id]); });
    await enqueueMailAiJob('one', id, { delayMs: 0 });
    await drainMailAiQueue();
    expect(run.mock.calls[0][0].body_text).toBe('fetched');
  });

  it('gives up on a message after its attempts, without stopping the others', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = await addMessage('bad');
    const good = await addMessage('good');
    run.mockImplementation(async (row) => { if (row.body_text === 'bad') throw new Error('nonsense'); });
    await enqueueMailAiJob('one', bad, { delayMs: 0 });
    await enqueueMailAiJob('one', good, { delayMs: 0 });
    for (let i = 1; i < MAX_ATTEMPTS; i += 1) {
      await drainMailAiQueue();
      expect(await jobs()).toEqual([{ message_id: bad, task: 'one', attempts: i }]);
      await dueNow();
    }
    await drainMailAiQueue();
    expect(await jobs()).toEqual([]);
  });

  it('pauses while the server is down and spends no attempts on it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const id = await addMessage();
    run.mockRejectedValue(Object.assign(new Error('down'), { retryable: true }));
    await enqueueMailAiJob('one', id, { delayMs: 0 });
    await drainMailAiQueue();
    await drainMailAiQueue();
    expect(run).toHaveBeenCalledTimes(1);
    expect(await jobs()).toEqual([{ message_id: id, task: 'one', attempts: 0 }]);
    expect(await getMailAiQueueStatus()).toEqual({ waiting: 1, paused: true, lastError: 'down' });

    run.mockResolvedValue();
    resumeMailAiQueue();
    await drainMailAiQueue();
    expect(await getMailAiQueueStatus()).toEqual({ waiting: 0, paused: false, lastError: null });
  });

  it('counts the first timeout against the message, and the ones of a hanging server not', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    run.mockRejectedValue(Object.assign(new Error('slow'), { timedOut: true }));
    const clock = vi.spyOn(Date, 'now');
    await enqueueMailAiJob('one', await addMessage(), { delayMs: 0 });
    const start = Date.now();
    for (let i = 1; i <= 5; i += 1) {
      clock.mockReturnValue(start + i * 3600_000); // past any pause
      await dueNow();
      await drainMailAiQueue();
      expect(run).toHaveBeenCalledTimes(i);
      expect((await jobs())[0].attempts).toBe(1);
    }
    clock.mockRestore();
  });

  it('runs although mail keeps arriving', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    startMailAiQueue(imapManager);
    try {
      const first = await addMessage();
      await enqueueMailAiJob('one', first);
      await db('UPDATE mail_ai_jobs SET next_at = NOW()');
      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(5000);
        await enqueueMailAiJob('one', await addMessage());
      }
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0][0].id).toBe(first);
    } finally {
      stopMailAiQueue();
      vi.useRealTimers();
    }
  });

  it('queues nothing without a configured server', async () => {
    getMailAiConfig.mockResolvedValueOnce(null);
    expect(await enqueueMailAiJob('one', await addMessage())).toBe(false);
    expect(await jobs()).toEqual([]);
  });

  it('drops jobs for deleted mail and jobs that waited for days', async () => {
    const gone = await addMessage();
    const old = await addMessage();
    await enqueueMailAiJob('one', gone, { delayMs: 0 });
    await enqueueMailAiJob('one', old, { delayMs: 0 });
    await db('UPDATE messages SET is_deleted = true WHERE id = $1', [gone]);
    await db(`UPDATE mail_ai_jobs SET created_at = NOW() - interval '4 days' WHERE message_id = $1`, [old]);
    await drainMailAiQueue();
    expect(run).not.toHaveBeenCalled();
    expect(await jobs()).toEqual([]);
  });
});
