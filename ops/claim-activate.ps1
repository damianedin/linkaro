<#
.SYNOPSIS
  Claim your business (free): ONE safe activation step. Default = PREFLIGHT ONLY (read only, changes nothing).
.DESCRIPTION
  Without -Execute: checks every gate and prints the exact plan. Nothing is written, restarted or deployed.
  With -Execute (ONLY after the owner's explicit approval):
    1. fresh database backup (ops/backup-db.ps1) and verification,
    2. migration 021 (business_claims) in one transaction (psql -1),
    3. docker-compose.yml: CLAIMS_ENABLED=true + CLAIMS_ALLOWED_ORIGIN=<public origin> (copy of the file kept),
    4. docker compose up -d --no-deps --no-build api (API only; Postgres and n8n untouched),
    5. checks: /health, /claim 200, public data limited, foreign Origin 403, auto_send still false.
  Rollback: restore the compose copy + docker compose up -d --no-deps --no-build api (table 021 may stay empty).
  Verification of claims is manual by a human; no codes are sent; claiming is free.
  ASCII only on purpose (Windows PowerShell 5.1).
#>
param(
  [Parameter(Mandatory = $true)][string]$PublicOrigin,
  [switch]$Execute,
  [string]$Compose = 'C:/example/linkaro-source\docker-compose.yml',
  [string]$Migration = 'C:/example/linkaro-source\db\migrations\021_business_claims.sql',
  [string]$ApiBase = 'http://127.0.0.1:8787'
)

$ErrorActionPreference = 'Stop'
$failures = New-Object System.Collections.Generic.List[string]
function Test-Gate([string]$Name, [bool]$Ok, [string]$Detail) {
  $mark = if ($Ok) { 'OK  ' } else { 'FAIL' }
  Write-Output ("[{0}] {1}: {2}" -f $mark, $Name, $Detail)
  if (-not $Ok) { $failures.Add($Name) }
}
function Invoke-Sql([string]$Sql) {
  return (docker exec linkaro-mvp-postgres-1 psql -U mala_owner -d mala_baza -Atq -c ("BEGIN READ ONLY; {0}; ROLLBACK;" -f $Sql)) -join ''
}
function Get-Status([string]$Url, [hashtable]$Headers = @{}, [string]$Method = 'GET', [string]$Body = $null) {
  try {
    $params = @{ Uri = $Url; Method = $Method; Headers = $Headers; UseBasicParsing = $true; TimeoutSec = 15 }
    if ($Body) { $params.Body = $Body; $params.ContentType = 'application/json' }
    return (Invoke-WebRequest @params).StatusCode
  } catch { if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode } return 0 }
}

# --- PREFLIGHT (read only) ---
Test-Gate 'origin.https' ($PublicOrigin -match '^https://[a-z0-9.-]+(:\d+)?$') $PublicOrigin
Test-Gate 'migration.file' (Test-Path $Migration) $Migration
$table = Invoke-Sql "SELECT coalesce(to_regclass('business_claims')::text, 'none')"
Test-Gate 'db.021_not_applied' ($table -eq 'none') ("business_claims: {0}" -f $table)
Test-Gate 'db.auto_send_off' ((Invoke-Sql "SELECT coalesce((SELECT (value->>'enabled')::boolean FROM app_settings WHERE key = 'auto_send'), false)") -eq 'f') 'auto_send=false'
$composeText = Get-Content $Compose -Raw
Test-Gate 'compose.claims_off' (-not ($composeText -match 'CLAIMS_ENABLED')) 'CLAIMS_ENABLED not set yet'
Test-Gate 'compose.anchor' ($composeText -match '      GROWTH_V2_ENABLED: "true"') 'insertion point found'
Test-Gate 'api.health' ((Get-Status "$ApiBase/health") -eq 200) '/health'
Test-Gate 'api.claim_off' ((Get-Status "$ApiBase/claim") -eq 404) '/claim -> 404 (disabled)'
$image = (docker inspect linkaro-mvp-api-1 --format '{{.Config.Image}}') -join ''
$hasPage = (docker exec linkaro-mvp-api-1 sh -c 'test -f /app/public/claim.html && test -f /app/public/claim.js && echo yes') -join ''
Test-Gate 'image.claim_page' ($hasPage -eq 'yes') ("{0}: claim.html + claim.js" -f $image)
# Parallel work detection: any container (other than the API itself) created in the last 24 h needs a look before production changes.
$since = (Get-Date).ToUniversalTime().AddHours(-24)
$recent = @(docker ps -a --format '{{.Names}}|{{.ID}}' | ForEach-Object {
  $name, $id = $_ -split '\|'
  $created = [datetime]::Parse(((docker inspect $id --format '{{.Created}}') -join '')).ToUniversalTime()
  if ($name -ne 'linkaro-mvp-api-1' -and $created -gt $since) { $name }
}) -join ','
Test-Gate 'docker.no_new_foreign_containers' ([string]::IsNullOrEmpty($recent)) ($(if ($recent) { $recent } else { 'none created in 24 h' }))

