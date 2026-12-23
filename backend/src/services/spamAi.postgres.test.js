import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'http';
import { randomBytes } from 'crypto';
import pg from 'pg';

// The whole way of a new message on the real schema: judged by the basic filter, put to an AI
// server over HTTP once its body is there, marked and moved. Only IMAP is a stand-in.
const h = vi.hoisted(() => ({ pool: null }));
vi.mock('./db.js', () => ({
  query: (text, params) => h.pool.query(text, params),
  get pool() { return h.pool; },
  withTransaction: vi.fn(),
}));

const ADMIN_URL = process.env.MAILFLOW_TEST_DATABASE_URL;
const { runMigrations } = await import('./migrations.js');
const { classifyAndTagMessage } = await import('./spamPipeline.js');
const { queueSpamAiCheck } = await import('./spamAiTask.js');
const { invalidateMailAiConfig } = await import('./mailAi.js');
const { settleHeldMail } = await import('./newMailHold.js');
const { NOT_HELD_SQL } = await import('./messageService.js');
const { drainMailAiQueue, resumeMailAiQueue, startMailAiQueue, stopMailAiQueue } = await import('./mailAiQueue.js');

describe.skipIf(!ADMIN_URL)('spam check of new mail on PostgreSQL', () => {
  const name = `mailflow_spamai_${randomBytes(4).toString('hex')}`;
  let admin, server, user, account, uid = 0;
  let spamProbability, whileThinking;
  const asked = [];
  const db = async (sql, params) => (await h.pool.query(sql, params)).rows;

  const facade = { moveMessage: vi.fn(), broadcast: vi.fn(), _guardMoveUid: vi.fn(), _unguardMoveUid: vi.fn() };
  const imapManager = { spamMoveFacade: () => facade, broadcast: vi.fn(), prefetchNewMessageBodies: vi.fn() };

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    h.pool = new pg.Pool({ connectionString: url.toString() });
    await runMigrations();
    server = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', async () => {
        asked.push(JSON.parse(body).state);
        if (whileThinking) await db(whileThinking);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ answers: { spam: { probabilities: { phishing: spamProbability, malware: 0, scam: 0, ads: 0, ok: 1 - spamProbability } } } }));
      });
    });
    await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
    await db("INSERT INTO system_settings (key, value) VALUES ('mail_ai_config', $1)",
      [JSON.stringify({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm' })]);
    startMailAiQueue(imapManager);
    stopMailAiQueue();
  }, 120_000);

  afterAll(async () => {
    server?.close();
    await h.pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin?.end();
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await db('DELETE FROM users');
    [user] = await db(`INSERT INTO users (username, password_hash) VALUES ('u', 'x') RETURNING id`);
    [account] = await db(`INSERT INTO email_accounts (user_id, name, email_address, antispam_enabled, advanced_spam_enabled, folder_mappings)
      VALUES ($1, 'a', 'me@example.org', true, true, '{"spam":"Junk"}') RETURNING id`, [user.id]);
    await db("INSERT INTO folders (account_id, path, name) VALUES ($1, 'Junk', 'Junk')", [account.id]);
    facade.moveMessage.mockReset().mockImplementation(async (_a, u) => u + 1000);
    asked.length = 0;
    whileThinking = null;
    spamProbability = 0.95;
    invalidateMailAiConfig();
    resumeMailAiQueue();
  });

  const arrive = async (over = {}, headers = {}) => {
    const row = { from_name: 'Muster GmbH', from_email: 'x@foo.example', subject: 'Ihr Vertrag', attachments: '[]', folder: 'INBOX', is_read: false, ...over };
    uid += 1;
    const [{ id }] = await db(
      `INSERT INTO messages (account_id, uid, folder, message_id, subject, from_name, from_email, attachments, is_read, date, held_until)
       VALUES ($1, $2, $3::text, $4, $5, $6, $7, $8, $9, NOW(), CASE WHEN $3::text = 'INBOX' THEN NOW() + interval '1 minute' END) RETURNING id`,
      [account.id, uid, row.folder, `<${uid}@x>`, row.subject, row.from_name, row.from_email, row.attachments, row.is_read]);
    const result = await classifyAndTagMessage(id, { headers, imap: facade });
    await queueSpamAiCheck(id, result);
    return id;
  };
  const storeBody = (id, text) => db('UPDATE messages SET body_text = $1 WHERE id = $2', [text, id]);
  const askModel = async () => {
    await db(`UPDATE mail_ai_jobs SET next_at = NOW() - interval '1 second'`);
    await drainMailAiQueue();
  };
  const read = async (id) => (await db('SELECT folder, spam_verdict, spam_details FROM messages WHERE id = $1', [id]))[0];
  const HTML_INVOICE = { subject: 'Ihre Rechnung', attachments: JSON.stringify([{ filename: 'Rechnung.html' }]) };

  it('decides nothing about an HTML invoice or a false sender without the model', async () => {
    spamProbability = 0.05;
    const invoice = await arrive(HTML_INVOICE);
    const brand = await arrive({ from_name: 'Telekom', subject: 'Hallo' });
    expect(await read(invoice)).toMatchObject({ folder: 'INBOX', spam_verdict: 'unsure', spam_details: { method: 'rules' } });
    expect(await read(brand)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham', spam_details: { rulesFired: [] } });
    await askModel();
    expect(asked).toHaveLength(2);
    expect(await read(invoice)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham', spam_details: { method: 'ai' } });
  });

  it('runs only the basic filter while the advanced one is off for the account', async () => {
    await db('UPDATE email_accounts SET advanced_spam_enabled = false');
    const invoice = await arrive(HTML_INVOICE);
    await askModel();
    expect(await read(invoice)).toMatchObject({ folder: 'INBOX', spam_verdict: 'unsure', spam_details: { method: 'rules' } });
    expect(facade.moveMessage).not.toHaveBeenCalled();
    expect(asked).toEqual([]);

    await db('UPDATE email_accounts SET advanced_spam_enabled = true');
    const next = await arrive(HTML_INVOICE);
    await askModel();
    expect((await read(next)).folder).toBe('Junk');
  });

  it('does not move a message once the advanced filter is off, though its move was waiting', async () => {
    facade.oneMoveAtATime = async (move) => {
      await db('UPDATE email_accounts SET advanced_spam_enabled = false');
      return move();
    };
    try {
      const id = await arrive();
      await askModel();
      expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam', spam_details: { method: 'ai' } });
    } finally { delete facade.oneMoveAtATime; }
    expect(facade.moveMessage).not.toHaveBeenCalled();
  });

  it('is off for an account until it is switched on', async () => {
    const [{ advanced }] = await db(`INSERT INTO email_accounts (user_id, name, email_address, antispam_enabled)
      VALUES ($1, 'b', 'b@example.org', true) RETURNING advanced_spam_enabled AS advanced`, [user.id]);
    expect(advanced).toBe(false);
  });

  it('asks about mail in the inbox only', async () => {
    await arrive({ ...HTML_INVOICE, folder: 'Archive' });
    await askModel();
    expect(asked).toEqual([]);
  });

  it('does not ask about mail the user sent to themselves', async () => {
    await arrive({ from_email: 'Me@example.org' });
    await askModel();
    expect(asked).toEqual([]);
  });

  it('does ask when the sender check says the own address is forged', async () => {
    await db(`UPDATE email_accounts SET trusted_authserv_id = 'mx.test'`);
    const id = await arrive({ from_email: 'me@example.org' }, { 'authentication-results': 'mx.test; spf=fail; dmarc=fail' });
    await arrive({ from_email: 'me@example.org' }, { 'authentication-results': 'mx.test; spf=pass; dmarc=pass' });
    await askModel();
    expect(asked).toHaveLength(1);
    expect((await read(id)).folder).toBe('Junk');
  });

  it('does not ask about a sender who became a contact while the message waited', async () => {
    const id = await arrive();
    const [book] = await db("INSERT INTO address_books (user_id, name) VALUES ($1, 'Personal') RETURNING id", [user.id]);
    await db(`INSERT INTO contacts (address_book_id, user_id, uid, primary_email, emails, is_auto) VALUES ($1, $2, 'c', 'x@foo.example', '[]', false)`, [book.id, user.id]);
    await askModel();
    expect(asked).toEqual([]);
    expect((await read(id)).folder).toBe('INBOX');
  });

  it('spares a contact, but not one MailFlow collected by itself', async () => {
    const [book] = await db("INSERT INTO address_books (user_id, name) VALUES ($1, 'Personal') RETURNING id", [user.id]);
    const contact = (address, auto) => db(
      `INSERT INTO contacts (address_book_id, user_id, uid, primary_email, emails, is_auto) VALUES ($1, $2, $3, $3, '[]', $4)`,
      [book.id, user.id, address, auto]);
    await contact('friend@foo.example', false);
    await contact('stranger@foo.example', true);
    const friend = await arrive({ from_email: 'Friend@foo.example' });
    const stranger = await arrive({ from_email: 'stranger@foo.example' });
    await askModel();
    expect((await read(friend)).folder).toBe('INBOX');
    expect((await read(stranger)).folder).toBe('Junk');
  });

  it('spares a sender whose mail the user took out of spam', async () => {
    const first = await arrive();
    await askModel();
    expect((await read(first)).folder).toBe('Junk');
    const [m] = await db('SELECT message_id FROM messages WHERE id = $1', [first]);
    await db(`INSERT INTO spam_training_log (user_id, account_id, message_id_header, label) VALUES ($1, $2, $3, 'ham')`, [user.id, account.id, m.message_id]);
    const second = await arrive();
    await askModel();
    expect((await read(second)).folder).toBe('INBOX');
    expect(asked).toHaveLength(1);
  });

  it('honours the threshold the user set', async () => {
    await db(`UPDATE users SET preferences = '{"spam_thresholds":{"spamThreshold":0.5}}'`);
    expect((await read(await arrive({ subject: 'KAMAGRA' }))).spam_verdict).toBe('spam');
  });

  it('does not move a message once the check is switched off for its account', async () => {
    const id = await arrive();
    const query = h.pool.query.bind(h.pool);
    let switchedOff = false;
    const spy = vi.spyOn(h.pool, 'query').mockImplementation(async (sql, params) => {
      const result = await query(sql, params);
      if (/^\s*UPDATE messages SET\s+spam_verdict = \$2/.test(sql)) {
        switchedOff = true;
        await query('UPDATE email_accounts SET advanced_spam_enabled = false');
      }
      return result;
    });
    try { await askModel(); } finally { spy.mockRestore(); }
    expect(switchedOff).toBe(true);
    expect(asked).toHaveLength(1);
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
  });

  it('tells the model what the headers said when the message came in', async () => {
    await arrive({}, { 'list-unsubscribe': '<https://l.example/u>' });
    await askModel();
    expect(asked[0]).toContain('unsubscribe link: yes');
  });

  it('asks the model once the body is there, then marks and moves', async () => {
    const id = await arrive();
    await storeBody(id, 'Bitte zahlen Sie.');
    await askModel();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBe('From: Muster GmbH <x@foo.example>\nSubject: Ihr Vertrag\nMass mailing with unsubscribe link: no\n\nBitte zahlen Sie.');
    expect(await read(id)).toMatchObject({ folder: 'Junk', spam_verdict: 'spam', spam_details: { method: 'ai', ai: { probability: 0.95 } } });
  });

  it('only marks mail that was read', async () => {
    const readMail = await arrive();
    await db('UPDATE messages SET is_read = true WHERE id = $1', [readMail]);
    await askModel();
    expect(await read(readMail)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    expect(facade.moveMessage).not.toHaveBeenCalled();
  });

  it('keeps what the model said about a message that is not spam', async () => {
    spamProbability = 0.05;
    const id = await arrive();
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham', spam_details: { ai: { probability: expect.closeTo(0.05) } } });
  });

  it('leaves a message alone that the user judged while it waited', async () => {
    const id = await arrive();
    await db(`UPDATE messages SET spam_user_override = 'ham', spam_verdict = 'ham' WHERE id = $1`, [id]);
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham' });
    expect(asked).toEqual([]);
  });

  it.each([
    ['AI is switched off for the user', 'UPDATE users SET ai_enabled = false'],
    ['antispam is off for the account', 'UPDATE email_accounts SET antispam_enabled = false'],
    ['the advanced filter is off for the account', 'UPDATE email_accounts SET advanced_spam_enabled = false'],
  ])('sends nothing when %s', async (_n, sql) => {
    await db(sql);
    await arrive();
    expect(await db('SELECT * FROM mail_ai_jobs')).toEqual([]);
  });

  it('drops a waiting check when the user turns it off', async () => {
    await arrive();
    await db('UPDATE email_accounts SET advanced_spam_enabled = false');
    await askModel();
    expect(asked).toEqual([]);
    expect(await db('SELECT * FROM mail_ai_jobs')).toEqual([]);
  });

  it.each([
    ['AI is switched off for the user', 'UPDATE users SET ai_enabled = false'],
    ['antispam is switched off for the account', 'UPDATE email_accounts SET antispam_enabled = false'],
    ['the advanced filter is switched off for the account', 'UPDATE email_accounts SET advanced_spam_enabled = false'],
  ])('discards the answer when %s while the model thinks', async (_n, sql) => {
    const id = await arrive();
    const before = await read(id);
    whileThinking = sql;
    await askModel();
    expect(asked).toHaveLength(1);
    expect(await read(id)).toEqual(before);
    expect(facade.moveMessage).not.toHaveBeenCalled();
    expect(await db('SELECT * FROM mail_ai_jobs')).toEqual([]);
  });

  it('tries a failed move again without asking the model again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const id = await arrive();
    facade.moveMessage.mockRejectedValueOnce(new Error('IMAP down'));
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'Junk', spam_verdict: 'spam' });
    expect(asked).toHaveLength(1);
  });

  it('does not move what the user cleared while the move waited its turn', async () => {
    const id = await arrive();
    facade.oneMoveAtATime = async (move) => {
      await db(`UPDATE messages SET spam_user_override = 'ham', spam_verdict = 'ham' WHERE id = $1`, [id]);
      return move();
    };
    try { await askModel(); } finally { delete facade.oneMoveAtATime; }
    expect(asked).toHaveLength(1);
    expect(facade.moveMessage).not.toHaveBeenCalled();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham' });
  });

  it('leaves a message the model is not sure about in the inbox, with a warning', async () => {
    spamProbability = 0.7;
    const id = await arrive();
    await askModel();
    const unsure = { folder: 'INBOX', spam_verdict: 'unsure', spam_details: { ai: { probability: 0.7 } } };
    expect(await read(id)).toMatchObject(unsure);
    expect(facade.moveMessage).not.toHaveBeenCalled();
  });

  it('takes back a warning of the basic filter when the model sees no spam', async () => {
    spamProbability = 0.4;
    const id = await arrive({ subject: 'KAMAGRA' });
    expect((await read(id)).spam_verdict).toBe('unsure');
    await askModel();
    expect((await read(id)).spam_verdict).toBe('ham');
  });

  it('moves what the basic filter calls spam but leaves in the inbox, if the model agrees', async () => {
    const spam = { subject: 'KAMAGRA', attachments: JSON.stringify([{ filename: 'x.exe' }]) };
    const id = await arrive(spam);
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam', spam_details: { method: 'rules' } });
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'Junk', spam_verdict: 'spam', spam_details: { method: 'ai' } });
  });

  const listed = async (id) => (await db(`SELECT 1 FROM messages m WHERE id = $1 AND folder = 'INBOX' AND ${NOT_HELD_SQL}`, [id])).length === 1;
  const show = (id) => db('UPDATE messages SET held_until = NULL WHERE id = $1', [id]);

  it('only marks a message that is on screen by the time the model answers', async () => {
    const id = await arrive();
    await show(id);
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    expect(facade.moveMessage).not.toHaveBeenCalled();
    expect(imapManager.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'folder_updated', folder: 'INBOX' }), user.id);
  });

  it('never lists a message it moves, even when the time runs out during the move', async () => {
    const id = await arrive();
    let arrivedInJunk;
    facade.moveMessage.mockImplementationOnce(async (_a, u) => {
      expect(await settleHeldMail([id], { holdMs: 0 })).toEqual(new Set());
      expect(await listed(id)).toBe(false);
      arrivedInJunk = u + 1000;
      return arrivedInJunk;
    });
    await askModel();
    expect(arrivedInJunk).toBeDefined();
    expect(await db('SELECT folder, held_until FROM messages WHERE id = $1', [id])).toEqual([{ folder: 'Junk', held_until: null }]);
  });

  it('waits as before after a move that failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const id = await arrive();
    facade.moveMessage.mockRejectedValueOnce(new Error('IMAP down'));
    await askModel();
    expect(await listed(id)).toBe(false);
    expect((await db(`SELECT 1 FROM messages WHERE id = $1 AND held_until < NOW() + interval '1 minute'`, [id])).length).toBe(1);
  });
});
