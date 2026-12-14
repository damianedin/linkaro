import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIL_FROM_ADDRESS, MAIL_FROM_NAME } from '../mail/config.js';
import { escapeHtml } from './email-template.js';
import { renderClaimEmail, type ClaimEmailInput, type ClaimVariant } from './claim-email-variants.js';

/**
 * PODGLĄD trzech wariantów e-maila „Claim your business profile”. Nic nie wysyła, nie dotyka bazy ani SMTP.
 * Wynik: C:/example/linkaro-source\outreach\preview\claim-variants\ (index.html = porównanie desktop / telefon).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '../../../outreach/preview/claim-variants');
const logoPath = path.resolve(here, '../../public/email-logo.png');
const logoSrc = `data:image/png;base64,${readFileSync(logoPath).toString('base64')}`;

const base = {
  claimUrl: 'https://linkaro.co.uk/claim/PREVIEW-TOKEN',
  unsubscribeUrl: 'https://linkaro.co.uk/unsubscribe/PREVIEW-TOKEN',
  postalAddress: '[Registered office address – awaiting LINKARO company details]',
  senderName: '[Sender name]',
  logoSrc,
};

const SAMPLES: Record<'full' | 'minimal', ClaimEmailInput> = {
  full: {
    ...base,
    companyName: 'Harrow & Sons Plumbing Ltd',
    category: 'Plumbing & Heating',
    city: 'Manchester',
    website: 'https://www.valplumbing.fictional/',
    facebookUrl: 'https://www.facebook.com/valplumbing',
  },
  minimal: { ...base, companyName: 'Bright Spark Electrical', city: 'Leeds' },
};

const VARIANTS: Array<{ id: ClaimVariant; name: string }> = [
  { id: 'A', name: 'Premium / minimal' },
  { id: 'B', name: 'Friendly local business' },
  { id: 'C', name: 'Very short / high-conversion' },
];

mkdirSync(outDir, { recursive: true });
const summary = new Map<ClaimVariant, { subject: string; preheader: string }>();

for (const v of VARIANTS) {
  for (const [sampleName, input] of Object.entries(SAMPLES)) {
    const r = renderClaimEmail(v.id, input);
    const file = `${v.id.toLowerCase()}-${sampleName}`;
    writeFileSync(path.join(outDir, `${file}.html`), r.html);
    writeFileSync(
      path.join(outDir, `${file}.txt`),
      `From: ${MAIL_FROM_NAME} <${MAIL_FROM_ADDRESS}>\nSubject: ${r.subject}\nPreheader: ${r.preheader}\n\n${r.text}\n`,
    );
    if (sampleName === 'full') summary.set(v.id, { subject: r.subject, preheader: r.preheader });
  }
}

const e = escapeHtml;
const sections = VARIANTS.map((v) => {
  const { subject, preheader } = summary.get(v.id) ?? { subject: '', preheader: '' };
  const id = v.id.toLowerCase();
  return `<section id="${id}">
  <header class="vh">
    <div><span class="tag">Variant ${v.id}</span><h2>${e(v.name)}</h2></div>
    <div class="inbox"><span class="from">LINKARO</span><span class="subj">${e(subject)}</span><span class="pre">${e(preheader)}</span></div>
    <nav class="sw" data-v="${id}"><button class="on" data-s="full">Full data</button><button data-s="minimal">Name + city only</button></nav>
  </header>
  <div class="frames">
    <figure><figcaption>Desktop · 640px</figcaption><iframe class="d" src="${id}-full.html" title="Variant ${v.id} desktop" loading="lazy"></iframe></figure>
    <figure><figcaption>Mobile · 375px</figcaption><div class="phone"><iframe class="m" src="${id}-full.html" title="Variant ${v.id} mobile" loading="lazy"></iframe></div></figure>
  </div>
  <p class="links">Open alone: <a href="${id}-full.html" target="_blank">HTML</a> · <a href="${id}-full.txt" target="_blank">plain text</a></p>
</section>`;
}).join('\n');

const index = `<!DOCTYPE html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LINKARO – Claim e-mail: 3 warianty (podgląd)</title>
<style>
  :root { --navy:#121a30; --rose:#c08670; --line:#e4ded6; --bg:#efebe5; }
  * { box-sizing:border-box; }
  body { margin:0; font:15px/1.5 'Segoe UI',system-ui,sans-serif; color:#1d2233; background:var(--bg); }
  .bar { position:sticky; top:0; z-index:5; background:var(--navy); color:#f2e9e4; padding:12px 24px; display:flex; flex-wrap:wrap; gap:8px 24px; align-items:center; }
  .bar strong { color:#fff; letter-spacing:.3px; }
  .bar a { color:#e2b4a0; text-decoration:none; margin-right:14px; }
  .bar a:hover { text-decoration:underline; }
  .warn { font-size:13px; opacity:.85; }
  main { max-width:1180px; margin:0 auto; padding:32px 20px 80px; }
  section { background:#fff; border:1px solid var(--line); border-radius:18px; padding:26px; margin:0 0 34px; }
  .vh { display:flex; flex-wrap:wrap; gap:16px 28px; align-items:flex-start; justify-content:space-between; margin-bottom:22px; }
  .tag { display:inline-block; font-size:11px; letter-spacing:2px; text-transform:uppercase; color:var(--rose); font-weight:700; }
  h2 { margin:2px 0 0; font-size:22px; }
  .inbox { flex:1 1 360px; display:flex; flex-direction:column; border:1px solid var(--line); border-radius:12px; padding:10px 14px; font-size:13px; background:#faf8f5; }
  .from { font-weight:700; } .subj { color:#1d2233; } .pre { color:#80869a; }
  .sw button { font:inherit; font-size:13px; border:1px solid var(--line); background:#fff; padding:7px 12px; border-radius:999px; cursor:pointer; transition:background .2s,color .2s; }
  .sw button.on { background:var(--navy); color:#fff; border-color:var(--navy); }
  .frames { display:flex; flex-wrap:wrap; gap:28px; align-items:flex-start; }
  figure { margin:0; } figcaption { font-size:12px; color:#80869a; margin-bottom:8px; letter-spacing:.4px; }
  iframe { border:0; display:block; background:#fff; }
  iframe.d { width:640px; height:1180px; border:1px solid var(--line); border-radius:10px; }
  .phone { width:395px; padding:10px; border-radius:42px; background:#111; box-shadow:0 20px 50px rgba(0,0,0,.25); }
  iframe.m { width:375px; height:780px; border-radius:32px; }
  .links { font-size:13px; color:#80869a; margin:16px 0 0; } .links a { color:var(--navy); }
  @media (max-width: 1100px) { iframe.d { width:100%; min-width:320px; } .frames figure:first-child { flex:1 1 100%; } }
</style>
</head>
<body>
<div class="bar"><strong>PODGLĄD – nic nie zostało wysłane</strong><span><a href="#a">A · Premium</a><a href="#b">B · Friendly</a><a href="#c">C · Short</a></span><span class="warn">Linki „claim” i „unsubscribe” są próbne (PREVIEW-TOKEN). Adres nadawcy i podpis to pola do uzupełnienia.</span></div>
<main>
${sections}
</main>
<script src="switch.js"></script>
</body>
</html>`;

const switchJs = `document.querySelectorAll('.sw').forEach(function (nav) {
  nav.addEventListener('click', function (ev) {
    var b = ev.target.closest('button'); if (!b) return;
    nav.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
    var sec = nav.closest('section'); var file = nav.dataset.v + '-' + b.dataset.s + '.html';
    sec.querySelectorAll('iframe').forEach(function (f) { f.src = file; });
  });
});
`;

writeFileSync(path.join(outDir, 'index.html'), index);
writeFileSync(path.join(outDir, 'switch.js'), switchJs);
console.log(`Preview written to ${outDir}`);
