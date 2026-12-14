<#
.SYNOPSIS
  Growth v2: kontrola gotowości do aktywacji (TYLKO ODCZYT). Niczego nie wdraża, nie restartuje i nie zmienia.
.DESCRIPTION
  Sprawdza warunki z runbooka (docs/GROWTH-V2-ACTIVATION-RUNBOOK.md w tidyrow-audit):
  obraz kandydata (moduły v2, 021 wstrzymana), tag rollbacku, kopia bazy, migracje 018–020 bez 021 na produkcji,
  flaga, auto_send, runner discovery i CH wyłączone, zapas pamięci VM, /health.
  Wynik READY oznacza: technicznie gotowe do decyzji właściciela. Aktywację wykonuje człowiek.
#>
param(
  [string]$CandidateTag = 'linkaro-mvp-api:growth-v2-candidate',
  [string]$RollbackTag = 'linkaro-mvp-api:before-growth-v2',
  [string]$BackupDir = 'C:/example/linkaro-source\backups',
  [string[]]$AllowStartupMigrations = @(),
  # Od B3 (10.12.2026) GROWTH_V2_ENABLED=true celowo (trwały licznik Brave); bez przełącznika bramka wymaga flagi OFF.
  [switch]$GrowthV2EnabledExpected,
  [int]$MinFreeMemoryMB = 300
)

$ErrorActionPreference = 'Stop'
$failures = New-Object System.Collections.Generic.List[string]
function Test-Gate([string]$Name, [bool]$Ok, [string]$Detail) {
  $mark = if ($Ok) { 'OK  ' } else { 'FAIL' }
  Write-Output ("[{0}] {1}: {2}" -f $mark, $Name, $Detail)
  if (-not $Ok) { $failures.Add($Name) }
}
function Invoke-Sql([string]$Sql) {
  $wrapped = "BEGIN READ ONLY; $Sql; ROLLBACK;"
  return (docker exec linkaro-mvp-postgres-1 psql -U mala_owner -d mala_baza -Atq -c $wrapped) -join ''
}

# 1. Obraz kandydata: zawiera moduły v2 i migrację 021 tylko jako wstrzymaną.
$candidate = docker images $CandidateTag --format '{{.ID}}'
Test-Gate 'image.candidate' ([bool]$candidate) "$CandidateTag = $candidate"
if ($candidate) {
  $modules = docker run --rm --network none --memory 128m $CandidateTag sh -c 'ls dist/growth/routes.js dist/growth/identity-store.js dist/growth/claims-store.js dist/growth/growth-metrics.js dist/growth/claim-routes.js dist/growth/discovery-v2.js dist/growth/lead-intelligence.js dist/growth/sources/registry.js dist/growth/discovery-routes.js dist/growth/lead-store.js 2>/dev/null | wc -l'
  Test-Gate 'image.modules' ([int]$modules -eq 10) "moduły v2 w obrazie: $modules/10"
  $held = docker run --rm --network none --memory 128m $CandidateTag node -e "import('./dist/migration-policy.js').then(m=>{const fs=require('node:fs');const g=fs.readdirSync('/app/migrations').filter(f=>/^0\d\d_(business_claims|growth_leads_discovery_v2)\.sql$/.test(f));console.log(g.length===2&&g.every(f=>m.HELD_MIGRATIONS.includes(f)))})"
  Test-Gate 'image.021_held' ($held -eq 'true') "claims i growth_leads (pliki w obrazie) na liście HELD: $held"
  # Migracje, które API zastosuje SAMO przy starcie (nie wstrzymane i jeszcze nie zapisane w schema_migrations).
  # Każda pozycja tutaj zmieni schemat produkcji przy wdrożeniu – musi być świadomie zaakceptowana (-AllowStartupMigrations).
  $applied = Invoke-Sql "SELECT coalesce(string_agg(name, ','), '') FROM schema_migrations"
  $pending = docker run --rm --network none --memory 128m -e "APPLIED=$applied" $CandidateTag node -e "import('./dist/migration-policy.js').then(async m=>{const fs=await import('node:fs');console.log(m.selectMigrationsToApply(fs.readdirSync('/app/migrations'),new Set(process.env.APPLIED.split(',')),m.HELD_MIGRATIONS).join(','))})"
  $expected = ($AllowStartupMigrations | Sort-Object) -join ','
  Test-Gate 'image.startup_migrations' ((($pending -split ',' | Where-Object { $_ } | Sort-Object) -join ',') -eq $expected) "API zastosuje przy starcie: $(if ($pending) { $pending } else { '(nic)' }); dozwolone: $(if ($expected) { $expected } else { '(nic)' })"
}
$rollback = docker images $RollbackTag --format '{{.ID}}'
Test-Gate 'image.rollback_tag' ([bool]$rollback) "$RollbackTag = $rollback"

