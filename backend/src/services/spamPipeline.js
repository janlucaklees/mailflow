// Anti-spam auto-classification pipeline (v0.2) — V2-6.
//
// Called right after a NEW message row is inserted (imapManager processMsg,
// is_new branch). Performs the hybrid classification and, on very high
// confidence, optionally moves the message to the account spam folder.
//
// Layers (design §2 / §9):
//   3. messages.spam_user_override — ALWAYS wins, skip if set (user intent)
//   2. per-user MNB model — active when training_records >= 50
//   1. 15-rule engine — always on, sole classifier below 50 records
//   0. claim checks (spamClaims.js) — a decisive one settles it: spam, and movable at
//      any training level
//
// Layer 0, the second look, known senders, moving all spam and the model belong to the advanced
// filter (email_accounts.advanced_spam_enabled). Without it the other layers run on their own.
//
// A message is classified twice: when its row is inserted, which is before its body is
// fetched, and again (`recheck`) once the body is there. Whatever is still open after
// that can go to the model (spamAiTask.js).
//
// The move is delegated to the caller via an injected `imap` facade so this
// module never imports imapManager (avoids an import cycle mail.js ↔ index):
//   classifyAndTagMessage(id, { imap: { moveMessage, broadcast, _guardMoveUid,
//                                       _unguardMoveUid }, headers })
//
// IMPORTANT: auto-classified verdicts NEVER write to spam_training_log. Only
// explicit user feedback (/spam, /ham) trains the model — auto-verdicts fed
// back would poison it (see reports.md V2-5 note).
//
// Auto-move: skipped entirely when the caller defers it (`deferAutoMove`, used by
// the backfill path). A reindex classifies a whole mailbox at once, and that many
// concurrent moves would fight over the pooled connections the rest of the app
// uses — each 10s overflow loser opening a fresh login at the provider. The
// deferred intent is recorded in spam_details (PR review, 2026-09-15).

import { query } from './db.js';
import { notifyMessageRowsDeleted } from './messageRowsDeleted.js';
import { rememberDroppedRows } from './movedRowCarry.js';
import { cleanText, tokenize, extractFlagFeatures } from './spamTokenizer.js';
import { hasMailingListHeaders, normalizeContactAddress, scoreRules } from './spamRules.js';
import { checkClaims } from './spamClaims.js';
import { resolveSpamFolder } from '../utils/mailUtils.js';
import { extractAuthservIds, normalizeAuthservId } from './spamParser.js';
import { getModelForUser } from './spamModelStore.js';
import {
  classifyMessage,
  blendScores,
  extractTopTokens,
} from './spamModel.js';

// Thresholds (design §6.3 defaults; users.preferences.spam_thresholds overrides the first two).
export const SPAM_THRESHOLD = 0.85; // verdict spam when blended score >= this
export const AUTO_MOVE_THRESHOLD = 0.95; // auto-move to spam folder when >= this
export const MIN_TRAINING_RECORDS = 50; // below: rules-only

// Headers the second look needs again. They are not stored anywhere else.
const KEPT_HEADERS = ['authentication-results', 'list-id', 'list-unsubscribe'];
const MAX_KEPT_HEADER_CHARS = 4000;
const MAX_HTML_CHARS = 200_000;

function keepHeaders(headers) {
  if (!headers || Array.isArray(headers)) return {};
  return Object.fromEntries(KEPT_HEADERS
    .filter(name => headers[name])
    .map(name => [name, String(headers[name]).slice(0, MAX_KEPT_HEADER_CHARS)]));
}

const threshold = (value, fallback) => (typeof value === 'number' ? value : fallback);

/** True for the folder new mail arrives in. Only there does a claim check or the model act. */
export function isInbox(row) {
  return row.folder === (row.folder_mappings?.inbox || 'INBOX');
}

// Someone the user has dealt with: a contact, or a sender whose mail they took out of spam.
// Contacts MailFlow added by itself do not count, because every inbound sender becomes one,
// spammers included, until the user writes to them.
async function isKnownSender(row) {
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
    [row.owner_id, address],
  );
  return rows[0]?.known === true;
}

// How long a message stays out of the list while it is being moved. Longer than newMailHold.js ever
// hides one, which is how that tells a message on its way out from one that only waits.
const MOVE_HOLD_MS = 5 * 60_000;

const round = (n, places = 3) => Math.round(n * 10 ** places) / 10 ** places;

