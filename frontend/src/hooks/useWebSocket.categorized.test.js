import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
registerHooks({ load(url, context, nextLoad) {
  return url.endsWith('.json') ? { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true } : nextLoad(url, context);
} });
const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
let socket;
class FakeSocket {
  static CLOSED = 3;
  constructor() { socket = this; this.readyState = 1; }
  close() { this.readyState = 3; }
}
globalThis.WebSocket = FakeSocket;
const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { useStore } = await import('../store/index.js');
const { api } = await import('../utils/api.js');
const { useWebSocket } = await import('./useWebSocket.js');
function App() { useWebSocket(); return null; }

test('a message the AI sorted gets its category, and a batch reloads the visible inbox once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const root = createRoot(document.getElementById('root'));
  useStore.getState().setAccounts([{ id: 'a', enabled: true }, { id: 'b', enabled: true }]);
  useStore.setState({ selectedAccountId: 'a', selectedFolder: 'INBOX',
    messages: [{ id: 'm1', account_id: 'a', category: 'newsletter' }, { id: 'm2', account_id: 'a', category: null }] });
  const original = api.getUnreadCounts;
  api.getUnreadCounts = async () => ({ byAccount: {}, snapshots: {} });
  let listRefreshes = 0;
  window.addEventListener('mailflow:refresh', () => listRefreshes++);
  const sorted = (accountId, messageId, category) => React.act(async () => {
    socket.onmessage({ data: JSON.stringify({ type: 'message_categorized', accountId, messageId, category }) });
  });
  try {
    await React.act(async () => { root.render(React.createElement(App)); });
    await sorted('a', 'm1', 'promotion');
    await sorted('a', 'm2', 'primary');
    assert.deepEqual(useStore.getState().messages.map(m => m.category), ['promotion', 'primary']);
    assert.equal(listRefreshes, 0);
    t.mock.timers.tick(1000);
    assert.equal(listRefreshes, 1);

    await sorted('b', 'm3', 'promotion');
    t.mock.timers.tick(1000);
    assert.equal(listRefreshes, 1, 'mail of an account that is not shown reloads nothing');
  } finally {
    await React.act(async () => root.unmount());
    api.getUnreadCounts = original;
  }
});
