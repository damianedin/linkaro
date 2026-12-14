# Registers (or updates) the Windows scheduled task for the LINKARO n8n watchdog.
# Runs every 5 minutes as the current interactive user (DELL\XXX). No password is stored:
# the task runs only while that user is logged on, which is required for Docker Desktop.
param(
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$taskName = 'LINKARO-n8n-watchdog'
$here = $PSScriptRoot
$script = Join-Path $here 'main.ts'
$node = (Get-Command node.exe).Source

$arguments = '"' + $script + '"'
if ($DryRun) { $arguments += ' --dry-run' }

$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $here
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Controlled restart of linkaro-mvp-n8n-1 when the discovery schedule is stalled (see ops/n8n-watchdog).' -Force | Out-Null

$mode = if ($DryRun) { 'dry-run' } else { 'live' }
Write-Output "Registered $taskName ($mode) as $env:USERDOMAIN\$env:USERNAME"
