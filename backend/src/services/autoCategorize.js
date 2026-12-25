// Sorts new inbox mail into its category with the AI server set up for incoming mail, as the 'category'
// task of the background queue (mailAiQueue.js), which runs it on the nightly run.
//
// The ingest classifier (categorizer.js) has already filed the message from its headers, so it has
// a tab before the model is asked, and keeps that one when the model cannot answer. The model
// replaces only that header guess: a category the user or one of their rules chose is left alone,
// before the request and again in the UPDATE, since either can happen while the model is thinking.
//
// messages.category_source says who decided: 'user', 'rule', 'ai', or NULL for the header guess.

import { query } from './db.js';
import { askDecisions } from './mailAi.js';
import { enqueueMailAiJob, registerMailAiTask } from './mailAiQueue.js';
import { describeEmail } from './spamAiCheck.js';

const QUESTION = {
  instructions: 'Which category does this email belong to?',
  criteria: {
    primary: 'Written by a person to the recipient, or something to deal with personally: work, appointments, official letters',
    newsletter: 'Editorial content the recipient subscribed to: digests, blogs, mailing lists',
    promotion: 'Tries to sell something: offers, discounts, product advertising',
    automated: 'A system reporting on an account, order or device: receipts, invoices, shipping, alerts, sign-in codes',
    social: 'Notification from a social network',
  },
};

// u.ai_enabled is the admin's AI switch for that user, whose hint says it covers categorization.
export const wantsAutoCategory = async (accountId) => (await query(
  `SELECT 1 FROM email_accounts a JOIN users u ON u.id = a.user_id
   WHERE a.id = $1
     AND u.ai_enabled
     AND a.ai_categorization_enabled
     AND (a.categorization_enabled OR u.preferences->>'categorizationEnabled' = 'true')`,
  [accountId]
)).rows.length > 0;

/** Called by the sync for new inbox mail of an account that wantsAutoCategory. */
export const queueAutoCategory = (messageId) => enqueueMailAiJob('category', messageId);

export async function autoCategorizeMessage(message, { imapManager } = {}) {
  if (String(message.folder).toLowerCase() !== 'inbox' || message.category_source) return;
  // The sender is on the user's own social list, which is as much a choice as a rule.
  if (message.category === 'social') return;
  // Switched off while the message waited: nothing more is sent.
  if (!(await wantsAutoCategory(message.account_id))) return;

  const { category: chances } = await askDecisions({ state: describeEmail(message), questions: { category: QUESTION } });
  const category = Object.keys(QUESTION.criteria).reduce((best, name) => (chances[name] > chances[best] ? name : best));

  // Or while the model was thinking: its answer no longer changes anything.
  if (!(await wantsAutoCategory(message.account_id))) return;

  // Primary is stored too, as itself, like one the user chose: NULL would mean nobody decided.
  const { rowCount } = await query(
    `UPDATE messages SET category = $1, category_source = 'ai'
     WHERE id = $2 AND category_source IS NULL AND folder = $3 AND is_deleted = false`,
    [category, message.id, message.folder]
  );
  if (rowCount > 0 && category !== message.category) {
    imapManager?.broadcast({ type: 'folder_updated', folder: message.folder, accountId: message.account_id }, message.owner_id);
  }
}

registerMailAiTask('category', autoCategorizeMessage);
