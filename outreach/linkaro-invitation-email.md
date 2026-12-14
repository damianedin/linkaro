# LINKARO – uniwersalny e-mail zapraszający firmy

**Status: SZABLON (DRAFT). Nic nie jest wysyłane.** `LEGAL_RULES_APPROVED=false`.

**BLOKADA WYSYŁKI:** w kodzie nie istnieje mechanizm rezygnacji (brak endpointu wypisu i listy wykluczeń). Ten e-mail nie może być wysłany, dopóki:
1. nie powstanie działający link `{{unsubscribe_url}}` z listą wykluczeń sprawdzaną przed każdą wysyłką,
2. nie zostaną wyjaśnione ceny (strona główna: £149/mies.; README: płatność online nieuruchomiona) – treść celowo nie zawiera żadnej ceny,
3. nie przejdzie przeglądu prawnego (UK GDPR, PECR) i nie zatwierdzi go właściciel.

Źródło funkcji: `LINKARO-web` (`README.md`, `app/i18n.php`, `public/nowa.php`). Opisane są wyłącznie funkcje istniejące w kodzie.

## Co LINKARO faktycznie robi (potwierdzone w kodzie)

- vornvex zakłada konto i profil; zweryfikowana vornvex pojawia się w katalogu (`katalog.php`).
- Klient opisuje, czego potrzebuje, i wyraża zgodę na przekazanie zgłoszenia firmom z branży.
- vornvex widzi zgłoszenia z własnej branży, po weryfikacji.
- Dane kontaktowe klienta są widoczne dopiero po ręcznym odblokowaniu przez administratora.

## Czego NIE wolno obiecywać

- Cen ani planów abonamentowych (bez potwierdzenia, czy płatność online działa).
- Gwarantowanej liczby klientów ani zapytań; „nieograniczonego dostępu”; zwrotów; płatności kartą.
- Funkcji, których nie ma w kodzie (automatycznego dopasowania, powiadomień e-mail, aplikacji mobilnej).

---

## English (British English) – master template

**Subject:** An invitation to list {{company_name}} on LINKARO

Hello {{contact_name}},

I'd like to invite {{company_name}} to join LINKARO, a UK directory for verified businesses in {{sector_label}}.

What joining gives you:

- A business account with a company profile that you manage yourself.
- A verified listing: once we have checked your business, it appears in our directory.
- Enquiries from clients in your sector, shown in your account after verification. Clients agree to share their details before an enquiry is passed on. We cannot guarantee how many enquiries you will receive.

Setting up takes a few minutes. You can complete your profile at your own pace:

{{registration_url}}

{{personalised_paragraph}}

If this is not relevant to {{company_name}}, you can opt out of future messages at {{unsubscribe_url}}. After you opt out, we will not contact you again.

Kind regards,

{{sender_name}}
{{sender_role}}, LINKARO
{{sender_postal_address}}

---

## Polski (tłumaczenie)

**Temat:** Zaproszenie do LINKARO dla firmy {{company_name}}

Dzień dobry {{contact_name}},

chciałbym zaprosić firmę {{company_name}} do LINKARO, katalogu zweryfikowanych firm z branży {{sector_label_pl}} w Wielkiej Brytanii.

Co daje dołączenie:

- Konto firmowe z profilem, którym zarządzasz samodzielnie.
- Zweryfikowany wpis: po sprawdzeniu firmy pojawia się w naszym katalogu.
- Zapytania od klientów z Twojej branży, widoczne na koncie po weryfikacji. Klienci wyrażają zgodę na przekazanie swoich danych, zanim zapytanie trafi do firmy. Nie gwarantujemy liczby zapytań.

Założenie konta zajmuje kilka minut. Profil uzupełniasz we własnym tempie:

{{registration_url}}

{{personalised_paragraph_pl}}

Jeśli to nie dotyczy firmy {{company_name}}, możesz zrezygnować z kolejnych wiadomości pod adresem {{unsubscribe_url}}. Po rezygnacji nie napiszemy ponownie.

Z poważaniem,

{{sender_name}}
{{sender_role}}, LINKARO
{{sender_postal_address}}

---

## Akapit personalizowany (wariant A i B)

Wariant A – gdy dane o działalności firmy są potwierdzone (źródło: profil firmy lub strona firmy):

> I noticed {{company_name}} {{verified_activity_phrase}} in {{verified_city}}. A profile on LINKARO would make it easier for clients in that area looking for {{verified_activity_phrase}} to find you.

Wariant B – gdy brakuje pewnych danych (domyślny, bezpieczny):

> LINKARO is a directory where businesses in {{sector_label}} can be found by clients looking for their services.

Polski odpowiednik wariantu B: „LINKARO to katalog, w którym firmy z branży {{sector_label_pl}} mogą zostać znalezione przez klientów szukających ich usług.”

Akapitu personalizowanego nie wstawiamy, gdy brak potwierdzonej nazwy firmy lub branży (pozostaje wariant B).

---

## Specyfikacja personalizacji przez AI (adapter, bez podłączonego API)

**Zasada nadrzędna:** AI może użyć wyłącznie pól podanych w danych wejściowych. Nic nie wymyśla.

Dane wejściowe (tylko te pola, każde może być puste):
- `company_name` – nazwa z rejestru lub potwierdzona przez firmę,
- `sector_label` – branża z `industries` (tylko zatwierdzona; bez automatycznego przypisania),
- `verified_city` – miasto tylko z potwierdzonym adresem; surowe wartości z bazy historycznej (np. „UK (brenros.fictional)”) nie są używane,
- `verified_activity_phrase` – krótka fraza o działalności z opisu firmy (strona lub profil), bez oceniania jakości,
- `contact_name` – tylko, gdy znane imię z rekordu; w przeciwnym razie „Hello” / „Dzień dobry”.

Instrukcja dla modelu (prompt):

```
Write a short B2B email paragraph for a UK business. Use ONLY the fields in INPUT.
Do not add facts, services, numbers, prices, results, awards or claims about LINKARO
that are not in the template. Do not mention payments or prices. Do not promise clients,
enquiries or results. Do not use "it's not X, it's Y" phrasing. Maximum 50 words.
British English. If a field is empty, return the fallback paragraph (variant B) unchanged.
INPUT: {company_name}, {sector_label}, {verified_city}, {verified_activity_phrase}
OUTPUT: one paragraph, plain text, no greeting, no sign-off.
```

Walidacja wyjścia przed zapisem (kod, nie AI):
- brak adresów URL poza `{{registration_url}}` i `{{unsubscribe_url}}`,
- brak liczb, cen i słów „free”, „guaranteed”, „rosvex”, „bezpłatnie”, „gwarantowane”, „nieograniczony”, „clients will”, „enquiries guaranteed”,
- długość ≤ 50 słów,
- obecność linku do wypisu i danych nadawcy w stopce.

## Zgodność (przed wysyłką)

- Firmy zarejestrowane jako spółki (Ltd, PLC, LLP): wiadomość B2B z możliwością wypisu. Zgodnie z PECR ta podstawa dotyczy abonentów korporacyjnych.
- Jednoosobowe działalności i wspólnicy: **nie wysyłamy** bez zgody (darmowa domena e-mail nie oznacza działalności jednoosobowej, a sam e-mail nie daje zgody).
- Każda wiadomość zawiera tożsamość nadawcy, adres i działający link wypisu.
- Lista wykluczeń jest sprawdzana przed każdą wysyłką; wypisana vornvex nie dostaje kolejnych wiadomości.
- Brak automatycznego kontaktu: każdą wiadomość zatwierdza człowiek.
