// A message as a language model should read it: what the reader sees, links with their real target,
// and apart from that what the HTML hides. Pure functions, no I/O.
//
// Whoever wrote the message wants it read their way. Text no reader sees is therefore never mixed
// into the visible text, where it could crowd out the rest, but it is not dropped either: a
// message could be built so that this file takes its visible text for hidden.

import { Parser } from 'htmlparser2';
import { INVISIBLE_CHARS_RE, looksLikeHtml } from './messageParser.js';

const MAX_SOURCE_CHARS = 2_000_000;
const MAX_HOST_CHARS = 100;
const MAX_PATH_CHARS = 60;
const MAX_SEGMENT_CHARS = 24;
const HIDDEN_EXCERPT_CHARS = 400;
const PLAIN_EXCERPT_CHARS = 500;
const MAX_MISMATCHES = 3;
const MAX_DOMAINS = 12;
// Reading runs on the main thread, so hostile style sheets get a fixed amount of work. Past it,
// rules are ignored and the text they hide counts as visible.
const MAX_RULES = 300;
const MAX_MATCH_STEPS = 2_000_000;

const MULTI_LABEL_SUFFIXES = new Set(['co.uk', 'org.uk', 'com.au', 'co.jp', 'co.nz', 'com.br', 'com.tr', 'com.pl', 'co.kr', 'co.za']);

function domainOf(address) {
  const text = String(address || '').trim().replace(/[<>]/g, '');
  const at = text.lastIndexOf('@');
  return at < 0 ? null : text.slice(at + 1).toLowerCase() || null;
}

