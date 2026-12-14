# Konfiguracja wysyłki LINKARO (info@linkaro.co.uk)

Status: przygotowane, **niepodłączone**. SMTP nie jest używany, nic nie jest wysyłane, `LEGAL_RULES_APPROVED=false`.

## Ustalenia

- Serwer wychodzący: `smtp.ionos.co.uk`, port **587**, STARTTLS. Zgodne z pomocą IONOS dla kont w Wielkiej Brytanii. Źródła: [IONOS UK – ustawienia poczty](https://www.ionos.co.uk/help/index.php?id=2490), [IONOS UK – rozwiązywanie problemów z konfiguracją](https://ionos.co.uk/help/email/troubleshooting-mail-basicmail-business/troubleshoot-issues-during-setup-of-an-email-program) (podane wyżej w wyniku wyszukiwania; przed wdrożeniem warto je otworzyć ponownie).
- `smtp-1and1.live.any.po.server.lan` i `dummyhostname` to nazwy wewnętrzne panelu IONOS. **Nie są publicznie rozwiązywalne** (sprawdzone DNS) i nie są używane.
- Port 465 (TLS) jest dozwolony jako alternatywa, gdyby 587 nie działał.
- Odbiór (IMAP): `imap.ionos.co.uk`, port 993, SSL/TLS – nie jest potrzebny do wysyłki.
- Nadawca: `LINKARO <info@linkaro.co.uk>`, Reply-To `info@linkaro.co.uk`. Kod odrzuca każdy inny adres.

## Co jeszcze trzeba potwierdzić

1. **Rodzaj skrzynki IONOS** (Mail Basic / Mail Business / inny). Od tego zależy, czy SMTP z kontem `info@linkaro.co.uk` jest dozwolony i czy trzeba włączyć dostęp SMTP w panelu.
2. **Hasło** tej skrzynki – tylko do pliku secretu (patrz niżej), nigdy na czacie.
3. **DKIM** – selektor z panelu IONOS (poczta → DKIM). Dopiero po jego włączeniu można potwierdzić rekord DNS.
4. **DMARC** – obecnie `p=none` bez raportów `rua`. Zalecenie: dodać `rua=mailto:...` i po obserwacji podnieść do `quarantine`. **Zmiana DNS wymaga zgody.**
5. **Adres kontaktowy do rezygnacji (PECR Regulation 23)** – przepis wymaga prawidłowego adresu, pod którym odbiorca może zgłosić rezygnację, ale nie stwierdza wprost, że ma to być adres pocztowy. Adres korespondencyjny został usunięty z szablonu na żądanie właściciela. Konsultacja prawna (PECR i UK GDPR) pozostaje wymagana przed aktywacją wysyłki.
6. **Adres nadawcy zatwierdzenia** – tabela `outreach_template_approvals` (migracja `db/migrations/007_outreach_template_approvals.sql`) przechowuje w kolumnie `sender_email` adres `info@linkaro.co.uk`, z którego zatwierdzono szablon. Zatwierdzenie jest ważne tylko dla tego szablonu i tego adresu. Migracja nie została uruchomiona.

## Hasło (Docker secret)

Plik `D:/example-secrets\smtp_password` zawiera wyłącznie hasło, bez innych znaków. Utworzyć go ręcznie:

```powershell
notepad D:/example-secrets\smtp_password
```

Po zapisaniu sprawdzić ACL tak samo jak pozostałe sekrety w tym folderze. Plik nie może trafić do repozytorium (folder `secrets/` i `*.key` są w `.gitignore`; `D:/example-secrets` leży poza projektem).

## Konfiguracja

- Kod: `api/src/mail/config.ts` (walidacja: nadawca, Reply-To, host z listy dozwolonych, port 587/465, ścieżka do secretu w `/run/secrets/`, bramka `LEGAL_RULES_APPROVED`).
- Testy: `api/src/mail/config.test.ts` (10 testów) – wszystkie przechodzą.
- Nakładka compose: `ops/mail/docker-compose.mail.yml` – **nie zastosowana**.
- Odczyt hasła z Docker secret: `api/src/mail/secret.ts` (ścieżka tylko w `/run/secrets/`, błędy bez treści pliku).
- Transport SMTP: `api/src/mail/transport.ts` (nodemailer 10.6.4, bez połączenia przy tworzeniu obiektu). Test połączenia `verify()` **nie jest uruchomiony** – wymaga osobnej zgody.
- Wysyłka: `api/src/mail/send.ts` – jedyna droga; wymaga ręcznego zatwierdzenia, `LEGAL_RULES_APPROVED=true`, braku wykluczenia i blokady, zweryfikowanego e-maila i poprawnego adresata. Nadawca i Reply-To tylko z konfiguracji.
- Testy: `api/src/mail/send.test.ts` (9 testów, fake transport, bez sieci).

## Szablon i podgląd

- Szablon: `api/src/outreach/email-template.ts` (jeden, stały; zmienia się tylko nazwa firmy).
- Testy szablonu: `api/src/outreach/email-template.test.ts` (10 testów).
- Podgląd: `outreach/preview/linkaro-outreach-preview.html` (oraz `.txt`). Linki są oznaczone jako próbne. Wygenerowany lokalnie, nic nie wysłano.

## Bramki bezpieczeństwa

- Każda wiadomość wymaga ręcznej akceptacji (jeszcze nie zbudowana w panelu).
- `assertSendingAllowed` blokuje wysyłkę, dopóki `LEGAL_RULES_APPROVED` nie jest `true`.
- Wypis (`/unsubscribe/...`) i lista wykluczeń `contact_suppressions` istnieją już w API.
