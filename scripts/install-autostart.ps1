param(
  [switch]$Uninstall
)

$TaskName = "AGYQuotaSentinelV2"
$RootDir = Split-Path -Parent $PSScriptRoot
$VbsPath = Join-Path $PSScriptRoot "start-silent.vbs"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "[OK] Removed autostart background task: $TaskName" -ForegroundColor Yellow
  exit 0
}

$Action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$VbsPath`"" -WorkingDirectory $RootDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description "AGY Quota Sentinel v2 silent background monitor" -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "[OK] Registered and started silent background task: $TaskName" -ForegroundColor Green
Write-Host "     Dashboard URL: http://127.0.0.1:8788" -ForegroundColor Cyan
