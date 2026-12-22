// What a message claims to be, checked against where it comes from. Pure functions, no I/O.
//
// Two of these checks are decisive: on their own they make the message spam and let the pipeline
// move it, with no training records needed. The others only add weight.
//
// A decisive check has to be almost never wrong, so each is narrow on purpose: the brand check
// fires only when the display name is the brand and nothing else, and neither fires for a sender
// the user knows.

import { attachmentsWithContained } from './attachmentExtensions.js';

const INVOICE_RE = /(?<!be|hoch)rechnung(?!sprüf|spruef|swesen)|invoice|mahnung|zahlungserinnerung|zahlungsaufforderung|zahlungsavis|quittung|faktura|(?<!\p{L})(?:bill|billing|receipt|remittance|payment advice|facture|fattura|factura)(?!\p{L})/iu;
// In a subject these are too common in mail about something else ("Billing integration report").
const LOOSE_WORDS_RE = /(?<!\p{L})(?:bill|billing|receipt|remittance)(?!\p{L})/giu;
const HTML_EXTENSIONS = new Set(['html', 'htm', 'shtml', 'xhtml', 'mht', 'mhtml', 'svg']);
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
// What a real invoice comes as.
const DOCUMENT_RE = /\.(?:pdf|xml|docx?|xlsx?|odt|ods)$/i;
// Forwarding services that put their own address in From and keep the display name.
const RELAY_DOMAINS = new Set([
  'simplelogin.co', 'simplelogin.com', 'simplelogin.fr', 'slmail.me', 'aleeas.com', 'anonaddy.com', 'anonaddy.me', 'addy.io',
  'duck.com', 'mozmail.com', 'appleid.com',
]);

// Words that can follow a brand without making it another organisation: "PayPal Kundenservice",
// "Telekom Deutschland GmbH". "Telekom Baskets Bonn" keeps "baskets bonn" and is left alone.
const FILLER_WORDS = new Set([
  'ag', 'gmbh', 'co', 'kg', 'se', 'inc', 'ltd', 'llc', 'sarl', 'bv', 'group', 'deutschland', 'germany', 'europe', 'europa',
  'de', 'com', 'net', 'www', 'online', 'ihr', 'ihre', 'your', 'the', 'der', 'die', 'das', 'von', 'from', 'by', 'team', 'service',
  'services', 'kundenservice', 'kundendienst', 'kundencenter', 'customer', 'care', 'support', 'help', 'hilfe', 'info',
  'noreply', 'no', 'reply', 'konto', 'account', 'accounts', 'sicherheit', 'security', 'rechnung', 'rechnungen', 'invoice',
  'billing', 'zahlung', 'zahlungen', 'payment', 'payments', 'benachrichtigung', 'notification', 'notifications', 'alert',
  'paket', 'pakete', 'parcel', 'express', 'versand', 'shipping', 'delivery', 'zustellung', 'sendung', 'tracking', 'bank',
  'banking', 'mail', 'email', 'center', 'app', 'office',
]);

