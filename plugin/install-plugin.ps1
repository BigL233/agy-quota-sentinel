param(
  [string]$ServerUrl = "http://127.0.0.1:8788",
  [string]$ApiToken = "",
  [string]$DeviceId = $env:COMPUTERNAME
)

$TargetDir = Join-Path $HOME ".gemini\config\plugins\quota-sentinel-probe"
New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

Copy-Item (Join-Path $PSScriptRoot "plugin.json") (Join-Path $TargetDir "plugin.json") -Force
Copy-Item (Join-Path $PSScriptRoot "hooks.json") (Join-Path $TargetDir "hooks.json") -Force
Copy-Item (Join-Path $PSScriptRoot "probe.mjs") (Join-Path $TargetDir "probe.mjs") -Force

if (-not $ApiToken) {
  $ApiToken = Read-Host "Enter Sentinel Server API Token (leave blank to edit later)"
}

$Cfg = [ordered]@{
  serverUrl = $ServerUrl.TrimEnd('/')
  apiToken  = $ApiToken.Trim()
  deviceId  = if ($DeviceId) { $DeviceId } else { "work-laptop" }
}
$JsonText = ($Cfg | ConvertTo-Json -Depth 4) + "`n"
[System.IO.File]::WriteAllText((Join-Path $TargetDir "probe.config.json"), $JsonText, [System.Text.UTF8Encoding]::new($false))

Write-Host "[OK] Installed Antigravity global probe plugin to: $TargetDir" -ForegroundColor Green
Write-Host "     Reload VS Code / Antigravity to activate (check Customizations > Installed)." -ForegroundColor Cyan
