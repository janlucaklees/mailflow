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
      link_domains: ['evil.example'], text: 'Bitte zahlen hier', authentication: { spf: 'pass', dkim: 'fail', dmarc: 'fail' },
    });
  });

  it('does not pass on authentication results nobody vouches for', () => {
    expect(describeEmail(row, { headers }).authentication).toBe('not available');
  });

  it('caps the text', () => {
    expect(describeEmail({ ...row, body_text: 'wort '.repeat(5000) }).text.length).toBe(3000);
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

it.each([
  ['spam it is sure of', true, 0.9, 'spam'],
  ['spam it is not sure of', true, 0.89, 'unsure'],
  ['surely not spam', false, 0.9, 'ham'],
  ['not spam, but not surely', false, 0.6, null],
])('judges %s', (_n, spam, confidence, expected) => { expect(judge({ spam, confidence })).toBe(expected); });
