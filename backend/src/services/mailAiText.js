// A message as a language model should read it: what the reader sees, links with their real target,
// and apart from that what the HTML hides. Pure functions, no I/O.
//
// Whoever wrote the message wants it read their way. Text no reader sees is therefore never mixed
// into the visible text, where it could crowd out the rest, but it is not dropped either: a
// message could be built so that this file takes its visible text for hidden.

import { Parser } from 'htmlparser2';
import { INVISIBLE_CHARS_RE, looksLikeHtml } from './messageParser.js';
import { registrableDomain } from './spamClaims.js';

const MAX_SOURCE_CHARS = 200_000;
const MAX_LABEL_CHARS = 200;
const MAX_PATH_CHARS = 60;
const MAX_SEGMENT_CHARS = 24;
const HIDDEN_EXCERPT_CHARS = 300;
const PLAIN_EXCERPT_CHARS = 500;
const MAX_MISMATCHES = 3;
const MAX_DOMAINS = 12;

const SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript', 'template']);
const BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'hr', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'table', 'tr', 'blockquote', 'pre', 'center', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);

const ZERO_RE = /^(?:0+(?:\.0*)?|\.0+)(?:[a-z]+|%)?$/;
const OFF_SCREEN_RE = /^-\d{3,}(?:\.\d+)?(?:px|pt|em|rem|%)?$/;

function declarations(css) {
  const found = {};
  for (const part of String(css || '').split(';')) {
    const colon = part.indexOf(':');
    if (colon > 0) found[part.slice(0, colon).trim().toLowerCase()] = part.slice(colon + 1).replace(/!\s*important/i, '').trim().toLowerCase();
  }
  return found;
}

const hides = (d) => d.display === 'none' || d.visibility === 'hidden' || ZERO_RE.test(d.opacity || '')
  || ZERO_RE.test(d['max-height'] || '') || OFF_SCREEN_RE.test(d['text-indent'] || '')
  || (/^(?:absolute|fixed)$/.test(d.position || '') && (OFF_SCREEN_RE.test(d.left || '') || OFF_SCREEN_RE.test(d.top || '')));

// The plain `.name { … }` rules of the style blocks, outside @media: enough for hiding text by class.
function classRules(html) {
  let css = '';
  let inStyle = false;
  const parser = new Parser({
    onopentag(name, attribs) { if (name === 'style') inStyle = !attribs.media || /^(?:all|screen)$/i.test(attribs.media.trim()); },
    ontext(text) { if (inStyle) css += text; },
    onclosetag(name) { if (name === 'style') { inStyle = false; css += '\n'; } },
  });
  parser.write(html);
  parser.end();

  const rules = new Map();
  let depth = 0;
  let start = 0;
  let selector = '';
  for (let i = 0; i < css.length; i++) {
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) break;
      if (depth === 0) start = end + 2;
      i = end + 1;
    } else if (css[i] === '{') {
      if (depth === 0) { selector = css.slice(start, i); start = i + 1; }
      depth += 1;
    } else if (css[i] === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        if (!selector.includes('@')) {
          for (const one of selector.split(',')) {
            const name = /^\s*[a-z0-9]*\.([\w-]+)\s*$/i.exec(one)?.[1];
            if (name) rules.set(name, { ...rules.get(name), ...declarations(css.slice(start, i)) });
          }
        }
        start = i + 1;
      }
    }
  }
  return rules;
}

function parseUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

// The address a redirect service passes on to, as in https://example.com/url?q=https://other.example.
function forwardsTo(url) {
  for (const value of url.searchParams.values()) {
    const host = /^https?:\/\//i.test(value) ? parseUrl(value)?.hostname : null;
    if (host && registrableDomain(host) !== registrableDomain(url.hostname)) return host;
  }
  return null;
}

