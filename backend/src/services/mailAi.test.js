import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ value: null }));
vi.mock('./db.js', () => ({
  query: vi.fn(async (sql, params) => {
    if (sql.startsWith('SELECT')) return { rows: db.value ? [{ value: db.value }] : [] };
    if (sql.startsWith('INSERT')) db.value = params[1];
    if (sql.startsWith('DELETE')) db.value = null;
    return { rows: [], rowCount: 1 };
  }),
}));
vi.mock('./encryption.js', () => ({ encrypt: v => `enc(${v})`, decrypt: v => v.slice(4, -1) }));
vi.mock('./connectionPolicy.js', () => ({ getConnectionPolicy: vi.fn(async () => ({ allowPrivateHosts: true })) }));

const { askDecisions, getPublicMailAiConfig, invalidateMailAiConfig, MASKED_KEY, saveMailAiConfig } = await import('./mailAi.js');
const { getConnectionPolicy } = await import('./connectionPolicy.js');

const QUESTION = { instructions: 'Is this spam?', criteria: { spam: 'Spam', ok: 'Not spam' } };
const answer = (probabilities) => new Response(JSON.stringify({ answers: { q: { type: 'choice', choice: 'spam', probabilities } } }));
const refusal = (message, status) => new Response(JSON.stringify({ error: { message } }), { status });
const ask = (fetchFn, timeoutMs) => askDecisions({ state: 'the mail', questions: { q: QUESTION } }, { fetchFn, timeoutMs });

beforeEach(async () => {
  db.value = null;
  invalidateMailAiConfig();
  await saveMailAiConfig({ baseUrl: 'http://10.0.0.5:11434/v1/', model: 'm', apiKey: 'secret' });
});

describe('mail AI configuration', () => {
  it('never returns the key, and stores it encrypted', async () => {
    expect(await getPublicMailAiConfig()).toEqual({ baseUrl: 'http://10.0.0.5:11434/v1', model: 'm', apiKey: MASKED_KEY });
    expect(JSON.parse(db.value).apiKey).toBe('enc(secret)');
  });

  it('keeps the key for the same server and refuses to send it to another', async () => {
    await saveMailAiConfig({ baseUrl: 'http://10.0.0.5:11434/v1', model: 'other', apiKey: MASKED_KEY });
    expect(JSON.parse(db.value)).toMatchObject({ model: 'other', apiKey: 'enc(secret)' });
    await expect(saveMailAiConfig({ baseUrl: 'http://10.0.0.6/v1', model: 'm', apiKey: MASKED_KEY })).rejects.toThrow(/API key again/);
  });

  it('refuses a private address unless the connection policy allows it', async () => {
    getConnectionPolicy.mockResolvedValueOnce({ allowPrivateHosts: false });
    await expect(saveMailAiConfig({ baseUrl: 'http://10.0.0.7/v1', model: 'm' })).rejects.toThrow(/private/);
  });
});

