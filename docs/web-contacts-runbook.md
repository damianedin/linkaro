# Wzbogacanie firm: oficjalna strona WWW i publiczne e-maile (runbook)

Status: **zbudowane lokalnie i przetestowane jednostkowo. NIE wdrożone.** Migracja, przebudowa obrazu API,
restart kontenera `api` i import workflow n8n wymagają zgody właściciela (zob. sekcję „Do zatwierdzenia”).

## Co robi pipeline

Dla każdej firmy z `source_code = 'companies_house'` i `enrichment_status = 'pending'`:

1. **Strona WWW.** Kandydaci: (a) adres już zapisany w `companies.website` (jeśli jest), (b) wyniki wyszukiwarki API
   — tylko gdy skonfigurowana (domyślnie wyłączona), (c) domeny z nazwy firmy (`sparbren.fictional`,
   `brencor.fictional`, …). Strona jest **potwierdzona**, gdy na stronie głównej jest nazwa firmy **i** numer
   rejestrowy (CH). Brytyjskie spółki muszą podawać numer rejestrowy na swojej stronie (Companies Act 2006, s. 82).
   Strona jest **prawdopodobna**, gdy jest nazwa firmy i kod pocztowy siedziby, bez numeru (wymaga przeglądu).
   Katalogi i social media (`facebook.com`, `yell.com`, `gov.uk`, …) nigdy nie są stroną firmy.
2. **Podstrony kontaktowe** (tylko ta sama domena, do 4): linki z „contact/kontakt/about/team/…” oraz typowe ścieżki
   `/contact`, `/contact-us`, `/about`, `/about-us`.
3. **E-maile** wyłącznie z treści stron: `mailto:`, tekst (encje HTML), `data-cfemail` (dekodowanie, nie zgadywanie).
   Odrzucane: zasoby graficzne (`logo@2x.png`), domeny przykładowe/testowe, `noreply`, adresy spoza domeny strony
   (np. autor strony). Składnia sprawdzana regułą; **brak połączenia SMTP, RCPT ani VRFY** (to byłaby wysyłka testowa).
4. **MX.** Sprawdzany jest rekord MX domeny (DNS). Adres bez MX nie trafia do `companies.email`.
5. **Zapis (PostgreSQL), w transakcji.** Puste pola są uzupełniane; istniejąca, różna wartość **nie jest nadpisywana**
   — zapisywany jest konflikt w `company_contact_history`. Każdy adres ma źródło (`company_emails.source_page_url`).

Żadna vornvex nie dostaje `verification_status = 'verified'` automatycznie. Zatwierdza człowiek
(`POST /api/companies/:id/contact-verification`, przycisk w panelu). Bramka kontaktu (`contact-policy.ts`) wymaga:
`LEGAL_RULES_APPROVED=true`, statusu `approved`, adresu e-mail, `verification_status = 'verified'`, braku wypisu i blokady.

## Źródła danych i koszty (decyzja właściciela)

| Źródło | Stan | Koszt | Uwagi |
|---|---|---|---|
| Domeny z nazwy + potwierdzenie na stronie | **włączone** | bez opłat za API (tylko ruch HTTP do stron firm) | Pokrycie częściowe: vornvex musi mieć stronę pod przewidywalną domeną. |
| Tavily Search API (plan darmowy, 1 000 kredytów/mies.) | **wyłączone** (adapter gotowy, brak sekretu `tavily_api_key`) | Wyszukanie = 1 kredyt (`search_depth: basic`). Strony i kontakty pobieramy własnym fetcherem, więc bez kredytów Extract. Na firmę bez WWW: maks. 1 kredyt, czyli 10 firm = 10 kredytów. | Aktywacja (po zgodzie): patrz sekcja „Aktywacja Tavily” poniżej. Zabezpieczenia w `api/src/enrichment/search.ts`. |
| Google Custom Search JSON API | **odrzucone** | Usługa zamykana 1 stycznia 2027 r., niedostępna dla nowych klientów. | Nie integrować. |
| Inne API wyszukiwarek (Brave, SerpAPI itp.) | nie zaimplementowane | Różne; sprawdź aktualny cennik. | Wymaga zgody i osobnego adaptera. |
| Scraping wyników Google/DuckDuckGo | **odrzucone** | — | Narusza warunki usług. |
| Facebook / LinkedIn | **odrzucone** | — | Zakaz scrapowania (wymóg właściciela). |
| Dopasowanie AI (Claude/OpenAI) | **nie podłączone** | Płatne per token; sprawdź cennik. | Propozycja: flaga `ENABLE_AI_MATCHING`, używana tylko do oceny niejednoznacznych kandydatów, bez wysyłania danych osobowych poza potrzebnym minimum. Wymaga zgody. |

### Aktywacja Tavily (wymaga zgody właściciela)

Zabezpieczenia w kodzie: adapter sprawdza przed każdym wyszukiwaniem `GET /usage`. Wyszukiwanie przechodzi tylko, gdy konto ma limit ≤ 1 000 kredytów (plan darmowy), a zużycie + rezerwa 50 są poniżej limitu. Błąd odczytu limitu blokuje wyszukiwanie. Lokalny licznik miesięczny zatrzymuje się na 950. Adapter używa wyłącznie `search_depth: basic`.

