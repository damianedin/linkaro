import { createHash } from 'node:crypto';
import { MAIL_FROM_ADDRESS } from '../mail/config.js';
import { COMPANY_NAME_PLACEHOLDER, fillGreeting, type TemplateContent } from './template-content.js';

/**
 * Renderer uniwersalnego szablonu LINKARO. Treść (tekst) pochodzi z zatwierdzonej wersji szablonu;
 * układ tabelaryczny, stopka prawna i linki systemowe są stałe. Nic tu nie generuje tekstu przez AI.
 * Wiadomość NIE może zostać wysłana, dopóki LEGAL_RULES_APPROVED=false (kontrola PECR / UK GDPR).
 *
 * Układ oparty na tabelach (table-based): tylko on renderuje się przewidywalnie w Outlooku, Gmailu i na telefonach.
 */

export const LOGO_URL = 'https://linkaro.co.uk/assets/linkaro-logo.png';
export const SITE_URL = 'https://www.linkaro.co.uk';
const SITE_LABEL = 'www.linkaro.co.uk';
const MAX_COMPANY_NAME_LENGTH = 120;

/*
 * Trzy kroje, każdy z innej rodziny, wyłącznie systemowe: Gmail i Outlook ignorują fonty z sieci,
 * a pobieranie ich z Google Fonts ujawniałoby adres IP odbiorcy (UK GDPR).
 */
const FONT_HEADING = "'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif";
const FONT_BODY = "Georgia,'Times New Roman',Times,serif";
const FONT_CTA = "'Trebuchet MS','Lucida Grande','Segoe UI',Arial,sans-serif";
const FONT_SMALL = "'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif";

const NAVY = '#121a30';
const INK = '#262b38';
const HEADING = '#141b2f';
const ROSE = '#c08670';
const ROSE_LIGHT = '#e2b4a0';
const ROSE_BUTTON = '#d29f8a';
const FOOTER_TEXT = '#c7c2cc';
const FOOTER_LINK = '#e8c3b2';

export interface OutreachEmailInput {
  companyName: string;
  /** Link rejestracyjny generowany przez system (HTTPS). */
  registerUrl: string;
  /** Indywidualny link wypisu generowany przez system: HTTPS albo mailto: na adres LINKARO. */
  unsubscribeUrl: string;
  /** Zwalidowana treść zatwierdzonej wersji szablonu. */
  content: TemplateContent;
  /**
   * Źródło logo: domyślnie publiczny adres na linkaro.co.uk. Wysyłka podaje `cid:` (logo w załączniku,
   * widoczne także przy blokadzie zdalnych obrazów), podgląd w panelu podaje `data:` (CSP panelu).
   */
  logoSrc?: string;
  /**
   * Tło całej wiadomości (rozmyte zdjęcie ulicy). Wysyłka: `cid:`, podgląd: `data:`. Bez tła (albo gdy klient
   * poczty nie pokazuje obrazów tła) widać jednolity granat w tym samym odcieniu.
   */
  backgroundSrc?: string;
}

export const LOGO_CID = 'linkaro-logo@linkaro.co.uk';
export const BACKGROUND_CID = 'linkaro-background@linkaro.co.uk';
/** Tło na stronie LINKARO (HTTPS): Gmail pokazuje tło CSS tylko z adresu zdalnego, nie z załącznika cid:. */
export const BACKGROUND_URL = 'https://linkaro.co.uk/assets/linkaro-email-background.jpg';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export class OutreachTemplateError extends Error {}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function assertHttps(url: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new OutreachTemplateError(`${label}: niepoprawny adres URL`);
  }
  if (parsed.protocol !== 'https:') throw new OutreachTemplateError(`${label}: wymagany HTTPS`);
}

/** Nie wskazuje konkretnego rejestru: firmy w bazie pochodzą z różnych źródeł. */
export const DATA_SOURCE_NOTE =
  'We found your business contact details in publicly available business information. You are receiving this message because they relate to your business.';

/** Wypis: HTTPS (publiczna strona wypisu) albo mailto: wyłącznie na adres nadawcy LINKARO. */
function assertUnsubscribeUrl(url: string): void {
  if (url.startsWith('mailto:')) {
    const address = url.slice('mailto:'.length).split('?')[0];
    if (address !== MAIL_FROM_ADDRESS) throw new OutreachTemplateError('unsubscribeUrl: mailto tylko na adres LINKARO');
    return;
  }
  assertHttps(url, 'unsubscribeUrl');
}

function assertImageSrc(src: string, label: string, dataPrefix: string): void {
  if (src.startsWith('cid:') || src.startsWith(dataPrefix)) return;
  assertHttps(src, label);
}

/** Adres trafia też do CSS url('...') i atrybutów VML, więc odrzucamy znaki, które mogłyby je zamknąć. */
function assertCssSafe(src: string, label: string): void {
  if (/['"()\\\s<>]/.test(src)) throw new OutreachTemplateError(`${label}: niedozwolone znaki w adresie`);
}

function validateCompanyName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > MAX_COMPANY_NAME_LENGTH || /[\r\n]/.test(trimmed)) {
    throw new OutreachTemplateError('companyName: pusta, zbyt długa lub zawiera znaki nowej linii');
  }
  return trimmed;
}

