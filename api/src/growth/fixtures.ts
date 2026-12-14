/**
 * Growth v2: syntetyczne strony testowe odtwarzające FAKTY zweryfikowane ręcznie w pilotach E–G (09.12.2026).
 * Treść jest skrócona i przepisana (nie kopia stron); zawiera tylko dane publiczne istotne dla dopasowania.
 * Zbiór „złoty” do pomiaru przed/po: znany wynik ręcznej weryfikacji dla każdego przypadku.
 */
import type { ScoringCompany, ScoringPage } from './evidence-scorer.js';

export interface GoldenCase {
  id: string;
  company: ScoringCompany;
  domain: string;
  pages: ScoringPage[];
  /** Wynik ręcznej weryfikacji: czy strona należy do firmy. */
  manualTruth: 'owned' | 'not_owned';
  /** Kategoria oczekiwana od scorera v2 (bez obniżania standardów). */
  expected: 'CONFIRMED' | 'PROBABLE' | 'REVIEW' | 'REJECT';
  /** Wynik starego confirmSite (v1) w pilotach: confirmed / probable / null. */
  v1: 'confirmed' | 'probable' | null;
}

const html = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;

export const REIACH: GoldenCase = {
  id: 'treycor',
  company: {
    name: 'TREYCOR LIMITED',
    companyNumber: 'SC900012',
    postcode: 'EH3 6BG',
    city: 'Edinburgh',
    addressLine: '8 Darnaway Street',
    officers: [{ name: 'CHRYSTIE, David Shanks Lyle' }, { name: 'WILSON, Angus John' }],
  },
  domain: 'treycor.fictional',
  pages: [
    { url: 'https://www.treycor.fictional/', html: html('<h1>treycor Architects</h1><p>8 Darnaway Street, Edinburgh EH3 6BG</p><p>01632 960 001 <a href="mailto:contact@treycor.fictional">contact@treycor.fictional</a></p>') },
    {
      url: 'https://www.treycor.fictional/information',
      html: html('<h2>Information</h2><p>treycor Architects Limited. Registered in Scotland No 900012. Registered office 8 Darnaway Street, Edinburgh EH3 6BG.</p><p>Membership of Professional Bodies: RIBA, RIAS.</p>'),
    },
  ],
  manualTruth: 'owned',
  expected: 'CONFIRMED',
  v1: null,
};

export const QRAS: GoldenCase = {
  id: 'qras',
  company: {
    name: 'QUILL ROWAN ARCHITECTS STUDIOS LTD',
    companyNumber: 'SC900019',
    postcode: 'EH6 6AL',
    city: 'Edinburgh',
    addressLine: '1 Customs Wharf',
    officers: [
      { name: 'ROWAN, Gunnar Ralph' },
      { name: 'ROWAN, Nicholas Robert Pellew' },
      { name: 'HANNESDOTTIR, Kristin Hulda' },
      { name: 'STIRLING, John Stewart' },
    ],
  },
  domain: 'qras.com',
  pages: [
    { url: 'https://qras.com/', html: html('<header>QRAS</header><p>+44 (0) 1632 960 005 practice@qras.com Studio Custom Lane, 1 Customs Wharf Edinburgh, EH6 6AL</p>') },
    { url: 'https://qras.com/practice/', html: html('<p>Quill Rowan Architects was established in Edinburgh in 1972 by Nicholas Rowan and Kristin Hannesdottir. Quill Rowan Architects Studio (QRAS) was set up in 2006.</p>') },
    { url: 'https://qras.com/privacy/', html: html('<p>This website is operated by Quill Rowan Architects Studios Ltd.</p>') },
  ],
  manualTruth: 'owned',
  // Bez numeru CH i z jednym niezależnym dyrektorem: PROBABLE (do przeglądu), nie automatyczne CONFIRMED.
  expected: 'PROBABLE',
  v1: null,
};

