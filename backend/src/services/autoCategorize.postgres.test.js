// The real queue, migrations and SQL behind background AI categorization, with only the HTTP
// request to the AI server replaced.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';

const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({ query: (text, params) => boundary.pool.query(text, params) }));

const { drainMailAiQueue, resumeMailAiQueue, startMailAiQueue, stopMailAiQueue } = await import('./mailAiQueue.js');
const { queueAutoCategory, wantsAutoCategory } = await import('./autoCategorize.js');

const migration = name => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('AI categorization in PostgreSQL', () => {
  const schema = `auto_category_${process.pid}_${Date.now()}`;
  const user = randomUUID();
  const account = randomUUID();
  const otherAccount = randomUUID();
  const imapManager = { prefetchNewMessageBodies: vi.fn(), broadcast: vi.fn() };
  const fetchMock = vi.fn();
  let admin;
  const db = (sql, params) => boundary.pool.query(sql, params);
  const stored = async (id) => (await db('SELECT category, category_source FROM messages WHERE id = $1', [id])).rows[0];
  const jobs = async () => (await db('SELECT count(*)::int AS n FROM mail_ai_jobs')).rows[0].n;
  const switchOn = (ids, aiEnabled = true) => Promise.all([
    db('UPDATE email_accounts SET ai_categorization_enabled = (id = ANY($1::uuid[]))', [ids]),
    db('UPDATE users SET ai_enabled = $1', [aiEnabled]),
  ]);
  const insert = async (accountId = account) => {
    const id = randomUUID();
    await db(`INSERT INTO messages (id, account_id, uid, folder, subject, from_email, body_text, category)
      VALUES ($1, $2, 7, 'INBOX', 'Winter sale', 'news@shop.example', 'Now 50% off', 'newsletter')`, [id, accountId]);
    return id;
  };
  // What a sync does with one new inbox message.
  const arrive = async (accountId = account) => {
    const id = await insert(accountId);
    if (await wantsAutoCategory(accountId)) await queueAutoCategory(id);
    return id;
  };
  // The nightly run has come.
  const night = async () => {
    await db(`UPDATE mail_ai_jobs SET next_at = NOW() - interval '1 second'`);
    await drainMailAiQueue();
  };

  beforeAll(async () => {
    vi.stubGlobal('fetch', fetchMock);
    admin = new pg.Client({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    boundary.pool = new pg.Pool({ connectionString: process.env.MAILFLOW_TEST_DATABASE_URL, max: 4, options: `-c search_path=${schema}` });
    await db(`CREATE TABLE users (id UUID PRIMARY KEY, preferences JSONB, ai_enabled BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ);
      CREATE TABLE email_accounts (id UUID PRIMARY KEY, user_id UUID, enabled BOOLEAN DEFAULT true, categorization_enabled BOOLEAN DEFAULT true);
      CREATE TABLE messages (id UUID PRIMARY KEY, account_id UUID, uid BIGINT, folder TEXT, subject TEXT, from_name TEXT, from_email TEXT,
        snippet TEXT, body_text TEXT, body_html TEXT, is_bulk BOOLEAN, list_unsubscribe TEXT, category VARCHAR(20), is_deleted BOOLEAN DEFAULT false)`);
    await db(migration('0087_mail_ai_jobs.sql'));
    await db(migration('0088_ai_categorization.sql'));
    await db('INSERT INTO users (id, preferences) VALUES ($1, $2)', [user, {}]);
    await db('INSERT INTO email_accounts (id, user_id) VALUES ($1, $3), ($2, $3)', [account, otherAccount, user]);
    await db(`INSERT INTO system_settings (key, value) VALUES ('mail_ai_config', $1)`,
      [JSON.stringify({ baseUrl: 'http://ai.example/v1', model: 'm', apiKey: null })]);
    startMailAiQueue(imapManager);
    stopMailAiQueue();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await boundary.pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await db('DELETE FROM messages');
    await db('DELETE FROM mail_ai_jobs');
    await switchOn([account]);
    resumeMailAiQueue();
    fetchMock.mockImplementation(async () => new Response(
      JSON.stringify({ answers: { category: { probabilities: { primary: 0.1, newsletter: 0.2, promotion: 0.5, automated: 0.1, social: 0.1 } } } }), { status: 200 }));
  });

  it('leaves a new message as it is during the day, and sorts it on the nightly run', async () => {
    const id = await arrive();
    await drainMailAiQueue();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await stored(id)).toEqual({ category: 'newsletter', category_source: null });
    expect(await jobs()).toBe(1);

    await night();
    expect(await stored(id)).toEqual({ category: 'promotion', category_source: 'ai' });
    expect(await jobs()).toBe(0);
    expect(imapManager.broadcast).toHaveBeenCalledWith({ type: 'folder_updated', folder: 'INBOX', accountId: account }, user);
  });

  it('sorts only the mail of accounts that have it on', async () => {
    await arrive();
    const other = await arrive(otherAccount);
    await night();
    expect((await stored(other)).category_source).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Hours pass until the night: what the user or a rule did meanwhile is not sent to the AI server.
  it('sends nothing for mail moved, deleted or sorted by hand during the day', async () => {
    const [moved, deleted, picked] = [await arrive(), await arrive(), await arrive()];
    await db(`UPDATE messages SET folder = 'Archive' WHERE id = $1`, [moved]);
    await db('UPDATE messages SET is_deleted = true WHERE id = $1', [deleted]);
    await db(`UPDATE messages SET category = 'primary', category_source = 'user' WHERE id = $1`, [picked]);
    await night();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await stored(picked)).toEqual({ category: 'primary', category_source: 'user' });
    expect(await jobs()).toBe(0);
  });

  it('keeps the category the user picks while the model is thinking', async () => {
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async () => {
      await db(`UPDATE messages SET category = 'primary', category_source = 'user'`);
      return answer();
    });
    const id = await arrive();
    await night();
    expect(await stored(id)).toEqual({ category: 'primary', category_source: 'user' });
  });

  it('keeps the mail and its header category while the AI server is down, and sorts it once it is back', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockRejectedValue(new Error('refused'));
    const id = await arrive();
    await night();
    expect(await stored(id)).toEqual({ category: 'newsletter', category_source: null });
    expect(await jobs()).toBe(1);

    fetchMock.mockImplementation(answer);
    resumeMailAiQueue();
    await night();
    expect(await stored(id)).toEqual({ category: 'promotion', category_source: 'ai' });
  });

  it('follows the category setting, for the account or for all', async () => {
    await db('UPDATE email_accounts SET categorization_enabled = false');
    try {
      expect(await wantsAutoCategory(account)).toBe(false);
      await db('UPDATE users SET preferences = $1', [{ categorizationEnabled: true }]);
      expect(await wantsAutoCategory(account)).toBe(true);
    } finally {
      await db('UPDATE email_accounts SET categorization_enabled = true');
      await db('UPDATE users SET preferences = $1', [{}]);
    }
  });

  it('sorts nothing for a new account, or for a user whose AI the admin switched off', async () => {
    const added = randomUUID();
    await db('INSERT INTO email_accounts (id, user_id) VALUES ($1, $2)', [added, user]);
    expect(await wantsAutoCategory(added)).toBe(false);
    await switchOn([account], false);
    expect(await wantsAutoCategory(account)).toBe(false);
  });

  it('changes nothing when switched off before the night', async () => {
    const id = await arrive();
    await switchOn([]);
    await night();
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await stored(id)).category_source).toBeNull();
  });
});