const paragraph = (inner: string, margin = '0 0 20px') =>
  `<p style="margin:${margin};font-family:${FONT_BODY};font-size:17px;line-height:1.7;color:${INK};">${inner}</p>`;

export function renderOutreachEmail(input: OutreachEmailInput): RenderedEmail {
  const companyName = validateCompanyName(input.companyName);
  assertHttps(input.registerUrl, 'registerUrl');
  assertUnsubscribeUrl(input.unsubscribeUrl);
  const logoSrc = input.logoSrc ?? LOGO_URL;
  assertImageSrc(logoSrc, 'logoSrc', 'data:image/png;base64,');
  const backgroundSrc = input.backgroundSrc ?? null;
  if (backgroundSrc !== null) {
    assertImageSrc(backgroundSrc, 'backgroundSrc', 'data:image/jpeg;base64,');
    assertCssSafe(backgroundSrc, 'backgroundSrc');
  }
  const c = input.content;

  const greetingText = fillGreeting(c.greeting, companyName);
  const greetingHtml = fillGreeting(escapeHtml(c.greeting), escapeHtml(companyName));
  const register = escapeHtml(input.registerUrl);
  const unsubscribe = escapeHtml(input.unsubscribeUrl);
  const mailto = escapeHtml(`mailto:${MAIL_FROM_ADDRESS}`);
  const subject = c.subject;
  const signOffHtml = escapeHtml(c.signOff).split('\n').join('<br>');

  // Korzyści jako tabela z różowozłotym znacznikiem: wypunktowanie <ul> różnie wcina się w Outlooku i Gmailu.
  const benefitRows = c.benefits
    .map(
      (item) => `                <tr>
                  <td width="30" valign="top" style="width:30px;padding:0 0 12px;font-family:${FONT_CTA};font-size:16px;line-height:1.7;font-weight:700;color:${ROSE};">&#10003;</td>
                  <td valign="top" style="padding:0 0 12px;font-family:${FONT_BODY};font-size:17px;line-height:1.7;color:${INK};">${escapeHtml(item)}</td>
                </tr>`,
    )
    .join('\n');

  const bg = backgroundSrc === null ? null : escapeHtml(backgroundSrc);
  const outerBackground = bg
    ? ` background="${bg}" style="background-color:${NAVY};background-image:url('${bg}');background-size:cover;background-position:center center;background-repeat:no-repeat;"`
    : ` style="background-color:${NAVY};"`;
  const outlookBackground = bg
    ? `<!--[if gte mso 9]><v:background xmlns:v="urn:schemas-microsoft-com:vml" fill="t"><v:fill type="frame" src="${bg}" color="${NAVY}"/></v:background><![endif]-->`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en-GB" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
  body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
  a { color: ${ROSE}; }
  .cta-link:hover { filter: brightness(1.06); }
  @media only screen and (max-width: 620px) {
    .container { width: 100% !important; max-width: 100% !important; }
    .card { padding: 32px 24px 28px !important; }
    .px { padding-left: 20px !important; padding-right: 20px !important; }
    .cta-link { display: block !important; padding: 16px 20px !important; }
    .greeting { font-size: 22px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;width:100%;background-color:${NAVY};">
${outlookBackground}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${NAVY}"${outerBackground}>
  <tr>
    <td align="center" style="padding:40px 12px 36px;">
      <table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">
        <tr>
          <td align="center" class="px" style="padding:0 32px 30px;">
            <a href="${SITE_URL}" style="text-decoration:none;"><img src="${escapeHtml(logoSrc)}" width="260" height="75" alt="LINKARO – UK Business Directory" style="display:block;width:260px;max-width:75%;height:auto;margin:0 auto;border:0;"></a>
          </td>
        </tr>
        <tr>
          <td class="card" bgcolor="#ffffff" style="padding:44px 48px 40px;background-color:#ffffff;border-radius:16px;box-shadow:0 18px 50px rgba(0,0,0,0.35);">
            <h1 class="greeting" style="margin:0 0 14px;font-family:${FONT_HEADING};font-size:25px;line-height:1.3;font-weight:700;color:${HEADING};">${greetingHtml}</h1>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 26px;"><tr><td width="56" height="3" bgcolor="${ROSE}" style="width:56px;height:3px;line-height:3px;font-size:0;background-color:${ROSE};border-radius:2px;">&nbsp;</td></tr></table>
            ${paragraph(escapeHtml(c.intro))}
            ${paragraph(escapeHtml(c.benefitsLead), '0 0 14px')}
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;">
${benefitRows}
            </table>
            ${paragraph(escapeHtml(c.closing), '0 0 30px')}
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td align="center" style="padding:0 0 34px;">
                  <!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${register}" style="height:52px;v-text-anchor:middle;width:340px;" arcsize="50%" stroke="f" fillcolor="${ROSE_BUTTON}"><w:anchorlock/><center style="color:${HEADING};font-family:'Trebuchet MS',Arial,sans-serif;font-size:15px;font-weight:bold;letter-spacing:1px;">${escapeHtml(c.ctaLabel.toUpperCase())}</center></v:roundrect><![endif]-->
                  <!--[if !mso]><!-->
                  <a class="cta-link" href="${register}" target="_blank" rel="noopener" style="display:inline-block;padding:17px 38px;font-family:${FONT_CTA};font-size:15px;font-weight:700;line-height:1.2;letter-spacing:1.4px;text-transform:uppercase;color:${HEADING};text-decoration:none;border-radius:999px;background-color:${ROSE_BUTTON};background-image:linear-gradient(135deg,${ROSE_LIGHT} 0%,${ROSE} 100%);box-shadow:0 8px 22px rgba(192,134,112,0.45);">${escapeHtml(c.ctaLabel)}</a>
                  <!--<![endif]-->
                </td>
              </tr>
            </table>
            <p style="margin:0;font-family:${FONT_BODY};font-size:17px;line-height:1.7;color:${INK};">${signOffHtml}</p>
          </td>
        </tr>
        <tr>
          <td align="center" class="px" style="padding:30px 36px 8px;font-family:${FONT_SMALL};font-size:12px;line-height:1.7;color:${FOOTER_TEXT};text-align:center;">
            <p style="margin:0 0 16px;">${DATA_SOURCE_NOTE}</p>
            <p style="margin:0 0 4px;font-size:13px;font-weight:700;letter-spacing:3px;color:#ffffff;">LINKARO</p>
            <p style="margin:0;"><a href="${mailto}" style="color:${FOOTER_LINK};text-decoration:none;">${MAIL_FROM_ADDRESS}</a>&nbsp;&nbsp;&middot;&nbsp;&nbsp;<a href="${SITE_URL}" style="color:${FOOTER_LINK};text-decoration:none;">${SITE_LABEL}</a></p>
            <p style="margin:16px 0 0;"><a href="${unsubscribe}" style="color:${FOOTER_TEXT};text-decoration:underline;">Unsubscribe from future invitations</a> or simply reply with “Unsubscribe”.</p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;

  const text = [
    greetingText,
    '',
    c.intro,
    '',
    c.benefitsLead,
    ...c.benefits.map((item) => `- ${item}`),
    '',
    c.closing,
    input.registerUrl,
    '',
    c.signOff,
    '',
    '---',
    DATA_SOURCE_NOTE,
    '',
    'LINKARO',
    `${MAIL_FROM_ADDRESS} · ${SITE_LABEL}`,
    `Unsubscribe from future invitations: ${input.unsubscribeUrl} (or simply reply with "Unsubscribe")`,
  ].join('\n');

  return { subject, html, text };
}

export class NameCheckError extends OutreachTemplateError {}

/**
 * Kontrola tuż przed wysyłką (ręczną i AUTO MODE): powitanie w HTML i w wersji tekstowej musi zawierać
 * dokładnie nazwę firmy-adresata z bazy, a w wiadomości nie może zostać żaden znacznik {{...}}.
 * Chroni przed wysłaniem maila z cudzą nazwą, pustym powitaniem albo niewypełnionym szablonem.
 */
export function assertAddressedTo(email: RenderedEmail, companyName: string, content: TemplateContent): void {
  const name = companyName.trim();
  const greeting = fillGreeting(content.greeting, name);
  const problems: string[] = [];
  if (name === '') problems.push('brak nazwy firmy');
  if (!greeting.includes(name)) problems.push('powitanie nie zawiera nazwy firmy');
  if (!email.text.startsWith(`${greeting}\n`)) problems.push('wersja tekstowa nie zaczyna się od powitania z nazwą firmy');
  const greetingHtml = fillGreeting(escapeHtml(content.greeting), escapeHtml(name));
  const heading = email.html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/);
  if (!heading || heading[1] !== greetingHtml) problems.push('nagłówek HTML nie zawiera nazwy tej firmy');
  if ([email.subject, email.html, email.text].some((part) => /\{\{[^}]*\}\}/.test(part))) {
    problems.push('w treści został niewypełniony znacznik {{...}}');
  }
  if (problems.length > 0) {
    throw new NameCheckError(`Kontrola nazwy firmy nie przeszła (${name || 'brak nazwy'}): ${problems.join('; ')}`);
  }
}

/**
 * Odcisk palca treści szablonu (bez danych firmy): SHA-256 z wyrenderowanego tematu, HTML i tekstu
 * z zastępczą nazwą firmy. Zmiana dowolnego pola treści zmienia odcisk.
 */
export function templateFingerprint(content: TemplateContent): string {
  const rendered = renderOutreachEmail({
    companyName: COMPANY_NAME_PLACEHOLDER,
    registerUrl: `${SITE_URL}/`,
    unsubscribeUrl: `${SITE_URL}/unsubscribe/PLACEHOLDER-TOKEN`,
    content,
  });
  return createHash('sha256')
    .update(rendered.subject)
    .update('\n')
    .update(rendered.html)
    .update('\n')
    .update(rendered.text)
    .digest('hex');
}