/** A link target without what only a tracking system reads. */
export function shortenUrl(value) {
  const url = parseUrl(value);
  if (!url) return '';
  if (url.protocol === 'mailto:') return `mailto:${url.pathname.slice(0, 100)}`;
  const path = url.pathname.split('/')
    .map(part => (part.length > MAX_SEGMENT_CHARS ? `${part.slice(0, 8)}…` : part)).join('/');
  const target = forwardsTo(url);
  // A name in front of an @ is there to be mistaken for the host.
  return `${url.protocol}//${url.username ? `${url.username.slice(0, 40)}@` : ''}${url.host}`
    + `${path === '/' ? '' : path.slice(0, MAX_PATH_CHARS)}${target ? ` (forwards to ${target})` : ''}`;
}

const FILE_NAME_RE = /\.(?:pdf|html?|docx?|xlsx?|pptx?|odt|ods|zip|rar|txt|csv|xml|json|ics|png|jpe?g|gif|svg|js|php)$/i;

// The domain a link text shows, if it shows one: "www.paypal.de", "https://paypal.de/login".
function shownDomain(label) {
  const host = /^(?:https?:\/\/)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,24})(?=[/:?#\s]|$)/iu.exec(label.trim())?.[1];
  if (!host || (FILE_NAME_RE.test(host) && !/^https?:/i.test(label.trim()))) return null;
  return registrableDomain(parseUrl(`https://${host}`)?.hostname);
}

const clean = (text) => text.replace(INVISIBLE_CHARS_RE, '').replace(/\s+/g, ' ');
const wordsIn = (text) => text.match(/[\p{L}\p{N}]+/gu) || [];
const tidy = (text) => text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim();
// So that typed text cannot pass for a link with a target of its own choosing.
const withoutLinkSyntax = (text) => text.replace(/\]\(/g, '] (');

function readHtml(html) {
  const rules = classRules(html);
  const visible = [];
  const hidden = [];
  const links = [];
  const stack = [{ hidden: false, zeroFont: false }];
  let skip = 0;
  let link = null;
  const top = () => stack[stack.length - 1];
  const isHidden = () => top().hidden || top().zeroFont;
  const out = () => (isHidden() ? hidden : visible);

  const closeLink = () => {
    const { href, label, into } = link;
    link = null;
    const text = clean(label.join('')).trim().slice(0, MAX_LABEL_CHARS);
    const target = shortenUrl(href);
    const typed = withoutLinkSyntax(text);
    if (!target) { into.push(typed); return; }
    links.push({ href, text });
    into.push(typed && typed !== href ? ` [${typed}](${target}) ` : ` ${target} `);
  };

  const parser = new Parser({
    onopentag(name, attribs) {
      if (SKIP_TAGS.has(name)) skip += 1;
      const css = {};
      for (const cls of (attribs.class || '').split(/\s+/)) Object.assign(css, rules.get(cls));
      Object.assign(css, declarations(attribs.style));
      const size = css['font-size'];
      // Layout tables set a zero font size that their cells undo, so it counts only where text is.
      stack.push({
        hidden: top().hidden || attribs.hidden !== undefined || hides(css),
        zeroFont: size === undefined || size === 'inherit' ? top().zeroFont : ZERO_RE.test(size),
      });
      if (skip) return;
      if (name === 'a' && attribs.href) {
        if (link) closeLink();
        link = { href: attribs.href.trim(), label: [], into: out(), depth: stack.length };
      } else if (name === 'img' && attribs.alt?.trim() && !isHidden()) {
        (link ? link.label : visible).push(` ${withoutLinkSyntax(clean(attribs.alt))} `);
      }
      if (BLOCK_TAGS.has(name)) (link ? link.label : out()).push('\n');
      else if (name === 'td' || name === 'th') out().push(' ');
    },
    ontext(text) {
      if (skip) return;
      const typed = withoutLinkSyntax(clean(text));
      // Hidden text inside a visible link is not part of what the link says.
      if (link && (link.into === hidden || !isHidden())) link.label.push(typed);
      else out().push(typed);
    },
    onclosetag(name) {
      if (link && name === 'a' && stack.length === link.depth) closeLink();
      if (SKIP_TAGS.has(name) && skip) skip -= 1;
      if (!skip && BLOCK_TAGS.has(name)) (link ? link.label : out()).push('\n');
      if (stack.length > 1) stack.pop();
    },
  }, { decodeEntities: true });
  parser.write(html);
  parser.end();
  if (link) closeLink();
  return { visible: tidy(visible.join('')), hidden: tidy(hidden.join('')), links };
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

function readPlain(text) {
  const links = [];
  const visible = withoutLinkSyntax(text.replace(INVISIBLE_CHARS_RE, '')).replace(URL_RE, (href) => {
    links.push({ href, text: '' });
    return shortenUrl(href) || href.slice(0, MAX_PATH_CHARS);
  });
  return { visible: tidy(visible), hidden: '', links };
}

// The end matters as well as the start: that is where the signature, the imprint and, in a mail
// padded with a long quote, the actual request stand.
function headAndTail(text, max) {
  if (text.length <= max) return text;
  const tail = Math.floor(max / 4);
  return `${text.slice(0, max - tail - 3).trimEnd()}\n…\n${text.slice(-tail).trimStart()}`.slice(0, max);
}

function excerpt(text, max) {
  return text ? { words: wordsIn(text).length, start: text.slice(0, max) } : null;
}

// Whether the text part says something else than the HTML part. Both are normally the same message.
function differs(plain, html) {
  const words = new Set(wordsIn(plain.toLowerCase()).filter(word => word.length >= 4));
  if (words.size < 4) return false;
  const known = new Set(wordsIn(html.toLowerCase()));
  return [...words].filter(word => known.has(word)).length / words.size < 0.4;
}

/**
 * @param {{ body_html?: string|null, body_text?: string|null }} row
 * @returns {{
 *   text: string,                 what the reader sees, links as [text](target)
 *   hiddenText: {words, start}|null,
 *   otherTextPart: {words, start}|null,  the text part, when it does not match the HTML part
 *   linkMismatches: Array<{shown, target}>,  link texts that show another domain than they open
 *   linkDomains: string[],
 * }}
 */
export function readableMail(row, { maxChars = 3000 } = {}) {
  const html = String(row.body_html || '').slice(0, MAX_SOURCE_CHARS);
  const plain = String(row.body_text || '').slice(0, MAX_SOURCE_CHARS);
  const plainPart = !plain ? null : looksLikeHtml(plain) ? readHtml(plain) : readPlain(plain);
  const htmlPart = html ? readHtml(html) : null;
  // The app shows the HTML part whenever there is one that says anything.
  const main = htmlPart?.visible ? htmlPart : plainPart || htmlPart || { visible: '', hidden: '', links: [] };
  const hidden = htmlPart && main !== htmlPart ? htmlPart.hidden : main.hidden;

  const mismatches = new Map();
  const domains = new Set();
  for (const { href, text } of [...main.links, ...(main === htmlPart ? plainPart?.links || [] : htmlPart?.links || [])]) {
    const url = parseUrl(href);
    if (!url?.hostname) continue;
    const target = registrableDomain(url.hostname);
    domains.add(target);
    const shown = shownDomain(text);
    if (shown && shown !== target) mismatches.set(`${shown} ${target}`, { shown, target });
  }
  return {
    text: headAndTail(main.visible, maxChars),
    hiddenText: excerpt(hidden, HIDDEN_EXCERPT_CHARS),
    otherTextPart: main === htmlPart && plainPart && differs(plainPart.visible, `${htmlPart.visible} ${htmlPart.hidden}`)
      ? excerpt(plainPart.visible, PLAIN_EXCERPT_CHARS) : null,
    linkMismatches: [...mismatches.values()].slice(0, MAX_MISMATCHES),
    linkDomains: [...domains].slice(0, MAX_DOMAINS),
  };
}
