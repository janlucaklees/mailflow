// The AI endpoint that reads incoming mail in the background.
//
// Kept apart from aiProvider.js on purpose. That provider serves what a user asks for, one message
// at a time, and is often a cloud service. This one is sent mail nobody clicked on, so it has an
// address of its own and never falls back to the other: with none configured, nothing is sent.
//
// It has to serve a decision model over /v1/systemone (llama.cpp and Ollama do). Such a model writes
// no text: it gives every answer it is offered a probability, so "not sure" can be told from "sure".
// A chat model asked for its own confidence says the same number every time.
//
// The server comes from the settings, or from MAIL_AI_BASE_URL, MAIL_AI_MODEL and MAIL_AI_API_KEY
// while none is saved there. The two are never mixed, so a key only goes to its own server.

import { query } from './db.js';
import { decrypt, encrypt } from './encryption.js';
import { getConnectionPolicy } from './connectionPolicy.js';
import { validateHost } from './hostValidation.js';
import { createRequestSignal, parseJson, readLimited, sanitizeText } from './aiHttp.js';

const SETTING_KEY = 'mail_ai_config';
const CONFIG_TTL_MS = 30_000;
// A server shared with other applications answers one request at a time, so this includes waiting
// for theirs. fetch gives up by itself after 300 s without response headers.
const TIMEOUT_MS = 290_000;
const BODY_LIMIT_BYTES = 256 * 1024;
export const MASKED_KEY = '••••••••';

/**
 * `retryable`: the server is the problem, not this message, so nothing else will work either.
 * `timedOut`: it may be either one.
 */
export class MailAiError extends Error {
  constructor(message, { retryable = false, timedOut = false, status = 502 } = {}) {
    super(message);
    this.name = 'MailAiError';
    this.retryable = retryable;
    this.timedOut = timedOut;
    this.status = status;
  }
}

function parseServerUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  return ['http:', 'https:'].includes(parsed.protocol) ? parsed : null;
}

const normalizeUrl = (url) => (typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '');

let warned = false;

// Whoever sets the environment runs the installation, so the address is not checked against the
// connection policy: in a container, a server on the same host often has a private one.
function configFromEnv() {
  const baseUrl = normalizeUrl(process.env.MAIL_AI_BASE_URL);
  const model = (process.env.MAIL_AI_MODEL || '').trim();
  if (!baseUrl && !model) return null;
  if (!model || !parseServerUrl(baseUrl)) {
    if (!warned) console.warn('Mail AI: MAIL_AI_BASE_URL needs an http(s) address and MAIL_AI_MODEL a model name, both are ignored');
    warned = true;
    return null;
  }
  return { baseUrl, model, envKey: (process.env.MAIL_AI_API_KEY || '').trim() || null };
}

const keyOf = (config) => config.envKey || (config.apiKey ? decrypt(config.apiKey) : null);

let cached = null;
let cachedAt = 0;

export async function getMailAiConfig() {
  if (cachedAt && Date.now() - cachedAt < CONFIG_TTL_MS) return cached;
  const { rows } = await query('SELECT value FROM system_settings WHERE key = $1', [SETTING_KEY]);
  const stored = rows[0] ? parseJson(rows[0].value) : null;
  cached = stored?.baseUrl && stored?.model ? stored : configFromEnv();
  cachedAt = Date.now();
  return cached;
}

export function invalidateMailAiConfig() {
  cachedAt = 0;
}

export async function getPublicMailAiConfig() {
  const config = await getMailAiConfig();
  return { baseUrl: config?.baseUrl || '', model: config?.model || '', apiKey: config?.apiKey || config?.envKey ? MASKED_KEY : '' };
}

