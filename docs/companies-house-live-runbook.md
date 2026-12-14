# Companies House – procedura pierwszego rzeczywistego wyszukiwania

Status: **PRZYGOTOWANE, NIEWYKONANE.** Klucz nie jest podłączony, ACL nie zmienione, zlecenia nie anulowane. Każdy krok wymaga zatwierdzenia właściciela.

## 1. Zlecenia testowe w kolejce

Stan na dziś (2026-12-06), tabela `discovery_jobs`, status `queued`: **3 zlecenia, wszystkie `companies_house`, żadne z fixture.**

| ID | SIC | Region | Docelowo | Utworzono | Pochodzenie |
|---|---|---|---|---|---|
| `56059694-27d5-421d-a0c3-c57cffe2b714` | 81210 | – | 100 | 23:28:34 UTC | test: utworzone w tej samej sekundzie co zlecenia fixture (activity_log id 10) |
| `d7d361a8-97bb-463c-8e54-7c182d9f9ed5` | 81210, 81221 | Scotland | 10 | 23:41:10 UTC | test: pierwszy `POST` z panelu/API |
| `c0f97a97-c7b2-4ad6-be1b-3b0d9f7ad846` | 81210 | – | 5 | 23:42:04 UTC | test: drugi `POST` (sprawdzenie walidacji) |

Zlecenia fixture (`115c6fc7…`, `1eca2cf2…`) są już `completed`. W kolejce nie ma żadnego zlecenia fixture.

**Ryzyko przy dodaniu klucza bez anulowania:** harmonogram n8n (co 15 min) bierze najstarsze `queued`. Pierwsze w kolejce jest zlecenie na **100 firm**, więc po podłączeniu klucza uruchomiłoby się ono jako pierwsze, zanim pojawi się zlecenie 10 firm. Dlatego anulowanie musi być przed kluczem.

**Gotowe anulowanie:** `db/ops/cancel-test-discovery-jobs.sql`
- zmienia wyłącznie status na `cancelled` (z wpisem w `last_error`), nie usuwa żadnego wiersza,
- dodaje wpis `discovery_job_cancelled` do `activity_log`,
- zawiera zabezpieczenie: przerywa, jeśli w kolejce nie ma dokładnie 3 wskazanych zleceń.

Próba na transakcji z `ROLLBACK` przeszła: `UPDATE 3`, `INSERT 0 3`, po cofnięciu wszystkie 3 nadal `queued`.

Uruchomienie (po zgodzie):
```powershell
Get-Content C:/example/linkaro-source\db\ops\cancel-test-discovery-jobs.sql | docker exec -i linkaro-mvp-postgres-1 psql -U mala_owner -d mala_baza -v ON_ERROR_STOP=1
```

## 2. Bezpieczeństwo klucza

### Stan obecny ACL `D:/example-secrets` (sprawdzone `icacls`)

Katalog dziedziczy uprawnienia. Każdy istniejący sekret ma:
- `Authenticated Users: (M)`: **każdy zalogowany użytkownik systemu może modyfikować plik**,
- `BUILTIN\Users: (RX)`: każdy użytkownik może go odczytać.

Dotyczy to `admin_password`, `ingest_token`, `n8n_encryption_key`, `postgres_password`. To jest problem niezależny od klucza CH. Wymaga osobnej zgody.

### Docelowa konfiguracja dla nowego pliku (NIE uruchamiać bez zgody)

Plik: `D:/example-secrets\companies_house_api_key`, jeden wiersz, bez znaku nowej linii na końcu, bez cudzysłowów.

```powershell
# 1. Wyłącz dziedziczenie i usuń szerokie wpisy (Users, Authenticated Users)
icacls "D:/example-secrets\companies_house_api_key" /inheritance:r
icacls "D:/example-secrets\companies_house_api_key" /grant:r "$env:USERNAME:(R)" "SYSTEM:(F)" "BUILTIN\Administrators:(F)"
# 2. Sprawdzenie: tylko te trzy wpisy
icacls "D:/example-secrets\companies_house_api_key"
```

