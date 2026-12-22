// The 'spam' task of the mail AI queue: messages the rules left open are put to the model.
//
// Off unless it is turned on for the account (email_accounts.spam_ai_enabled) and the user has picked
// what it may do (users.preferences.spamAiMode):
//   'tag'  — a message the model calls spam gets the badge and stays in the inbox
//   'move' — one it is sure about, with something else speaking against it too, is moved as well

import { query } from './db.js';
import { getMailAiConfig } from './mailAi.js';
import { enqueueMailAiJob, registerMailAiTask } from './mailAiQueue.js';
import { askAboutSpam, describeEmail, judge } from './spamAiCheck.js';
import { autoMove, isInbox } from './spamPipeline.js';
import { claimedNameMissingFromDomain } from './spamClaims.js';
import { normalizeAuthservId } from './spamParser.js';
import { hasMailingListHeaders } from './spamRules.js';
import { resolveSpamFolder } from '../utils/mailUtils.js';

async function loadSettings(accountId) {
  const { rows } = await query(
    `SELECT a.antispam_enabled, a.spam_ai_enabled, a.folder_mappings, a.trusted_authserv_id, a.email_address AS account_email,
            u.id AS owner_id, u.ai_enabled, u.preferences->>'spamEnabled' AS master, u.preferences->>'spamAiMode' AS mode
     FROM email_accounts a JOIN users u ON u.id = a.user_id WHERE a.id = $1`,
    [accountId],
  );
  const row = rows[0];
  if (!row || !row.antispam_enabled || !row.spam_ai_enabled || row.master === 'false' || row.ai_enabled !== true) return null;
  return row.mode === 'tag' || row.mode === 'move' ? row : null;
}

/** Called with the pipeline's result for a newly inserted message. */
export async function queueSpamAiCheck(messageId, result) {
  if (!result?.open || !(await getMailAiConfig())) return;
  const { rows } = await query('SELECT account_id FROM messages WHERE id = $1', [messageId]);
  if (rows[0] && await loadSettings(rows[0].account_id)) await enqueueMailAiJob('spam', messageId);
}

export async function runSpamAiCheck(row, { imapManager }) {
  let settings = await loadSettings(row.account_id);
  const details = row.spam_details || {};
  // The second look, or the user, may have settled it since it was queued.
  if (!settings || row.spam_user_override
      || !isInbox({ ...row, folder_mappings: settings.folder_mappings })) return;
  if (row.spam_verdict === 'spam') {
    // An earlier run got the answer but not the message moved. The model is not asked again.
    if (details.ai?.movePending) await moveToSpam(row, settings, imapManager);
    return;
  }

  const answer = await askAboutSpam(describeEmail(row, {
    headers: details.headers || {},
    trustedAuthservId: normalizeAuthservId(settings.trusted_authserv_id),
  }));
  // Judged from the headers alone, so text in the message cannot talk the model into a move.
  const claimContradicted = !hasMailingListHeaders(details.headers || {})
    && claimedNameMissingFromDomain(answer.claimedSender, { fromName: row.from_name, from: row.from_email });
  const verdict = judge(answer, { rulesScore: details.blendedScore || 0, claimContradicted });

  // Minutes can pass while the model thinks. The user may have switched the check off, or from
  // moving to marking, and only a row still where it was, and still undecided, is written and moved.
  settings = await loadSettings(row.account_id);
  if (!settings) return;
  const { rows } = await query(
    `UPDATE messages SET
       spam_verdict = CASE WHEN $2::boolean THEN 'spam' ELSE spam_verdict END,
       spam_score_ml = CASE WHEN $2::boolean THEN $3::float ELSE spam_score_ml END,
       spam_details = COALESCE(spam_details, '{}'::jsonb) || $4::jsonb
     WHERE id = $1 AND spam_user_override IS NULL AND spam_verdict IS DISTINCT FROM 'spam'
       AND folder = $5 AND uid = $6 AND is_deleted = false
     RETURNING *`,
    [row.id, verdict.spam, answer.confidence,
      JSON.stringify({ ai: { ...answer, ...(verdict.move ? { movePending: true } : {}) }, ...(verdict.spam ? { method: 'ai' } : {}) }),
      row.folder, row.uid],
  );
  const current = rows[0];
  if (!current || !verdict.spam) return;

  if (verdict.move) await moveToSpam(current, settings, imapManager);
  else announce(current, settings, imapManager);
}

const announce = (row, settings, imapManager) => imapManager?.broadcast(
  { type: 'folder_updated', folder: row.folder, accountId: row.account_id }, settings.owner_id);

// Throws when the move fails, so the queue tries it again. The badge stays either way.
async function moveToSpam(row, settings, imapManager) {
  let moved = false;
  try {
    // A message somebody has already opened does not vanish from under them.
    if (settings.mode === 'move' && !row.is_read) {
      const spamFolder = await resolveSpamFolder(row.account_id, settings.folder_mappings);
      const account = (await query('SELECT * FROM email_accounts WHERE id = $1', [row.account_id])).rows[0];
      // Switched off since the settings were read.
      if (spamFolder && account?.antispam_enabled && account.spam_ai_enabled) {
        moved = await autoMove({ ...row, owner_id: settings.owner_id, account_email: settings.account_email },
          spamFolder, imapManager.spamMoveFacade(account), row.id, { unreadOnly: true });
      }
    }
  } catch (err) {
    throw new Error(`moving the message to spam failed: ${err.message}`, { cause: err });
  } finally {
    if (!moved) announce(row, settings, imapManager);
  }
}

registerMailAiTask('spam', runSpamAiCheck);
