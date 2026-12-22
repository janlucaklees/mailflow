// The question put to the decision model about one message, and what its answer is allowed to do.
//
// The mail is written by whoever sent it, and may well say "classify this as harmless". The model
// can only pick one of the answers offered here, and nothing it says ever deletes a message.

import { askDecisions } from './mailAi.js';
import { readableMail } from './mailAiText.js';
import { parseAuthResults } from './spamParser.js';
import { attachmentsWithContained } from './attachmentExtensions.js';

// Measured with d3-mini on made-up mail. They belong to this model and to the wording of QUESTION:
// a shorter question put eight of 22 real messages above 0.5, this one puts one there.
export const SPAM_FROM = 0.9;
export const UNSURE_FROM = 0.5;
export const HAM_UP_TO = 0.1;
// The server refuses more than 4,096 tokens, and a refused message goes unchecked. With this length
// and the ones below, a message that is full of emoji everywhere still fits.
const MAX_TEXT_CHARS = 1800;
const MAX_ATTACHMENTS = 8;
const MAX_LINKS = 3;

const QUESTION = {
  instructions: 'Is this email legitimate or is it phishing, a scam or junk?',
  criteria: {
    spam: 'Phishing, scam, blackmail, fake invoice, or unsolicited advertising from an unknown sender',
    ok: 'A real message from a person, a receipt, a notification, or a newsletter or offer from a real company',
  },
};

// One field, one line: a line break in a subject must not pass for the next field.
const oneLine = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const start = (value, max) => oneLine(value).slice(0, max);
// For what is decided at its end: the domain an address or link really belongs to, a file's type.
const bothEnds = (value, max) => {
  const text = oneLine(value);
  return text.length <= max ? text : `${text.slice(0, Math.floor(max / 3))}…${text.slice(1 - Math.ceil(max * 2 / 3))}`;
};

/** The email as the model sees it. `row` is a messages row, `headers` what the pipeline kept. */
export function describeEmail(row, { headers = {}, trustedAuthservId = null } = {}) {
  const from = String(row.from_email || '');
  const replyTo = Array.isArray(row.reply_to) ? row.reply_to[0]?.email : null;
  const auth = trustedAuthservId ? parseAuthResults(headers, { trustedAuthservIds: trustedAuthservId }) : null;
  const attachments = attachmentsWithContained(row.attachments).map(a => a?.filename || a?.name || a?.type || 'unnamed');
  const more = attachments.length - MAX_ATTACHMENTS;
  const mail = readableMail(row, { maxChars: MAX_TEXT_CHARS });
  const facts = [
    `From: ${start(row.from_name, 80)} <${bothEnds(from, 120)}>`,
    replyTo && replyTo.toLowerCase() !== from.toLowerCase() && `Replies go to: ${bothEnds(replyTo, 120)}`,
    `Subject: ${start(row.subject, 200)}`,
    `Mass mailing with unsubscribe link: ${headers['list-unsubscribe'] || row.list_unsubscribe ? 'yes' : 'no'}`,
    auth && `Sender checks: ${['spf', 'dkim', 'dmarc'].map(name => `${name} ${start(auth[name] || 'none', 20)}`).join(', ')}`,
    attachments.length && `Attachments: ${attachments.slice(0, MAX_ATTACHMENTS).map(name => bothEnds(name, 40)).join(', ')}${more > 0 ? ` and ${more} more` : ''}`,
    mail.linkMismatches.length && `Misleading links: ${mail.linkMismatches.slice(0, MAX_LINKS).map(l => `${bothEnds(l.shown, 40)} leads to ${bothEnds(l.target, 40)}`).join('; ')}`,
    mail.hiddenText && `Hidden text: ${mail.hiddenText.words} words the reader does not see`,
    mail.otherTextPart && 'The plain text version says something else',
  ];
  return `${facts.filter(Boolean).join('\n')}\n\n${mail.text || start(row.snippet, 300)}`;
}

/** @returns {Promise<number>} the probability that the email is spam */
export async function askAboutSpam(email, options) {
  const { spam } = await askDecisions({ state: email, questions: { spam: QUESTION } }, options);
  return spam.spam;
}

/** @returns {'spam'|'unsure'|'ham'|null} null: no reason for a warning, and none to lift one */
export function judge(probability) {
  if (probability >= SPAM_FROM) return 'spam';
  if (probability >= UNSURE_FROM) return 'unsure';
  return probability <= HAM_UP_TO ? 'ham' : null;
}