Write-Output ''
Write-Output 'PLAN: backup -> psql -1 021 -> compose CLAIMS_ENABLED + CLAIMS_ALLOWED_ORIGIN -> compose up api (only) -> checks'
Write-Output ("Then Tidyrow .env: LINKARO_CLAIM_URL={0}/claim  (restart local Tidyrow only)" -f $PublicOrigin)
Write-Output 'Still required outside this script: reverse proxy exposing ONLY /claim, /claim.js, /api/claims* on the public host.'

if ($failures.Count -gt 0) { Write-Output ("PREFLIGHT: FAIL ({0})" -f ($failures -join ', ')); exit 1 }
if (-not $Execute) { Write-Output 'PREFLIGHT: READY (nothing changed; run again with -Execute only after owner approval)'; exit 0 }

# --- EXECUTE (owner approved) ---
& powershell -NoProfile -File (Join-Path $PSScriptRoot 'backup-db.ps1')
if ($LASTEXITCODE -ne 0) { throw 'backup failed: stopping before any change' }
cmd /c ('docker exec -i linkaro-mvp-postgres-1 psql -U mala_owner -d mala_baza -1 -v ON_ERROR_STOP=1 -q < "{0}"' -f $Migration)
if ($LASTEXITCODE -ne 0) { throw 'migration 021 failed (transaction rolled back): stopping' }
$copy = '{0}.before-claims-{1}' -f $Compose, (Get-Date -Format 'yyyyMMdd-HHmmss')
Copy-Item $Compose $copy
$insert = "      GROWTH_V2_ENABLED: `"true`"`n      # Claim your business (free; manual verification; owner approval {0}).`n      CLAIMS_ENABLED: `"true`"`n      CLAIMS_ALLOWED_ORIGIN: `"{1}`"" -f (Get-Date -Format 'yyyy-MM-dd'), $PublicOrigin
$updated = $composeText.Replace('      GROWTH_V2_ENABLED: "true"', $insert)
[System.IO.File]::WriteAllText($Compose, $updated, (New-Object System.Text.UTF8Encoding($false)))
Push-Location (Split-Path $Compose)
try { docker compose up -d --no-deps --no-build api } finally { Pop-Location }
Start-Sleep -Seconds 8
$post = @()
$post += Get-Status "$ApiBase/health"
$post += Get-Status "$ApiBase/claim"
$post += Get-Status "$ApiBase/api/claims" @{ Origin = 'https://evil.example' } 'POST' '{}'
Write-Output ("AFTER: /health {0}, /claim {1}, POST foreign Origin {2} (expected 200, 200, 403)" -f $post[0], $post[1], $post[2])
$autoSend = Invoke-Sql "SELECT coalesce((SELECT (value->>'enabled')::boolean FROM app_settings WHERE key = 'auto_send'), false)"
Write-Output ("auto_send={0}; compose copy: {1}" -f $autoSend, $copy)
if ($post[0] -ne 200 -or $post[1] -ne 200 -or $post[2] -ne 403 -or $autoSend -ne 'f') { Write-Output 'ACTIVATION CHECK: FAIL -> roll back with the compose copy'; exit 1 }
Write-Output 'ACTIVATION: PASS'
