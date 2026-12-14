import { MAIL_FROM_ADDRESS } from '../mail/config.js';
import { DATA_SOURCE_NOTE, escapeHtml, LOGO_URL, OutreachTemplateError, SITE_URL } from './email-template.js';

/**
 * PROJEKT (tylko podgląd): trzy warianty e-maila „Claim your business profile”.
 * Moduł NIE jest podłączony do wysyłki ani AUTO MODE: nic z send-service / automation go nie importuje.
 * Po wyborze wariantu trzeba go dopiero wpiąć w szablon, przegląd prawny i odcisk szablonu.
 *
 * Zasady jak w email-template.ts: układ tabelaryczny (Outlook), wyłącznie fonty systemowe (bez zdalnych
 * fontów – IP odbiorcy), każda wartość dynamiczna escapowana, przycisk VML dla Outlooka, układ „hybrydowy”
 * (max-width), więc działa na telefonie także wtedy, gdy klient poczty wytnie media queries.
 */

export type ClaimVariant = 'A' | 'B' | 'C';

export interface ClaimEmailInput {
  companyName: string;
  /** Branża czytelna dla człowieka, np. „Plumbing & Heating”. Pusta → wiersz pominięty. */
  category?: string | null;
  /** Miasto / lokalizacja. Pusta → wiersz pominięty. */
  city?: string | null;
  /** Strona WWW firmy (http/https). Pusta → wiersz pominięty. */
  website?: string | null;
  /** Strona firmy na Facebooku (facebook.com). Pusta → wiersz pominięty. */
  facebookUrl?: string | null;
  /** Bezpieczny, jednorazowy link do procesu „Claim your business” (HTTPS). */
  claimUrl: string;
  /** Indywidualny link wypisu (HTTPS albo mailto: na adres LINKARO). */
  unsubscribeUrl: string;
  /** Adres pocztowy nadawcy – wymagany przed wysyłką (dane firmy LINKARO). */
  postalAddress: string;
  /** Podpis osoby (wariant B). */
  senderName?: string | null;
  logoSrc?: string;
}

export interface RenderedClaimEmail {
  variant: ClaimVariant;
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

const MAX_NAME = 120;
const MAX_FIELD = 120;

const C = {
  navy: '#121a30',
  navySoft: '#1c2643',
  ink: '#262b38',
  heading: '#141b2f',
  muted: '#6b7080',
  faint: '#9a9fae',
  line: '#e8e2da',
  ivory: '#f6f3ee',
  cream: '#fbf8f4',
  rose: '#c08670',
  roseDeep: '#a86d58',
  roseLight: '#e2b4a0',
  roseTint: '#f6ebe5',
} as const;

const F = {
  serif: "Georgia,'Times New Roman',Times,serif",
  sans: "'Segoe UI','Helvetica Neue',Helvetica,Arial,sans-serif",
} as const;

// ---------- walidacja i przygotowanie danych ----------

function cleanText(value: string | null | undefined, label: string, max = MAX_FIELD): string | null {
  if (value == null) return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (trimmed === '') return null;
  if (trimmed.length > max || /[\r\n]/.test(value.trim())) throw new OutreachTemplateError(`${label}: zbyt długie lub zawiera nową linię`);
  return trimmed;
}

function parseUrl(value: string, label: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new OutreachTemplateError(`${label}: niepoprawny adres URL`);
  }
}

function requireHttps(value: string, label: string): string {
  if (parseUrl(value, label).protocol !== 'https:') throw new OutreachTemplateError(`${label}: wymagany HTTPS`);
  return value;
}

function checkUnsubscribe(value: string): string {
  if (value.startsWith('mailto:')) {
    if (value.slice(7).split('?')[0] !== MAIL_FROM_ADDRESS) throw new OutreachTemplateError('unsubscribeUrl: mailto tylko na adres LINKARO');
    return value;
  }
  return requireHttps(value, 'unsubscribeUrl');
}