function registrableDomain(domain) {
  if (!domain) return null;
  const labels = String(domain).toLowerCase().split('.');
  const keep = MULTI_LABEL_SUFFIXES.has(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

const SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript', 'template']);
const BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'hr', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'table', 'tr', 'blockquote', 'pre', 'center', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);

const HIDING_PROPERTIES = new Set([
  'display', 'visibility', 'opacity', 'height', 'max-height', 'overflow', 'overflow-y', 'text-indent', 'position', 'left', 'top',
  'font-size',
]);
const ZERO_RE = /^(?:0+(?:\.0*)?|\.0+)(?:[a-z]+|%)?$/;
const OFF_SCREEN_RE = /^-\d{3,}(?:\.\d+)?(?:px|pt|em|rem|%)?$/;
const RELATIVE_SIZE_RE = /^(?:inherit|unset|smaller|larger|[\d.]+(?:%|em))$/;

/** Only the properties that can hide text, as { property: { value, important } }. */
function declarations(css) {
  const found = {};
  for (const part of String(css || '').split(';')) {
    const colon = part.indexOf(':');
    const property = colon > 0 ? part.slice(0, colon).trim().toLowerCase() : '';
    if (!HIDING_PROPERTIES.has(property)) continue;
    const raw = part.slice(colon + 1).trim().toLowerCase();
    const value = raw.replace(/\s*!\s*important$/, '');
    const important = value !== raw;
    if (important || !found[property]?.important) found[property] = { value, important };
  }
  return found;
}

// "div .note#x" as a list of { tag, id, classes }, or null for a selector this file does not know.
function parseSelector(selector) {
  if (selector.length > 200) return null;
  const parts = [];
  let weight = 0;
  for (const text of selector.trim().split(/\s+/)) {
    const match = /^(\*|[a-z][a-z0-9]*)?((?:[.#][\w-]+)*)$/i.exec(text);
    if (!match || !text) return null;
    const names = match[2].match(/[.#][\w-]+/g) || [];
    const ids = names.filter(n => n[0] === '#').map(n => n.slice(1));
    const classes = names.filter(n => n[0] === '.').map(n => n.slice(1));
    const tag = match[1] && match[1] !== '*' ? match[1].toLowerCase() : null;
    parts.push({ tag, ids, classes });
    weight += ids.length * 10_000 + classes.length * 100 + (tag ? 1 : 0);
  }
  return { parts, weight };
}

const ALWAYS_MEDIA_RE = /^\s*@media\s+(?:only\s+)?(?:all|screen)\s*$/i;

function styleText(html) {
  let css = '';
  let inStyle = false;
  const parser = new Parser({
    onopentag(name, attribs) { if (name === 'style') inStyle = !attribs.media || /^(?:all|screen)$/i.test(attribs.media.trim()); },
    ontext(text) { if (inStyle) css += text; },
    onclosetag(name) { if (name === 'style') { inStyle = false; css += '\n'; } },
  });
  parser.write(html);
  parser.end();
  return css;
}

// The rules that can hide text. Those for some screens only are left out, since the message is
// readable on the others.
function hidingRules(css) {
  const rules = new Map();
  let order = 0;
  const add = (selectors, body) => {
    const found = declarations(body);
    if (!Object.keys(found).length) return;
    order += 1;
    for (const one of selectors.split(',')) {
      const key = one.trim();
      let rule = rules.get(key);
      if (!rule) {
        const parsed = rules.size < MAX_RULES ? parseSelector(key) : null;
        if (!parsed) continue;
        rule = { ...parsed, found: {} };
        rules.set(key, rule);
      }
      for (const [property, { value, important }] of Object.entries(found)) {
        if (important || !rule.found[property]?.important) rule.found[property] = { value, important, order };
      }
    }
  };

  let depth = 0;
  let selector = '';
  let buffer = '';
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css.startsWith('/*', i)) {
      buffer += css.slice(start, i);
      const end = css.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      start = i + 1;
    } else if (css[i] === '{' || css[i] === '}') {
      buffer += css.slice(start, i);
      start = i + 1;
      if (css[i] === '{') {
        if (depth === 0 && !ALWAYS_MEDIA_RE.test(buffer)) selector = buffer;
        if (depth > 0 || !ALWAYS_MEDIA_RE.test(buffer)) depth += 1;
      } else if (depth > 0) {
        depth -= 1;
        if (depth === 0 && !selector.includes('@')) add(selector, buffer);
      }
      buffer = '';
    }
  }
  return [...rules.values()];
}

const matches = (part, element) => (!part.tag || part.tag === element.name)
  && part.ids.every(id => id === element.id) && part.classes.every(name => element.classes.includes(name));

function styleReader(rules) {
  let steps = 0;
  const applies = ({ parts }, element, ancestors) => {
    if (!matches(parts[parts.length - 1], element)) return false;
    let next = parts.length - 2;
    for (let i = ancestors.length - 1; next >= 0 && i > 0; i--) {
      steps += 1;
      if (steps > MAX_MATCH_STEPS) return false;
      if (matches(parts[next], ancestors[i])) next -= 1;
    }
    return next < 0;
  };
  /** The values that win for an element, as { property: value }. */
  return (element, inline, ancestors) => {
    const winners = {};
    const offer = (property, one) => {
      const held = winners[property];
      if (!held || (one.important - held.important || one.weight - held.weight || one.order - held.order) >= 0) winners[property] = one;
    };
    for (const rule of rules) {
      steps += 1;
      if (steps > MAX_MATCH_STEPS) break;
      if (!applies(rule, element, ancestors)) continue;
      for (const [property, one] of Object.entries(rule.found)) offer(property, { ...one, weight: rule.weight });
    }
    for (const [property, one] of Object.entries(declarations(inline))) offer(property, { ...one, weight: Infinity, order: 0 });
    return Object.fromEntries(Object.entries(winners).map(([property, one]) => [property, one.value]));
  };
}

// Hidden for good, whatever the elements inside say.
function hidesAll(css) {
  const clipped = /^(?:hidden|clip)/.test(css.overflow || '') || /^(?:hidden|clip)$/.test(css['overflow-y'] || '');
  return css.display === 'none' || ZERO_RE.test(css.opacity || '')
    || (clipped && (ZERO_RE.test(css['max-height'] || '') || ZERO_RE.test(css.height || '')))
    || (/^(?:absolute|fixed)$/.test(css.position || '') && (OFF_SCREEN_RE.test(css.left || '') || OFF_SCREEN_RE.test(css.top || '')));
}

function parseUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url : null;
  } catch { return null; }
}

// Another address in the query, as redirect services have it: https://example.com/url?q=https://other.example.
function otherHost(url) {
  for (const value of url.searchParams.values()) {
    const host = /^https?:\/\//i.test(value) ? parseUrl(value)?.hostname : null;
    if (host && registrableDomain(host) !== registrableDomain(url.hostname)) return host;
  }
  return null;
}

// The end of a host says whose it is.
const shortHost = (host) => (host.length > MAX_HOST_CHARS ? `…${host.slice(-MAX_HOST_CHARS)}` : host);
const encodeBrackets = (text) => text.replace(/[()[\]\s]/g, c => `%${c.charCodeAt(0).toString(16)}`);

/** A link target without what only a tracking system reads. */
export function shortenUrl(value) {
  const url = parseUrl(value);
  if (!url) return '';
  if (url.protocol === 'mailto:') {
    const at = url.pathname.lastIndexOf('@');
    return encodeBrackets(at < 0 ? `mailto:${url.pathname.slice(0, MAX_PATH_CHARS)}`
      : `mailto:${url.pathname.slice(0, at).slice(0, MAX_PATH_CHARS)}@${shortHost(url.pathname.slice(at + 1))}`);
  }
  const path = url.pathname.split('/')
    .map(part => (part.length > MAX_SEGMENT_CHARS ? `${part.slice(0, 8)}…` : part)).join('/');
  const other = otherHost(url);
  // A name in front of an @ is there to be mistaken for the host.
  return encodeBrackets(`${url.protocol}//${url.username ? `${url.username.slice(0, 40)}@` : ''}${shortHost(url.host)}`
    + `${path === '/' ? '' : path.slice(0, MAX_PATH_CHARS)}`) + (other ? ` (mentions ${shortHost(other)})` : '');
}

const FILE_NAME_RE = /\.(?:pdf|html?|docx?|xlsx?|pptx?|odt|ods|zip|rar|txt|csv|xml|json|ics|png|jpe?g|gif|svg|js|php)$/i;

// The domain a link text shows, if it shows one: "www.paypal.de", "https://paypal.de/login".
function shownDomain(label) {
  const host = /^(?:https?:\/\/)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,24})(?=[/:?#\s]|$)/iu.exec(label.slice(0, 300))?.[1];
  if (!host || (FILE_NAME_RE.test(host) && !/^https?:/i.test(label))) return null;
  return registrableDomain(parseUrl(`https://${host}`)?.hostname);
}

// Square brackets are kept for real links, so that typed text cannot pass for one.
const typed = (text) => text.replace(INVISIBLE_CHARS_RE, '').replace(/\[/g, '(').replace(/\]/g, ')');
const wordsIn = (text) => text.match(/[\p{L}\p{N}]+/gu) || [];
const oneLine = (text) => text.replace(/\s+/g, ' ');
const tidy = (text) => text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n\s*/g, '\n').trim();

function readHtml(html) {
  const styleOf = styleReader(hidingRules(styleText(html)));
  const visible = [];
  const hidden = [];
  const links = [];
  const stack = [{ gone: false, invisible: false, zeroFont: false, indented: false }];
  let skip = 0;
  let link = null;
  const top = () => stack[stack.length - 1];
  const isHidden = () => { const e = top(); return e.gone || e.invisible || e.zeroFont || e.indented; };
  const put = (text) => {
    if (link) (isHidden() ? link.hidden : link.visible).push(text);
    else (isHidden() ? hidden : visible).push(text);
  };

  const closeLink = () => {
    const { href, element } = link;
    const seen = oneLine(link.visible.join('')).trim();
    const unseen = oneLine(link.hidden.join('')).trim();
    const target = shortenUrl(href);
    link = null;
    const show = (label) => (!target ? label : label && label !== href ? ` [${label}](${target}) ` : ` ${target} `);
    if (seen || (!unseen && !element.gone)) visible.push(show(seen));
    if (unseen) hidden.push(show(unseen));
    links.push({ href, text: seen, seen: Boolean(seen) || !unseen });
  };

  const parser = new Parser({
    onopentag(name, attribs) {
      if (SKIP_TAGS.has(name)) skip += 1;
      const parent = top();
      const element = { name, id: attribs.id, classes: (attribs.class || '').split(/\s+/) };
      const css = styleOf(element, attribs.style, stack);
      const size = css['font-size'];
      element.gone = parent.gone || attribs.hidden !== undefined || hidesAll(css);
      element.invisible = css.visibility && css.visibility !== 'inherit' ? css.visibility !== 'visible' : parent.invisible;
      element.zeroFont = size === undefined || (parent.zeroFont && RELATIVE_SIZE_RE.test(size)) ? parent.zeroFont : ZERO_RE.test(size);
      element.indented = css['text-indent'] === undefined ? parent.indented : OFF_SCREEN_RE.test(css['text-indent']);
      stack.push(element);
      if (skip) return;
      if (name === 'a' && attribs.href) {
        if (link) closeLink();
        link = { href: attribs.href.trim(), visible: [], hidden: [], element, depth: stack.length };
      } else if (name === 'img' && attribs.alt?.trim()) {
        put(` ${oneLine(typed(attribs.alt))} `);
      }
      if (BLOCK_TAGS.has(name)) put('\n');
      else if (name === 'td' || name === 'th') put(' ');
    },
    ontext(text) { if (!skip) put(oneLine(typed(text))); },
    onclosetag(name) {
      if (link && name === 'a' && stack.length === link.depth) closeLink();
      if (SKIP_TAGS.has(name) && skip) skip -= 1;
      if (!skip && BLOCK_TAGS.has(name)) put('\n');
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
  let out = '';
  let last = 0;
  for (const match of text.matchAll(URL_RE)) {
    links.push({ href: match[0], text: '', seen: true });
    out += typed(text.slice(last, match.index)) + (shortenUrl(match[0]) || typed(match[0].slice(0, MAX_PATH_CHARS)));
    last = match.index + match[0].length;
  }
  return { visible: tidy(out + typed(text.slice(last))), hidden: '', links };
}

// The end matters as well as the start: that is where the signature, the imprint and, in a mail
// padded with a long quote, the actual request stand.
function headAndTail(text, max) {
  if (text.length <= max) return text;
  const tail = Math.floor(max / 4);
  return `${text.slice(0, max - tail - 3).trimEnd()}\n…\n${text.slice(-tail).trimStart()}`.slice(0, max);
}

function excerpt(text, max) {
  return text ? { words: wordsIn(text).length, start: headAndTail(text, max) } : null;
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
 *   linkMismatches: Array<{shown, target}>,  link texts that show another domain than they open.
 *     Not those that show the sender's own domain: real companies count clicks through a service.
 *     That is no excuse when `forgedSender` says that the address is not to be trusted.
 *   senderLinks: Array<{shown, target}>,  the same, where the link opens the sender's own domain
 *   linkDomains: string[],
 *   incomplete: boolean,          too long to read to the end
 * }}
 */
export function readableMail(row, { maxChars = 3000, forgedSender = false } = {}) {
  const sender = registrableDomain(domainOf(row.from_email));
  const html = String(row.body_html || '');
  const plain = String(row.body_text || '');
  const plainPart = plain ? readPlain(plain.slice(0, MAX_SOURCE_CHARS)) : null;
  const htmlPart = html ? readHtml(html.slice(0, MAX_SOURCE_CHARS)) : null;
  // The app shows the HTML part whenever there is one that says anything.
  const main = htmlPart?.visible ? htmlPart : plainPart || htmlPart || { visible: '', hidden: '', links: [] };
  const other = main === htmlPart ? plainPart : htmlPart;
  const hidden = htmlPart?.hidden || '';
  // Some senders put the HTML source into the text part.
  const otherText = main === htmlPart && plainPart
    ? (looksLikeHtml(plain) ? readHtml(plain.slice(0, MAX_SOURCE_CHARS)).visible : plainPart.visible) : '';

  const mismatches = new Map();
  const senderLinks = new Map();
  const domains = new Set();
  const links = [...main.links.filter(l => l.seen), ...main.links.filter(l => !l.seen), ...(other?.links || [])];
  for (const { href, text, seen } of links) {
    const url = parseUrl(href);
    if (!url) continue;
    const mailto = url.protocol === 'mailto:';
    const target = registrableDomain(mailto ? domainOf(url.pathname) : url.hostname);
    if (!target) continue;
    domains.add(target);
    const shown = seen && !mailto ? shownDomain(text) : null;
    if (!shown || shown === target || (shown === sender && !forgedSender)) continue;
    (target === sender ? senderLinks : mismatches).set(`${shown} ${target}`, { shown, target });
  }
  return {
    text: headAndTail(main.visible, maxChars),
    hiddenText: excerpt(hidden, HIDDEN_EXCERPT_CHARS),
    otherTextPart: otherText && differs(otherText, `${htmlPart.visible} ${htmlPart.hidden}`) ? excerpt(otherText, PLAIN_EXCERPT_CHARS) : null,
    linkMismatches: [...mismatches.values()].slice(0, MAX_MISMATCHES),
    senderLinks: [...senderLinks.values()].slice(0, MAX_MISMATCHES),
    linkDomains: [...domains].slice(0, MAX_DOMAINS),
    incomplete: html.length > MAX_SOURCE_CHARS || plain.length > MAX_SOURCE_CHARS,
  };
}
