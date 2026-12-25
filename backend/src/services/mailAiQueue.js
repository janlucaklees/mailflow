// Background AI work on received mail, one message at a time.
//
// A task registers under a name and says what to do with one message. Jobs are rows in
// mail_ai_jobs, at most one per message and task. The queue sees to the rest: the body is there
// before the task runs, a job that fails is tried again, and when the AI server itself is down
// everything waits for it instead of using up the attempts of each message.
//
//   registerMailAiTask('spam', async (row, { imapManager }) => { … });
//   await enqueueMailAiJob('spam', messageId);
//
// `row` is the messages row as it is when the job runs, plus the account's owner_id. A task
// throws to be tried again; mail may have been moved or judged by the user while the model was
// thinking, so a task checks that again when it writes.

import { query } from './db.js';
import { getMailAiConfig } from './mailAi.js';

const IDLE_MS = 30_000;
// Leaves the body prefetch that follows an arrival time to finish, so it is not fetched twice.
export const BODY_GRACE_MS = 10_000;
export const MAX_ATTEMPTS = 3;
const RETRY_MS = 5 * 60_000;
const PAUSE_MIN_MS = 60_000;
const PAUSE_MAX_MS = 15 * 60_000;
// Mail that waited this long has long been read; working through it would only make new mail wait.
const EXPIRY_DAYS = 3;

const tasks = new Map();
let imapManager = null;
let timer = null;
let wakeAt = 0;
let running = false;
let started = false;
let pauseMs = 0;
let pausedUntil = 0;
let lastError = null;

export function registerMailAiTask(name, run) {
  tasks.set(name, run);
}

/** Queue one task for one message. Does nothing without an AI server, or if it is queued already. */
export async function enqueueMailAiJob(task, messageId, { delayMs = BODY_GRACE_MS } = {}) {
  if (!tasks.has(task)) throw new Error(`Unknown mail AI task: ${task}`);
  if (!(await getMailAiConfig())) return false;
  const { rowCount } = await query(
    `INSERT INTO mail_ai_jobs (message_id, task, next_at)
     VALUES ($1, $2, NOW() + $3::int * interval '1 millisecond')
     ON CONFLICT (message_id, task) DO NOTHING`,
    [messageId, task, delayMs],
  );
  if (rowCount > 0) schedule(delayMs + 100);
  return rowCount > 0;
}

/** Make the first attempts for these messages due now: somebody is waiting for them. */
export async function hurryMailAiJobs(messageIds) {
  await query('UPDATE mail_ai_jobs SET next_at = NOW() WHERE message_id = ANY($1::uuid[]) AND attempts = 0', [messageIds]);
  schedule(0);
}

/** Whether a first attempt for one of these messages is still to come. Not while the queue is paused. */
export async function hasOpenMailAiJobs(messageIds) {
  if (Date.now() < pausedUntil) return false;
  const { rows } = await query(
    'SELECT 1 FROM mail_ai_jobs WHERE message_id = ANY($1::uuid[]) AND attempts = 0 LIMIT 1', [messageIds]);
  return rows.length > 0;
}

export async function cancelMailAiJobs(task, messageIds) {
  await query('DELETE FROM mail_ai_jobs WHERE task = $1 AND message_id = ANY($2::uuid[])', [task, messageIds]);
}

export async function getMailAiQueueStatus() {
  const { rows } = await query('SELECT count(*)::int AS n FROM mail_ai_jobs');
  return { waiting: rows[0].n, paused: Date.now() < pausedUntil, lastError };
}

/** Try again at once, after the server's settings changed. */
export function resumeMailAiQueue() {
  pauseMs = 0;
  pausedUntil = 0;
  lastError = null;
  schedule(0);
}

async function nextJob() {
  const { rows } = await query(
    `SELECT message_id, task, attempts FROM mail_ai_jobs
     WHERE next_at <= NOW() AND task = ANY($1::text[])
     ORDER BY created_at DESC, message_id LIMIT 1`,
    [[...tasks.keys()]],
  );
  return rows[0] || null;
}

const loadRow = async (id) => (await query(
  `SELECT m.*, a.user_id AS owner_id FROM messages m JOIN email_accounts a ON a.id = m.account_id
   WHERE m.id = $1 AND m.is_deleted = false`, [id])).rows[0];

