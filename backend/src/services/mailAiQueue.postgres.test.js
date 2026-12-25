import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { randomUUID } from 'crypto';
import pg from 'pg';

const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({ query: (text, params) => boundary.pool.query(text, params) }));
vi.mock('./mailAi.js', () => ({ getMailAiConfig: vi.fn(async () => ({ baseUrl: 'x', model: 'm' })) }));

const { getMailAiConfig } = await import('./mailAi.js');
const { getMailAiSchedule, nextRunAt, saveMailAiSchedule } = await import('./mailAiSchedule.js');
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
  // The nightly run has come.
  const queueDue = async (task, id) => { const queued = await enqueueMailAiJob(task, id); await dueNow(); return queued; };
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
      CREATE TABLE messages (id UUID PRIMARY KEY, account_id UUID, uid BIGINT, folder TEXT, body_text TEXT, body_html TEXT, is_deleted BOOLEAN DEFAULT false);
      CREATE TABLE system_settings (key VARCHAR(100) PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ)`);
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
    expect(await queueDue('one', id)).toBe(true);
    expect(await queueDue('one', id)).toBe(false);
    expect(await queueDue('two', id)).toBe(true);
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
    await queueDue('one', id);
    await drainMailAiQueue();
    expect(run.mock.calls[0][0].body_text).toBe('fetched');
  });

  it('gives up on a message after its attempts, without stopping the others', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = await addMessage('bad');
    const good = await addMessage('good');
    run.mockImplementation(async (row) => { if (row.body_text === 'bad') throw new Error('nonsense'); });
    await queueDue('one', bad);
    await queueDue('one', good);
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
    await queueDue('one', id);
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
    await queueDue('one', await addMessage());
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
        await vi.advanceTimersByTimeAsync(12_000); // past the queue's look every 30 s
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

  it('drops jobs for deleted mail and jobs that waited for more than a week', async () => {
    const gone = await addMessage();
    const old = await addMessage();
    await queueDue('one', gone);
    await queueDue('one', old);
    await db('UPDATE messages SET is_deleted = true WHERE id = $1', [gone]);
    await db(`UPDATE mail_ai_jobs SET created_at = NOW() - interval '8 days' WHERE message_id = $1`, [old]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await drainMailAiQueue();
    expect(run).not.toHaveBeenCalled();
    expect(await jobs()).toEqual([]);
    // Mail that was never checked is not dropped silently.
    expect(warn).toHaveBeenCalledWith('Mail AI: dropped 1 jobs that waited more than 7 days');
  });

  // A server that was off over a weekend sorts what came in meanwhile on its next run.
  it('still runs a job that waited a few days', async () => {
    const id = await addMessage();
    await queueDue('one', id);
    await db(`UPDATE mail_ai_jobs SET created_at = NOW() - interval '4 days'`);
    await drainMailAiQueue();
    expect(run).toHaveBeenCalledTimes(1);
  });

  // New mail is listed at once; the model only reads it on the nightly run.
  it('queues new mail for the coming nightly run, not for now', async () => {
    const before = nextRunAt(await getMailAiSchedule());
    await enqueueMailAiJob('one', await addMessage());
    const { rows: [{ next_at: nextAt }] } = await db('SELECT next_at FROM mail_ai_jobs');
    expect(nextAt.getTime()).toBe(before.getTime());
    expect(nextAt.getTime()).toBeGreaterThan(Date.now());
    await drainMailAiQueue();
    expect(run).not.toHaveBeenCalled();
  });

  it('moves what waits to a new time, but not a retry or what is due', async () => {
    const [waiting, retry, due] = [await addMessage(), await addMessage(), await addMessage()];
    for (const id of [waiting, retry, due]) await enqueueMailAiJob('one', id);
    await db(`UPDATE mail_ai_jobs SET attempts = 1, next_at = NOW() + interval '5 minutes' WHERE message_id = $1`, [retry]);
    await db(`UPDATE mail_ai_jobs SET next_at = NOW() - interval '1 minute' WHERE message_id = $1`, [due]);
    const schedule = await saveMailAiSchedule({ time: '03:15', timeZone: 'Europe/Berlin' });
    expect(await getMailAiSchedule()).toEqual({ time: '03:15', timeZone: 'Europe/Berlin' });
    const at = Object.fromEntries((await db('SELECT message_id, next_at FROM mail_ai_jobs')).rows.map(r => [r.message_id, r.next_at.getTime()]));
    expect(at[waiting]).toBe(nextRunAt(schedule).getTime());
    expect(at[retry]).toBeLessThan(Date.now() + 6 * 60_000);
    expect(at[due]).toBeLessThan(Date.now());
  });

  it('refuses a time or zone it cannot use', async () => {
    await expect(saveMailAiSchedule({ time: '25:00', timeZone: 'Europe/Berlin' })).rejects.toMatchObject({ status: 400 });
    await expect(saveMailAiSchedule({ time: '05:00', timeZone: 'Mars/Base' })).rejects.toMatchObject({ status: 400 });
  });
});
