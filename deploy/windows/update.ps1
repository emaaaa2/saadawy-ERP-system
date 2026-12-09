#Requires -Version 5.1
<#
.SYNOPSIS
  تحديث Saadawy ERP لإصدار جديد. يتشغل كمسؤول من فولدر الإصدار الجديد.

.DESCRIPTION
  1. نسخة احتياطية كاملة الأول (لو فشلت، التحديث بيقف ومفيش حاجة بتتغير).
  2. إيقاف الخدمتين، والإصدار الحالي بيتحفظ في app.prev.
  3. نسخ الإصدار الجديد، وتحديثات قاعدة البيانات، وتشغيل الخدمتين.
  4. لو الخادم ما ردش: الإصدار القديم بيرجع لوحده. (لو تحديثات قاعدة البيانات اتطبقت، استرجع نسخة "قبل التحديث"
     من شاشة النسخ الاحتياطي.)
  البيانات والإعدادات والأسرار (.env) والنسخ الاحتياطية ما بتتلمسش.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\update.ps1
#>
[CmdletBinding()]
param(
  [string]$InstallDir = 'C:\SaadawyERP',
  # Skip the pre-update backup (not recommended; for a broken installation only).
  [switch]$NoBackup
)
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $Here 'scripts\lib.ps1')
Assert-Admin
if (-not (Test-Path (Join-Path $InstallDir '.env'))) { Fail "No installation found in $InstallDir. Use install.ps1." }
if ((Resolve-Path $Here).Path.TrimEnd('\') -eq (Resolve-Path $InstallDir).Path.TrimEnd('\')) { Fail 'Run update.ps1 from the NEW release folder (USB stick), not from the installation.' }

$log = Join-Path $InstallDir ("logs\update-{0:yyyyMMdd-HHmmss}.log" -f (Get-Date))
Start-Transcript -Path $log -Append | Out-Null
try {
  $from = (Get-Content (Join-Path $InstallDir 'VERSION') -TotalCount 1)
  $to = (Get-Content (Join-Path $Here 'VERSION') -TotalCount 1)
  Say "Updating $from  ->  $to"
  $settings = Get-Content -Raw (Join-Path $InstallDir 'config\install.json') | ConvertFrom-Json
  $envFile = Join-Path $InstallDir '.env'
  $cfg = Read-EnvFile $envFile

  if (-not $NoBackup) {
    Say 'Backup before the update'
    Push-Location $InstallDir
    # Exit code decides (warnings on stderr must not count as failure in Windows PowerShell 5.1).
    try { $out = & { $ErrorActionPreference = 'Continue'; & (Join-Path $InstallDir 'runtime\node.exe') (Join-Path $InstallDir 'app\api\dist\system\cli.js') backup 2>&1 } } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { Fail "the backup failed, nothing was changed:`n$out" }
    Ok (($out | Select-Object -Last 1) -replace '^\s+', '')
  }

  Say 'Stopping the services'
  Stop-AppServices
  Ok 'stopped'

  Say 'Installing the new version'
  $prev = Join-Path $InstallDir 'app.prev'
  if (Test-Path $prev) { Remove-Item $prev -Recurse -Force }
  Rename-Item (Join-Path $InstallDir 'app') 'app.prev'
  Copy-Item (Join-Path $InstallDir 'runtime') (Join-Path $InstallDir 'runtime.prev') -Recurse -Force -ErrorAction SilentlyContinue
  $rollback = {
    Warn 'rolling back to the previous version'
    if (Test-Path (Join-Path $InstallDir 'app')) { Remove-Item (Join-Path $InstallDir 'app') -Recurse -Force }
    Rename-Item (Join-Path $InstallDir 'app.prev') 'app'
    & robocopy.exe (Join-Path $InstallDir 'runtime.prev') (Join-Path $InstallDir 'runtime') /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
    Set-Content -LiteralPath (Join-Path $InstallDir 'VERSION') -Value $from -Encoding ASCII
    Start-AppServices
  }
  try {
    foreach ($d in 'app', 'runtime', 'config', 'scripts') {
      & robocopy.exe (Join-Path $Here $d) (Join-Path $InstallDir $d) /MIR /NFL /NDL /NJH /NJS /NP /XF Caddyfile install.json | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "copy of $d failed (robocopy $LASTEXITCODE)" }
    }
    Copy-Item (Join-Path $Here '*.ps1'), (Join-Path $Here 'VERSION') $InstallDir -Force
    Copy-Item (Join-Path $InstallDir 'client-setup.ps1') (Join-Path $InstallDir 'client\client-setup.ps1') -Force
    $cfg['APP_VERSION'] = $to
    Write-Utf8 $envFile ((($cfg.GetEnumerator() | Sort-Object Key | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join "`r`n") + "`r`n")
    Protect-File $envFile
    Write-Caddyfile $InstallDir $settings.hostName $settings.serverIp "$($settings.apiPort)"
    foreach ($s in $Services) { Copy-Item (Join-Path $InstallDir "config\$s.xml") (Join-Path $InstallDir "services\$s.xml") -Force; Copy-Item (Join-Path $InstallDir 'runtime\winsw.exe') (Join-Path $InstallDir "services\$s.exe") -Force }
    Ok 'files replaced'
  } catch {
    & $rollback
    Fail "update failed before the database was touched; the previous version is running again. $_"
  }

  Say 'Database updates (migrations)'
  try {
    $out = Invoke-Migrations $InstallDir $cfg.DATABASE_URL
    Ok (($out -split "`n" | Where-Object { $_ -match 'migration|applied|No pending' } | Select-Object -Last 1).Trim())
  } catch {
    & $rollback
    Fail "database update failed; the previous version is running again. If the screens misbehave, restore the 'before update' backup from the Backups screen. $_"
  }

  Say 'Starting'
  Start-AppServices
  $ca = Join-Path $InstallDir 'client\saadawy-ca.crt'
  $h = Wait-Health "https://$($settings.hostName)/api/v1/system/health" $ca 120 '127.0.0.1'
  if (-not $h -or $h.version -ne $to) {
    Stop-AppServices
    & $rollback
    Fail "the new version did not start; the previous version ($from) is running again. See $InstallDir\logs. If the database was updated, restore the 'before update' backup from the Backups screen."
  }
  Remove-Item (Join-Path $InstallDir 'runtime.prev') -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "`n================  Updated to $to  ================" -ForegroundColor Green
  Write-Host "  The previous version is kept in $InstallDir\app.prev until the next update."
} finally {
  Stop-Transcript | Out-Null
}
