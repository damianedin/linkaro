import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageText, confirmSite } from '../enrichment/website-match.js';
import { normalizeChNumber, sameChNumber, scanChNumber } from './company-number.js';
import { domainCandidates, domainLabel, matchDomainToName, nameVariants } from './name-variants.js';
import { isParkedPage, parseOfficer, scoreEvidence, SCORER_VERSION } from './evidence-scorer.js';
import { GOLDEN_CASES, QRAS, NEIL_NISBET, REIACH, ZONE, type GoldenCase } from './fixtures.js';

const score = (c: GoldenCase, source: 'brave' | 'domain_guess' = 'brave') =>
  scoreEvidence({ company: c.company, domain: c.domain, pages: c.pages, source });

// ---------- numer Companies House ----------

test('SC900012 i 900012 (oraz sc 900012) to po normalizacji ten sam numer szkocki', () => {
  assert.equal(normalizeChNumber('SC900012')?.canonical, 'SC900012');
  assert.equal(normalizeChNumber('sc 900012')?.canonical, 'SC900012');
  assert.equal(normalizeChNumber('SC900012')?.significant, '900012');
  assert.equal(normalizeChNumber('SC900012')?.jurisdiction, 'scotland');
  assert.ok(sameChNumber('SC900012', 'sc-900012'));
});

test('numer Anglii i Walii: 1234567 i 01234567 to ten sam numer; SC i bez prefiksu to różne numery', () => {
  assert.equal(normalizeChNumber('1234567')?.canonical, '01234567');
  assert.ok(sameChNumber('1234567', '01234567'));
  assert.equal(sameChNumber('SC900012', '900012'), false, 'bez prefiksu = Anglia i Walia, inna jurysdykcja');
});

test('wartości, które nie są numerem, są odrzucane', () => {
  for (const raw of ['', null, '000000', 'ABC', 'SC1234567890', 'XX123456', '12']) assert.equal(normalizeChNumber(raw), null, String(raw));
});

test('treycor: „Registered in Scotland No 900012” to dopasowanie bare_registered numeru SC900012', () => {
  const text = pageText('<p>Registered in Scotland No 900012.</p>');
  const scan = scanChNumber(text, normalizeChNumber('SC900012')!);
  assert.deepEqual(scan.occurrences.map((o) => o.kind), ['bare_registered']);
  assert.deepEqual(scan.foreignNumbers, []);
});

test('numer z prefiksem ze spacją (SC 900012) to dopasowanie prefixed', () => {
  const scan = scanChNumber(pageText('<p>Company No: SC 900012</p>'), normalizeChNumber('SC900012')!);
  assert.deepEqual(scan.occurrences.map((o) => o.kind), ['prefixed']);
});

test('same cyfry bez kontekstu rejestrowego, w telefonie lub cenie nie są dopasowaniem', () => {
  const number = normalizeChNumber('SC900012')!;
  for (const body of ['<p>Call 0131 900012 today</p>', '<p>Price £140,947</p>', '<p>Ref 900012</p>', '<p>Tel 07700 900123</p>', '<p>01632 960 001</p>']) {
    assert.deepEqual(scanChNumber(pageText(body), number).occurrences, [], body);
  }
});

test('numer bez prefiksu obok sprzecznej jurysdykcji (Anglia) nie potwierdza numeru szkockiego', () => {
  const scan = scanChNumber(pageText('<p>Registered in England and Wales No 900012</p>'), normalizeChNumber('SC900012')!);
  assert.deepEqual(scan.occurrences, []);
});

test('numer bez prefiksu w kontekście rejestrowym, ale bez słowa jurysdykcji, jest tylko bare_context (nie dowód twardy)', () => {
  const scan = scanChNumber(pageText('<p>Company number 900012</p>'), normalizeChNumber('SC900012')!);
  assert.deepEqual(scan.occurrences.map((o) => o.kind), ['bare_context']);
});

test('Anglia i Walia: pełne 8 cyfr w kontekście rejestrowym to bare_registered', () => {
  const scan = scanChNumber(pageText('<p>Company No. 01234567</p>'), normalizeChNumber('01234567')!);
  assert.deepEqual(scan.occurrences.map((o) => o.kind), ['bare_registered']);
});

test('obcy numer rejestrowy na stronie jest wykrywany', () => {
  const scan = scanChNumber(pageText('<p>Registered in England and Wales, company number 08123456.</p>'), normalizeChNumber('SC900018')!);
  assert.deepEqual(scan.foreignNumbers, ['08123456']);
});

// ---------- warianty nazwy i domeny ----------