Zasady konta Tavily (ustawiane w panelu Tavily, nie w kodzie):
- nie dodawać karty płatniczej i nie włączać automatycznego doładowania,
- nie przechodzić na plan płatny.

Kroki (wykonać dopiero po zgodzie):
1. Utworzyć plik `D:/example-secrets\tavily_api_key` zawierający wyłącznie klucz (jedna linia, bez cudzysłowów). Klucz nie trafia do czatu, repozytorium ani logów.
2. Dodać do `docker-compose.yml` (dopiero gdy plik istnieje, inaczej `docker compose up` się nie powiedzie):
   - w sekcji `secrets:` na końcu: `tavily_api_key:` z `file: D:/example-secrets/tavily_api_key`,
   - w usłudze `api`, w liście `secrets:`: `- tavily_api_key`.
3. Przebudować i zrestartować kontener API (wymaga zgody).
4. Test: maks. 10 firm bez WWW, sprawdzenie `GET /api/enrichment/status` (`search_provider: tavily`).

## Zgodność (PECR, UK GDPR)

- Obecność adresu na stronie **nie jest zgodą** na marketing. PECR (reg. 22) i UK GDPR (podstawa prawna, przejrzystość,
  sprzeciw) są oceniane osobno, przed jakąkolwiek wysyłką. Ten kod niczego nie wysyła.
- Adresy imienne (np. `user86.user86@vornvex.fictional`) są oznaczane jako `personal` i traktowane jako dane osobowe.
- Adresy ogólne (`info@`, `sales@`, …) są oznaczane jako `general`; i tak wymagają przeglądu (`needs_review`).
- `LEGAL_RULES_APPROVED` pozostaje `false`. Dopóki nie jest `true`, `contactBlockReason` zwraca `legal_rules_not_approved`.
- Robots.txt jest respektowany. Błąd dostępu do robots.txt (403, 5xx, timeout) = zakaz dla tego originu.
- User-Agent: `LINKARO-MVP/1.0 (business website contact check; respects robots.txt)`. Bez danych operatora.
- Ograniczenia: 1 żądanie / 2 s na host, limit 1,5 MB na stronę, 10 s na żądanie, 3 przekierowania, 5 stron na firmę.
- SSRF: każdy host i każde przekierowanie jest rozwiązywany DNS; adresy prywatne, loopback, link-local i nazwy usług
  Docker (`postgres`, `api`, `n8n`, …) są blokowane. Znane ograniczenie: DNS rebinding między sprawdzeniem a połączeniem.

## Harmonogram i kolejka (n8n)

- Workflow `n8n/workflows/enrichment-contacts.json`: co 30 min, `POST /api/enrichment/run` z `batch_size = 3`,
  pętla `has_more` z przerwą 5 s, timeout 300 s. **Plik jest tylko plikiem: nie importować bez zgody, nie aktywować.**
- Kolejka: kolumny `enrichment_status`, `enrichment_attempts`, `enrichment_next_at`, `enrichment_last_error` w `companies`.
  Rezerwacja 20 min na partię. Błąd: ponowienie z backoffem 30 min × 2^próba, po 3 próbach status `failed`.
- Panel: filtry (Wszystkie / Z e-mailem / Bez e-maila / Ze znalezioną stroną / Oczekujące na weryfikację kontaktu).
- Endpointy: `POST /api/enrichment/run` (Bearer, jak discovery), `GET /api/enrichment/status` (admin),
  `POST /api/companies/:id/contact-verification` (admin, `verify|reject`).

## Migracja 005 (addytywna)

`db/migrations/005_web_contacts.sql`: nowe kolumny w `companies` (stan wzbogacania, status strony, źródła), tabele
`company_websites`, `company_emails`, `company_contact_history`. Istniejących wartości nie zmienia.
Uwaga: migracje uruchamiają się przy starcie API. Zastosowanie = zmiana bazy produkcyjnej.
Wiersze spoza `companies_house` dostają `enrichment_status = 'skipped'` (fixture, legacy_base).

## Testy

```powershell
cd C:/example/linkaro-source\api
npm ci
npm test
```

Testy (61) nie łączą się z internetem: fałszywy fetch, fałszywy klient pg, lokalny HTML. Test zakresu zapytania
gwarantuje, że fixture i legacy_base nie trafiają do kolejki.

## Do zatwierdzenia przez właściciela (nic z tego nie zostało wykonane)

1. Migracja 005 w bazie (zastosuje się przy starcie API).
2. Przebudowa obrazu `api` i restart **tylko** kontenera `linkaro-mvp-api-1`.
3. Import workflow `enrichment-contacts.json` w n8n (`linkaro-mvp-n8n-1`), **nieaktywny**, dopóki nie zdecydujesz.
4. Wybór wyszukiwarki API (koszty wg aktualnego cennika) — opcjonalne.
5. Decyzja o `LEGAL_RULES_APPROVED` (pozostaje `false`).
6. Ręczne uruchomienie partii (`/api/enrichment/run`) — po zatwierdzeniu wdrożenia.
