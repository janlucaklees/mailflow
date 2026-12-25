// Antispam API client (v0.2) — thin wrapper around the /api/spam endpoints.
// Kept separate from api.js so the antispam UI code speaks one vocabulary.
import { CSRF_HEADER, CSRF_VALUE } from './api.js';

const BASE = '/api/spam';

async function request(method, path, body, base = BASE) {
  const opts = {
    method,
    credentials: 'include',
    headers: { [CSRF_HEADER]: CSRF_VALUE },
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(base + path, opts);
  if (!res.ok) {
    if (res.status === 423) window.dispatchEvent(new CustomEvent('mailflow:locked'));
    if (res.status === 401) window.dispatchEvent(new CustomEvent('mailflow:session_expired'));
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    throw new Error(err.error || 'Request failed');
  }
  return res.json();
}

export const spamApi = {
  getStatus: () => request('GET', '/status'),
  getThresholds: () => request('GET', '/thresholds'),
  updateThresholds: (patch) => request('PATCH', '/thresholds', patch),
  getDecayThreshold: () => request('GET', '/decay-threshold'),
  updateDecayThreshold: (decayThresholdDays) =>
    request('PATCH', '/decay-threshold', { decayThresholdDays }),
  retrainNow: () => request('POST', '/retrain-now'),
  enable: (enabled) => request('POST', '/enable', { enabled }),
  resetTrainingAll: () => request('POST', '/reset-training-all', { confirm: true }),
  getDeletions: () => request('GET', '/deletions'),
  explain: (messageId) => request('GET', `/explain?messageId=${encodeURIComponent(messageId)}`),
  // Setup helper for the account form's trusted-authserv-id field (admin only).
  getAuthservIds: (accountId) => request('GET', `/authserv-ids?accountId=${encodeURIComponent(accountId)}`),
};

// The AI server that reads incoming mail (/api/mail-ai). Its address is the admin's to set.
const MAIL_AI = '/api/mail-ai';
export const mailAiApi = {
  getStatus: () => request('GET', '/status', undefined, MAIL_AI),
  getConfig: () => request('GET', '/config', undefined, MAIL_AI),
  saveConfig: (config) => request('PUT', '/config', config, MAIL_AI),
  test: () => request('POST', '/test', undefined, MAIL_AI),
  getSchedule: () => request('GET', '/schedule', undefined, MAIL_AI),
  saveSchedule: (schedule) => request('PUT', '/schedule', schedule, MAIL_AI),
};