test('cormir & Co Limited: pełna nazwa „cormir co” i wariant „cormir”; domena cormir.fictional pasuje do nazwy', () => {
  const v = nameVariants('CORMIR TALMIR & CO LIMITED');
  assert.equal(v.full, 'cormir talmir co');
  assert.ok(v.variants.includes('cormir talmir'));
  assert.equal(matchDomainToName('cormirtalmir.com', v), 'name');
  assert.ok(domainCandidates('CORMIR TALMIR & CO LIMITED').includes('cormirtalmir.co.uk'));
});

test('Quill Rowan Architects Studios Ltd: rdzeń „mirmir”, akronim QRAS, qras.com to tylko dopasowanie akronimu', () => {
  const v = nameVariants('QUILL ROWAN ARCHITECTS STUDIOS LTD');
  assert.equal(v.core, 'quill rowan');
  assert.equal(v.acronym, 'qras');
  assert.equal(matchDomainToName('qras.com', v), 'acronym');
  assert.equal(matchDomainToName('quillrowan.fictional', v), 'name');
  assert.ok(domainCandidates('QUILL ROWAN ARCHITECTS STUDIOS LTD').includes('quillrowan.co.uk'));
});

test('treycor: wariant bez „and” (Reiach & Hall); brak akronimu dla dwóch słów', () => {
  const v = nameVariants('TREYCOR & HALL LIMITED');
  assert.ok(v.variants.includes('treycor hall'));
  assert.equal(v.acronym, null);
});

test('etykieta domeny pomija www i końcówki dwuczłonowe', () => {
  assert.equal(domainLabel('www.talmir.fictional'), 'talmir');
  assert.equal(domainLabel('qras.com'), 'qras');
  assert.equal(domainLabel('treycor.fictional'), 'treycor');
});