/**
 * Classify a freshly-inserted message; optionally auto-move it.
 *
 * @param {string} messageId — messages.id
 * @param {Object} [opts]
 *   @param {Object} [opts.headers] — raw headers from the parsed message
 *     (Authentication-Results etc.); optional, auth flags stay neutral.
 *   @param {boolean} [opts.recheck=false] — second look, now that the body is stored. Uses
 *     the headers the first look kept, and leaves a message it already called spam alone.
 *   @param {boolean} [opts.deferAutoMove=false] — tag only: compute the verdict and
 *     record whether a move was warranted, but never move. Set by the backfill path,
 *     which classifies a whole mailbox at once (see the auto-move note below).
 *   @param {Object} [opts.imap] — injected imapManager facade for the
 *     auto-move: moveMessage(account, uid, fromFolder, toFolder, { expectRow }),
 *     oneMoveAtATime(fn),
 *     _guardMoveUid(accountId, folder, uid), _unguardMoveUid(...),
 *     broadcast(payload, userId). Without it the message is only tagged.
 * @returns {Promise<Object|null>} summary or null when skipped.
 */
export async function classifyAndTagMessage(messageId, opts = {}) {
  const data = await query(`
    SELECT m.*, a.user_id AS owner_id, a.email_address AS account_email,
           a.antispam_enabled, a.advanced_spam_enabled, a.folder_mappings, a.trusted_authserv_id,
           u.preferences->>'spamEnabled' AS master_spam_enabled,
           u.preferences->'spam_thresholds' AS spam_thresholds,
           u.preferences->>'spamAiMode' AS spam_ai_mode
    FROM messages m
    JOIN email_accounts a ON m.account_id = a.id
    JOIN users u ON u.id = a.user_id
    WHERE m.id = $1
  `, [messageId]);
  const row = data.rows[0];
  if (!row) return null;

  // Layer 3: user intent always wins.
  if (row.spam_user_override) return { skipped: 'user_override' };

  // Per-user master switch (users.preferences.spamEnabled, default on) AND
  // per-account feature toggle (default OFF on install; opt-in).
  if (row.master_spam_enabled === 'false' || !row.antispam_enabled) {
    return { skipped: row.master_spam_enabled === 'false' ? 'spam_disabled' : 'antispam_disabled' };
  }

  const advanced = Boolean(row.advanced_spam_enabled);
  if (opts.recheck && !advanced) return { skipped: 'advanced_disabled' };
  if (opts.recheck && (!row.spam_analyzed_at || row.spam_verdict === 'spam')) return { skipped: 'no_recheck' };
  const headers = opts.recheck ? (row.spam_details?.headers || {}) : (opts.headers || []);
  const knownSender = advanced && await isKnownSender(row);
  const replyTo = advanced && Array.isArray(row.reply_to) ? row.reply_to[0]?.email : null;

  const attachments = Array.isArray(row.attachments) ? row.attachments : [];
  const msg = {
    subject: row.subject || '',
    body: row.body_text || (advanced && row.body_html ? cleanText(row.body_html.slice(0, MAX_HTML_CHARS)) : ''),
    bodyHtml: row.body_html || '',
    from: row.from_email ? `<${row.from_email}>` : null,
    fromName: row.from_name || '',
    replyTo: replyTo ? `<${replyTo}>` : null,
    attachments,
    headers,
  };

  // Authentication-Results is only honored when its authserv-id is the one this
  // account trusts (email_accounts.trusted_authserv_id). With none configured,
  // the auth signal is neutral — a forged header can neither add pass weights
  // nor silence the AUTH_*_FAIL rules (PR review, 2026-08-25).
  const trustedAuthservId = normalizeAuthservId(row.trusted_authserv_id);
  const observedAuthservIds = extractAuthservIds(msg.headers);

  const tokens = tokenize(msg);
  const flagFeatures = extractFlagFeatures(msg, { trustedAuthservIds: trustedAuthservId });

  // Layer 1: rules — always evaluated, sole scorer below 50 records.
  const rules = scoreRules(msg, {
    userContacts: knownSender ? new Set([normalizeContactAddress(msg.from)]) : new Set(),
    trustedAuthservIds: trustedAuthservId,
  });

  // Layer 2: per-user MNB model when mature enough.
  const model = await getModelForUser(row.owner_id);
  const trainingRecords = model?.trainingRecords ?? 0;
  const mlActive = trainingRecords >= MIN_TRAINING_RECORDS;

  let mlProbability = null;
  let mlConfidence = null;
  let blended = rules.score;
  let method = 'rules';
  if (mlActive) {
    const ml = classifyMessage(model, tokens, flagFeatures);
    mlProbability = ml.probability;
    mlConfidence = ml.confidence;
    blended = blendScores(ml.probability, rules.score, trainingRecords);
    method = 'blended';
  }

  const claims = advanced && isInbox(row)
    ? checkClaims(msg, { knownSender, mailingList: hasMailingListHeaders(headers) })
    : [];
  const decisive = claims.some(claim => claim.decisive);
  if (decisive) {
    blended = 1;
    method = 'claims';
  } else {
    blended = Math.min(1, blended + claims.reduce((sum, claim) => sum + claim.weight, 0));
  }
  const spamThreshold = threshold(row.spam_thresholds?.spamThreshold, SPAM_THRESHOLD);
  const autoMoveThreshold = threshold(row.spam_thresholds?.autoMoveThreshold, AUTO_MOVE_THRESHOLD);

  // Persisted verdicts must use the vocabulary the schema already defines
  // (migration 0021 CHECK): spam | ham | unsure | pending. The ambiguous middle
  // band is therefore 'unsure', not 'uncertain' — writing 'uncertain' violated
  // the constraint and silently dropped the verdict on the UPDATE.
  const verdict = blended >= spamThreshold ? 'spam' : blended < 0.3 ? 'ham' : 'unsure';

  // Auto-move ONLY on very high confidence AND with a configured spam folder, unless the user
  // asked for spam to be moved: then everything called spam leaves the inbox.
  // Computed before `details` so the deferred intent is recorded alongside the verdict.
  const confident = verdict === 'spam' && (decisive || (advanced && row.spam_ai_mode === 'move' && isInbox(row))
    || (blended >= autoMoveThreshold && mlActive));
  const spamFolder = confident
    ? row.folder_mappings?.spam || (advanced ? await resolveSpamFolder(row.account_id, row.folder_mappings) : null)
    : null;
  const wouldAutoMove = confident && Boolean(spamFolder) && row.folder !== spamFolder;

  // When the caller defers the move (the backfill path), the message is TAGGED but
  // never moved: a reindex classifies a whole mailbox at once, and that many
  // concurrent moves would fight over the 2 pooled connections, each 10s overflow
  // loser opening a fresh login (PR review, 2026-09-15). The verdict, the score and
  // `autoMoveDeferred` are all persisted, so the intent is not lost — moving stays a
  // property of normal ingest, where messages arrive a few at a time.
  const deferAutoMove = Boolean(opts.deferAutoMove);
  // Only new inbox mail is held back until the second look (newMailHold.js). In another folder the
  // message is on screen by then.
  const shouldMove = wouldAutoMove && !deferAutoMove && (!opts.recheck || row.folder === 'INBOX');

  const details = {
    method,
    blendedScore: round(blended),
    rulesScore: round(rules.score),
    rulesFired: [...claims, ...rules.fired].map(r => ({
      name: r.name, weight: r.weight, ...(r.claimed ? { claimed: r.claimed } : {}),
    })),
    knownSender,
    headers: keepHeaders(headers),
    mlProbability: mlProbability == null ? null : round(mlProbability),
    mlConfidence: mlConfidence == null ? null : round(mlConfidence),
    topTokens: extractTopTokens(model, tokens, 5, flagFeatures).map(t => ({
      token: t.token,
      contribution: round(t.contribution),
    })),
    // Auth provenance, for the "Why?" modal and the trusted-authserv-id helper
    // in the account form. `authservIds` lists what the headers actually said;
    // `trustedAuthservId` is the id that was honored (null = none, so the auth
    // signal was treated as absent) and `authTrusted` reflects that decision.
    authservIds: observedAuthservIds,
    trustedAuthservId,
    authTrusted: trustedAuthservId !== null && observedAuthservIds.includes(trustedAuthservId),
    // True when this message WOULD have been auto-moved but the caller deferred it
    // (backfill). Lets the "Why?" view and a future deliberate catch-up pass tell a
    // deferred decision apart from one that was never eligible.
    autoMoveDeferred: wouldAutoMove && deferAutoMove,
  };

  // While this ran, the user may have judged the message, or, before a second look is written, the
  // model may have called it spam or it may have been moved. All of that outranks this result, and
  // short of spam, so does what the model said.
  const written = await query(
    `UPDATE messages SET
       spam_verdict = CASE WHEN $5::boolean AND $1 <> 'spam' THEN COALESCE(spam_details->'ai'->>'verdict', $1) ELSE $1 END,
       spam_score_ml = $2, spam_analyzed_at = NOW(),
       spam_details = $3::jsonb || CASE WHEN $5::boolean AND spam_details ? 'ai'
         THEN jsonb_build_object('ai', spam_details->'ai') ELSE '{}'::jsonb END
     WHERE id = $4 AND spam_user_override IS NULL
       AND (NOT $5::boolean OR (spam_verdict IS DISTINCT FROM 'spam' AND folder = $6 AND uid = $7))`,
    [verdict, decisive ? blended : mlProbability ?? rules.score, JSON.stringify(details), messageId,
      Boolean(opts.recheck), row.folder, row.uid],
  );

  let moved = false;
  // Nothing written: this result is out of date, so nothing is moved for it either.
  if (shouldMove && opts.imap && written?.rowCount !== 0) {
    try {
      moved = await autoMove(row, spamFolder, opts.imap, messageId);
    } catch (err) {
      console.warn(`spam auto-move failed for message ${messageId}:`, err.message);
    }
  }

  return {
    verdict,
    blendedScore: round(blended),
    method,
    mlProbability,
    // Whether anyone may still ask the model: new mail in the inbox from somebody unknown.
    open: verdict !== 'spam' && !knownSender && !deferAutoMove && isInbox(row)
      && String(row.from_email || '').toLowerCase() !== String(row.account_email || '').toLowerCase(),
    shouldMove,
    moved,
    autoMoveDeferred: wouldAutoMove && deferAutoMove,
    skipped: null,
  };
}

