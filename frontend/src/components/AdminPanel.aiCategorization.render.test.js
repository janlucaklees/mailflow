// Render test for the switch that lets the AI server sort an account's new mail (account settings):
// it saves with the account, shows only where categories are on, and says why when it cannot work.
// Below it, the switches of the account's spam filter.
//
// Same loader hooks as AdminPanel.aiAccess.render.test.js.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k) => k, i18n: { language: "en", changeLanguage: () => {} } });',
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
    if (url.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(url), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: url });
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
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const { api } = await import('../utils/api.js');
const { mailAiApi, spamApi } = await import('../utils/spamApi.js');
const AdminPanel = (await import('./AdminPanel.jsx')).default;

const ACCOUNT = { id: 'a', name: 'Work', email_address: 'me@example.invalid', enabled: true, color: '#6366f1',
  imap_host: 'imap.example.invalid', imap_port: 993, smtp_host: 'smtp.example.invalid', smtp_port: 587, smtp_tls: 'STARTTLS',
  auth_user: 'me@example.invalid', aliases: [], categorization_enabled: true, ai_categorization_enabled: false };
const toggle = () => document.querySelector('[role="switch"][aria-label="admin.accounts.aiCategorization"]');
const button = (label) => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === label || b.title === label);
let root, status, saved;

async function open(account = {}, state = {}) {
  useStore.setState({ user: { id: 'u1', isAdmin: false }, adminTab: 'accounts', categorizationEnabled: false,
    accounts: [{ ...ACCOUNT, ...account }], ...state });
  root = createRoot(document.getElementById('root'));
  await React.act(async () => { root.render(React.createElement(AdminPanel)); });
  await React.act(async () => button('common.edit').click());
  await React.act(async () => {});
}

beforeEach(() => {
  status = { configured: true, allowed: true };
  saved = [];
  api.tagDefinitions = async () => [];
  api.updateAccount = async (id, data) => { saved.push([id, data]); return { ...ACCOUNT, ...data }; };
  mailAiApi.getStatus = async () => status;
  spamApi.getAuthservIds = async () => null;
});
afterEach(() => React.act(async () => root.unmount()));

describe('Account: sorting new mail with AI', () => {
  test('is off until switched on, and saves with the account', async () => {
    await open();
    assert.equal(toggle().getAttribute('aria-checked'), 'false');
    await React.act(async () => toggle().click());
    assert.equal(toggle().getAttribute('aria-checked'), 'true');
    await React.act(async () => button('admin.accounts.saveChanges').click());
    assert.equal(saved[0][0], 'a');
    assert.equal(saved[0][1].ai_categorization_enabled, true);
  });

  test('cannot be switched on without an AI server, but can be switched off', async () => {
    status = { configured: false, allowed: true };
    await open();
    assert.equal(toggle().disabled, true);
    assert.ok(document.body.textContent.includes('admin.accounts.aiCategorizationNoServer'));
    await React.act(async () => root.unmount());
    await open({ ai_categorization_enabled: true });
    assert.equal(toggle().disabled, false);
  });

  test('says so when the admin switched AI off for the user', async () => {
    status = { configured: true, allowed: false };
    await open();
    assert.equal(toggle().disabled, true);
    assert.ok(document.body.textContent.includes('admin.accounts.aiCategorizationNotAllowed'));
  });

  test('is offered only where categories are on, for the account or for all', async () => {
    await open({ categorization_enabled: false });
    assert.equal(toggle(), null);
    await React.act(async () => root.unmount());
    await open({ categorization_enabled: false }, { categorizationEnabled: true });
    assert.notEqual(toggle(), null);
  });
});

describe('Account: advanced spam filter', () => {
  const spamSwitch = (name) => document.querySelector(`[role="switch"][aria-label="admin.accounts.${name}"]`);

  test('is one switch below antispam, saved with the account, and leaves AI off', async () => {
    await open({ antispam_enabled: true });
    assert.equal(spamSwitch('advancedSpamEnabled').getAttribute('aria-checked'), 'false');
    assert.equal(spamSwitch('spamAiEnabled'), null, 'AI is offered only with the advanced filter');
    await React.act(async () => spamSwitch('advancedSpamEnabled').click());
    assert.equal(spamSwitch('spamAiEnabled').getAttribute('aria-checked'), 'false');
    await React.act(async () => button('admin.accounts.saveChanges').click());
    assert.equal(saved[0][1].advanced_spam_enabled, true);
    assert.equal(saved[0][1].spam_ai_enabled, false);
  });

  test('can be switched off, with antispam left on', async () => {
    await open({ antispam_enabled: true, advanced_spam_enabled: true });
    await React.act(async () => spamSwitch('advancedSpamEnabled').click());
    await React.act(async () => button('admin.accounts.saveChanges').click());
    assert.equal(saved[0][1].advanced_spam_enabled, false);
    assert.equal(saved[0][1].antispam_enabled, true);
  });

  test('is not offered without antispam', async () => {
    await open({ antispam_enabled: false });
    assert.equal(spamSwitch('advancedSpamEnabled'), null);
  });
});