const hasBody = (row) => row.body_html != null || row.body_text != null;

const finish = (job) => query('DELETE FROM mail_ai_jobs WHERE message_id = $1 AND task = $2', [job.message_id, job.task]);

async function runJob(job) {
  let row = await loadRow(job.message_id);
  if (!row) return finish(job);
  if (!hasBody(row) && imapManager) {
    const account = (await query('SELECT * FROM email_accounts WHERE id = $1 AND enabled = true', [row.account_id])).rows[0];
    // Logs its own failure. Without a body the task still has the sender, subject and attachments.
    if (account) await imapManager.prefetchNewMessageBodies(account, [row]);
    row = await loadRow(job.message_id);
    if (!row) return finish(job);
  }
  await tasks.get(job.task)(row, { imapManager });
  return finish(job);
}

const postpone = (job, attempts) => query(
  `UPDATE mail_ai_jobs SET attempts = $3, next_at = NOW() + $4::int * interval '1 millisecond'
   WHERE message_id = $1 AND task = $2`,
  [job.message_id, job.task, attempts, RETRY_MS],
);

async function retryLater(job, err) {
  if (job.attempts + 1 >= MAX_ATTEMPTS) {
    console.warn(`Mail AI: ${job.task} gave up on message ${job.message_id} after ${MAX_ATTEMPTS} attempts: ${err.message}`);
    return finish(job);
  }
  return postpone(job, job.attempts + 1);
}

function pause(err) {
  if (!pauseMs) console.warn(`Mail AI: paused, ${err.message}`);
  pauseMs = Math.min(PAUSE_MAX_MS, pauseMs ? pauseMs * 2 : PAUSE_MIN_MS);
  pausedUntil = Date.now() + pauseMs;
  lastError = err.message;
}

/** Work through everything that is due. Exported for tests; the timer calls it. */
export async function drainMailAiQueue() {
  if (running || Date.now() < pausedUntil || !(await getMailAiConfig())) return;
  running = true;
  try {
    await query(`DELETE FROM mail_ai_jobs WHERE created_at < NOW() - $1::int * interval '1 day'`, [EXPIRY_DAYS]);
    for (let job = await nextJob(); job; job = await nextJob()) {
      try {
        await runJob(job);
        if (pauseMs) console.log('Mail AI: the server answers again');
        pauseMs = 0;
        lastError = null;
      } catch (err) {
        if (err.retryable) { pause(err); return; }
        if (err.timedOut) {
          // The message may be too much for the model, or the server hangs. The first timeout
          // counts against the message; while nothing gets an answer, the server is to blame.
          await (pauseMs ? postpone(job, job.attempts) : retryLater(job, err));
          pause(err);
          return;
        }
        lastError = err.message;
        await retryLater(job, err);
      }
    }
  } finally {
    running = false;
  }
}

// Only ever brings the next run forward: mail that keeps arriving must not put it off for good.
function schedule(delayMs) {
  if (!started) return;
  const at = Date.now() + Math.min(delayMs, IDLE_MS);
  if (timer && wakeAt <= at) return;
  clearTimeout(timer);
  wakeAt = at;
  timer = setTimeout(async () => {
    timer = null;
    let next = IDLE_MS;
    try {
      await drainMailAiQueue();
      next = await msUntilNextJob();
    } catch (err) {
      console.warn('Mail AI queue failed:', err.message);
    }
    schedule(next);
  }, at - Date.now());
  timer.unref?.();
}

async function msUntilNextJob() {
  const { rows } = await query('SELECT EXTRACT(EPOCH FROM MIN(next_at) - NOW()) * 1000 AS ms FROM mail_ai_jobs');
  // Still due after a run means that nothing can run right now.
  return rows[0].ms > 0 ? Number(rows[0].ms) + 100 : IDLE_MS;
}

export function startMailAiQueue(manager) {
  imapManager = manager;
  if (started) return;
  started = true;
  schedule(IDLE_MS);
}

export function stopMailAiQueue() {
  started = false;
  clearTimeout(timer);
  timer = null;
}
