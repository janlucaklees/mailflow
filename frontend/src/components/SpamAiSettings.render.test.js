// Render test for the AI check in the antispam settings: everyone picks a mode, only an admin sees
// the server, and a refused change says why. Loader hooks as in BackupSettings.render.test.js.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, o) => (o ? k + " " + JSON.stringify(o) : k), i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export const Trans = ({ children }) => children ?? null;',
        'export const I18nextProvider = ({ children }) => children ?? null;',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    const shimViteEnv = (code) => code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    const path = url.split('?')[0];
    if (path.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(path), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: path });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent, Node: dom.window.Node, Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };

const CALLS = [];
let status;
let modeResponse;
let explanation;
const json = (body, code = 200) => new Response(JSON.stringify(body), { status: code });
globalThis.fetch = async (url, init = {}) => {
  const path = String(url);
  const method = init.method || 'GET';
  CALLS.push({ path, method, body: init.body && JSON.parse(init.body) });
  if (path === '/api/mail-ai/status') return json(status);
  if (path === '/api/mail-ai/config') return json(method === 'PUT' ? JSON.parse(init.body) : { baseUrl: '', model: '', apiKey: '' });
  if (path === '/api/spam/ai-mode') return modeResponse();
  if (path.startsWith('/api/spam/explain')) return json(explanation);
  throw new Error(`unexpected request ${method} ${path}`);
};

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { act } = React;
const { useStore } = await import('../store/index.js');
const { default: SpamAiSettings } = await import('./SpamAiSettings.jsx');
const { default: SpamExplainModal } = await import('./SpamExplainModal.jsx');
const { default: SpamBadge } = await import('./SpamBadge.jsx');

const notes = [];
const saved = [];
let root;
async function show(isAdmin, { mode = 'off', accounts = [] } = {}) {
  await act(async () => { root?.unmount(); });
  useStore.setState({ user: { isAdmin }, accounts, addNotification: n => notes.push(n) });
  root = createRoot(document.getElementById('root'));
  await act(async () => { root.render(React.createElement(SpamAiSettings, { mode, onModeSaved: m => saved.push(m) })); });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const click = el => act(async () => { el.click(); await new Promise(r => setTimeout(r, 0)); });
const type = (el, value) => act(async () => {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
});
const button = label => [...document.querySelectorAll('button')].find(b => b.textContent === label);

describe('AI check in the antispam settings', () => {
  beforeEach(() => {
    CALLS.length = 0; notes.length = 0; saved.length = 0;
    status = { configured: false, waiting: 0, lastError: null };
    modeResponse = () => json({ aiMode: 'tag' });
  });

  test('a user picks a mode and does not see the server', async () => {
    await show(false);
    assert.equal(document.querySelector('input[type=password]'), null);
    assert.ok(!CALLS.some(c => c.path.endsWith('/config')));
    assert.match(document.body.textContent, /spam\.ai\.noServer/);
    await click(document.querySelectorAll('input[type=radio]')[1]);
    assert.deepEqual(CALLS.at(-1), { path: '/api/spam/ai-mode', method: 'PATCH', body: { mode: 'tag' } });
    assert.deepEqual(saved, ['tag']);
  });

  test('a refused mode is reported and not taken over', async () => {
    modeResponse = () => json({ error: 'AI is not available for your account' }, 403);
    await show(false);
    await click(document.querySelectorAll('input[type=radio]')[2]);
    assert.deepEqual(saved, []);
    assert.deepEqual(notes, [{ type: 'error', title: 'AI is not available for your account' }]);
  });

  test('an admin saves the server', async () => {
    await show(true);
    const [url, model] = document.querySelectorAll('input:not([type=radio])');
    await type(url, 'http://ai:1/v1');
    await type(model, 'm');
    await click(button('spam.save'));
    assert.deepEqual(CALLS.find(c => c.method === 'PUT').body, { baseUrl: 'http://ai:1/v1', model: 'm', apiKey: '' });
  });

  test('says when the server is failing and mail is waiting', async () => {
    status = { configured: true, waiting: 4, lastError: 'cannot be reached' };
    await show(false);
    assert.match(document.body.textContent, /spam\.ai\.waiting \{"n":4\}/);
    assert.match(document.body.textContent, /cannot be reached/);
  });

  test('says when no account takes part', async () => {
    const hint = /spam\.ai\.noAccount/;
    await show(false, { mode: 'tag', accounts: [{ antispam_enabled: true, spam_ai_enabled: true }, { antispam_enabled: true, advanced_spam_enabled: true }] });
    assert.match(document.body.textContent, hint);
    await show(false, { mode: 'tag', accounts: [{ antispam_enabled: true, advanced_spam_enabled: true, spam_ai_enabled: true }] });
    assert.doesNotMatch(document.body.textContent, hint);
    await show(false);
    assert.doesNotMatch(document.body.textContent, hint);
  });
});

test('the badge warns about an unsure message in the inbox, and only there', async () => {
  const badge = async (message) => {
    const host = document.createElement('div');
    const badgeRoot = createRoot(host);
    await act(async () => {
      useStore.setState({ accounts: [{ id: 'a', advanced_spam_enabled: true }, { id: 'b', advanced_spam_enabled: true, folder_mappings: { inbox: 'Eingang' } }, { id: 'c' }] });
      badgeRoot.render(React.createElement(SpamBadge, { message: { account_id: 'a', folder: 'INBOX', spam_score_ml: 0.5, ...message } }));
    });
    const { textContent } = host;
    await act(async () => badgeRoot.unmount());
    return textContent;
  };
  assert.equal(await badge({ spam_verdict: 'unsure' }), 'spam.unsureLabel');
  assert.equal(await badge({ spam_verdict: 'unsure', account_id: 'b', folder: 'Eingang' }), 'spam.unsureLabel');
  assert.equal(await badge({ spam_verdict: 'unsure', folder: 'Sent' }), '');
  assert.equal(await badge({ spam_verdict: 'unsure', spam_user_override: 'ham' }), '');
  assert.equal(await badge({ spam_verdict: 'unsure', account_id: 'c' }), '', 'not without the advanced filter');
  assert.equal(await badge({ spam_verdict: 'spam', account_id: 'c' }), 'spam.badgeLabel 50%');
  assert.equal(await badge({ spam_verdict: 'ham' }), '');
  assert.equal(await badge({ spam_verdict: 'spam', folder: 'Junk' }), 'spam.badgeLabel 50%');
});

test('the "Why?" dialog shows the probability the model gave, and nothing for an answer without one', async () => {
  const dialog = async (details) => {
    explanation = { rulesFired: [], mlTopTokens: [], ...details };
    const host = document.createElement('div');
    document.body.append(host);
    const dialogRoot = createRoot(host);
    await act(async () => { dialogRoot.render(React.createElement(SpamExplainModal, { messageId: 'm', onClose() {} })); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const { textContent } = document.body;
    await act(async () => dialogRoot.unmount());
    host.remove();
    return textContent;
  };
  const byModel = await dialog({ verdict: 'spam', method: 'ai', confidence: 0.1, storedDetails: { ai: { probability: 0.95 } } });
  assert.match(byModel, /spam\.ai\.probability: 95%/);
  assert.doesNotMatch(byModel, /NaN|explainConfidence/);
  const older = await dialog({ verdict: 'spam', method: 'ai', storedDetails: { ai: { spam: true, confidence: 0.9 } } });
  assert.doesNotMatch(older, /NaN|spam\.ai\.probability/);
  assert.match(await dialog({ verdict: 'ham', method: 'rules', confidence: 0.2 }), /explainConfidence: 20%/);
});
