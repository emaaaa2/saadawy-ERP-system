#Requires -Version 5.1
<#
.SYNOPSIS
  حالة Saadawy ERP على الجهاز الرئيسي: الخدمات، الرد عبر HTTPS، المساحة، آخر نسخة احتياطية.
#>
[CmdletBinding()]
param([string]$InstallDir = 'C:\SaadawyERP')
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $Here 'scripts\lib.ps1')

$settings = Get-Content -Raw (Join-Path $InstallDir 'config\install.json') -ErrorAction SilentlyContinue | ConvertFrom-Json
$hostName = if ($settings) { $settings.hostName } else { 'erp.saadawy.local' }
Write-Host "Saadawy ERP — $(Get-Content (Join-Path $InstallDir 'VERSION') -TotalCount 1)" -ForegroundColor Cyan
$bad = 0
foreach ($s in @($PgService) + $Services) {
  $svc = Get-Service $s -ErrorAction SilentlyContinue
  if (-not $svc) { Warn "$s : not installed"; $bad++ }
  elseif ($svc.Status -ne 'Running') { Warn "$s : $($svc.Status)"; $bad++ }
  else { Ok "$s : running ($($svc.StartType))" }
}
$h = Wait-Health "https://$hostName/api/v1/system/health" (Join-Path $InstallDir 'client\saadawy-ca.crt') 10 '127.0.0.1'
if ($h) { Ok "https://$hostName answers — database $($h.database), up $([int]($h.uptimeSeconds / 60)) min" } else { Warn "https://$hostName does not answer"; $bad++ }
$drive = (Split-Path -Qualifier $InstallDir).TrimEnd(':')
$free = (Get-PSDrive $drive).Free / 1GB
if ($free -lt 5) { Warn ("{0:N1} GB free on {1}: — backups need room" -f $free, $drive); $bad++ } else { Ok ("{0:N1} GB free on {1}:" -f $free, $drive) }
$last = Get-ChildItem (Join-Path $InstallDir 'backups') -Filter '*.sdbk' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($last) {
  $age = (Get-Date) - $last.LastWriteTime
  $msg = "last backup $($last.Name) ($([int]$age.TotalMinutes) min ago)"
  if ($age.TotalHours -gt 3) { Warn $msg; $bad++ } else { Ok $msg }
} else { Warn 'no backup file yet'; $bad++ }
exit $bad