// `domains` are the registrable domains the brand mails from. `soft` domains belong to the brand
// but anyone can have an address there, so they neither clear a message nor condemn it.
const BRANDS = [
  { name: 'Telekom', aliases: ['deutsche telekom', 'telekom'], domains: ['telekom.de', 'telekom.com', 't-mobile.de', 't-systems.com'], soft: ['t-online.de', 'magenta.de'] },
  { name: 'Vodafone', aliases: ['vodafone'], domains: ['vodafone.de', 'vodafone.com'] },
  { name: 'O2', aliases: ['telefonica', 'o2'], domains: ['o2online.de', 'o2.de', 'telefonica.de', 'telefonica.com', 'o2.com'] },
  { name: '1&1', aliases: ['1&1', '1und1'], domains: ['1und1.de', '1und1.com', 'ionos.de', 'ionos.com'], soft: ['online.de'] },
  { name: 'IONOS', aliases: ['ionos'], domains: ['ionos.de', 'ionos.com', '1und1.de', '1und1.com'] },
  { name: 'STRATO', aliases: ['strato'], domains: ['strato.de', 'strato.com'] },
  { name: 'DHL', aliases: ['dhl'], domains: ['dhl.de', 'dhl.com', 'deutschepost.de', 'dpdhl.com'] },
  { name: 'Deutsche Post', aliases: ['deutsche post'], domains: ['deutschepost.de', 'dhl.de', 'dhl.com', 'dpdhl.com'] },
  { name: 'DPD', aliases: ['dpd'], domains: ['dpd.de', 'dpd.com', 'dpdgroup.com'] },
  { name: 'UPS', aliases: ['ups'], domains: ['ups.com'] },
  { name: 'FedEx', aliases: ['fedex'], domains: ['fedex.com'] },
  { name: 'PayPal', aliases: ['paypal'], domains: ['paypal.com', 'paypal.de'] },
  { name: 'Klarna', aliases: ['klarna'], domains: ['klarna.com', 'klarna.de'] },
  { name: 'Amazon', aliases: ['amazon'], domains: ['amazon.de', 'amazon.com', 'amazon.co.uk', 'amazon.fr', 'amazon.it', 'amazon.es', 'amazon.nl'] },
  { name: 'eBay', aliases: ['ebay'], domains: ['ebay.de', 'ebay.com', 'ebay.co.uk'] },
  { name: 'Apple', aliases: ['apple'], domains: ['apple.com'], soft: ['icloud.com', 'me.com'] },
  { name: 'Microsoft', aliases: ['microsoft'], domains: ['microsoft.com', 'microsoftonline.com', 'office.com', 'office365.com'] },
  { name: 'Google', aliases: ['google'], domains: ['google.com', 'google.de', 'youtube.com'] },
  { name: 'Netflix', aliases: ['netflix'], domains: ['netflix.com'] },
  { name: 'Spotify', aliases: ['spotify'], domains: ['spotify.com'] },
  { name: 'Facebook', aliases: ['facebook'], domains: ['facebook.com', 'facebookmail.com', 'meta.com'] },
  { name: 'Instagram', aliases: ['instagram'], domains: ['instagram.com', 'facebookmail.com', 'meta.com'] },
  { name: 'LinkedIn', aliases: ['linkedin'], domains: ['linkedin.com'] },
  { name: 'DocuSign', aliases: ['docusign'], domains: ['docusign.net', 'docusign.com'] },
  { name: 'Dropbox', aliases: ['dropbox'], domains: ['dropbox.com', 'dropboxmail.com'] },
  { name: 'Commerzbank', aliases: ['commerzbank'], domains: ['commerzbank.de', 'commerzbank.com'] },
  { name: 'Deutsche Bank', aliases: ['deutsche bank'], domains: ['deutsche-bank.de', 'db.com'] },
  { name: 'Postbank', aliases: ['postbank'], domains: ['postbank.de'] },
  { name: 'DKB', aliases: ['dkb'], domains: ['dkb.de'] },
  { name: 'N26', aliases: ['n26'], domains: ['n26.com'] },
  { name: 'ELSTER', aliases: ['elster'], domains: ['elster.de'] },
  { name: 'Rundfunkbeitrag', aliases: ['rundfunkbeitrag'], domains: ['rundfunkbeitrag.de'] },
  // Hundreds of local institutes, each with a domain of its own: never decisive.
  { name: 'Sparkasse', aliases: ['sparkasse'], domains: ['sparkasse.de'], manyDomains: true },
  { name: 'Volksbank', aliases: ['volksbank', 'raiffeisenbank'], domains: ['vr.de'], manyDomains: true },
];

const MULTI_LABEL_SUFFIXES = new Set(['co.uk', 'org.uk', 'com.au', 'co.jp', 'co.nz', 'com.br', 'com.tr', 'com.pl', 'co.kr', 'co.za']);

export function domainOf(address) {
  const text = String(address || '').trim().replace(/[<>]/g, '');
  const at = text.lastIndexOf('@');
  return at < 0 ? null : text.slice(at + 1).toLowerCase() || null;
}

