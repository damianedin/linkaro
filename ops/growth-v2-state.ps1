# Stan bazy produkcyjnej tylko do odczytu (BEGIN READ ONLY … ROLLBACK). Uzycie:
#   ops\growth-v2-state.ps1 -Out backups\state-before-X.txt          (zapis BEFORE)
#   ops\growth-v2-state.ps1 -Compare backups\state-before-X.txt      (AFTER + porownanie; exit 1 przy roznicy)
param([string]$Out = '', [string]$Compare = '')
$q = @'
BEGIN READ ONLY;
SELECT 'companies', count(*)::text FROM companies
UNION ALL SELECT 'candidates', count(*)::text FROM discovery_candidates
UNION ALL SELECT 'cand_fp', md5(string_agg(id::text||status, ',' ORDER BY id)) FROM discovery_candidates
UNION ALL SELECT 'comp_fp', md5(string_agg(id::text||coalesce(website,'')||coalesce(email,'')||website_status, ',' ORDER BY id)) FROM companies
UNION ALL SELECT 'sends', count(*)::text FROM outreach_sends
UNION ALL SELECT 'followups', count(*)::text FROM outreach_followups
UNION ALL SELECT 'active_jobs', count(*)::text FROM discovery_jobs WHERE status IN ('queued','running')
UNION ALL SELECT 'auto_send', value::text FROM app_settings WHERE key='auto_send'
UNION ALL SELECT 'schema_migrations', count(*)::text FROM schema_migrations
UNION ALL SELECT 'brave_units', coalesce(sum(units),0)::text FROM search_usage;
ROLLBACK;
'@
$state = docker exec linkaro-mvp-postgres-1 psql -U mala_owner -d mala_baza -At -F '=' -c $q | Where-Object { $_ -notin 'BEGIN', 'ROLLBACK' }
if ($LASTEXITCODE -ne 0 -or -not $state) { Write-Output 'BLAD: odczyt stanu nieudany'; exit 2 }
if ($Out) { $state | Out-File -Encoding utf8 $Out }
if (-not $Compare) { $state; exit 0 }
$before = Get-Content $Compare
$diff = 0
foreach ($line in $state) {
  $key = $line.Split('=')[0]
  $b = $before | Where-Object { $_.Split('=')[0] -eq $key }
  if ($b -eq $line) { '{0,-48} SAME' -f $line } else { $diff++; '{0,-48} DIFF before={1}' -f $line, $b }
}
if ($diff) { "ROZNICE: $diff"; exit 1 } else { 'BEFORE = AFTER'; exit 0 }