describe('mail AI server from the environment', () => {
  const setEnv = (url, model, key) => {
    vi.stubEnv('MAIL_AI_BASE_URL', url);
    vi.stubEnv('MAIL_AI_MODEL', model);
    vi.stubEnv('MAIL_AI_API_KEY', key);
    invalidateMailAiConfig();
  };
  const sentTo = async () => {
    const fetchFn = vi.fn(async () => answer({ spam: 0.8, ok: 0.2 }));
    await ask(fetchFn);
    const [url, init] = fetchFn.mock.calls[0];
    return [url, init.headers.Authorization, JSON.parse(init.body).model];
  };

  beforeEach(() => { db.value = null; });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('is used while none is saved, and its key is never shown', async () => {
    setEnv('https://ai.home.example/v1/', 'local', 'env-key');
    expect(await sentTo()).toEqual(['https://ai.home.example/v1/systemone', 'Bearer env-key', 'local']);
    expect(await getPublicMailAiConfig()).toEqual({ baseUrl: 'https://ai.home.example/v1', model: 'local', apiKey: MASKED_KEY });
  });

  it('gives way to the saved server as a whole, so its key goes nowhere else', async () => {
    setEnv('https://ai.home.example/v1', 'local', 'env-key');
    await saveMailAiConfig({ baseUrl: 'http://10.0.0.5:11434/v1', model: 'm', apiKey: '' });
    expect(await sentTo()).toEqual(['http://10.0.0.5:11434/v1/systemone', undefined, 'm']);
  });

  it('keeps the key when only the model is changed in the settings, and asks for one for another server', async () => {
    setEnv('https://10.0.0.8/v1', 'local', 'env-key');
    await expect(saveMailAiConfig({ baseUrl: 'http://10.0.0.6/v1', model: 'm', apiKey: MASKED_KEY })).rejects.toThrow(/API key again/);
    await saveMailAiConfig({ baseUrl: 'https://10.0.0.8/v1', model: 'other', apiKey: MASKED_KEY });
    expect(await sentTo()).toEqual(['https://10.0.0.8/v1/systemone', 'Bearer env-key', 'other']);
  });

  it.each([['', 'local'], ['ai.home.example', 'local'], ['https://ai.home.example/v1', '']])('is ignored, with a warning, when incomplete: "%s" "%s"', async (url, model) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.resetModules();
    const fresh = await import('./mailAi.js');
    setEnv(url, model, '');
    expect(await fresh.getMailAiConfig()).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('askDecisions', () => {
  it('sends the questions and the key, and reads the probabilities', async () => {
    const fetchFn = vi.fn(async () => answer({ spam: 0.8, ok: 0.2 }));
    expect(await ask(fetchFn)).toEqual({ q: { spam: 0.8, ok: 0.2 } });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('http://10.0.0.5:11434/v1/systemone');
    expect(init.headers.Authorization).toBe('Bearer secret');
    expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toEqual({ model: 'm', state: 'the mail', questions: { q: { type: 'choice', ...QUESTION } } });
  });

  it.each([
    ['an unreachable server', async () => { throw new TypeError('fetch failed'); }, true],
    ['an overloaded server', async () => refusal('busy', 503), true],
    ['a missing model', async () => refusal('model not found', 404), true],
    ['a message the server rejects', async () => refusal('too long', 400), false],
    ['an answer that is missing', async () => new Response('{"answers":{}}'), false],
    ['an answer without a number for each choice', async () => answer({ spam: 0.8 }), false],
    ['a number that is no probability', async () => answer({ spam: 80, ok: 20 }), false],
    ['a page that is not JSON', async () => new Response('<html>'), false],
  ])('tells %s apart', async (_name, fetchFn, retryable) => {
    await expect(ask(fetchFn)).rejects.toMatchObject({ name: 'MailAiError', retryable });
  });

  it('repairs an emoji that was cut in half, which servers reject', async () => {
    const fetchFn = vi.fn(async () => answer({ spam: 0.8, ok: 0.2 }));
    await askDecisions({ state: 'Gewinn 🎉'.slice(0, -1), questions: { q: QUESTION } }, { fetchFn });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).state).toBe('Gewinn \uFFFD');
  });

  it('sends a message the server rejects only once', async () => {
    const fetchFn = vi.fn(async () => refusal('too long', 400));
    await expect(ask(fetchFn)).rejects.toThrow('The AI server answered 400: too long');
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('reports a timeout as such, since the message or the server can be the cause', async () => {
    const hang = (_u, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    await expect(ask(hang, 10)).rejects.toMatchObject({ retryable: false, timedOut: true, message: expect.stringMatching(/in time/) });
  });

  it('never repeats the key from an error, however the server spells it', async () => {
    const echo = async () => new Response('{"error":{"message":"bad key \\u0073ecret"}}', { status: 401 });
    await expect(ask(echo)).rejects.toThrow('The AI server answered 401: bad key [redacted]');
  });

  it('sends nothing when no server is configured', async () => {
    await saveMailAiConfig({ baseUrl: '', model: '' });
    const fetchFn = vi.fn();
    await expect(ask(fetchFn)).rejects.toThrow(/No AI server/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
