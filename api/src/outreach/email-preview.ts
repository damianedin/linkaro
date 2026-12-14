import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIL_FROM_ADDRESS, MAIL_FROM_NAME, MAIL_REPLY_TO } from '../mail/config.js';
import { renderOutreachEmail } from './email-template.js';
import { DEFAULT_TEMPLATE_CONTENT } from './template-content.js';

/**
 * Generuje PODGLĄD (nic nie wysyła). Adresy linków są oznaczone jako próbne.
 * Wynik: C:/example/linkaro-source\outreach\preview\ – do otwarcia w przeglądarce.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '../../../outreach/preview');

const rendered = renderOutreachEmail({
  companyName: 'Example Business Ltd',
  registerUrl: 'https://linkaro.co.uk/',
  unsubscribeUrl: 'https://linkaro.co.uk/unsubscribe/PREVIEW-TOKEN',
  content: DEFAULT_TEMPLATE_CONTENT,
});

const headerBlock = `<div style="font-family:Arial,sans-serif;font-size:13px;background:#1f1b18;color:#f4efea;padding:12px 16px;line-height:1.6">
<strong>PODGLĄD – nic nie zostało wysłane</strong><br>
From: ${MAIL_FROM_NAME} &lt;${MAIL_FROM_ADDRESS}&gt;<br>
Reply-To: ${MAIL_REPLY_TO}<br>
Subject: ${rendered.subject}<br>
Adresy linków są próbne (oznaczone w treści).
</div>`;

mkdirSync(outDir, { recursive: true });
writeFileSync(
  path.join(outDir, 'linkaro-outreach-preview.html'),
  rendered.html.replace(/<body[^>]*>/, (tag) => `${tag}\n${headerBlock}`),
);
writeFileSync(
  path.join(outDir, 'linkaro-outreach-preview.txt'),
  `From: ${MAIL_FROM_NAME} <${MAIL_FROM_ADDRESS}>\nReply-To: ${MAIL_REPLY_TO}\nSubject: ${rendered.subject}\n\n${rendered.text}\n`,
);
console.log(`Preview written to ${outDir}`);
