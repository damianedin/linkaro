<#
.SYNOPSIS
  LINKARO Growth Engine v2: smoke test TYLKO DO ODCZYTU po wdrożeniu nowego obrazu API z GROWTH_V2_ENABLED=false.

.DESCRIPTION
  Niczego nie zapisuje, nie restartuje i nie uruchamia zleceń. Wykonuje wyłącznie:
   - docker inspect (obraz, zmienne środowiskowe bez wartości sekretów),
   - GET http://127.0.0.1:8787/health,
   - zapytania SQL w transakcji BEGIN READ ONLY ... ROLLBACK,
   - aktywne workflow z bazy SQLite n8n (readOnly, bez uruchamiania CLI n8n),
   - odczyt logów kontenera API.
  Zwraca kod 0, gdy wszystkie kontrole przeszły, 1 w przeciwnym razie.

.PARAMETER ExpectedImageId
  Opcjonalnie: oczekiwany identyfikator obrazu (sha256:...) działającego kontenera API.

.PARAMETER BaselineCompanies / BaselineCandidates
  Opcjonalnie: liczby sprzed wdrożenia; różnica jest zgłaszana (bez wpływu na wynik, bo wzbogacanie może je zmieniać).

.EXAMPLE
  powershell -File C:/example/linkaro-source\ops\growth-v2-smoke.ps1 -BaselineCompanies 175 -BaselineCandidates 437
#>
param(
  [string]$ExpectedImageId = '',
  # Sprawdzaj błędy w logach od tej chwili (ISO), np. po znanym incydencie; domyślnie od startu kontenera.
  [string]$LogsSince = '',
  [int]$BaselineCompanies = -1,
  [int]$BaselineCandidates = -1,
  [string]$ApiContainer = 'linkaro-mvp-api-1',
  [string]$DbContainer = 'linkaro-mvp-postgres-1',
  [string]$N8nContainer = 'linkaro-mvp-n8n-1'
)

$ErrorActionPreference = 'Stop'
$failures = New-Object System.Collections.Generic.List[string]
function Test-Check([string]$Name, [bool]$Ok, [string]$Detail) {
  $mark = if ($Ok) { 'OK  ' } else { 'FAIL' }
  Write-Output ("[{0}] {1}: {2}" -f $mark, $Name, $Detail)
  if (-not $Ok) { $failures.Add($Name) }
}

# 1. Kontener i obraz API
$state = docker inspect $ApiContainer --format '{{.State.Status}}|{{.Image}}|{{.State.StartedAt}}|{{.RestartCount}}'
$status, $imageId, $startedAt, $restarts = $state.Split('|')
Test-Check 'api.running' ($status -eq 'running') "status=$status, start=$startedAt, restarty=$restarts"
if ($ExpectedImageId) { Test-Check 'api.image' ($imageId.Replace('sha256:', '').StartsWith($ExpectedImageId.Replace('sha256:', ''))) $imageId } else { Write-Output "[INFO] api.image: $imageId" }

# 2. Flaga Growth v2 (tylko nazwa i wartość tej jednej zmiennej)
$envs = docker inspect $ApiContainer --format '{{range .Config.Env}}{{println .}}{{end}}'
$flagLine = [string](@($envs | Where-Object { $_ -like 'GROWTH_V2_ENABLED=*' }) | Select-Object -First 1)
$flag = $flagLine -replace '^GROWTH_V2_ENABLED=', ''
Test-Check 'growth_v2.flag_off' ($flag -ne 'true') ("GROWTH_V2_ENABLED=" + $(if ($flag) { $flag } else { '(nieustawiona → false)' }))

# 3. Health
try {
  $health = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 'http://127.0.0.1:8787/health'
  Test-Check 'api.health' ($health.StatusCode -eq 200 -and $health.Content -match '"ok"') $health.Content
} catch { Test-Check 'api.health' $false $_.Exception.Message }

