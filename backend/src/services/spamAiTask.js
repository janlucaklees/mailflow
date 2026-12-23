// The advanced spam filter (email_accounts.advanced_spam_enabled), the 'spam' task of the mail AI
// queue: new inbox mail that the basic filter (spamPipeline.js) left there is put to the model.
//
// The model alone decides. What it calls spam goes to the spam folder, what it is not sure about
// stays and carries a warning. Nothing is ever deleted.

import { query } from './db.js';
import { getMailAiConfig } from './mailAi.js';
import { enqueueMailAiJob, registerMailAiTask } from './mailAiQueue.js';
import { askAboutSpam, describeEmail, judge } from './spamAiCheck.js';
import { autoMove } from './spamPipeline.js';
import { normalizeAuthservId, parseAuthResults } from './spamParser.js';
import { resolveSpamFolder } from '../utils/mailUtils.js';

async function loadSettings(accountId) {
  const { rows } = await query(
    `SELECT a.antispam_enabled, a.advanced_spam_enabled, a.folder_mappings, a.trusted_authserv_id, a.email_address AS account_email,
            u.id AS owner_id, u.ai_enabled, u.preferences->>'spamEnabled' AS master
     FROM email_accounts a JOIN users u ON u.id = a.user_id WHERE a.id = $1`,
    [accountId],
  );
  const row = rows[0];
  if (!row || !row.antispam_enabled || !row.advanced_spam_enabled || row.master === 'false' || row.ai_enabled !== true) return null;
  return row;
}

const isInbox = (row, settings) => row.folder === (settings.folder_mappings?.inbox || 'INBOX');

// Someone the user has dealt with: a contact, or a sender whose mail they took out of spam. Their
// mail is not put to the model, or a mistake about it would come back with every message.
// Contacts MailFlow added by itself do not count, because every inbound sender becomes one,
// spammers included, until the user writes to them.
async function isKnownSender(row, userId) {
  const address = String(row.from_email || '').trim().toLowerCase();
  if (!address) return false;
  const { rows } = await query(
    `SELECT EXISTS (
       SELECT 1 FROM contacts
       WHERE user_id = $1 AND (is_auto = false OR send_count > 0)
         AND (lower(primary_email) = $2
              OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(emails) = 'array' THEN emails ELSE '[]'::jsonb END) e WHERE lower(e->>'value') = $2))
     ) OR EXISTS (
       SELECT 1 FROM spam_training_log l
       JOIN messages m ON m.account_id = l.account_id AND m.message_id = l.message_id_header
       WHERE l.user_id = $1 AND l.label = 'ham' AND lower(m.from_email) = $2
     ) AS known`,
    [userId, address],
  );
  return rows[0]?.known === true;
}

// Mail to oneself is short and odd, and the model takes it for spam. Blackmail and fake invoices use
// the reader's own address too, but then the sender check fails where the account has one.
function isOwnMail(row, settings) {
  if (String(row.from_email || '').toLowerCase() !== String(settings.account_email || '').toLowerCase()) return false;
  const { dmarc, spf } = parseAuthResults(row.spam_details?.headers || {},
    { trustedAuthservIds: normalizeAuthservId(settings.trusted_authserv_id) });
  return dmarc !== 'fail' && (dmarc === 'pass' || spf !== 'fail');
}

const isExempt = async (row, settings) => isOwnMail(row, settings) || await isKnownSender(row, settings.owner_id);

/** Called with the basic filter's result for a newly inserted message. */
export async function queueSpamAiCheck(messageId, result) {
  if (!result?.open || !(await getMailAiConfig())) return;
  const { rows: [row] } = await query('SELECT account_id, folder, from_email, spam_details FROM messages WHERE id = $1', [messageId]);
  const settings = row && await loadSettings(row.account_id);
  if (!settings || !isInbox(row, settings) || await isExempt(row, settings)) return;
  await enqueueMailAiJob('spam', messageId);
}

export async function runSpamAiCheck(row, { imapManager }) {
  let settings = await loadSettings(row.account_id);
  const details = row.spam_details || {};
  // The user may have settled it since it was queued.
  if (!settings || row.spam_user_override || !isInbox(row, settings)) return;
  if (details.ai) {
    // An earlier run got the answer but not the message moved. The model is not asked again.
    if (details.ai.movePending) await moveToSpam(row, settings, imapManager);
    return;
  }
  // The user may have added the sender to the contacts while it waited.
  if (await isExempt(row, settings)) return;

  const probability = await askAboutSpam(describeEmail(row, {
    headers: details.headers || {},
    trustedAuthservId: normalizeAuthservId(settings.trusted_authserv_id),
  }));
  const verdict = judge(probability);

  // Minutes can pass while the model thinks. The user may have switched the filter off, and only a
  // row that is still where it was, and that nobody has judged, is written and moved.
  settings = await loadSettings(row.account_id);
  if (!settings) return;
  const { rows } = await query(
    `UPDATE messages SET
       spam_verdict = $2, spam_score_ml = $3::float,
       spam_details = COALESCE(spam_details, '{}'::jsonb) || $4::jsonb
     WHERE id = $1 AND spam_user_override IS NULL
       AND folder = $5 AND uid = $6 AND is_deleted = false
     RETURNING *`,
    [row.id, verdict, probability,
      JSON.stringify({ method: 'ai', ai: { probability, verdict, ...(verdict === 'spam' ? { movePending: true } : {}) } }),
      row.folder, row.uid],
  );
  const current = rows[0];
  if (!current) return;

  if (verdict === 'spam') await moveToSpam(current, settings, imapManager);
  else if (current.spam_verdict !== row.spam_verdict) announce(current, settings, imapManager);
}

const announce = (row, settings, imapManager) => imapManager?.broadcast(
  { type: 'folder_updated', folder: row.folder, accountId: row.account_id }, settings.owner_id);

// Throws when the move fails, so the queue tries it again. The badge stays either way.
async function moveToSpam(row, settings, imapManager) {
  let moved = false;
  try {
    // A message somebody has already opened does not vanish from under them.
    if (!row.is_read) {
      const spamFolder = await resolveSpamFolder(row.account_id, settings.folder_mappings);
      const account = (await query('SELECT * FROM email_accounts WHERE id = $1', [row.account_id])).rows[0];
      // Switched off since the settings were read.
      if (spamFolder && account?.antispam_enabled && account.advanced_spam_enabled) {
        moved = await autoMove({ ...row, owner_id: settings.owner_id, account_email: settings.account_email },
          spamFolder, imapManager.spamMoveFacade(account), row.id, { byAi: true });
      }
    }
  } catch (err) {
    throw new Error(`moving the message to spam failed: ${err.message}`, { cause: err });
  } finally {
    if (!moved) announce(row, settings, imapManager);
  }
}

registerMailAiTask('spam', runSpamAiCheck);
