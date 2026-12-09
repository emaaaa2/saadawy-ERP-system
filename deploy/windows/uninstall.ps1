#Requires -Version 5.1
<#
.SYNOPSIS
  إزالة خدمات Saadawy ERP من الجهاز. البيانات والنسخ الاحتياطية بتفضل زي ما هي إلا لو طلبت غير كده.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File C:\SaadawyERP\uninstall.ps1
  … -RemoveEverything   (يمسح قاعدة البيانات والملفات والنسخ — بيطلب تأكيد مكتوب)
#>
[CmdletBinding()]
param(
  [string]$InstallDir = 'C:\SaadawyERP',
  [switch]$RemovePostgres,
  [switch]$RemoveEverything
)
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $Here 'scripts\lib.ps1')
Assert-Admin
$settings = Get-Content -Raw (Join-Path $InstallDir 'config\install.json') -ErrorAction SilentlyContinue | ConvertFrom-Json
$hostName = if ($settings) { $settings.hostName } else { 'erp.saadawy.local' }

if ($RemoveEverything) {
  Write-Host "This deletes the database, every stored file and every backup in $InstallDir. It cannot be undone." -ForegroundColor Red
  if ((Read-Host 'Type DELETE to continue') -ne 'DELETE') { Fail 'cancelled' }
  $RemovePostgres = $true
}

Say 'Services'
Stop-AppServices
foreach ($s in $Services) {
  $exe = Join-Path $InstallDir "services\$s.exe"
  if ((Get-Service $s -ErrorAction SilentlyContinue) -and (Test-Path $exe)) { & $exe uninstall | Out-Null; Ok "$s removed" }
}
try { Get-NetFirewallRule -DisplayName 'Saadawy ERP (HTTPS)' -ErrorAction Stop | Remove-NetFirewallRule } catch { & netsh.exe advfirewall firewall delete rule name="Saadawy ERP (HTTPS)" 2>&1 | Out-Null }
$hosts = "$env:windir\System32\drivers\etc\hosts"
Set-Content -LiteralPath $hosts -Encoding ASCII -Value @(Get-Content -LiteralPath $hosts | Where-Object { $_ -notmatch '# Saadawy ERP$' })
$store = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
$store.Open('ReadWrite')
$store.Certificates | Where-Object { $_.Subject -match 'Saadawy ERP' } | ForEach-Object { $store.Remove($_) }
$store.Close()
Ok 'firewall rule, hosts entry and certificate removed'

if ($RemovePostgres) {
  Say 'PostgreSQL'
  $un = Join-Path $PgHome 'uninstall-postgresql.exe'
  if (Test-Path $un) { Start-Process $un -ArgumentList '--mode', 'unattended' -Wait; Ok 'PostgreSQL removed' }
}
if ($RemoveEverything) {
  Remove-Item $InstallDir -Recurse -Force
  Ok "$InstallDir deleted"
} else {
  Write-Host "`nData kept in $InstallDir (database files in pgdata, uploads in storage, backups in backups)." -ForegroundColor Green
}