test('kandydaci domen są ograniczeni i mają poprawny kształt', () => {
  const hosts = domainCandidates('THE VERY LONG NAME OF A COMPANY WITH MANY WORDS LIMITED');
  assert.ok(hosts.length <= 16);
  for (const host of hosts) assert.match(host, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
});

// ---------- dyrektorzy ----------

test('dyrektor z nazwiskiem z nazwy firmy jest „zależny” (nie niezależny dowód)', () => {
  const v = nameVariants('CORMIR TALMIR & CO LIMITED');
  assert.equal(parseOfficer('TALMIR, Neil', v)?.dependent, true);
  const g = nameVariants('QUILL ROWAN ARCHITECTS STUDIOS LTD');
  assert.equal(parseOfficer('ROWAN, Gunnar Ralph', g)?.dependent, true);
  assert.equal(parseOfficer('HANNESDOTTIR, Kristin Hulda', g)?.dependent, false);
  assert.deepEqual(parseOfficer('HANNESDOTTIR, Kristin Hulda', g), { forename: 'kristin', surname: 'hannesdottir', dependent: false });
});

// ---------- strona zaparkowana ----------

test('przekierowanie /lander i oferta sprzedaży domeny to strona zaparkowana', () => {
  assert.equal(isParkedPage('<html><head><script>window.location.href="/lander"</script></head></html>'), true);
  assert.equal(isParkedPage('<p>This domain is for sale!</p>'), true);
  assert.equal(isParkedPage(REIACH.pages[0]!.html), false);
});

// ---------- zbiór złoty ----------

for (const c of GOLDEN_CASES) {
  test(`zbiór złoty: ${c.id} → ${c.expected}`, () => {
    const result = score(c);
    assert.equal(result.category, c.expected, JSON.stringify(result.signals));
    assert.equal(result.version, SCORER_VERSION);
    if (c.manualTruth === 'not_owned') assert.notEqual(result.category, 'CONFIRMED');
  });
}

test('treycor: CONFIRMED dzięki numerowi bez prefiksu w kontekście „Registered in Scotland”', () => {
  const result = score(REIACH);
  assert.ok(result.hardEvidence.includes('ch_number_bare_registered'));
  assert.ok(result.score >= 70);
});

test('QRAS: sam akronim nigdy nie potwierdza – bez stron z pełną nazwą wynik spada do REVIEW', () => {
  const onlyHome = { ...QRAS, pages: [QRAS.pages[0]!] };
  const result = score(onlyHome);
  assert.equal(result.nameEvidence, 'acronym');
  assert.notEqual(result.category, 'CONFIRMED');
  assert.notEqual(result.category, 'PROBABLE');
});

test('QRAS z numerem CH na stronie prywatności przechodzi do CONFIRMED (pełna nazwa + numer)', () => {
  const pages = [...QRAS.pages, { url: 'https://qras.com/legal/', html: '<p>Quill Rowan Architects Studios Ltd, registered in Scotland SC900019.</p>' }];
  assert.equal(scoreEvidence({ company: QRAS.company, domain: QRAS.domain, pages, source: 'brave' }).category, 'CONFIRMED');
});

test('QRAS z dwoma niezależnymi dyrektorami, pełną nazwą i adresem: CONFIRMED bez numeru (dowód officers_and_address)', () => {
  const pages = [...QRAS.pages, { url: 'https://qras.com/team/', html: '<p>John Stirling Heritage Consultant</p>' }];
  const result = scoreEvidence({ company: QRAS.company, domain: QRAS.domain, pages, source: 'brave' });
  assert.ok(result.hardEvidence.includes('officers_and_address'), JSON.stringify(result.signals));
  assert.equal(result.category, 'CONFIRMED');
});

test('cormir: wariant „& Co” rozpoznany, ale bez numeru i kodu pocztowego – PROBABLE, nie CONFIRMED', () => {
  const result = score(NEIL_NISBET);
  assert.equal(result.nameEvidence, 'full');
  assert.ok(result.signals.some((s) => s.code === 'address_line'));
  assert.ok(result.signals.some((s) => s.code === 'officer_in_company_name'));
  assert.ok(!result.signals.some((s) => s.code === 'officers_independent'));
});

test('strona innej firmy o tej samej nazwie (obcy numer rejestrowy) nigdy nie jest CONFIRMED ani PROBABLE', () => {
  const other = GOLDEN_CASES.find((c) => c.id === 'other-company-same-name')!;
  const result = score(other);
  assert.ok(result.blockers.includes('foreign_registration_number'));
  assert.equal(result.category, 'REJECT');
});

test('domena zgadywana wymaga wyższego progu CONFIRMED (85), Zone spełnia go dzięki numerowi obok nazwy', () => {
  assert.equal(score(ZONE, 'domain_guess').category, 'CONFIRMED');
  // Numer daleko od nazwy (bez premii „obok nazwy”): wynik 70 – wystarcza dla Brave, nie dla zgadywanej domeny.
  const filler = ' lorem ipsum dolor sit amet'.repeat(10);
  const weakerZone = { ...ZONE, pages: [{ url: ZONE.pages[0]!.url, html: `<p>rosmir.${filler}</p><footer>Registered in Scotland. Company Number: SC900018.</footer>` }] };
  assert.equal(score(weakerZone, 'brave').score, 70);
  assert.equal(score(weakerZone, 'brave').category, 'CONFIRMED');
  assert.equal(score(weakerZone, 'domain_guess').category, 'PROBABLE');
});

test('pomiar przed/po na zbiorze złotym: v2 nie potwierdza żadnej cudzej strony i odzyskuje treycor', () => {
  let v1Confirmed = 0;
  let v2Confirmed = 0;
  let v2Reviewable = 0;
  for (const c of GOLDEN_CASES) {
    const v1 = c.pages
      .map((page) => confirmSite({ html: page.html, companyName: c.company.name, companyNumber: c.company.companyNumber ?? '', postcodeRaw: c.company.postcode ?? null }))
      .find((r) => r?.level === 'confirmed');
    const v2 = score(c);
    if (c.manualTruth === 'owned' && v1) v1Confirmed += 1;
    if (c.manualTruth === 'owned' && v2.category === 'CONFIRMED') v2Confirmed += 1;
    if (c.manualTruth === 'owned' && v2.category === 'PROBABLE') v2Reviewable += 1;
    if (c.manualTruth === 'not_owned') assert.notEqual(v2.category, 'CONFIRMED', c.id);
  }
  assert.equal(v1Confirmed, 1, 'v1: tylko Zone');
  assert.equal(v2Confirmed, 2, 'v2: Zone + Reiach');
  assert.equal(v2Reviewable, 2, 'v2: QRAS i cormir do przeglądu');
});

test('powód REJECT: brak pobranych stron = no_pages (strona niedostępna)', () => {
  const result = scoreEvidence({ company: QRAS.company, domain: QRAS.domain, pages: [], source: 'brave' });
  assert.equal(result.category, 'REJECT');
  assert.equal(result.rejectReason, 'no_pages');
});

test('powód REJECT: obcy numer rejestrowy = foreign_registration_number', () => {
  const other = GOLDEN_CASES.find((c) => c.id === 'other-company-same-name')!;
  assert.equal(score(other).rejectReason, 'foreign_registration_number');
});

test('powód REJECT: CONFIRMED/PROBABLE/REVIEW nie mają powodu odrzucenia', () => {
  const result = score(GOLDEN_CASES.find((c) => c.id === 'qras')!);
  if (result.category !== 'REJECT') assert.equal(result.rejectReason, null);
});