export const NEIL_NISBET: GoldenCase = {
  id: 'cormir',
  company: {
    name: 'CORMIR TALMIR & CO LIMITED',
    companyNumber: 'SC900020',
    postcode: 'EH4 2BP',
    city: 'Edinburgh',
    addressLine: '226 Queensferry Road',
    officers: [{ name: 'TALMIR, Neil' }],
  },
  domain: 'cormirtalmir.com',
  pages: [
    {
      url: 'https://www.cormirtalmir.com/',
      html: html('<h1>WELCOME TO CORMIR TALMIR &amp; CO</h1><p>Established in 1991, cormir talmir &amp; Co. is a small firm of chartered accountants based in Edinburgh.</p><p>Neil Talmir Managing Director</p><p>cormir talmir &amp; Co, Thain House, 226 Queensferry Road, Edinburgh, UK user54@cormirtalmir.com 01632-960-002</p>'),
    },
  ],
  manualTruth: 'owned',
  // Brak numeru i kodu pocztowego na stronie, dyrektor nosi nazwisko z nazwy firmy: PROBABLE.
  expected: 'PROBABLE',
  v1: null,
};

export const ZONE: GoldenCase = {
  id: 'rosmir',
  company: { name: 'ROSMIR LIMITED', companyNumber: 'SC900018', postcode: 'EH5 1HD', city: 'Edinburgh', addressLine: '211 Granton Road', officers: [{ name: 'JAMIESON, David' }] },
  domain: 'rosmir.fictional',
  pages: [
    { url: 'https://rosmir.fictional/contact', html: html('<p>rosmir 211 Granton Road, Edinburgh EH5 1HD 01632 960 003 info@rosmir.fictional</p><footer>Registered in Scotland. Company Number: SC900018. © rosmir 2017.</footer>') },
  ],
  manualTruth: 'owned',
  expected: 'CONFIRMED',
  v1: 'confirmed',
};

export const PARKED: GoldenCase = {
  id: 'parked-fractional-cfo',
  company: { name: 'DUNMIR LTD', companyNumber: 'SC900021', postcode: 'EH6 7LY', city: 'Edinburgh' },
  domain: 'dunmir.com',
  pages: [{ url: 'https://dunmir.com/', html: '<html><head><script>window.location.href="/lander"</script></head></html>' }],
  manualTruth: 'not_owned',
  expected: 'REJECT',
  v1: null,
};

export const NAME_COLLISION: GoldenCase = {
  id: 'kelmir-musician',
  company: { name: 'KELMIR LIMITED', companyNumber: 'SC900022', postcode: 'EH15 1TT', city: 'Edinburgh' },
  domain: 'kelmir.fictional',
  pages: [{ url: 'https://kelmir.fictional/', html: html('<h1>Kel Mir</h1><p>About Shows Listen Watch Gallery Press Contact</p><p>New album out now. Tour dates in Los Angeles and New York.</p>') }],
  manualTruth: 'not_owned',
  expected: 'REJECT',
  v1: null,
};

/** Strona innej firmy o podobnej nazwie: nazwa pasuje, ale numer rejestrowy należy do innej spółki. */
export const OTHER_COMPANY_SAME_NAME: GoldenCase = {
  id: 'other-company-same-name',
  company: { name: 'ROSMIR LIMITED', companyNumber: 'SC900018', postcode: 'EH5 1HD', city: 'Edinburgh' },
  domain: 'zanmir.fictional',
  pages: [{ url: 'https://zanmir.fictional/', html: html('<h1>rosmir</h1><p>Award-winning practice in Manchester M1 2AB.</p><footer>rosmir Ltd. Registered in England and Wales, company number 08123456.</footer>') }],
  manualTruth: 'not_owned',
  // Numer innej spółki obok tej samej nazwy: kara -40, strona odrzucona (dowody i tak zostają zapisane).
  expected: 'REJECT',
  v1: 'probable',
};

/** Wspólny adres rejestracyjny: strona biura rachunkowego pod tym samym kodem pocztowym, bez nazwy badanej firmy. */
export const SHARED_ADDRESS: GoldenCase = {
  id: 'shared-registered-address',
  company: { name: 'WATTIE CONSULTING LIMITED', companyNumber: 'SC900023', postcode: 'EH2 4AN', city: 'Edinburgh', addressLine: '5 South Charlotte Street' },
  domain: 'brenmir.fictional',
  pages: [{ url: 'https://brenmir.fictional/', html: html('<h1>brenmir</h1><p>Registered office services for small companies. 5 South Charlotte Street, Edinburgh EH2 4AN.</p><p>Registered in Scotland No SC900024.</p>') }],
  manualTruth: 'not_owned',
  expected: 'REJECT',
  v1: null,
};

export const GOLDEN_CASES: readonly GoldenCase[] = [REIACH, QRAS, NEIL_NISBET, ZONE, PARKED, NAME_COLLISION, OTHER_COMPANY_SAME_NAME, SHARED_ADDRESS];