# 2. Kopia bazy sprzed zmian.
$dump = Get-ChildItem $BackupDir -Filter 'mala_baza_*.dump' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
Test-Gate 'backup.dump' ([bool]$dump -and $dump.Length -gt 0) $(if ($dump) { "$($dump.Name) ($([int]($dump.Length/1KB)) KB)" } else { 'brak' })

# 3. Produkcja: struktury v2, brak 021, flaga, automaty.
Test-Gate 'db.v2_tables' ((Invoke-Sql "SELECT count(*) FROM pg_tables WHERE tablename IN ('candidate_site_findings','search_usage','company_identities','company_identity_keys','identity_merge_proposals')") -eq '5') 'tabele 018–020'
Test-Gate 'db.021_not_applied' ((Invoke-Sql "SELECT to_regclass('public.business_claims') IS NULL") -eq 't') 'business_claims nie istnieje'
# 023 zastosowana ręcznie w B2 (10.12.2026): wymagana spójność (obie tabele albo żadna) i brak aktywnego przebiegu.
$t023 = Invoke-Sql "SELECT (to_regclass('public.lead_assessments') IS NULL)::int + (to_regclass('public.discovery_v2_runs') IS NULL)::int"
$active023 = if ($t023 -eq '0') { Invoke-Sql "SELECT count(*) FROM discovery_v2_runs WHERE status IN ('queued','running')" } else { '0' }
Test-Gate 'db.023_consistent' (($t023 -eq '0' -or $t023 -eq '2') -and $active023 -eq '0') "tabele 023: $(if ($t023 -eq '0') { 'obie istnieją' } elseif ($t023 -eq '2') { 'brak (nie zastosowana)' } else { 'NIESPÓJNE' }); aktywne przebiegi v2: $active023"
Test-Gate 'db.auto_send_off' ((Invoke-Sql "SELECT coalesce((SELECT (value->>'enabled')::boolean FROM app_settings WHERE key = 'auto_send'), false)") -eq 'f') 'auto_send=false'
$envs = docker inspect linkaro-mvp-api-1 --format '{{range .Config.Env}}{{println .}}{{end}}'
$flag = ([string](@($envs | Where-Object { $_ -like 'GROWTH_V2_ENABLED=*' }) | Select-Object -First 1)) -replace '^GROWTH_V2_ENABLED=', ''
if ($GrowthV2EnabledExpected) { Test-Gate 'api.flag_expected_on' ($flag -eq 'true') "GROWTH_V2_ENABLED=$(if ($flag) { $flag } else { '(nieustawiona)' }) (oczekiwane true od B3)" }
else { Test-Gate 'api.flag_currently_off' ($flag -ne 'true') "GROWTH_V2_ENABLED=$(if ($flag) { $flag } else { '(nieustawiona)' })" }
$active = (docker exec linkaro-mvp-n8n-1 node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/home/node/.n8n/database.sqlite',{readOnly:true});console.log(d.prepare('select id from workflow_entity where active=1').all().map(r=>r.id).join('\n'))" 2>$null)  # lekki odczyt SQLite (n8n list:workflow uruchamiał drugą instancję n8n i blokował VM)
Test-Gate 'n8n.read_ok' ($LASTEXITCODE -eq 0) 'odczyt bazy n8n (readOnly); bez tego kontrole workflow poniżej nie są wiarygodne'
Test-Gate 'n8n.discovery_runner_off' (-not ($active -match 'ugMCz3Ud55Oof5Qy')) 'runner discovery nieaktywny'
Test-Gate 'n8n.daily_ch_off' (-not ($active -match 'tWwAEcCaXKbvDMob')) 'codzienne CH nieaktywne'

# 4. Zasoby i zdrowie.
$memTotal = [long](docker info --format '{{.MemTotal}}')
$used = 0.0
foreach ($line in (docker stats --no-stream --format '{{.MemUsage}}')) {
  $value = ($line -split '/')[0].Trim()
  if ($value -match '^([\d.]+)\s*([KMG]i?B)$') {
    $n = [double]$Matches[1]
    $used += switch -Regex ($Matches[2]) { '^K' { $n / 1024 } '^M' { $n } '^G' { $n * 1024 } }
  }
}
$free = [int]($memTotal / 1MB - $used)
Test-Gate 'vm.free_memory' ($free -ge $MinFreeMemoryMB) "~$free MB wolne (min. $MinFreeMemoryMB)"
try {
  $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/health' -TimeoutSec 5
  Test-Gate 'api.health' ($health.status -eq 'ok') ($health | ConvertTo-Json -Compress)
} catch { Test-Gate 'api.health' $false $_.Exception.Message }

if ($failures.Count -eq 0) { Write-Output 'WYNIK: READY – technicznie gotowe; aktywacja wymaga decyzji właściciela (runbook).'; exit 0 }
Write-Output ("WYNIK: NOT READY ({0})" -f ($failures -join ', ')); exit 1
