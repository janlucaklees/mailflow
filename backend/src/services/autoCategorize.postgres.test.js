// The real queue, migrations and SQL behind background AI categorization, with only the HTTP
// request to the AI server replaced.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';

const boundary = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({ query: (text, params) => boundary.pool.query(text, params) }));

const { drainMailAiQueue, resumeMailAiQueue, startMailAiQueue, stopMailAiQueue } = await import('./mailAiQueue.js');
const { newMailChecks, settleHeldMail } = await import('./newMailHold.js');
const { NOT_HELD_SQL } = await import('./messageService.js');

const migration = name => readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');

describe.skipIf(!process.env.MAILFLOW_TEST_DATABASE_URL)('AI categorization in PostgreSQL', () => {
  const schema = `auto_category_${process.pid}_${Date.now()}`;
  const user = randomUUID();
  const account = randomUUID();
  const otherAccount = randomUUID();
  const imapManager = { prefetchNewMessageBodies: vi.fn() };
  const fetchMock = vi.fn();
  let admin;
  const db = (sql, params) => boundary.pool.query(sql, params);
  const stored = async (id) => (await db('SELECT category, category_source FROM messages WHERE id = $1', [id])).rows[0];
  const jobs = async () => (await db('SELECT count(*)::int AS n FROM mail_ai_jobs')).rows[0].n;
  const switchOn = (ids, aiEnabled = true) => Promise.all([
    db('UPDATE email_accounts SET ai_categorization_enabled = (id = ANY($1::uuid[]))', [ids]),
    db('UPDATE users SET ai_enabled = $1', [aiEnabled]),
  ]);
  const holdMessage = (id) => db(`UPDATE messages SET held_until = NOW() + interval '1 minute' WHERE id = $1`, [id]);
  const listed = async (id) => (await db(`SELECT 1 FROM messages m WHERE id = $1 AND ${NOT_HELD_SQL}`, [id])).rows.length === 1;
  const insert = async (accountId = account) => {
    const id = randomUUID();
    await db(`INSERT INTO messages (id, account_id, uid, folder, subject, from_email, body_text, category)
      VALUES ($1, $2, 7, 'INBOX', 'Winter sale', 'news@shop.example', 'Now 50% off', 'newsletter')`, [id, accountId]);
    return id;
  };
  // What a sync does with one new message, with the queue run by hand until the mail is shown.
  const arrive = async (accountId = account, options = {}) => {
    const id = await insert(accountId);
    const checks = await newMailChecks({ id: accountId, antispam_enabled: false });
    if (checks.hold) await holdMessage(id);
    const hidden = !(await listed(id));
    let shown = !checks.hold;
    const settled = checks.hold ? settleHeldMail([id], { sort: checks.sort, ...options }).finally(() => { shown = true; }) : null;
    while (!shown) {
      await drainMailAiQueue();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return { id, hidden, inInbox: settled && await settled };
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

  it('shows a new message only once it is sorted', async () => {
    let listedMeanwhile;
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async () => {
      listedMeanwhile = (await db(`SELECT 1 FROM messages m WHERE ${NOT_HELD_SQL}`)).rows.length;
      return answer();
    });
    const { id, hidden, inInbox } = await arrive();
    expect([hidden, listedMeanwhile]).toEqual([true, 0]);
    expect(await stored(id)).toEqual({ category: 'promotion', category_source: 'ai' });
    expect(await listed(id)).toBe(true);
    expect(inInbox).toEqual(new Set([id]));
    expect(await jobs()).toBe(0);
  });

  it('shows it after the time limit, and a late answer no longer moves it', async () => {
    let reply;
    fetchMock.mockImplementation(() => new Promise(resolve => { reply = resolve; }));
    const id = await insert();
    await holdMessage(id);
    const settled = settleHeldMail([id], { sort: true, holdMs: 200 });
    await vi.waitFor(async () => expect(await jobs()).toBe(1));
    const drained = drainMailAiQueue();
    await settled;
    expect(await listed(id)).toBe(true);
    reply(new Response(JSON.stringify({ answers: { category: { probabilities: { primary: 0.1, newsletter: 0.2, promotion: 0.5, automated: 0.1, social: 0.1 } } } }), { status: 200 }));
    await drained;
    expect(await stored(id)).toEqual({ category: 'newsletter', category_source: null });
    expect(await jobs()).toBe(0);
  });

  it('comes back by itself when nothing ever settles it', async () => {
    const id = await insert();
    await holdMessage(id);
    expect(await listed(id)).toBe(false);
    await db(`UPDATE messages SET held_until = held_until - interval '1 minute'`);
    expect(await listed(id)).toBe(true);
  });

  it('shows it at once when the AI server is down, and holds nothing while the queue is paused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockRejectedValue(new Error('refused'));
    const started = Date.now();
    const first = await arrive();
    expect(Date.now() - started).toBeLessThan(5000);
    expect((await stored(first.id)).category).toBe('newsletter');
    expect((await arrive()).hidden).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('waits for the spam check first, and reports a message it moved as gone', async () => {
    const id = await insert();
    await holdMessage(id);
    const before = [new Promise(resolve => setTimeout(resolve, 50)).then(() => db(`UPDATE messages SET folder = 'Junk' WHERE id = $1`, [id]))];
    const settled = settleHeldMail([id], { before });
    expect(await settled).toEqual(new Set());
    expect(await listed(id)).toBe(true);
  });

  it('keeps the category the user picks while the model is thinking', async () => {
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async () => {
      await db(`UPDATE messages SET category = 'primary', category_source = 'user'`);
      return answer();
    });
    const { id } = await arrive();
    expect(await stored(id)).toEqual({ category: 'primary', category_source: 'user' });
  });

  it('sorts only the mail of accounts that have it on', async () => {
    expect((await arrive()).hidden).toBe(true);
    const other = await arrive(otherAccount);
    expect(other.hidden).toBe(false);
    expect((await stored(other.id)).category_source).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('holds mail for the spam filter alone too, without asking for a category', async () => {
    expect(await newMailChecks({ id: otherAccount, antispam_enabled: true })).toEqual({ hold: true, sort: false });
  });

  it('follows the category setting, for the account or for all', async () => {
    await db('UPDATE email_accounts SET categorization_enabled = false');
    try {
      expect((await newMailChecks({ id: account })).sort).toBe(false);
      await db('UPDATE users SET preferences = $1', [{ categorizationEnabled: true }]);
      expect((await newMailChecks({ id: account })).sort).toBe(true);
    } finally {
      await db('UPDATE email_accounts SET categorization_enabled = true');
      await db('UPDATE users SET preferences = $1', [{}]);
    }
  });

  it('sorts nothing for a new account, or for a user whose AI the admin switched off', async () => {
    const added = randomUUID();
    await db('INSERT INTO email_accounts (id, user_id) VALUES ($1, $2)', [added, user]);
    expect((await newMailChecks({ id: added })).sort).toBe(false);
    await switchOn([account], false);
    expect((await newMailChecks({ id: account })).sort).toBe(false);
  });
});
