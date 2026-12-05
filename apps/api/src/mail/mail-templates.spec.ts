import { INVITATION_VALIDITY_DAYS } from '@tonyai/shared-types';
import { describe, expect, it } from 'vitest';
import { AUTH_LINK_TTL_HOURS, escapeHtml, MAIL_CATALOGUES, renderMail } from './mail-templates';

const LINK = 'http://localhost:3000/auth/confirm?token_hash=abc&type=invite';

/** Every leaf of a catalogue, by dotted path. */
function leaves(node: unknown, path = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (typeof value === 'string') out.set(`${path}${key}`, value);
    else for (const [k, v] of leaves(value, `${path}${key}.`)) out.set(k, v);
  }
  return out;
}
const argsOf = (message: string) => [...message.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort();

describe('the email catalogues (D16)', () => {
  const en = leaves(MAIL_CATALOGUES.en);
  const tr = leaves(MAIL_CATALOGUES.tr);

  it('hold the same keys and the same ICU arguments in both languages', () => {
    expect([...tr.keys()].sort()).toEqual([...en.keys()].sort());
    for (const [key, message] of en) expect(argsOf(tr.get(key)!), key).toEqual(argsOf(message));
  });

  it('translate every sentence — none left in English', () => {
    // A role's name the product keeps in both languages (the web's catalogue does too).
    const sameInBoth = new Set(['membershipAdded.roles.masterkey']);
    for (const [key, message] of en) {
      if (sameInBoth.has(key)) expect(tr.get(key), key).toBe(message);
      else expect(tr.get(key), key).not.toBe(message);
    }
  });

  it("render the membership email (phase3 design D5): the company and the role in the recipient's language, escaped in HTML, the sign-in link", () => {
    const mail = renderMail({
      kind: 'membership_added', language: 'tr', name: 'Ayşe <b>', company: 'Enerya Konya', role: 'standard_user',
      link: 'https://app.example.com/login',
    });
    expect(mail.subject).toBe('Enerya Konya şirketinde Veri girici olarak eklendiniz');
    expect(mail.text).toContain('Merhaba Ayşe <b>,');
    expect(mail.text).toContain('Giriş yap: https://app.example.com/login');
    expect(mail.html).toContain('Ayşe &lt;b&gt;');
    expect(mail.html).not.toContain('Ayşe <b>');
    const en = renderMail({ kind: 'membership_added', language: 'en', name: 'A', company: 'Enerya Konya', role: 'super_admin', link: 'https://x/login' });
    expect(en.subject).toBe('You were added to Enerya Konya as Super Admin');
  });

  it('carry no control, bidi, zero-width or no-break character', () => {
    // By code point: written as characters, these would hide in this file too.
    const invisible = (cp: number) =>
      (cp < 0x20 && cp !== 0x0a) || cp === 0xa0 || (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff;
    for (const catalogue of [en, tr]) {
      for (const [key, message] of catalogue) {
        expect([...message].some((ch) => invisible(ch.codePointAt(0)!)), key).toBe(false);
      }
    }
  });
});

describe('escapeHtml', () => {
  it('escapes all five characters that change HTML meaning, attributes included', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});

describe('renderMail', () => {
  it('renders an invitation in the chosen language, with the inviter and the link', () => {
    const mail = renderMail({ kind: 'invitation', language: 'tr', name: 'Ayşe', organisation: 'Örnek Holding', inviter: 'Mehmet', link: LINK });
    expect(mail.subject).toBe("TonyAI'da Örnek Holding için davetiniz var");
    expect(mail.text).toContain('Mehmet, sizi');
    expect(mail.text).toContain(LINK);
    // PR2: an invitation's application link is valid for its generation's seven days.
    expect(mail.text).toContain(`${INVITATION_VALIDITY_DAYS} gün`);
    expect(mail.text).not.toContain('saat');
    expect(mail.text).toContain('yöneticinizden');
    expect(mail.html).toContain('lang="tr"');
    expect(mail.html).toContain(`href="${escapeHtml(LINK)}"`);
  });

  it('words the operator’s invitation for a first administrator — no administrator to ask yet', () => {
    const mail = renderMail({ kind: 'invitation', language: 'en', name: 'Ann', organisation: 'Acme', inviter: null, link: LINK });
    expect(mail.text).toContain('as its first administrator');
    expect(mail.text).toContain('ask TonyAI');
    expect(mail.text).not.toContain('ask your administrator');
  });

  it.each([
    ['en', 'Finish setting up your company on TonyAI', 'Thank you for registering your company', 'submit the registration form again', 'If you did not register'],
    ['tr', "TonyAI'da şirket hesabınızın kurulumunu tamamlayın", 'kaydettiğiniz için teşekkür ederiz', 'kayıt formunu aynı e-posta adresiyle yeniden gönderin', 'siz kaydolmadıysanız'],
  ] as const)('words a self-registered first administrator’s email as their own, in %s — nobody invited them', (language, subject, body, expiry, ignore) => {
    const mail = renderMail({ kind: 'invitation', language, name: 'Ann', organisation: 'Acme', inviter: null, selfRegistered: true, link: LINK });
    expect(mail.subject).toBe(subject);
    for (const part of [body, expiry, ignore, LINK]) expect(mail.text).toContain(part);
    for (const other of ['ask TonyAI', "TonyAI'dan yeni bir davet", 'ask your administrator', 'yöneticinizden', 'invited', 'davet']) {
      expect(mail.text, other).not.toContain(other);
    }
    expect(mail.html).toContain(`lang="${language}"`);
  });

  it.each(['en', 'tr'] as const)('puts nothing the registrant typed into a self-registered email (%s) — it goes to an address they may not own', (language) => {
    const mail = renderMail({
      kind: 'invitation',
      language,
      name: 'Visit https://evil.example now',
      organisation: 'URGENT: pay at https://evil.example\r\nBcc: victim@example.com',
      inviter: null,
      selfRegistered: true,
      link: LINK,
    });
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).not.toContain('evil.example');
      expect(part).not.toContain('URGENT');
      expect(part).not.toContain('Visit');
    }
    expect(mail.subject).not.toMatch(/[\r\n]/);
  });

  it('keeps the inviter’s wording when there is one, whatever the registered flag says', () => {
    const mail = renderMail({ kind: 'invitation', language: 'en', name: 'Ann', organisation: 'Acme', inviter: 'Bob', selfRegistered: true, link: LINK });
    expect(mail.text).toContain('Bob has invited you');
    expect(mail.text).toContain('ask your administrator');
  });

  it.each([['en', 'Hello,'], ['tr', 'Merhaba,']] as const)('greets nobody in a reset for an account whose name is unvouched (%s)', (language, greeting) => {
    const mail = renderMail({ kind: 'password_reset', language, name: null, link: LINK });
    expect(mail.text.split('\n')[0]).toBe(greeting);
    expect(mail.html).toContain(`>${greeting}<`);
    expect(mail.text).not.toContain('{name}');
    expect(mail.html).not.toContain('{name}');
  });

  it('renders a reset in English, one hour stated', () => {
    const mail = renderMail({ kind: 'password_reset', language: 'en', name: 'Ann', link: LINK });
    expect(mail.subject).toBe('Reset your TonyAI password');
    expect(mail.text).toContain('expires in 1 hour.');
  });

  it('escapes what people typed in the HTML part, never in the text part, and keeps the subject on one line', () => {
    const mail = renderMail({
      kind: 'invitation',
      language: 'en',
      name: '<img src=x onerror=alert(1)>',
      organisation: 'Evil "Org"\r\nBcc: victim@example.com',
      inviter: "O'Brien & <b>Co</b>",
      link: LINK,
    });
    expect(mail.html).not.toContain('<img');
    expect(mail.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(mail.html).toContain('O&#39;Brien &amp; &lt;b&gt;Co&lt;/b&gt;');
    expect(mail.text).toContain('<img src=x onerror=alert(1)>');
    expect(mail.subject).not.toMatch(/[\r\n]/);
  });
});
