import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'http';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';

// The whole way of a new message on the real schema: classified without its body, looked at again
// with it, put to an AI server over HTTP, marked and moved. Only IMAP is a stand-in.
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
        res.end(JSON.stringify({ answers: { spam: { probabilities: { spam: spamProbability, ok: 1 - spamProbability } } } }));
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
    [user] = await db(`INSERT INTO users (username, password_hash, preferences) VALUES ('u', 'x', '{"spamAiMode":"move"}') RETURNING id`);
    [account] = await db(`INSERT INTO email_accounts (user_id, name, email_address, antispam_enabled, advanced_spam_enabled, spam_ai_enabled, folder_mappings)
      VALUES ($1, 'a', 'me@example.org', true, true, true, '{"spam":"Junk"}') RETURNING id`, [user.id]);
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
  const storeBody = async (id, text) => {
    await db('UPDATE messages SET body_text = $1 WHERE id = $2', [text, id]);
    return classifyAndTagMessage(id, { recheck: true, imap: facade });
  };
  const askModel = async () => {
    await db(`UPDATE mail_ai_jobs SET next_at = NOW() - interval '1 second'`);
    await drainMailAiQueue();
  };
  const read = async (id) => (await db('SELECT folder, spam_verdict, spam_details FROM messages WHERE id = $1', [id]))[0];
  const HTML_INVOICE = { subject: 'Ihre Rechnung', attachments: JSON.stringify([{ filename: 'Rechnung.html' }]) };

  it('moves an HTML invoice at once, with no training and no model', async () => {
    const id = await arrive(HTML_INVOICE);
    expect(await read(id)).toMatchObject({ folder: 'Junk', spam_verdict: 'spam', spam_details: { method: 'claims' } });
    await askModel();
    expect(asked).toEqual([]);
  });

  it('moves mail that claims a brand from a foreign domain', async () => {
    expect(await read(await arrive({ from_name: 'Telekom', subject: 'Hallo' }))).toMatchObject({ folder: 'Junk', spam_verdict: 'spam' });
  });

  it('runs only the basic filter while the advanced one is off for the account', async () => {
    await db('UPDATE email_accounts SET advanced_spam_enabled = false');
    const invoice = await arrive(HTML_INVOICE);
    const brand = await arrive({ from_name: 'Telekom', subject: 'Hallo' });
    // Mode 'move' would take this one along: the rules alone call it spam.
    await db(`UPDATE users SET preferences = '{"spamAiMode":"move","spam_thresholds":{"spamThreshold":0.5}}'`);
    const rulesSpam = await arrive({ subject: 'KAMAGRA' });
    expect(await storeBody(brand, 'Hier klicken und jetzt kaufen! https://bit.ly/x')).toEqual({ skipped: 'advanced_disabled' });
    await askModel();

    expect(await read(invoice)).toMatchObject({ folder: 'INBOX', spam_verdict: 'unsure', spam_details: { method: 'rules' } });
    expect(await read(brand)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham', spam_details: { rulesFired: [] } });
    expect(await read(rulesSpam)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    expect(facade.moveMessage).not.toHaveBeenCalled();
    expect(asked).toEqual([]);

    await db('UPDATE email_accounts SET advanced_spam_enabled = true');
    expect((await read(await arrive(HTML_INVOICE))).folder).toBe('Junk');
  });

  it('does not move a message once the advanced filter is off, though its move was waiting', async () => {
    facade.oneMoveAtATime = async (move) => {
      await db('UPDATE email_accounts SET advanced_spam_enabled = false');
      return move();
    };
    try {
      expect(await read(await arrive(HTML_INVOICE))).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
      await db('UPDATE email_accounts SET advanced_spam_enabled = true');
      const id = await arrive();
      await askModel();
      expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam', spam_details: { method: 'ai' } });
    } finally { delete facade.oneMoveAtATime; }
    expect(facade.moveMessage).not.toHaveBeenCalled();
  });

  it('starts switched on where antispam was already on, and off elsewhere', async () => {
    await db('ALTER TABLE email_accounts DROP COLUMN advanced_spam_enabled');
    await db("INSERT INTO email_accounts (user_id, name, email_address) VALUES ($1, 'b', 'b@example.org')", [user.id]);
    await db(readFileSync(new URL('../../migrations/0091_email_accounts_advanced_spam_enabled.sql', import.meta.url), 'utf8'));
    await db("INSERT INTO email_accounts (user_id, name, email_address, antispam_enabled) VALUES ($1, 'c', 'c@example.org', true)", [user.id]);
    expect(await db('SELECT name, advanced_spam_enabled AS advanced FROM email_accounts ORDER BY name'))
      .toEqual([{ name: 'a', advanced: true }, { name: 'b', advanced: false }, { name: 'c', advanced: false }]);
  });

  it('leaves the same mail alone outside the inbox', async () => {
    expect(await read(await arrive({ ...HTML_INVOICE, folder: 'Archive' }))).toMatchObject({ folder: 'Archive', spam_verdict: 'unsure' });
  });

  it('spares a contact, but not one MailFlow collected by itself', async () => {
    const [book] = await db("INSERT INTO address_books (user_id, name) VALUES ($1, 'Personal') RETURNING id", [user.id]);
    const contact = (address, auto) => db(
      `INSERT INTO contacts (address_book_id, user_id, uid, primary_email, emails, is_auto) VALUES ($1, $2, $3, $3, '[]', $4)`,
      [book.id, user.id, address, auto]);
    await contact('friend@foo.example', false);
    await contact('stranger@foo.example', true);
    expect((await read(await arrive({ ...HTML_INVOICE, from_email: 'Friend@foo.example' }))).folder).toBe('INBOX');
    expect((await read(await arrive({ ...HTML_INVOICE, from_email: 'stranger@foo.example' }))).folder).toBe('Junk');
  });

  it('spares a sender whose mail the user took out of spam', async () => {
    const first = await arrive(HTML_INVOICE);
    const [m] = await db('SELECT message_id FROM messages WHERE id = $1', [first]);
    await db(`INSERT INTO spam_training_log (user_id, account_id, message_id_header, label) VALUES ($1, $2, $3, 'ham')`, [user.id, account.id, m.message_id]);
    expect((await read(await arrive(HTML_INVOICE))).folder).toBe('INBOX');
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
      if (/^\s*UPDATE messages SET\s+spam_verdict = COALESCE/.test(sql)) {
        switchedOff = true;
        await query('UPDATE email_accounts SET spam_ai_enabled = false');
      }
      return result;
    });
    try { await askModel(); } finally { spy.mockRestore(); }
    expect(switchedOff).toBe(true);
    expect(asked).toHaveLength(1);
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
  });

  it('looks again once the body is there, with the headers of the first look', async () => {
    const id = await arrive({}, { 'list-id': '<l.example>', 'list-unsubscribe': '<https://l.example/u>' });
    expect((await read(id)).spam_verdict).toBe('ham');
    await storeBody(id, 'Hier klicken und jetzt kaufen! https://bit.ly/x');
    const { spam_details } = await read(id);
    expect(spam_details.rulesFired.map(r => r.name)).toEqual(['BODY_SPAM_KEYWORDS', 'BODY_URL_SHORTENER', 'MAILING_LIST_HEADERS']);
  });

  it('asks the model about what stays open, then marks and moves', async () => {
    const id = await arrive();
    await storeBody(id, 'Bitte zahlen Sie.');
    await askModel();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBe('From: Muster GmbH <x@foo.example>\nSubject: Ihr Vertrag\nMass mailing with unsubscribe link: no\n\nBitte zahlen Sie.');
    expect(await read(id)).toMatchObject({ folder: 'Junk', spam_verdict: 'spam', spam_details: { method: 'ai', ai: { probability: 0.95 } } });
  });

  it('only marks in tag mode, and mail that was read', async () => {
    const readMail = await arrive();
    await db('UPDATE messages SET is_read = true WHERE id = $1', [readMail]);
    await askModel();
    expect(await read(readMail)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    await db(`UPDATE users SET preferences = '{"spamAiMode":"tag"}'`);
    const tagged = await arrive();
    await askModel();
    expect(await read(tagged)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    expect(facade.moveMessage).not.toHaveBeenCalled();
  });

  it('keeps what the model said about a message that is not spam', async () => {
    spamProbability = 0.05;
    const id = await arrive();
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham', spam_details: { ai: { probability: 0.05 } } });
  });

  it('leaves a message alone that the user judged while it waited', async () => {
    const id = await arrive();
    await db(`UPDATE messages SET spam_user_override = 'ham', spam_verdict = 'ham' WHERE id = $1`, [id]);
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'ham' });
    expect(asked).toEqual([]);
  });

  it.each([
    ['the mode is off', `UPDATE users SET preferences = '{}'`],
    ['AI is switched off for the user', 'UPDATE users SET ai_enabled = false'],
    ['antispam is off for the account', 'UPDATE email_accounts SET antispam_enabled = false'],
    ['the advanced filter is off for the account', 'UPDATE email_accounts SET advanced_spam_enabled = false'],
    ['the AI check is off for the account', 'UPDATE email_accounts SET spam_ai_enabled = false'],
  ])('sends nothing when %s', async (_n, sql) => {
    await db(sql);
    await arrive();
    expect(await db('SELECT * FROM mail_ai_jobs')).toEqual([]);
  });

  it('drops a waiting check when the user turns it off', async () => {
    await arrive();
    await db(`UPDATE users SET preferences = '{}'`);
    await askModel();
    expect(asked).toEqual([]);
    expect(await db('SELECT * FROM mail_ai_jobs')).toEqual([]);
  });

  it.each([
    ['the mode is switched off', `UPDATE users SET preferences = '{}'`],
    ['AI is switched off for the user', 'UPDATE users SET ai_enabled = false'],
    ['antispam is switched off for the account', 'UPDATE email_accounts SET antispam_enabled = false'],
    ['the advanced filter is switched off for the account', 'UPDATE email_accounts SET advanced_spam_enabled = false'],
    ['the AI check is switched off for the account', 'UPDATE email_accounts SET spam_ai_enabled = false'],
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

  it('only marks when moving is switched off while the model thinks', async () => {
    const id = await arrive();
    whileThinking = `UPDATE users SET preferences = '{"spamAiMode":"tag"}'`;
    await askModel();
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    expect(facade.moveMessage).not.toHaveBeenCalled();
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
    await storeBody(id, 'Hallo');
    expect(await read(id)).toMatchObject(unsure);
    expect(facade.moveMessage).not.toHaveBeenCalled();
  });

  it.each([[0.05, 'ham'], [0.4, 'unsure']])('takes back a warning of the rules when the model is sure: %s', async (probability, expected) => {
    spamProbability = probability;
    const id = await arrive({ subject: 'KAMAGRA' });
    expect((await read(id)).spam_verdict).toBe('unsure');
    await askModel();
    await storeBody(id, 'Hallo');
    expect((await read(id)).spam_verdict).toBe(expected);
  });

  it('moves what the rules alone call spam only when the user wants spam moved', async () => {
    const spam = { subject: 'KAMAGRA', attachments: JSON.stringify([{ filename: 'x.exe' }]) };
    expect(await read(await arrive(spam))).toMatchObject({ folder: 'Junk', spam_verdict: 'spam' });
    expect((await read(await arrive({ ...spam, folder: 'Archive' }))).folder).toBe('Archive');
    await db(`UPDATE users SET preferences = '{"spamAiMode":"tag"}'`);
    expect(await read(await arrive(spam))).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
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

  it('only marks it when a look by the rules comes too late as well', async () => {
    const id = await arrive();
    await show(id);
    await db(`UPDATE messages SET attachments = $1 WHERE id = $2`, [HTML_INVOICE.attachments, id]);
    await storeBody(id, 'Ihre Rechnung');
    await classifyAndTagMessage(id, { headers: {}, imap: facade });
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
    expect(facade.moveMessage).not.toHaveBeenCalled();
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

  it('does not move a message that arrives already read, however certain the rule', async () => {
    expect(await read(await arrive({ ...HTML_INVOICE, is_read: true }))).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
  });

  it('does not move a message the second look finds opened', async () => {
    const id = await arrive({ subject: 'KAMAGRA' });
    await db(`UPDATE messages SET is_read = true, attachments = '[{"filename":"x.exe"}]' WHERE id = $1`, [id]);
    await storeBody(id, 'Hallo');
    expect(await read(id)).toMatchObject({ folder: 'INBOX', spam_verdict: 'spam' });
  });

  it('does not let a late second look undo what the model decided', async () => {
    const id = await arrive();
    const query = h.pool.query.bind(h.pool);
    let raced = false;
    // The model's verdict lands between the second look's reading and its writing.
    const spy = vi.spyOn(h.pool, 'query').mockImplementation(async (sql, params) => {
      if (!raced && sql.includes('spam_analyzed_at = NOW()')) { raced = true; await askModel(); }
      return query(sql, params);
    });
    try { await classifyAndTagMessage(id, { recheck: true, imap: facade }); } finally { spy.mockRestore(); }
    expect(raced).toBe(true);
    expect(await read(id)).toMatchObject({ folder: 'Junk', spam_verdict: 'spam', spam_details: { method: 'ai', ai: { probability: 0.95 } } });
  });

  it('keeps the model\'s answer through a second look', async () => {
    spamProbability = 0.05;
    const id = await arrive();
    await askModel();
    await storeBody(id, 'Hallo');
    expect((await read(id)).spam_details.ai).toMatchObject({ probability: 0.05 });
  });
});
