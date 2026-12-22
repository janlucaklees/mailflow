import { describe, expect, it } from 'vitest';
import { checkClaims, claimedBrand, claimedNameMissingFromDomain, registrableDomain } from './spamClaims.js';

const names = (email, ctx) => checkClaims({ subject: '', from: '<x@foo-shop.example>', attachments: [], ...email }, ctx).map(c => c.name);
const html = [{ filename: 'Rechnung_4711.html', type: 'text/html' }];

describe('HTML invoices', () => {
  it.each([
    ['named in the file', { subject: 'Ihre Unterlagen', attachments: html }],
    ['named in the subject', { subject: 'Invoice 4711', attachments: [{ filename: 'doc.htm' }] }],
    ['a compound word', { subject: 'Ihre Telefonrechnung', attachments: [{ filename: 'a.html' }] }],
    ['an SVG named as the invoice', { subject: 'Hallo', attachments: [{ filename: 'Rechnung.svg' }] }],
    ['beside a logo', { subject: 'Rechnung', attachments: [{ filename: 'doc.html' }, { filename: 'logo.png' }] }],
    ['without a file name', { subject: 'Mahnung', attachments: [{ type: 'text/html' }] }],
    ['inside a forwarded message', { subject: 'Fwd: Rechnung', attachments: [{ filename: 'm.eml', contains: html }] }],
  ])('%s', (_n, email) => { expect(names(email)).toEqual(['HTML_INVOICE']); });

  it.each([
    ['a PDF invoice', { subject: 'Rechnung', attachments: [{ filename: 'Rechnung.pdf' }] }],
    ['an HTML file that is no invoice', { subject: 'Testbericht', attachments: [{ filename: 'coverage.html' }] }],
    ['a PDF invoice with an SVG logo', { subject: 'Invoice 42', attachments: [{ filename: 'Invoice.pdf' }, { filename: 'company-logo.svg' }] }],
    ['a calculation', { subject: 'Berechnung Statik', attachments: [{ filename: 'plan.html' }] }],
    ['invoice checking software', { subject: 'Rechnungsprüfung: Tests', attachments: [{ filename: 'report.html' }] }],
    ['a word that only starts like bill', { subject: 'Billiard', attachments: [{ filename: 'plan.html' }] }],
  ])('leaves %s alone', (_n, email) => { expect(names(email)).toEqual([]); });

  it.each([
    ['a loose word in the subject', { subject: 'Billing integration report', attachments: [{ filename: 'test-results.html' }] }],
    ['a real document beside it', { subject: 'Rechnung', attachments: [{ filename: 'RE-1.pdf' }, { filename: 'hinweise.html' }] }],
  ])('only adds weight for %s', (_n, email) => {
    const fired = checkClaims({ from: '<x@foo-shop.example>', ...email });
    expect(fired).toEqual([{ name: 'HTML_INVOICE', weight: 0.4 }]);
  });

  it('leaves a sender the user knows alone', () => {
    expect(names({ subject: 'Rechnung', attachments: html }, { knownSender: true })).toEqual([]);
  });
});

describe('brand against sender domain', () => {
  const from = (fromName, address, ctx) => checkClaims({ fromName, from: `<${address}>` }, ctx);

  it.each([
    ['Telekom', 'rechnung@foo-shop.example'],
    ['Deutsche Telekom AG', 'x@gmail.com'],
    ['PayPal Kundenservice', 'x@mail.example'],
    ['ＤＨＬ Paket', 'x@mail.example'],
    ['D\u200bHL', 'x@mail.example'],
    ['1&1 Rechnung 12345', 'x@mail.example'],
  ])('%s <%s> is decisive', (name, address) => {
    expect(from(name, address)).toEqual([expect.objectContaining({ name: 'BRAND_SENDER_MISMATCH', decisive: true })]);
  });

  it.each([
    ['Telekom', 'x@rechnung.telekom.de'],
    ['PayPal', 'service@paypal.de'],
    ['Telekom Baskets Bonn', 'info@telekom-baskets-bonn.de'],
    ['Max Mustermann', 'max@example.org'],
    ['Max via DocuSign', 'x@example.org'],
    ['', 'x@example.org'],
  ])('%s <%s> is fine', (name, address) => { expect(from(name, address)).toEqual([]); });

  it.each([
    ['a domain that carries the name', 'DHL', 'x@dhl-sendung.example', {}],
    ['a brand with many domains', 'Sparkasse', 'x@ksk-irgendwo.example', {}],
    ['an address anyone can have', 'Telekom', 'x@t-online.de', {}],
    ['a forwarding service', 'PayPal', 'random@simplelogin.co', {}],
    ['an alias that names the real sender', 'PayPal', 'me+service=paypal.com@relay.example', {}],
    ['bulk mail', 'Vodafone', 'x@mailing.example', { mailingList: true }],
  ])('%s only adds weight', (_n, name, address, ctx) => {
    const fired = from(name, address, ctx);
    expect(fired).toEqual([expect.objectContaining({ name: 'BRAND_SENDER_UNCONFIRMED' })]);
    expect(fired[0].decisive).toBeUndefined();
  });

  it('names the brand it saw', () => { expect(claimedBrand('Amazon.de Kundenservice').name).toBe('Amazon'); });
});

it('weighs an address in the display name that is not the sender', () => {
  expect(names({ fromName: 'service@bank.example', from: '<x@evil.test>' })).toEqual(['DISPLAY_ADDRESS_MISMATCH']);
  expect(names({ fromName: 'a@sub.bank.example', from: '<x@bank.example>' })).toEqual([]);
});

it('reduces a host to its registrable domain', () => {
  expect(registrableDomain('mail.brand.co.uk')).toBe('brand.co.uk');
  expect(registrableDomain('a.b.brand.de')).toBe('brand.de');
});

it.each([
  ['Muster GmbH', 'Muster GmbH', 'x@foo.example', true],
  ['Muster GmbH', 'Muster GmbH', 'x@muster-shop.example', false],
  ['PayPal', 'Notifications', 'noreply@github.example', false], // claimed only in the text
  ['', 'Muster GmbH', 'x@foo.example', false],
])('claim "%s" under the name "%s" <%s>: contradicted by the headers is %s', (claimed, fromName, from, expected) => {
  expect(claimedNameMissingFromDomain(claimed, { fromName, from })).toBe(expected);
});