/** Strona WWW pokazywana jako sam host + ścieżka (bez protokołu i „www.”), nie jako link – to nie nasza strona. */
function displayWebsite(value: string | null | undefined): string | null {
  const v = cleanText(value, 'website', 300);
  if (!v) return null;
  const url = parseUrl(/^https?:\/\//i.test(v) ? v : `https://${v}`, 'website');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new OutreachTemplateError('website: tylko http/https');
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  return `${url.hostname.replace(/^www\./, '')}${path}`;
}

function displayFacebook(value: string | null | undefined): string | null {
  const v = cleanText(value, 'facebookUrl', 300);
  if (!v) return null;
  const url = parseUrl(/^https?:\/\//i.test(v) ? v : `https://${v}`, 'facebookUrl');
  if (!/(^|\.)facebook\.com$/i.test(url.hostname)) throw new OutreachTemplateError('facebookUrl: tylko facebook.com');
  const id = url.searchParams.get('id');
  const path = url.pathname.replace(/\/$/, '');
  return `facebook.com${path === '/profile.php' && id ? `/profile.php?id=${id}` : path}`;
}

interface Prepared {
  name: string;
  category: string | null;
  city: string | null;
  website: string | null;
  facebook: string | null;
  claimUrl: string;
  unsubscribeUrl: string;
  postalAddress: string;
  senderName: string | null;
  logoSrc: string;
}

function prepare(input: ClaimEmailInput): Prepared {
  const name = cleanText(input.companyName, 'companyName', MAX_NAME);
  if (!name) throw new OutreachTemplateError('companyName: pusta');
  const postalAddress = cleanText(input.postalAddress, 'postalAddress', 200);
  if (!postalAddress) throw new OutreachTemplateError('postalAddress: wymagany adres nadawcy');
  const logoSrc = input.logoSrc ?? LOGO_URL;
  if (!logoSrc.startsWith('cid:') && !logoSrc.startsWith('data:image/png;base64,')) requireHttps(logoSrc, 'logoSrc');
  return {
    name,
    category: cleanText(input.category, 'category'),
    city: cleanText(input.city, 'city'),
    website: displayWebsite(input.website),
    facebook: displayFacebook(input.facebookUrl),
    claimUrl: requireHttps(input.claimUrl, 'claimUrl'),
    unsubscribeUrl: checkUnsubscribe(input.unsubscribeUrl),
    postalAddress,
    senderName: cleanText(input.senderName, 'senderName', 80),
    logoSrc,
  };
}

// ---------- wspólna treść (jedno źródło tekstu dla wszystkich wariantów) ----------

const COPY = {
  headline: 'We found your business.',
  found: 'We found your business while building LINKARO, our UK business directory.',
  accurate: 'We’d like to make sure the information customers see about your business is accurate.',
  question: 'Is this your business?',
  cta: 'Claim your business profile',
  afterClaim:
    'Once claimed, you can review and correct your details, add your services, website, Facebook and Instagram, update contact details and choose how customers reach you.',
  reassurance: 'No obligation. You stay in control of the information shown on your profile.',
} as const;

const e = escapeHtml;

function cardRows(p: Prepared): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  if (p.category) rows.push({ label: 'Category', value: p.category });
  if (p.city) rows.push({ label: 'Location', value: p.city });
  if (p.website) rows.push({ label: 'Website', value: p.website });
  if (p.facebook) rows.push({ label: 'Facebook', value: p.facebook });
  return rows;
}

/** Wartości w karcie nie mogą być auto-linkowane przez Gmail/iOS: wstawiamy zero-width joiner przed kropkami. */
const noAutoLink = (escaped: string) => escaped.replace(/\./g, '&#8203;.');

function preheaderHtml(text: string): string {
  return `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:transparent;">${e(text)}${'&#8204;&nbsp;'.repeat(60)}</div>`;
}

function button(href: string, label: string, opts: { bg: string; bgImage?: string; color: string; radius: number; width: number; font: string; shadow?: string }): string {
  const h = e(href);
  const arc = Math.round((opts.radius / 52) * 100);
  return `<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${h}" style="height:52px;v-text-anchor:middle;width:${opts.width}px;" arcsize="${arc}%" stroke="f" fillcolor="${opts.bg}"><w:anchorlock/><center style="color:${opts.color};font-family:Arial,sans-serif;font-size:14px;font-weight:bold;letter-spacing:1.5px;">${e(label.toUpperCase())}</center></v:roundrect><![endif]-->
<!--[if !mso]><!--><a class="cta" href="${h}" target="_blank" rel="noopener" style="display:inline-block;padding:18px 34px;font-family:${opts.font};font-size:14px;font-weight:700;line-height:16px;letter-spacing:1.6px;text-transform:uppercase;color:${opts.color};text-decoration:none;border-radius:${opts.radius}px;background-color:${opts.bg};${opts.bgImage ? `background-image:${opts.bgImage};` : ''}${opts.shadow ? `box-shadow:${opts.shadow};` : ''}">${e(label)}</a><!--<![endif]-->`;
}

function shell(opts: { title: string; preheader: string; bodyBg: string; css: string; content: string }): string {
  return `<!DOCTYPE html>
<html lang="en-GB" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,address=no,email=no,date=no,url=no">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${e(opts.title)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>
  body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
  table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
  img { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
  a[x-apple-data-detectors] { color: inherit !important; text-decoration: none !important; }
  .cta { transition: opacity .2s ease, transform .2s ease; }
  .cta:hover { opacity: .92; }
${opts.css}
</style>
</head>
<body style="margin:0;padding:0;width:100%;background-color:${opts.bodyBg};">
${preheaderHtml(opts.preheader)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${opts.bodyBg}" style="background-color:${opts.bodyBg};">
  <tr>
    <td align="center" style="padding:0;">
      <!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;margin:0 auto;">
${opts.content}
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td>
  </tr>
</table>
</body>
</html>`;
}

function footer(p: Prepared, tone: { text: string; link: string; brand: string; rule: string }): string {
  const mailto = e(`mailto:${MAIL_FROM_ADDRESS}`);
  return `        <tr>
          <td class="px" align="center" style="padding:36px 40px 48px;font-family:${F.sans};font-size:12px;line-height:1.75;color:${tone.text};text-align:center;">
            <p style="margin:0 0 2px;font-size:12px;font-weight:700;letter-spacing:4px;color:${tone.brand};">LINKARO</p>
            <p style="margin:0 0 20px;font-size:11px;letter-spacing:1.6px;text-transform:uppercase;color:${tone.text};">UK Business Directory</p>
            <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto 20px;"><tr><td width="32" height="1" bgcolor="${tone.rule}" style="width:32px;height:1px;line-height:1px;font-size:0;background-color:${tone.rule};">&nbsp;</td></tr></table>
            <p style="margin:0 0 14px;">${e(DATA_SOURCE_NOTE)}</p>
            <p style="margin:0 0 14px;">${e(p.postalAddress)}<br><a href="${mailto}" style="color:${tone.link};text-decoration:none;">${e(MAIL_FROM_ADDRESS)}</a>&nbsp;&nbsp;&middot;&nbsp;&nbsp;<a href="${e(SITE_URL)}" style="color:${tone.link};text-decoration:none;">linkaro.co.uk</a></p>
            <p style="margin:0;">Not your business, or prefer not to hear from us? <a href="${e(p.unsubscribeUrl)}" style="color:${tone.link};text-decoration:underline;">Unsubscribe</a> or reply &ldquo;Unsubscribe&rdquo;.</p>
          </td>
        </tr>`;
}

function textFooter(p: Prepared): string[] {
  return [
    '---',
    'LINKARO',
    'UK Business Directory',
    '',
    DATA_SOURCE_NOTE,
    p.postalAddress,
    `${MAIL_FROM_ADDRESS} · linkaro.co.uk`,
    `Unsubscribe: ${p.unsubscribeUrl} (or reply "Unsubscribe")`,
  ];
}

function textCard(p: Prepared): string[] {
  return [`  ${p.name}`, ...cardRows(p).map((r) => `  ${r.label}: ${r.value}`)];
}

// ---------- A. Premium / minimalistyczny ----------

function renderA(p: Prepared): RenderedClaimEmail {
  const subject = `${p.name} – is this your business?`;
  const preheader = 'Review the LINKARO profile we prepared for your business.';
  const rows = cardRows(p)
    .map(
      (r) => `                    <tr>
                      <td class="lbl" width="96" valign="top" style="width:96px;padding:10px 0 0;font-family:${F.sans};font-size:11px;line-height:18px;letter-spacing:1.4px;text-transform:uppercase;color:${C.faint};">${e(r.label)}</td>
                      <td valign="top" style="padding:10px 0 0;font-family:${F.sans};font-size:15px;line-height:20px;color:${C.ink};">${noAutoLink(e(r.value))}</td>
                    </tr>`,
    )
    .join('\n');

  const content = `        <tr>
          <td class="px" align="center" style="padding:56px 40px 40px;">
            <a href="${e(SITE_URL)}" style="text-decoration:none;"><img src="${e(p.logoSrc)}" width="168" height="49" alt="LINKARO – UK Business Directory" style="display:block;width:168px;height:auto;margin:0 auto;border:0;"></a>
          </td>
        </tr>
        <tr>
          <td class="pad-a" bgcolor="#ffffff" style="padding:60px 56px 56px;background-color:#ffffff;border:1px solid ${C.line};border-radius:4px;">
            <h1 class="h1" style="margin:0 0 28px;font-family:${F.serif};font-size:40px;line-height:46px;font-weight:400;letter-spacing:-0.5px;color:${C.heading};">${e(COPY.headline)}</h1>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 36px;">
              <tr>
                <td width="2" bgcolor="${C.rose}" style="width:2px;background-color:${C.rose};font-size:0;line-height:0;">&nbsp;</td>
                <td style="padding:4px 0 6px 24px;">
                  <p style="margin:0 0 6px;font-family:${F.sans};font-size:11px;line-height:16px;letter-spacing:2px;text-transform:uppercase;color:${C.rose};">Business profile</p>
                  <p class="biz" style="margin:0;font-family:${F.serif};font-size:24px;line-height:31px;color:${C.heading};">${e(p.name)}</p>
                  <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 0;">
${rows}
                  </table>
                </td>
              </tr>
            </table>
            <p style="margin:0 0 16px;font-family:${F.sans};font-size:16px;line-height:27px;color:${C.ink};">${e(COPY.found)}</p>
            <p style="margin:0 0 40px;font-family:${F.sans};font-size:16px;line-height:27px;color:${C.ink};">${e(COPY.accurate)}</p>
            <p style="margin:0 0 20px;font-family:${F.serif};font-size:22px;line-height:30px;color:${C.heading};">${e(COPY.question)}</p>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" class="btn-wrap" style="margin:0 0 40px;"><tr><td>
${button(p.claimUrl, COPY.cta, { bg: C.navy, color: '#ffffff', radius: 2, width: 320, font: F.sans })}
            </td></tr></table>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="1" bgcolor="${C.line}" style="height:1px;line-height:1px;font-size:0;background-color:${C.line};">&nbsp;</td></tr></table>
            <p style="margin:28px 0 12px;font-family:${F.sans};font-size:14px;line-height:23px;color:${C.muted};">${e(COPY.afterClaim)}</p>
            <p style="margin:0;font-family:${F.sans};font-size:14px;line-height:23px;color:${C.muted};">${e(COPY.reassurance)}</p>
          </td>
        </tr>
${footer(p, { text: C.faint, link: C.roseDeep, brand: C.heading, rule: C.roseLight })}`;

  const css = `  @media only screen and (max-width: 620px) {
    .px { padding-left: 24px !important; padding-right: 24px !important; }
    .pad-a { padding: 44px 26px 40px !important; border-left: 0 !important; border-right: 0 !important; border-radius: 0 !important; }
    .h1 { font-size: 32px !important; line-height: 38px !important; }
    .biz { font-size: 21px !important; line-height: 28px !important; }
    .lbl { width: 84px !important; }
    .btn-wrap, .btn-wrap td { width: 100% !important; }
    .cta { display: block !important; text-align: center !important; padding: 18px 16px !important; }
  }`;

  const html = shell({ title: subject, preheader, bodyBg: C.ivory, css, content });
  const text = [
    COPY.headline,
    '',
    ...textCard(p),
    '',
    COPY.found,
    COPY.accurate,
    '',
    COPY.question,
    `${COPY.cta}: ${p.claimUrl}`,
    '',
    COPY.afterClaim,
    COPY.reassurance,
    '',
    ...textFooter(p),
  ].join('\n');
  return { variant: 'A', subject, preheader, html, text };
}

// ---------- B. Friendly local business ----------

function initials(name: string): string {
  const words = name
    .replace(/\b(ltd|limited|llp|plc|co|and|&)\b\.?/gi, ' ')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const [first = name, second] = words;
  const letters = (second ? `${first.charAt(0)}${second.charAt(0)}` : first.slice(0, 2)).toUpperCase();
  return letters || 'L';
}

function renderB(p: Prepared): RenderedClaimEmail {
  const where = p.city ? ` in ${p.city}` : '';
  const subject = `We’ve added ${p.name} to LINKARO – can you check it?`;
  const preheader = `A quick look at your business profile${where} – it takes a minute to check.`;
  const meta = [p.category, p.city].filter((v): v is string => Boolean(v)).map((v) => e(v)).join('&nbsp;&nbsp;&middot;&nbsp;&nbsp;');
  const links = [p.website, p.facebook]
    .filter((v): v is string => Boolean(v))
    .map(
      (v) =>
        `<span style="display:inline-block;margin:8px 6px 0 0;padding:6px 12px;border-radius:999px;background-color:#ffffff;border:1px solid ${C.line};font-family:${F.sans};font-size:13px;line-height:16px;color:${C.ink};">${noAutoLink(e(v))}</span>`,
    )
    .join('');
  const signer = p.senderName ? e(p.senderName) : 'The LINKARO team';

  const content = `        <tr>
          <td class="px" bgcolor="${C.navy}" style="padding:36px 44px 84px;background-color:${C.navy};border-radius:0 0 28px 28px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td valign="middle"><a href="${e(SITE_URL)}" style="text-decoration:none;"><img src="${e(p.logoSrc)}" width="150" height="43" alt="LINKARO – UK Business Directory" style="display:block;width:150px;height:auto;border:0;"></a></td>
                ${p.city ? `<td valign="middle" align="right" class="hide-sm" style="font-family:${F.sans};font-size:12px;line-height:16px;letter-spacing:1px;color:${C.roseLight};">Local businesses &middot; ${e(p.city)}</td>` : ''}
              </tr>
            </table>
            <h1 class="h1" style="margin:52px 0 0;font-family:${F.sans};font-size:34px;line-height:41px;font-weight:700;letter-spacing:-0.6px;color:#ffffff;">${e(COPY.headline)}</h1>
          </td>
        </tr>
        <tr>
          <td class="px" style="padding:0 28px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:-56px;">
              <tr>
                <td class="card-b" bgcolor="${C.cream}" style="padding:28px;background-color:${C.cream};border-radius:20px;border:1px solid ${C.line};box-shadow:0 14px 40px rgba(18,26,48,0.18);">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                    <tr>
                      <td width="60" valign="top" style="width:60px;padding:0 16px 0 0;">
                        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="56" height="56" align="center" valign="middle" bgcolor="${C.rose}" style="width:56px;height:56px;border-radius:16px;background-color:${C.rose};background-image:linear-gradient(135deg,${C.roseLight} 0%,${C.rose} 100%);font-family:${F.sans};font-size:20px;font-weight:700;color:${C.navy};">${e(initials(p.name))}</td></tr></table>
                      </td>
                      <td valign="middle">
                        <p class="biz" style="margin:0;font-family:${F.sans};font-size:21px;line-height:27px;font-weight:700;color:${C.heading};">${e(p.name)}</p>
                        ${meta ? `<p style="margin:4px 0 0;font-family:${F.sans};font-size:14px;line-height:20px;color:${C.muted};">${meta}</p>` : ''}
                      </td>
                    </tr>
                  </table>
                  ${links ? `<div style="margin:10px 0 0;">${links}</div>` : ''}
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td class="px" style="padding:40px 44px 8px;">
            <p style="margin:0 0 18px;font-family:${F.sans};font-size:17px;line-height:28px;color:${C.ink};">Hello,</p>
            <p style="margin:0 0 18px;font-family:${F.sans};font-size:17px;line-height:28px;color:${C.ink};">${e(COPY.found)} ${e(COPY.accurate)}</p>
            <p style="margin:0 0 26px;font-family:${F.sans};font-size:20px;line-height:28px;font-weight:700;color:${C.heading};">${e(COPY.question)}</p>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" class="btn-wrap" style="margin:0 0 30px;"><tr><td>
${button(p.claimUrl, COPY.cta, { bg: C.rose, bgImage: `linear-gradient(135deg,${C.roseLight} 0%,${C.rose} 100%)`, color: C.navy, radius: 999, width: 330, font: F.sans, shadow: '0 8px 22px rgba(192,134,112,0.40)' })}
            </td></tr></table>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 30px;">
              <tr><td bgcolor="${C.roseTint}" style="padding:18px 22px;background-color:${C.roseTint};border-radius:14px;font-family:${F.sans};font-size:15px;line-height:24px;color:${C.ink};">${e(COPY.afterClaim)}</td></tr>
            </table>
            <p style="margin:0 0 30px;font-family:${F.sans};font-size:15px;line-height:24px;color:${C.muted};">${e(COPY.reassurance)}</p>
            <p style="margin:0;font-family:${F.sans};font-size:16px;line-height:26px;color:${C.ink};">Thanks,<br><strong style="color:${C.heading};">${signer}</strong><br><span style="color:${C.muted};font-size:14px;">LINKARO</span></p>
          </td>
        </tr>
${footer(p, { text: C.faint, link: C.roseDeep, brand: C.heading, rule: C.roseLight })}`;

  const css = `  @media only screen and (max-width: 620px) {
    .px { padding-left: 22px !important; padding-right: 22px !important; }
    .card-b { padding: 22px !important; }
    .h1 { font-size: 29px !important; line-height: 35px !important; margin-top: 40px !important; }
    .biz { font-size: 19px !important; line-height: 25px !important; }
    .hide-sm { display: none !important; }
    .btn-wrap, .btn-wrap td { width: 100% !important; }
    .cta { display: block !important; text-align: center !important; padding: 18px 16px !important; }
  }`;

  const html = shell({ title: subject, preheader, bodyBg: '#ffffff', css, content });
  const text = [
    COPY.headline,
    '',
    ...textCard(p),
    '',
    'Hello,',
    '',
    `${COPY.found} ${COPY.accurate}`,
    '',
    COPY.question,
    `${COPY.cta}: ${p.claimUrl}`,
    '',
    COPY.afterClaim,
    '',
    COPY.reassurance,
    '',
    'Thanks,',
    p.senderName ?? 'The LINKARO team',
    'LINKARO',
    '',
    ...textFooter(p),
  ].join('\n');
  return { variant: 'B', subject, preheader, html, text };
}

// ---------- C. Very short / high-conversion ----------

function renderC(p: Prepared): RenderedClaimEmail {
  const subject = `Is this your business? ${p.name}`;
  const preheader = 'Claim your LINKARO business profile and check your details.';
  const sub = [p.category, p.city].filter((v): v is string => Boolean(v)).map((v) => e(v)).join('&nbsp;&middot;&nbsp;');
  const online = [p.website, p.facebook].filter((v): v is string => Boolean(v)).map((v) => `<span style="white-space:nowrap;">${noAutoLink(e(v))}</span>`)
    .join(' &nbsp;&middot;&nbsp; ');

  const content = `        <tr>
          <td class="px" align="center" style="padding:44px 24px 28px;">
            <a href="${e(SITE_URL)}" style="text-decoration:none;"><img src="${e(p.logoSrc)}" width="150" height="43" alt="LINKARO – UK Business Directory" style="display:block;width:150px;height:auto;margin:0 auto;border:0;"></a>
          </td>
        </tr>
        <tr>
          <td class="px" style="padding:0 24px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td class="pad-c" align="center" bgcolor="#ffffff" style="padding:48px 44px 44px;background-color:#ffffff;border-radius:18px;text-align:center;">
                  <h1 class="h1" style="margin:0 0 30px;font-family:${F.sans};font-size:30px;line-height:36px;font-weight:700;letter-spacing:-0.5px;color:${C.heading};">${e(COPY.headline)}</h1>
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px;">
                    <tr>
                      <td align="center" bgcolor="${C.ivory}" style="padding:24px 20px;background-color:${C.ivory};border-radius:12px;border-top:3px solid ${C.rose};">
                        <p class="biz" style="margin:0;font-family:${F.serif};font-size:22px;line-height:29px;color:${C.heading};">${e(p.name)}</p>
                        ${sub ? `<p style="margin:6px 0 0;font-family:${F.sans};font-size:14px;line-height:20px;color:${C.muted};">${sub}</p>` : ''}
                        ${online ? `<p style="margin:6px 0 0;font-family:${F.sans};font-size:13px;line-height:20px;color:${C.faint};">${online}</p>` : ''}
                      </td>
                    </tr>
                  </table>
                  <p style="margin:0 0 26px;font-family:${F.sans};font-size:16px;line-height:26px;color:${C.ink};">We found it while building LINKARO, our UK business directory, and want to make sure customers see accurate details. <strong style="color:${C.heading};">${e(COPY.question)}</strong></p>
                  <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" class="btn-wrap" style="margin:0 auto 22px;"><tr><td>
${button(p.claimUrl, COPY.cta, { bg: C.rose, bgImage: `linear-gradient(135deg,${C.roseLight} 0%,${C.rose} 100%)`, color: C.navy, radius: 10, width: 330, font: F.sans })}
                  </td></tr></table>
                  <p style="margin:0;font-family:${F.sans};font-size:13px;line-height:21px;color:${C.muted};">${e(COPY.reassurance)}</p>
                </td>
              </tr>
            </table>
          </td>
        </tr>
${footer(p, { text: '#aab0c2', link: C.roseLight, brand: '#ffffff', rule: C.rose })}`;

  const css = `  @media only screen and (max-width: 620px) {
    .px { padding-left: 16px !important; padding-right: 16px !important; }
    .pad-c { padding: 38px 22px 34px !important; }
    .h1 { font-size: 26px !important; line-height: 32px !important; }
    .biz { font-size: 20px !important; line-height: 26px !important; }
    .btn-wrap, .btn-wrap td { width: 100% !important; }
    .cta { display: block !important; text-align: center !important; padding: 18px 12px !important; }
  }`;

  const html = shell({ title: subject, preheader, bodyBg: C.navy, css, content });
  const text = [
    COPY.headline,
    '',
    ...textCard(p),
    '',
    `We found it while building LINKARO, our UK business directory, and want to make sure customers see accurate details. ${COPY.question}`,
    '',
    `${COPY.cta}: ${p.claimUrl}`,
    '',
    COPY.reassurance,
    '',
    ...textFooter(p),
  ].join('\n');
  return { variant: 'C', subject, preheader, html, text };
}

const RENDERERS: Record<ClaimVariant, (p: Prepared) => RenderedClaimEmail> = { A: renderA, B: renderB, C: renderC };

export function renderClaimEmail(variant: ClaimVariant, input: ClaimEmailInput): RenderedClaimEmail {
  return RENDERERS[variant](prepare(input));
}