export function registrableDomain(domain) {
  if (!domain) return null;
  const labels = String(domain).toLowerCase().split('.');
  const keep = MULTI_LABEL_SUFFIXES.has(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

// Folds the tricks that make a name look the same but compare differently: accents, full-width
// letters, zero-width characters.
function fold(text) {
  return String(text || '').normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
}

const wordsOf = (text) => text.split(/[^\p{L}\p{N}&]+/u).filter(Boolean);

/** The brand a display name consists of, apart from filler words, or null. */
export function claimedBrand(displayName) {
  const words = wordsOf(fold(displayName));
  if (!words.length || words.length > 8) return null;
  const joined = ` ${words.join(' ')} `;
  for (const brand of BRANDS) {
    for (const alias of brand.aliases) {
      if (!joined.includes(` ${alias} `)) continue;
      const rest = wordsOf(joined.replace(` ${alias} `, ' '));
      if (rest.every(word => FILLER_WORDS.has(word) || /^\d+$/.test(word))) return brand;
    }
  }
  return null;
}

function htmlInvoice(email) {
  const files = attachmentsWithContained(email.attachments).filter((a) => {
    const name = String(a?.filename || a?.name || '').trim();
    const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
    return ext ? HTML_EXTENSIONS.has(ext) : HTML_TYPES.has(String(a?.type || a?.contentType || '').toLowerCase());
  });
  const nameOf = a => String(a?.filename || a?.name || '').trim();
  const invoice = { name: 'HTML_INVOICE', weight: 1, decisive: true };
  if (files.some(a => INVOICE_RE.test(nameOf(a)))) return invoice;
  // An SVG that is not named as the invoice is most likely a logo.
  if (!files.some(a => !/\.svg$/i.test(nameOf(a)))) return null;
  const subject = String(email.subject || '');
  if (!INVOICE_RE.test(subject)) return null;
  const certain = INVOICE_RE.test(subject.replace(LOOSE_WORDS_RE, ' '))
    && !attachmentsWithContained(email.attachments).some(a => DOCUMENT_RE.test(nameOf(a)) || /\/pdf$/i.test(String(a?.type || a?.contentType || '')));
  return certain ? invoice : { name: 'HTML_INVOICE', weight: 0.4 };
}

function brandCheck(email, { mailingList }) {
  const brand = claimedBrand(email.fromName);
  const domain = domainOf(email.from);
  const sender = registrableDomain(domain);
  if (!brand || !sender || brand.domains.includes(sender)) return null;
  // A domain that carries the brand's name may be the brand's own, one this list lacks, as easily
  // as a lookalike. A bulk mail may come through the brand's mailing provider. Neither is certain.
  const carriesName = brand.aliases.some(alias => domain.includes(alias.replace(/[^a-z0-9]/g, '')));
  // A forwarding service keeps the name but not the address, some as alias+service=brand.com@relay.
  const local = String(email.from).slice(0, String(email.from).lastIndexOf('@')).toLowerCase();
  const relayed = RELAY_DOMAINS.has(sender) || brand.domains.some(d => local.endsWith(`=${d}`));
  const certain = !brand.manyDomains && !brand.soft?.includes(sender) && !carriesName && !mailingList && !relayed;
  return certain
    ? { name: 'BRAND_SENDER_MISMATCH', weight: 1, decisive: true, claimed: brand.name }
    : { name: 'BRAND_SENDER_UNCONFIRMED', weight: 0.4, claimed: brand.name };
}

/** Whether the display name shows the claimed sender while the address has nothing of that name. */
export function claimedNameMissingFromDomain(claimed, { fromName, from }) {
  const domain = domainOf(from);
  const shown = new Set(wordsOf(fold(fromName)));
  const names = wordsOf(fold(claimed)).filter(word => word.length >= 3 && !FILLER_WORDS.has(word));
  return Boolean(domain) && names.some(word => shown.has(word)) && !names.some(word => domain.includes(word));
}

// "service@paypal.com" <x@other.example>: many clients show only the name.
function displayAddressMismatch(email) {
  const shown = /[^\s<>"'(),;:]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(fold(email.fromName))?.[1];
  const sender = registrableDomain(domainOf(email.from));
  return Boolean(shown && sender && registrableDomain(shown) !== sender);
}

/**
 * @param {Object} email { subject, from, fromName, attachments }
 * @param {Object} ctx { knownSender, mailingList }
 * @returns {Array<{name, weight, decisive?: boolean, claimed?: string}>}
 */
export function checkClaims(email, { knownSender = false, mailingList = false } = {}) {
  if (knownSender) return [];
  const fired = [];
  const invoice = htmlInvoice(email);
  if (invoice) fired.push(invoice);
  const brand = brandCheck(email, { mailingList });
  if (brand) fired.push(brand);
  if (!mailingList && displayAddressMismatch(email)) fired.push({ name: 'DISPLAY_ADDRESS_MISMATCH', weight: 0.5 });
  return fired;
}
