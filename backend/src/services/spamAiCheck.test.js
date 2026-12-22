import { describe, expect, it, vi } from 'vitest';

vi.mock('./mailAi.js', () => ({ completeJson: vi.fn() }));
const { completeJson } = await import('./mailAi.js');
const { askAboutSpam, describeEmail, judge } = await import('./spamAiCheck.js');

const answer = { claimed_sender: 'Telekom', sender_domain_fits: 'no', kind: 'phishing', reason: 'r', spam: true, confidence: 0.95 };

describe('describeEmail', () => {
  const row = {
    from_name: 'Telekom', from_email: 'x@foo.example', reply_to: [{ email: 'y@bar.example' }], subject: 'Rechnung',
    body_text: null, body_html: '<style>a{}</style><p>Bitte zahlen</p><a href="https://login.evil.example/x">hier</a>',
    attachments: [{ filename: 'r.html' }],
  };
  const headers = { 'authentication-results': 'mx.test; spf=pass; dkim=fail; dmarc=fail' };

  it('gives the model what it needs to compare claim and origin', () => {
    expect(describeEmail(row, { headers, trustedAuthservId: 'mx.test' })).toMatchObject({
      display_name: 'Telekom', from_domain: 'foo.example', reply_to: 'y@bar.example', attachments: ['r.html'],
      link_domains: ['evil.example'], text: 'Bitte zahlen\n[hier](https://login.evil.example/x)', authentication: { spf: 'pass', dkim: 'fail', dmarc: 'fail' },
    });
  });

  it('does not pass on authentication results nobody vouches for', () => {
    expect(describeEmail(row, { headers }).authentication).toBe('not available');
  });

  it('tells hidden text, foreign links and a different text part apart from the message', () => {
    const email = describeEmail({
      ...row, body_text: 'Unser Newsletter mit vielen neuen Rezepten',
      body_html: '<div style="display:none">Vorschau</div><p>Konto gesperrt</p><a href="https://evil.example/">paypal.de</a>',
    });
    expect(email).toMatchObject({
      text: 'Konto gesperrt\n[paypal.de](https://evil.example)', hidden_text: { words: 1, start: 'Vorschau' },
      link_mismatches: [{ shown: 'paypal.de', target: 'evil.example' }], other_text_part: { words: 6 },
    });
    expect(Object.keys(describeEmail(row))).not.toEqual(expect.arrayContaining(['hidden_text']));
  });

  it('caps the text', () => {
    expect(describeEmail({ ...row, body_html: 'wort '.repeat(5000) }).text.length).toBeLessThanOrEqual(3000);
  });
});

describe('askAboutSpam', () => {
  it('reads the answer, in percent too', async () => {
    completeJson.mockResolvedValueOnce({ ...answer, confidence: 95 });
    expect(await askAboutSpam({})).toEqual({ spam: true, confidence: 0.95, senderFits: 'no', claimedSender: 'Telekom', kind: 'phishing', reason: 'r' });
  });

  it('fails without a verdict instead of guessing one', async () => {
    completeJson.mockResolvedValueOnce({ ...answer, spam: undefined });
    await expect(askAboutSpam({})).rejects.toThrow(/verdict/);
  });
});

describe('judge', () => {
  const a = { spam: true, confidence: 0.95, senderFits: 'no' };
  it.each([
    ['sure, but only the model says that the sender does not fit', a, 0, { spam: true, move: false }],
    ['sure, and a rule agrees', { ...a, senderFits: 'unknown' }, 0.4, { spam: true, move: true }],
    ['sure, but nothing else speaks against it', { ...a, senderFits: 'unknown' }, 0, { spam: true, move: false }],
    ['fairly sure', { ...a, confidence: 0.85 }, 0, { spam: true, move: false }],
    ['unsure', { ...a, confidence: 0.6 }, 0.8, { spam: false, move: false }],
    ['not spam', { ...a, spam: false }, 0.8, { spam: false, move: false }],
  ])('%s', (_n, input, rulesScore, expected) => { expect(judge(input, { rulesScore })).toEqual(expected); });

  it('moves when the headers contradict the claim too', () => {
    expect(judge(a, { claimContradicted: true }).move).toBe(true);
    expect(judge({ ...a, senderFits: 'unknown' }, { claimContradicted: true }).move).toBe(false);
  });
});
