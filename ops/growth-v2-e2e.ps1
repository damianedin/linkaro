<#
.SYNOPSIS
  Growth v2: test end-to-end obrazu kandydata z GROWTH_V2_ENABLED=true na KOPII TESTOWEJ (mala_test*).
.DESCRIPTION
  Uruchamia izolowany kontener (127.0.0.1:18787, limit pamięci) z tymczasowymi sekretami testowymi, bez kluczy Brave/CH/Tavily,
  bez SMTP i z wewnętrznym zegarem wysyłki wyłączonym (AUTO_SEND_SCHEDULER=n8n, nikt nie woła tick). Sprawdza /health,
  endpointy Growth v2 i ochronę admina, potem usuwa kontener i sekrety. Produkcja nie jest dotykana.
#>
param(
  [string]$Image = 'linkaro-mvp-api:growth-v2-candidate',
  [Parameter(Mandatory = $true)][string]$TestDbPasswordFile,
  [string]$TestDbName = 'mala_test_growth',
  [int]$TestDbPort = 55432,
  [int]$HostPort = 18787,
  [string]$MemoryLimit = '256m',
  [switch]$FlagOff,
  # enabled = GROWTH_V2_ENABLED=true; readonly = tylko GROWTH_V2_READONLY_API=true (bez licznika Brave); off = obie wyłączone.
  [ValidateSet('enabled', 'readonly', 'off')][string]$Mode = 'enabled',
  # Trasy Claim (CLAIMS_ENABLED=true, Origin testowy); wymaga migracji 021 na kopii testowej.
  [switch]$Claims,
  # Opcjonalnie: synchronizacja Tidyrow (dist-test z src) z tego kontenera do KOPII bazy Tidyrow – bez audytów (bez `run`).
  [string]$TidyrowCli = '',
  [string]$TidyrowCopy = ''
)

$ErrorActionPreference = 'Stop'
if ($TestDbName -notmatch '^mala_test[a-z0-9_]*$') { throw "Dozwolona tylko baza mala_test*, nie $TestDbName" }
$name = 'linkaro-growth-e2e'
$secrets = Join-Path $env:TEMP ("linkaro-e2e-secrets-" + [guid]::NewGuid().ToString('N'))
$failures = New-Object System.Collections.Generic.List[string]
function Test-Step([string]$Name, [bool]$Ok, [string]$Detail) {
  Write-Output ("[{0}] {1}: {2}" -f $(if ($Ok) { 'OK  ' } else { 'FAIL' }), $Name, $Detail)
  if (-not $Ok) { $failures.Add($Name) }
}
function New-TestSecret { -join ((48..57) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ }) }
function Invoke-Api([string]$Path, [hashtable]$Headers = @{}) {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$HostPort$Path" -Headers $Headers -UseBasicParsing -TimeoutSec 60
    return @{ code = [int]$r.StatusCode; body = $r.Content }
  } catch [System.Net.WebException] {
    $resp = $_.Exception.Response
    return @{ code = $(if ($resp) { [int]$resp.StatusCode } else { 0 }); body = '' }
  }
}

