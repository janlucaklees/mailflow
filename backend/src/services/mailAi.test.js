import { beforeEach, describe, expect, it, vi } from 'vitest';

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

const { completeJson, getPublicMailAiConfig, invalidateMailAiConfig, MASKED_KEY, saveMailAiConfig } = await import('./mailAi.js');
const { getConnectionPolicy } = await import('./connectionPolicy.js');

const reply = (content, status = 200) => new Response(
  JSON.stringify(status === 200 ? { choices: [{ message: { content } }] } : { error: { message: content } }), { status });
const ask = (fetchFn, timeoutMs) => completeJson({ name: 'x', schema: { type: 'object' }, messages: [] }, { fetchFn, timeoutMs });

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

describe('completeJson', () => {
  it('sends schema and key, and reads the answer', async () => {
    const fetchFn = vi.fn(async () => reply('{"ok":true}'));
    expect(await ask(fetchFn)).toEqual({ ok: true });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('http://10.0.0.5:11434/v1/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer secret');
    expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toMatchObject({ response_format: { type: 'json_schema' }, reasoning_effort: 'none' });
  });

  it('reads JSON wrapped in reasoning and a code fence', async () => {
    expect(await ask(async () => reply('<think>{no}</think>Here:\n```json\n{"ok":1}\n```'))).toEqual({ ok: 1 });
  });

  it('asks again without reasoning_effort when a server rejects the request', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(reply('unknown field', 400)).mockResolvedValueOnce(reply('{"ok":1}'));
    expect(await ask(fetchFn)).toEqual({ ok: 1 });
    expect(JSON.parse(fetchFn.mock.calls[1][1].body)).not.toHaveProperty('reasoning_effort');
  });

  it.each([
    ['an unreachable server', async () => { throw new TypeError('fetch failed'); }, true],
    ['a missing model', async () => reply('model not found', 404), true],
    ['a message the server rejects', async () => reply('too long', 400), false],
    ['an answer without JSON', async () => reply('I think it is spam'), false],
  ])('tells %s apart', async (_name, fetchFn, retryable) => {
    await expect(ask(fetchFn)).rejects.toMatchObject({ name: 'MailAiError', retryable });
  });

  it('counts a timeout against the message, not the server', async () => {
    const hang = (_u, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    await expect(ask(hang, 10)).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/in time/) });
  });

  it('sends nothing when no server is configured', async () => {
    await saveMailAiConfig({ baseUrl: '', model: '' });
    const fetchFn = vi.fn();
    await expect(ask(fetchFn)).rejects.toThrow(/No AI server/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
