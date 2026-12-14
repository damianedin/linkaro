<#
.SYNOPSIS
  Bezpieczny build obrazu API LINKARO na tym samym Docker Desktop co produkcja.

.DESCRIPTION
  Zabezpieczenia (po incydencie 10.12.2026, gdy build zagłodził maszynę wirtualną Dockera o pamięci ~2 GB):
   1. Tag docelowy NIE może być `latest` (chyba że -AllowLatest): build nie podmienia obrazu produkcji.
   2. Kontrola przed startem: /health produkcji odpowiada, a wolna pamięć VM >= limit buildu + zapas.
   3. Klasyczny builder (DOCKER_BUILDKIT=0) z TWARDYMI limitami kontenera budującego: --memory, --memory-swap, --cpu-quota.
      Przekroczenie pamięci kończy build błędem (OOM w kontenerze buildu), a nie zagłodzeniem produkcji.
   4. Cache warstw: Dockerfile kopiuje package*.json przed źródłami, więc `npm ci` nie powtarza się bez zmiany zależności.
   5. Monitoring /health co 5 s w trakcie buildu: 2 kolejne błędy albo 2 kolejne odpowiedzi > progu → build przerwany.
  Skrypt nie restartuje ani nie wdraża niczego.

.EXAMPLE
  powershell -File C:/example/linkaro-source\ops\safe-build.ps1 -Tag linkaro-mvp-api:growth-v2-candidate
  powershell -File C:/example/linkaro-source\ops\safe-build.ps1 -Tag linkaro-api-growth-test -Target test
#>
param(
  [Parameter(Mandatory = $true)][string]$Tag,
  [string]$Target = '',
  [int]$MemoryMB = 512,
  [double]$Cpus = 2,
  [int]$ReserveMB = 150,
  [int]$LatencyLimitMs = 2500,
  [string]$Context = 'C:/example/linkaro-source',
  [string]$HealthUrl = 'http://127.0.0.1:8787/health',
  [switch]$AllowLatest
)
$ErrorActionPreference = 'Stop'

if (-not $AllowLatest -and ($Tag -notmatch ':' -or $Tag -match ':latest$') -and $Tag -match '^linkaro-mvp-api') {
  throw "Tag '$Tag' podmieniłby obraz produkcji (linkaro-mvp-api:latest). Użyj osobnego tagu albo -AllowLatest w oknie serwisowym."
}

function Get-Health {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 $HealthUrl
    return @{ ok = ($r.StatusCode -eq 200); ms = $sw.ElapsedMilliseconds }
  } catch { return @{ ok = $false; ms = $sw.ElapsedMilliseconds } }
}

function Get-FreeVmMB {
  $total = [double](docker info --format '{{.MemTotal}}') / 1MB
  $used = 0.0
  foreach ($line in (docker stats --no-stream --format '{{.MemUsage}}')) {
    $value = ($line -split '/')[0].Trim()
    if ($value -match '^([\d.]+)\s*([KMG]i?B)$') {
      $n = [double]$Matches[1]
      switch -Regex ($Matches[2]) { '^K' { $n = $n / 1024 } '^G' { $n = $n * 1024 } }
      $used += $n
    }
  }
  return [int]($total - $used)
}

# 1. Kontrole wstępne
$h = Get-Health
if (-not $h.ok) { throw "Produkcja /health nie odpowiada przed buildem – przerywam (nie startuję)." }
$free = Get-FreeVmMB
Write-Output "Wolna pamięć VM: ~$free MB; limit buildu: $MemoryMB MB; zapas: $ReserveMB MB"
if ($free -lt ($MemoryMB + $ReserveMB)) { throw "Za mało wolnej pamięci VM ($free MB) na build z limitem $MemoryMB MB + zapas $ReserveMB MB." }

# 2. Build z limitami (klasyczny builder obsługuje --memory / --cpu-quota)
$log = Join-Path $env:TEMP ("linkaro-safe-build-{0:yyyyMMddTHHmmss}.log" -f (Get-Date).ToUniversalTime())
$buildArgs = @('build', '--memory', "${MemoryMB}m", '--memory-swap', "${MemoryMB}m", '--cpu-period', '100000', '--cpu-quota', [string][int]($Cpus * 100000),
  '--force-rm', '-f', 'api/Dockerfile', '-t', $Tag)
if ($Target) { $buildArgs += @('--target', $Target) }
$buildArgs += '.'
$env:DOCKER_BUILDKIT = '0'
Write-Output "Build: docker $($buildArgs -join ' ')  (log: $log)"
$proc = Start-Process -FilePath 'docker' -ArgumentList $buildArgs -WorkingDirectory $Context -NoNewWindow -PassThru -RedirectStandardOutput $log -RedirectStandardError "$log.err"
$null = $proc.Handle  # PowerShell 5.1: bez uchwytu ExitCode po zakończeniu jest pusty

# 3. Monitoring produkcji w trakcie buildu
$bad = 0
while (-not $proc.HasExited) {
  Start-Sleep -Seconds 5
  $h = Get-Health
  $slow = (-not $h.ok) -or ($h.ms -gt $LatencyLimitMs)
  $bad = if ($slow) { $bad + 1 } else { 0 }
  Write-Output ("{0:HH:mm:ss} health ok={1} {2} ms" -f (Get-Date), $h.ok, $h.ms)
  if ($bad -ge 2) {
    Write-Output 'DEGRADACJA PRODUKCJI – przerywam build.'
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "ParentProcessId=$($proc.Id)" -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    exit 2
  }
}
$proc.WaitForExit()
Get-Content $log -Tail 5
if ($proc.ExitCode -ne 0) { Get-Content "$log.err" -Tail 20; Write-Output "BUILD NIEUDANY (exit $($proc.ExitCode))"; exit $proc.ExitCode }
Write-Output ("OBRAZ: {0} {1}" -f $Tag, (docker images $Tag --format '{{.ID}}'))
$h = Get-Health
Write-Output "Produkcja po buildzie: ok=$($h.ok) $($h.ms) ms"
exit 0