try {
  New-Item -ItemType Directory -Path $secrets | Out-Null
  $admin = New-TestSecret
  $utf8 = New-Object Text.UTF8Encoding $false
  [IO.File]::WriteAllText((Join-Path $secrets 'postgres_password'), (Get-Content $TestDbPasswordFile -Raw).Trim(), $utf8)
  [IO.File]::WriteAllText((Join-Path $secrets 'admin_password'), $admin, $utf8)
  [IO.File]::WriteAllText((Join-Path $secrets 'ingest_token'), (New-TestSecret), $utf8)

  docker rm -f $name 2>$null | Out-Null
  if ($FlagOff) { $Mode = 'off' }
  $flag = if ($Mode -eq 'enabled') { 'true' } else { 'false' }
  $readonly = if ($Mode -eq 'readonly') { 'true' } else { 'false' }
  $origin = 'https://claims-e2e.test'
  # Odcisk danych kopii testowej: tryby odczytu nie mogą zmienić firm, kandydatów ani wysyłek.
  $fpSql = "SELECT md5(string_agg(x, '|')) FROM (SELECT (SELECT md5(string_agg(id::text||status, ',' ORDER BY id)) FROM discovery_candidates) AS x UNION ALL SELECT (SELECT md5(string_agg(id::text||coalesce(website,'')||coalesce(email,'')||website_status, ',' ORDER BY id)) FROM companies) UNION ALL SELECT (SELECT count(*)::text FROM outreach_sends) UNION ALL SELECT (SELECT coalesce(sum(units),0)::text FROM search_usage)) t"
  $pgpw = (Get-Content $TestDbPasswordFile -Raw).Trim()
  $fpBefore = (docker exec -e "PGPASSWORD=$pgpw" linkaro-growth-testdb psql -U mala_owner -d $TestDbName -Atc $fpSql)
  $runArgs = @('run', '-d', '--name', $name, '--memory', $MemoryLimit, '--cpus', '1', '-p', "127.0.0.1:${HostPort}:8787",
    '--add-host', 'host.docker.internal:host-gateway', '-v', "${secrets}:/run/secrets:ro",
    '-e', 'DB_HOST=host.docker.internal', '-e', "DB_PORT=$TestDbPort", '-e', "DB_NAME=$TestDbName", '-e', 'DB_USER=mala_owner',
    '-e', "GROWTH_V2_ENABLED=$flag", '-e', "GROWTH_V2_READONLY_API=$readonly",
    '-e', "CLAIMS_ENABLED=$(if ($Claims) { 'true' } else { 'false' })", '-e', "CLAIMS_ALLOWED_ORIGIN=$origin", '-e', 'AUTO_SEND_SCHEDULER=n8n', '-e', 'TAVILY_ENABLED=false', $Image)
  docker @runArgs | Out-Null

  $healthy = $false
  for ($i = 0; $i -lt 30 -and -not $healthy; $i++) {
    Start-Sleep -Seconds 2
    $healthy = (Invoke-Api '/health').code -eq 200
  }
  Test-Step 'e2e.health' $healthy "tryb=$Mode, claims=$([bool]$Claims)"
  if ($healthy) {
    $auth = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("admin:$admin")) }
    Test-Step 'e2e.admin_required' ((Invoke-Api '/api/growth/pipeline').code -in 401, 404) 'bez logowania brak dostępu'
    if ($Mode -eq 'off') {
      Test-Step 'e2e.routes_absent_flag_off' ((Invoke-Api '/api/growth/metrics' $auth).code -eq 404) 'trasy v2 nie istnieją'
    } else {
      $m = Invoke-Api '/api/growth/metrics' $auth
      Test-Step 'e2e.metrics' ($m.code -eq 200) $(if ($m.code -eq 200) { $j = $m.body | ConvertFrom-Json; "firmy=$($j.companies.total), kandydaci=$($j.candidates.total), brave=$($j.brave.units)" } else { "HTTP $($m.code)" })
      $r = Invoke-Api '/api/growth/recovery?limit=2000' $auth
      Test-Step 'e2e.recovery' ($r.code -eq 200) $(if ($r.code -eq 200) { $j = $r.body | ConvertFrom-Json; "tryb=$($j.mode), kandydaci=$($j.total), pozycje=$($j.items.Count)" } else { "HTTP $($r.code)" })
      Test-Step 'e2e.identity' ((Invoke-Api '/api/growth/identity?ch=SC900012' $auth).code -eq 200) 'wyszukanie po numerze CH'
      Test-Step 'e2e.pipeline' ((Invoke-Api '/api/growth/pipeline' $auth).body -match 'HUMAN_APPROVAL') 'HUMAN_APPROVAL w przepływie'
    }
    if ($Claims) {
      $claimBody = '{"company_id":"00000000-0000-4000-8000-000000000001","name":"E2E Test","email":"e2e@example.com","method":"manual_document","consent":true}'
      $post = { param($o) try { [int](Invoke-WebRequest -Uri "http://127.0.0.1:$HostPort/api/claims" -Method Post -Body $claimBody -ContentType 'application/json' -Headers @{ Origin = $o } -UseBasicParsing -TimeoutSec 30).StatusCode } catch { [int]$_.Exception.Response.StatusCode } }
      Test-Step 'e2e.claims_foreign_origin' ((& $post 'https://evil.example') -eq 403) 'obcy Origin → 403 (CSRF)'
      Test-Step 'e2e.claims_admin_list' ((Invoke-Api '/api/admin/claims' $auth).code -eq 200) 'lista zgłoszeń dla admina'
      Test-Step 'e2e.claims_admin_guard' ((Invoke-Api '/api/admin/claims').code -eq 401) 'bez logowania 401'
    }
    if ($Mode -ne 'enabled' -and -not $Claims) {
      $fpAfter = (docker exec -e "PGPASSWORD=$pgpw" linkaro-growth-testdb psql -U mala_owner -d $TestDbName -Atc $fpSql)
      Test-Step 'e2e.data_unchanged' ($fpBefore -eq $fpAfter -and $fpBefore) 'firmy, kandydaci, wysyłki i licznik Brave bez zmian'
    }
    if ($TidyrowCli -and $TidyrowCopy) {
      if ((Resolve-Path $TidyrowCopy).Path -like '*tidyrow-audit\data\*') { throw 'TidyrowCopy musi być kopią, nie bazą produkcyjną' }
      $env:LINKARO_API_URL = "http://127.0.0.1:$HostPort"; $env:LINKARO_API_USER = 'admin'; $env:LINKARO_API_PASSWORD = $admin; $env:TIDYROW_AUDIT_DB = $TidyrowCopy
      Push-Location (Split-Path $TidyrowCopy)
      try { $out = (node $TidyrowCli sync 2>$null) -join "`n" } finally { Pop-Location; Remove-Item Env:LINKARO_API_PASSWORD -ErrorAction SilentlyContinue }
      $ok = $out -match '"pages"'
      Test-Step 'e2e.tidyrow_sync_copy' $ok $(if ($ok) { $j = ($out | ConvertFrom-Json).result; "eligible=$($j.eligible), added=$($j.added), changed=$($j.changed), promoted=$($j.promoted), held=$($j.held), queued=$($j.queued)" } else { 'brak wyniku' })
    }
    $errors = @(docker logs $name 2>&1 | Select-String -Pattern '"level":(50|60)').Count
    Test-Step 'e2e.no_error_logs' ($errors -eq 0) "błędy w logach: $errors"
  } else {
    docker logs --tail 20 $name 2>&1 | Select-String -NotMatch 'password|token|secret' | ForEach-Object { Write-Output "  log: $_" }
  }
} finally {
  docker rm -f $name 2>$null | Out-Null
  Remove-Item -Recurse -Force $secrets -ErrorAction SilentlyContinue
}
if ($failures.Count -eq 0) { Write-Output 'WYNIK E2E: OK'; exit 0 }
Write-Output ("WYNIK E2E: FAIL ({0})" -f ($failures -join ', ')); exit 1