# 4. Baza: tylko odczyt
$sql = @'
BEGIN READ ONLY;
SELECT 'companies', count(*) FROM companies;
SELECT 'candidates', count(*) FROM discovery_candidates;
SELECT 'migrations', count(*) FROM schema_migrations WHERE name IN ('017_email_review.sql','018_candidate_site_findings.sql','019_search_usage_ledger.sql','020_identity_registry.sql','021_business_claims.sql','023_growth_leads_discovery_v2.sql');
SELECT 'v2_objects', count(*) FILTER (WHERE x IS NOT NULL) FROM (VALUES (to_regclass('public.candidate_site_findings')), (to_regclass('public.search_usage')), (to_regclass('public.search_usage_monthly')), (to_regclass('public.company_identities')), (to_regclass('public.company_identity_keys')), (to_regclass('public.identity_merge_proposals'))) AS t(x);
SELECT 'v2_rows', (SELECT count(*) FROM candidate_site_findings) + (SELECT count(*) FROM search_usage) + (SELECT count(*) FROM company_identities) + (SELECT count(*) FROM company_identity_keys) + (SELECT count(*) FROM identity_merge_proposals);
SELECT 'prefilter_written', count(*) FROM discovery_candidates WHERE prefilter_status IS NOT NULL OR presence_class IS NOT NULL;
SELECT 'active_jobs', count(*) FROM discovery_jobs WHERE status IN ('queued', 'running');
SELECT 'auto_send', value::text FROM app_settings WHERE key = 'auto_send';
SELECT 'invalid_constraints', count(*) FROM pg_constraint WHERE NOT convalidated;
SELECT 'invalid_indexes', count(*) FROM pg_index WHERE NOT indisvalid;
ROLLBACK;
'@
$rows = $sql | docker exec -i $DbContainer psql -U mala_owner -d mala_baza -At -v ON_ERROR_STOP=1
$db = @{}
foreach ($line in $rows) { if ($line -match '^([a-z_0-9]+)\|(.*)$') { $db[$Matches[1]] = $Matches[2] } }
Test-Check 'db.companies' ($db.companies -match '^\d+$') ("$($db.companies)" + $(if ($BaselineCompanies -ge 0) { " (przed: $BaselineCompanies)" } else { '' }))
Test-Check 'db.candidates' ($db.candidates -match '^\d+$') ("$($db.candidates)" + $(if ($BaselineCandidates -ge 0) { " (przed: $BaselineCandidates)" } else { '' }))
Test-Check 'db.held_migrations_not_recorded' ($db.migrations -eq '0') "wpisy wstrzymanych migracji (017–022 growth) w schema_migrations: $($db.migrations) (018–020 stosowane ręcznie, bez wpisu)"
Test-Check 'db.v2_structures' ($db.v2_objects -eq '6') "obiekty v2=$($db.v2_objects)/6"
Test-Check 'db.v2_unused_with_flag_off' ($db.v2_rows -eq '0' -and $db.prefilter_written -eq '0') "wiersze v2=$($db.v2_rows), kolumny v2 zapisane=$($db.prefilter_written)"
Test-Check 'db.no_active_jobs' ($db.active_jobs -eq '0') "aktywne zlecenia=$($db.active_jobs)"
Test-Check 'db.auto_send_off' ($db.auto_send -match '"enabled":\s*false') "auto_send=$($db.auto_send)"
Test-Check 'db.integrity' ($db.invalid_constraints -eq '0' -and $db.invalid_indexes -eq '0') "ograniczenia=$($db.invalid_constraints), indeksy=$($db.invalid_indexes)"

# 5. n8n: Discovery runner i codzienne CH muszą być nieaktywne
$active = (docker exec $N8nContainer node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/home/node/.n8n/database.sqlite',{readOnly:true});console.log(d.prepare('select id from workflow_entity where active=1').all().map(r=>r.id).join('\n'))" 2>$null)  # lekki odczyt SQLite (n8n list:workflow uruchamiał drugą instancję n8n i blokował VM)
Test-Check 'n8n.read_ok' ($LASTEXITCODE -eq 0) 'odczyt bazy n8n (readOnly); bez tego kontrole workflow poniżej nie są wiarygodne'
Test-Check 'n8n.discovery_runner_off' (-not ($active -match 'ugMCz3Ud55Oof5Qy')) 'ugMCz3Ud55Oof5Qy'
Test-Check 'n8n.daily_ch_off' (-not ($active -match 'tWwAEcCaXKbvDMob')) 'tWwAEcCaXKbvDMob'

# 6. Logi API od startu kontenera: brak błędów (pino level 50/60)
$logsFrom = if ($LogsSince) { $LogsSince } else { $startedAt }
$errors = docker logs $ApiContainer --since $logsFrom 2>&1 | Select-String -Pattern '"level":(50|60)'
Test-Check 'api.logs_no_errors' ($errors.Count -eq 0) "błędy w logach od ${logsFrom}: $($errors.Count)"

if ($failures.Count -gt 0) { Write-Output "WYNIK: FAIL ($($failures -join ', '))"; exit 1 }
Write-Output 'WYNIK: OK – wszystkie kontrole tylko do odczytu przeszły.'
exit 0