Zasady:
- klucz **tylko** w `D:/example-secrets`; nie w repozytorium, `.env`, workflow n8n, README ani logach,
- klucz trafia **wyłącznie** do kontenera `api` jako Docker secret `companies_house_api_key` (czytany przez `readOptionalSecret`); n8n nadal używa tylko tokenu ingest,
- wpis `companies_house_api_key` w `docker-compose.yml` dodać **dopiero, gdy plik istnieje** (inaczej compose nie wystartuje),
- po podłączeniu sprawdzić obecność **bez wypisywania wartości**:
  ```powershell
  docker exec linkaro-mvp-api-1 sh -c 'test -s /run/secrets/companies_house_api_key && echo present'
  ```
- po teście przeszukać logi (wzorzec nie może wystąpić w logach):
  ```powershell
  docker logs linkaro-mvp-api-1 --since 1h 2>&1 | Select-String -Pattern "Basic|apiKey|companies_house" 
  ```

### Zalecenie (osobna zgoda)

Zaostrzyć ACL również dla czterech istniejących sekretów (ten sam wzorzec co wyżej). Dziś każdy lokalny użytkownik może je odczytać lub zmienić. Po zmianie sprawdzić, że `api`, `n8n` i `postgres` nadal startują.

## 3. Procedura rzeczywistego testu

Wymaga: anulowania z punktu 1 wykonanego, klucza podłączonego z punktu 2.

**Krok A – maks. 3 zapytania testowe** (test `companies-house.live.test.ts`, 2 zapytania: strona 1 i strona 2):
```powershell
docker run --rm -v "D:/example-secrets\companies_house_api_key:/run/secrets/ch:ro" linkaro-api-test sh -c 'COMPANIES_HOUSE_API_KEY=$(cat /run/secrets/ch) node --test dist-test/discovery/companies-house.live.test.js'
```
Klucz nie pojawia się w linii poleceń (czyta go kontener z pliku montowanego tylko do odczytu).
Oczekiwane: format `hits`/`items`, `totalResults` liczbą, numery w formacie CH, brak powtórek między stronami.

**Krok B – zadanie 10 nowych firm** (jedno zlecenie, przez panel „Zlecenia” lub API):
- SIC `81210`, region `Scotland`, `target_count = 10`.
- Wykonanie: harmonogram n8n albo ręczne uruchomienie węzła „Ręczne uruchomienie”.

**Krok C – weryfikacja w PostgreSQL:**
```sql
SELECT status, count(*) FROM discovery_jobs WHERE id = '<ID>' GROUP BY 1;
SELECT status, verification_status, count(*) FROM companies WHERE discovery_job_id = '<ID>' GROUP BY 1,2;
SELECT dc.rule, dc.confidence, dc.status, count(*) FROM duplicate_candidates dc
  JOIN companies c ON c.id IN (dc.company_low, dc.company_high)
 WHERE c.discovery_job_id = '<ID>' GROUP BY 1,2,3;
```
Oczekiwane: nowe firmy wyłącznie `pending` + `needs_review`; liczba nowych ≤ 10.

**Raport końcowy:** nowe (`created_count`), istniejące (`existing_count`), kandydaci na duplikaty (`duplicate_candidates_created`), odfiltrowane (`filtered_count`), pobrane (`fetched_count`). Liczba zapytań do API: z logów.

Znane ograniczenia:
- parametr `location` w Companies House nie ma udokumentowanego znaczenia; filtr regionu stosuje lokalnie `region_filter`, więc zlecenie może przeglądać kilka stron (ograniczone `max_pages` = 5),
- Companies House nie podaje e-maili ani stron www: nowe firmy nie mają danych kontaktowych,
- wszystkie żądania idą przez limiter 600 ms; po 429 zlecenie wraca do kolejki.

## 4. Czego to nie robi

- nie wysyła żadnej wiadomości,
- nie zatwierdza firm (wszystkie zostają `pending`),
- nie zmienia `n8n-linkaro`, `linkaro-nocodb`, oryginalnej bazy JSON ani localStorage.
