// Keeps new inbox mail out of the message list, and unannounced, until its checks are done.
//
// The spam filter can move a message and the AI can put it in another category. Shown first and
// checked after, a row would jump away while the user reaches for it. So messages.held_until hides
// it (NOT_HELD_SQL in messageService.js) for as long as the checks take, and one that is still in the inbox then appears in its place.
//
// HOLD_MS is the most it can take. A time in the row, rather than a flag, so that mail cannot stay
// hidden: after a crash, or a sync that fails half way, it simply runs out.

import { query } from './db.js';
import { getMailAiConfig } from './mailAi.js';
import { cancelMailAiJobs, enqueueMailAiJob, getMailAiQueueStatus, hasOpenMailAiJobs, hurryMailAiJobs } from './mailAiQueue.js';
import { wantsAutoCategory } from './autoCategorize.js';

export const HOLD_MS = 60_000;
const POLL_MS = 500;

/** What new inbox mail of this account waits for. Never throws: then nothing is held. */
export async function newMailChecks(account) {
  try {
    const sort = await wantsAutoCategory(account.id) && Boolean(await getMailAiConfig())
      && !(await getMailAiQueueStatus()).paused;
    return { hold: sort || account.antispam_enabled === true, sort };
  } catch (err) {
    console.warn('New mail is shown before its checks:', err.message);
    return { hold: false, sort: false };
  }
}

/** Hide a message that was just inserted. False when it could not be, and is shown at once. */
export async function holdMessage(messageId) {
  try {
    await query(
      `UPDATE messages SET held_until = NOW() + $2::int * interval '1 millisecond' WHERE id = $1`,
      [messageId, HOLD_MS],
    );
    return true;
  } catch (err) {
    console.warn(`New mail is shown before its checks (msg ${messageId}):`, err.message);
    return false;
  }
}

async function runChecks(ids, { sort, before }, isOver) {
  await Promise.allSettled(before);
  if (isOver()) return;
  if (sort) for (const id of ids) await enqueueMailAiJob('category', id, { delayMs: 0 });
  await hurryMailAiJobs(ids);
  while (!isOver() && await hasOpenMailAiJobs(ids)) await new Promise(resolve => setTimeout(resolve, POLL_MS));
}

/**
 * Wait for the checks of held mail, then show it.
 *
 * `before`: promises of the work that comes ahead of the AI (the spam rules, the body prefetch).
 * The mail of one sync appears together, so the list moves once.
 *
 * @returns {Promise<Set<string>>} the ids that are still in the inbox
 */
export async function settleHeldMail(ids, { sort = false, before = [], holdMs = HOLD_MS } = {}) {
  let timer;
  let over = false;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, holdMs); });
  try {
    // The sync that brought the mail has used up part of its time.
    await query(
      `UPDATE messages SET held_until = GREATEST(held_until, NOW() + $2::int * interval '1 millisecond')
       WHERE id = ANY($1::uuid[]) AND held_until > NOW()`,
      [ids, holdMs],
    );
    await Promise.race([runChecks(ids, { sort, before }, () => over), deadline]);
  } catch (err) {
    console.warn('Checks of new mail failed, showing it as it is:', err.message);
  }
  over = true;
  clearTimeout(timer);
  // From here on the message stays where it is: see autoCategorizeMessage, and moveIfUnchanged in
  // spamPipeline.js. One that is on its way to the spam folder right now is hidden for longer than
  // HOLD_MS, and is left to that move.
  const { rows } = await query(
    `UPDATE messages SET held_until = NULL
     WHERE id = ANY($1::uuid[]) AND (held_until IS NULL OR held_until <= NOW() + $2::int * interval '1 millisecond')
     RETURNING id, folder, is_deleted`, [ids, HOLD_MS]);
  if (sort) {
    await cancelMailAiJobs('category', ids)
      .catch(err => console.warn('Leftover category jobs were not removed:', err.message));
  }
  return new Set(rows.filter(r => r.folder === 'INBOX' && !r.is_deleted).map(r => r.id));
}