export async function saveMailAiConfig({ baseUrl, model, apiKey } = {}) {
  const url = normalizeUrl(baseUrl);
  const name = typeof model === 'string' ? model.trim() : '';
  if (!url && !name) {
    await query('DELETE FROM system_settings WHERE key = $1', [SETTING_KEY]);
    invalidateMailAiConfig();
    return;
  }
  if (!url || !name) throw new MailAiError('Server address and model name are both required', { status: 400 });
  const parsed = parseServerUrl(url);
  if (!parsed) throw new MailAiError('Invalid server address', { status: 400 });
  const policy = await getConnectionPolicy();
  const hostError = await validateHost(parsed.hostname, { allowPrivate: policy.allowPrivateHosts });
  if (hostError) throw new MailAiError(`Server address: ${hostError}`, { status: 400 });

  invalidateMailAiConfig();
  const existing = await getMailAiConfig();
  let key = null;
  if (apiKey === MASKED_KEY) {
    // The stored key belongs to the stored server; it is not sent to a different one.
    const existingKey = existing ? keyOf(existing) : null;
    if (existingKey && existing.baseUrl !== url) throw new MailAiError('Enter the API key again for the new server address', { status: 400 });
    key = existingKey ? encrypt(existingKey) : null;
  } else if (typeof apiKey === 'string' && apiKey.trim()) {
    key = encrypt(apiKey.trim());
  }
  await query(
    `INSERT INTO system_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [SETTING_KEY, JSON.stringify({ baseUrl: url, model: name, apiKey: key })],
  );
  invalidateMailAiConfig();
}

async function post(config, body, fetchFn, timeoutMs) {
  const headers = { 'Content-Type': 'application/json' };
  const key = keyOf(config);
  if (key) headers.Authorization = `Bearer ${key}`;
  const request = createRequestSignal(undefined, timeoutMs, 'AI request timed out');
  try {
    // A redirect would send the mail to a host nobody checked.
    const response = await fetchFn(`${config.baseUrl}/systemone`, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: request.signal,
    });
    const text = await readLimited(response, BODY_LIMIT_BYTES);
    return { status: response.status, ok: response.ok, text };
  } catch (err) {
    if (request.timedOut()) throw new MailAiError('The AI server did not answer in time', { timedOut: true });
    throw new MailAiError(`The AI server cannot be reached: ${sanitizeText(err?.cause?.message || err?.message)}`, { retryable: true });
  } finally {
    request.cleanup();
  }
}

/**
 * Put multiple choice questions about one text to the model.
 * `questions`: { id: { instructions, criteria: { answer: description } } }
 * @returns {Promise<Object<string, Object<string, number>>>} per question, the probability of each answer.
 *   Throws MailAiError; never returns a partial answer.
 */
export async function askDecisions({ state, questions }, { fetchFn = (...a) => fetch(...a), timeoutMs = TIMEOUT_MS } = {}) {
  const config = await getMailAiConfig();
  if (!config) throw new MailAiError('No AI server is configured', { retryable: true, status: 409 });
  const body = {
    model: config.model,
    // Cutting a text to length can split an emoji, and llama.cpp refuses the whole request then.
    state: state.toWellFormed(),
    questions: Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, { type: 'choice', ...q }])),
  };
  const result = await post(config, body, fetchFn, timeoutMs);
  if (!result.ok) {
    const error = parseJson(result.text)?.error;
    const message = String(typeof error === 'string' ? error : error?.message || result.text);
    const key = keyOf(config);
    // Redacted after decoding, because JSON can spell the key with escapes.
    const detail = sanitizeText(key ? message.split(key).join('[redacted]') : message, 300);
    throw new MailAiError(`The AI server answered ${result.status}${detail ? `: ${detail}` : ''}`,
      { retryable: ![400, 413, 422].includes(result.status) });
  }
  const answers = parseJson(result.text)?.answers;
  return Object.fromEntries(Object.entries(questions).map(([id, { criteria }]) => {
    const probabilities = answers?.[id]?.probabilities;
    const isProbability = (p) => typeof p === 'number' && p >= 0 && p <= 1;
    if (!Object.keys(criteria).every(answer => isProbability(probabilities?.[answer]))) {
      throw new MailAiError('The AI server did not return usable probabilities');
    }
    return [id, probabilities];
  }));
}
