// Render test for the switch that lets the AI server sort new mail (Settings → Categories): it shows
// only where categories are on, and says so when there is no server to do the sorting.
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
const { mailAiApi } = await import('../utils/spamApi.js');
const AdminPanel = (await import('./AdminPanel.jsx')).default;

const LABEL = 'admin.categories.aiEnabled';
const toggle = () => document.querySelector(`[role="switch"][aria-label="${LABEL}"]`);
let root, configured, allowed;

async function open(state) {
  useStore.setState({ user: { id: 'u1', isAdmin: false }, adminTab: 'categories', categorizationEnabled: true,
    aiCategorizationEnabled: false, accounts: [{ id: 'a', name: 'Work', enabled: true, categorization_enabled: false }], ...state });
  root = createRoot(document.getElementById('root'));
  await React.act(async () => { root.render(React.createElement(AdminPanel)); });
  await React.act(async () => {});
}

beforeEach(() => {
  configured = true;
  allowed = true;
  api.tagDefinitions = async () => [];
  api.categories.getSources = async () => ({ sources: [], builtinSets: [] });
  mailAiApi.getStatus = async () => ({ configured, allowed, waiting: 0, paused: false, lastError: null });
});
afterEach(() => React.act(async () => root.unmount()));

describe('Categories: sorting new mail with AI', () => {
  test('is off until switched on', async () => {
    await open();
    assert.equal(toggle().getAttribute('aria-checked'), 'false');
    await React.act(async () => toggle().click());
    assert.equal(useStore.getState().aiCategorizationEnabled, true);
    assert.equal(toggle().getAttribute('aria-checked'), 'true');
  });

  test('cannot be switched on without an AI server, but can be switched off', async () => {
    configured = false;
    await open();
    assert.equal(toggle().disabled, true);
    assert.ok(document.body.textContent.includes('admin.categories.aiUnavailable'));
    await React.act(async () => useStore.setState({ aiCategorizationEnabled: true }));
    assert.equal(toggle().disabled, false);
  });

  test('says so when the admin switched AI off for the user', async () => {
    allowed = false;
    await open();
    assert.equal(toggle().disabled, true);
    assert.ok(document.body.textContent.includes('admin.categories.aiNotAllowed'));
  });

  test('is not offered while no account has categories', async () => {
    await open({ categorizationEnabled: false });
    assert.equal(toggle(), null);
  });
});
