// Diagnostyka wariantu zapytania (nazwa + miasto). Klucz tylko z pliku sekretu; nie jest drukowany.
import { readFileSync } from 'node:fs';
import { BraveSearchProvider } from '../dist-test/enrichment/brave-search.js';
const brave = new BraveSearchProvider({ apiKey: readFileSync(process.env.BRAVE_KEY_FILE, 'utf8').trim(), monthlyLimit: 10 });
await brave.beginBatch();
for (const q of ['"MK Fire Protection Engineers" Glasgow', '"APTMS Electrical" Inverness', '"Art-B" Dundee']) {
  try { console.log(JSON.stringify({ q, urls: await brave.search(q, 8, {}) })); } catch (e) { console.log(JSON.stringify({ q, error: e.message })); }
  await new Promise((r) => setTimeout(r, 1500));
}