/**
 * Move one message to the spam folder. Resolves false, having changed nothing, when the message
 * is no longer the one that was judged, or somebody has opened it: it does not vanish from under them.
 */
async function autoMove(row, spamFolder, imap, messageId) {
  const move = () => moveIfUnchanged(row, spamFolder, imap, messageId);
  return imap.oneMoveAtATime ? imap.oneMoveAtATime(move) : move();
}

async function moveIfUnchanged(row, spamFolder, imap, messageId) {
  // Moves wait for each other. Meanwhile the user, a rule or another look at the same message may
  // have moved or judged it, or the filter that judged it may have been switched off. Nor does a message vanish once it was shown: new inbox mail is held
  // back while it is checked (newMailHold.js), and only then may it go. It stays hidden for the
  // move, or it would appear and be gone. Mail in other folders is never held back; only the look
  // at its arrival moves that.
  const current = await query(
    `UPDATE messages m SET held_until = CASE WHEN old.held_until IS NOT NULL THEN NOW() + $4::int * interval '1 millisecond' END
     FROM (SELECT id, held_until FROM messages WHERE id = $1 FOR UPDATE) old
     WHERE m.id = old.id AND m.folder = $2 AND m.uid = $3 AND m.is_deleted = false
       AND m.spam_user_override IS NULL AND m.spam_verdict = 'spam' AND NOT m.is_read
       AND (old.held_until > NOW() OR m.folder <> 'INBOX')
       AND EXISTS (SELECT 1 FROM email_accounts a WHERE a.id = m.account_id
         AND a.antispam_enabled AND (a.advanced_spam_enabled OR NOT $5::boolean))
     RETURNING old.held_until AS held_before`,
    [messageId, row.folder, row.uid, MOVE_HOLD_MS, Boolean(row.advanced_spam_enabled)],
  );
  if (!current.rows.length) return false;
  const heldBefore = current.rows[0].held_before;
  let moved = false;
  imap._guardMoveUid?.(row.account_id, row.folder, row.uid);
  try {
    const newUid = await imap.moveMessage(
      { id: row.account_id, email_address: row.account_email },
      row.uid, row.folder, spamFolder, { expectRow: row },
    );
    // Another message, or none, is at that uid by now. The next sync puts the row right.
    if (newUid === false) return false;
    if (newUid != null) {
      const deletedRows = await query(
        'DELETE FROM messages WHERE account_id = $1 AND uid = $2 AND folder = $3 AND id != $4 RETURNING account_id, folder, thread_key',
        [row.account_id, newUid, spamFolder, messageId],
      );
      notifyMessageRowsDeleted({ id: row.account_id, user_id: row.owner_id }, deletedRows.rows);
      await query(
        'UPDATE messages SET folder = $1, uid = $2, held_until = NULL WHERE id = $3',
        [spamFolder, newUid, messageId],
      );
    } else {
      // The new uid is not known, and the source uid can belong to another message in the spam
      // folder (#665), as in the manual /spam path: drop the row rather than keep it on that uid,
      // and let a sync of the spam folder file the message under its real one.
      const dropped = await query('DELETE FROM messages WHERE id = $1 RETURNING *', [messageId]);
      notifyMessageRowsDeleted({ id: row.account_id, user_id: row.owner_id }, dropped.rows);
      rememberDroppedRows(spamFolder, dropped?.rows);
      Promise.resolve(imap.syncFolderOnDemand?.({ id: row.account_id }, spamFolder))
        .catch(err => console.warn(`Sync of ${spamFolder} after an auto-move without a new uid failed: ${err.message}`));
    }
    imap.broadcast?.(
      { type: 'folder_updated', folder: spamFolder, accountId: row.account_id },
      row.owner_id,
    );
    moved = true;
    return true;
  } finally {
    if (!moved && heldBefore) {
      await query('UPDATE messages SET held_until = $2 WHERE id = $1 AND held_until IS NOT NULL', [messageId, heldBefore])
        .catch(err => console.warn(`Message ${messageId} stays hidden for up to 5 minutes:`, err.message));
    }
    imap._unguardMoveUid?.(row.account_id, row.folder, row.uid);
  }
}

// Exported for tests.
export { autoMove };