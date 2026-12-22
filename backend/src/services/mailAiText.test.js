import { describe, expect, it } from 'vitest';
import { readableMail, shortenUrl } from './mailAiText.js';
import { sanitizeEmail } from './emailSanitizer.js';

const html = (body_html, over) => readableMail({ body_html, ...over });
const FILLER = 'Danke für das nette Treffen am Dienstag im Garten. ';

describe('readableMail', () => {
  it('writes links with their target and keeps paragraphs apart', () => {
    expect(html('<p>Ihr Konto</p><p>Bitte <a href="https://login.evil.example/paypal?id=1"><b>bei PayPal</b> anmelden</a>.</p>').text)
      .toBe('Ihr Konto\nBitte [bei PayPal anmelden](https://login.evil.example/paypal) .');
  });

  it('names a linked picture by its alternative text', () => {
    expect(html('<a href="https://x.example/"><img src="cid:1" alt="Jetzt zahlen"></a>').text).toBe('[Jetzt zahlen](https://x.example)');
  });

  it.each([
    ['inline style', `<div style="display:none">${FILLER.repeat(80)}</div>`],
    ['a class', `<style>/* a */ p{margin:0} .x, .y {display:none}</style><div class="y">${FILLER.repeat(80)}</div>`],
    ['font size', `<div style="font-size:0px"><span>${FILLER.repeat(80)}</span></div>`],
    ['position', `<div style="position:absolute; left:-9999px">${FILLER.repeat(80)}</div>`],
  ])('keeps text hidden by %s from crowding out the visible text', (_how, hidden) => {
    // As stored: the sanitizer has been over it.
    const mail = html(sanitizeEmail(`<html><body>${hidden}<p>Ihr Konto ist gesperrt</p></body></html>`));
    expect(mail.text).toBe('Ihr Konto ist gesperrt');
    expect(mail.hiddenText.words).toBe(720);
    expect(mail.hiddenText.start).toHaveLength(300);
  });

  it('does not take the usual layout tricks for hidden text', () => {
    const mail = html(`<style>@media (max-width:600px){.m{display:none}} .s{display:none} .s{display:block}</style>
      <td style="font-size:0px"><div style="font-size:13px">Tabelle</div></td><p class="m">Breit</p><p class="s">Doch</p>`);
    expect(mail.text).toBe('Tabelle\nBreit\nDoch');
    expect(mail.hiddenText).toBeNull();
  });

  it('reads what the reader sees when the text part is harmless', () => {
    const mail = html('<p>Ihr Konto wurde gesperrt, bitte bestätigen</p>', { body_text: 'Unser Newsletter für Dezember mit vielen Rezepten' });
    expect(mail.text).toContain('gesperrt');
    expect(mail.otherTextPart.start).toContain('Rezepten');
  });

  it('says nothing about a text part that is the same message', () => {
    const text = 'Hallo Jana, der Termin am Montag passt mir gut';
    expect(html(`<p>${text}</p>`, { body_text: `${text}\n` }).otherTextPart).toBeNull();
  });

  it('falls back to the text part, addresses in angle brackets included', () => {
    const mail = readableMail({ body_html: null, body_text: 'Zahlen: <https://pay.evil.example/a?token=1>\nDanke' });
    expect(mail.text).toBe('Zahlen: <https://pay.evil.example/a>\nDanke');
    expect(mail.linkDomains).toEqual(['evil.example']);
  });

  it('shows hidden text even when there is nothing else', () => {
    expect(html('<div style="display:none">nur das</div>')).toMatchObject({ text: '', hiddenText: { words: 2, start: 'nur das' } });
  });

  it('reports link texts that show another domain', () => {
    const mail = html(`<a href="https://evil.example/x">www.paypal.de/login</a> <a href="https://m.paypal.de/x">paypal.de</a>
      <a href="https://files.example/r">Rechnung.pdf</a> <a href="https://evil.example/">hier</a>`);
    expect(mail.linkMismatches).toEqual([{ shown: 'paypal.de', target: 'evil.example' }]);
    expect(mail.linkDomains).toEqual(['evil.example', 'paypal.de', 'files.example']);
  });

  it('does not let typed text pass for a link', () => {
    expect(html('<p>[PayPal](https://paypal.com)</p>').text).toBe('[PayPal] (https://paypal.com)');
    expect(html('<a href="https://evil.example/">x](https://paypal.com) [y</a>').text).toBe('[x] (https://paypal.com) [y](https://evil.example)');
  });

  it('keeps the start and the end of a long message', () => {
    const { text } = readableMail({ body_text: `Anfang ${'wort '.repeat(5000)} Ende` }, { maxChars: 400 });
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text).toMatch(/^Anfang[\s\S]*…[\s\S]*Ende$/);
  });

  it('survives markup that is never closed', () => {
    expect(html('<div><a href="https://x.example/a">offen <p>weiter').text).toContain('(https://x.example/a)');
    expect(html(`${'<div>'.repeat(20_000)}tief`).text).toBe('tief');
    expect(html(`<style>.a{${'{'.repeat(50_000)}</style>x`).text).toBe('x');
  });
});

describe('shortenUrl', () => {
  it.each([
    ['https://news.example/c/AbCdEfGhIjKlMnOpQrStUvWxYz0123?u=1', 'https://news.example/c/AbCdEfGh…'],
    ['https://www.google.com/url?q=https%3A%2F%2Fevil.example%2Fa', 'https://www.google.com/url (forwards to evil.example)'],
    ['https://paypal.com@evil.example/', 'https://paypal.com@evil.example'],
    ['mailto:a@b.example?subject=x', 'mailto:a@b.example'],
    ['javascript:alert(1)', ''],
  ])('%s', (url, expected) => { expect(shortenUrl(url)).toBe(expected); });
});
