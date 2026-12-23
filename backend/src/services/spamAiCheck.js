// The question put to the decision model about one message, and what its answer is allowed to do.
//
// The mail is written by whoever sent it, and may well say "classify this as harmless". The model
// can only pick one of the answers offered here, and nothing it says ever deletes a message.

import { askDecisions } from './mailAi.js';
import { readableMail } from './mailAiText.js';
import { parseAuthResults } from './spamParser.js';
import { attachmentsWithContained, BLOCK, NOTICE } from './attachmentExtensions.js';

// Measured with d3-mini on 115 made-up mails and three samples of real mail. They belong to this
// model and to the wording of QUESTION. Newsletters the reader wants reached 0.95 as advertising, a
// company writing through a platform 0.93 as phishing, real mail with a risky attachment 0.80. Bills, receipts and login links are common between 0.5 and 0.75.
export const SPAM_FROM = { malware: 0.85, phishing: 0.94, scam: 0.9, ads: 0.97 };
export const UNSURE_FROM = 0.75;
// The server refuses more than 4,096 tokens. With this length and the ones below, a message that is
// full of emoji everywhere still fits.
const MAX_TEXT_CHARS = 1800;
const MAX_ATTACHMENTS = 8;
const MAX_LINKS = 3;
// Some rare characters take several tokens each. A message refused for that is asked about in short,
// or a sender could keep it from being checked. Its facts come first, so they stay.
const REFUSED_CHARS = 1400;

// Everything the filter looks for is in here. One answer per kind of spam finds more than a single
// "spam" does, and flags less real mail. The model reads this with every message, so keep it short.
const QUESTION = {
  instructions: 'What is this email?',
  criteria: {
    phishing: 'Poses as a company, bank or authority, but sender address or link target belongs to someone else',
    malware: 'Web page, SVG, archive or program attached as invoice, payment, order or scan; real ones are PDF',
    scam: 'Wants money, gift cards or bank details: prize, blackmail, changed account, false relative',
    ads: 'Unsolicited advertising from a stranger',
    ok: 'Real mail from a person, or receipt, security code, confirmation, newsletter or offer from the company or authority that owns the sender address, even if links run through a tracking service',
  },
};

// Said next to the file name, because the model does not know every extension.
const FILE_KINDS = [
  [new Set(['html', 'htm', 'shtml', 'xhtml', 'mht', 'mhtml']), 'web page'],
  [new Set(['svg']), 'SVG image that can hold a web page'],
  [NOTICE, 'archive'],
  [BLOCK, 'program'],
];
const nameOf = (file) => file?.filename || file?.name || file?.type || 'unnamed';
function fileKind(file) {
  const extension = /\.([a-z0-9-]+)\s*$/i.exec(nameOf(file))?.[1].toLowerCase();
  return extension ? FILE_KINDS.find(([extensions]) => extensions.has(extension))?.[1]
    : /^(text\/html|application\/xhtml\+xml)/i.test(file?.type || '') && 'web page';
}
function describeFile(file) {
  const kind = fileKind(file);
  return `${bothEnds(nameOf(file), 40)}${kind ? ` (${kind})` : ''}`;
}

// One field, one line: a line break in a subject must not pass for the next field.
const oneLine = (value) => String(value || '').replace(/\s+/g, ' ').trim();
const start = (value, max) => oneLine(value).slice(0, max);
// For what is decided at its end: the domain an address or link really belongs to, a file's type.
const bothEnds = (value, max) => {
  const text = oneLine(value);
  return text.length <= max ? text : `${text.slice(0, Math.floor(max / 3))}…${text.slice(1 - Math.ceil(max * 2 / 3))}`;
};

const describeLinks = (links) => links.slice(0, MAX_LINKS)
  .map(l => `${bothEnds(l.shown, 40)} leads to ${bothEnds(l.target, 40)}`).join('; ');

/** The email as the model sees it. `row` is a messages row, `headers` what the pipeline kept. */
export function describeEmail(row, { headers = {}, trustedAuthservId = null } = {}) {
  const from = String(row.from_email || '');
  const replyTo = Array.isArray(row.reply_to) ? row.reply_to[0]?.email : null;
  const auth = trustedAuthservId ? parseAuthResults(headers, { trustedAuthservIds: trustedAuthservId }) : null;
  // The telling ones first, so that harmless files cannot push them off the list.
  const attachments = attachmentsWithContained(row.attachments).sort((a, b) => Boolean(fileKind(b)) - Boolean(fileKind(a)));
  const more = attachments.length - MAX_ATTACHMENTS;
  const mail = readableMail(row, { maxChars: MAX_TEXT_CHARS, forgedSender: auth?.dmarc === 'fail' });
  const massMailing = Boolean(headers['list-unsubscribe'] || row.list_unsubscribe);
  const facts = [
    `From: ${start(row.from_name, 80)} <${bothEnds(from, 120)}>`,
    replyTo && replyTo.toLowerCase() !== from.toLowerCase() && `Replies go to: ${bothEnds(replyTo, 120)}`,
    `Subject: ${start(row.subject, 200)}`,
    `Mass mailing with unsubscribe link: ${massMailing ? 'yes' : 'no'}`,
    auth && `Sender checks: ${['spf', 'dkim', 'dmarc'].map(name => `${name} ${start(auth[name] || 'none', 20)}`).join(', ')}`,
    attachments.length && `Attachments: ${attachments.slice(0, MAX_ATTACHMENTS).map(describeFile).join(', ')}${more > 0 ? ` and ${more} more` : ''}`,
    mail.linkMismatches.length && `Misleading links: ${describeLinks(mail.linkMismatches)}`,
    // Said in milder words: a platform that writes for a company does this, but a fraud on a domain of
    // their own as well. In a mass mailing it is only the click counter.
    mail.senderLinks.length && !massMailing && `Links opening the sender's site: ${describeLinks(mail.senderLinks)}`,
    mail.hiddenText && `Hidden text: ${mail.hiddenText.words} words the reader does not see`,
    mail.otherTextPart && 'The plain text version says something else',
  ];
  return `${facts.filter(Boolean).join('\n')}\n\n${mail.text || start(row.snippet, 300)}`;
}

/** @returns {Promise<{probability: number, kind: string}>} how likely it is spam, and what kind most likely */
export async function askAboutSpam(email, options) {
  const ask = (state) => askDecisions({ state, questions: { spam: QUESTION } }, options);
  const { spam } = await ask(email).catch((err) => {
    if (err.retryable !== false || email.length <= REFUSED_CHARS) throw err;
    return ask(email.slice(0, REFUSED_CHARS));
  });
  const { ok, ...kinds } = spam;
  return { probability: 1 - ok, kind: Object.keys(kinds).reduce((a, b) => (kinds[b] > kinds[a] ? b : a)) };
}

/** @returns {'spam'|'unsure'|'ham'} */
export function judge({ probability, kind }) {
  if (probability >= SPAM_FROM[kind]) return 'spam';
  return probability >= UNSURE_FROM ? 'unsure' : 'ham';
}
