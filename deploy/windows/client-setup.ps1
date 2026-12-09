#Requires -Version 5.1
<#
.SYNOPSIS
  تجهيز جهاز كاشير أو لابتوب (Windows) عشان يفتح Saadawy ERP. يتشغل كمسؤول مرة واحدة على كل جهاز.

.DESCRIPTION
  1. يثق في شهادة الجهاز الرئيسي المحلية (عشان https:// يشتغل من غير تحذير، والكاميرا والطباعة يشتغلوا).
  2. يربط الاسم erp.saadawy.local بعنوان الجهاز الرئيسي.
  3. يتأكد إن الاتصال شغال ويفتح البرنامج.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\client-setup.ps1 -ServerIp 192.168.1.10
  powershell -ExecutionPolicy Bypass -File .\client-setup.ps1 -ServerIp 192.168.1.10 -Fingerprint 3F2A...  (يتأكد إن الشهادة هي بتاعة جهازك)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$ServerIp,
  [string]$HostName = 'erp.saadawy.local',
  # SHA-1 fingerprint printed by install.ps1; when given, a different certificate is refused.
  [string]$Fingerprint = '',
  [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
function Say([string]$m) { Write-Host ">> $m" -ForegroundColor Cyan }
$p = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run as Administrator.' }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$crt = Join-Path $here 'saadawy-ca.crt'
if (-not (Test-Path $crt)) {
  Say "Downloading the certificate from http://$ServerIp/saadawy-ca.crt"
  $crt = Join-Path $env:TEMP 'saadawy-ca.crt'
  Invoke-WebRequest -UseBasicParsing -Uri "http://$ServerIp/saadawy-ca.crt" -OutFile $crt -TimeoutSec 15
}
$cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2($crt)
if ($cert.Subject -notmatch 'Saadawy ERP') { throw "This is not the Saadawy ERP certificate ($($cert.Subject))." }
if ($Fingerprint -and ($cert.Thumbprint -ne $Fingerprint.Replace(' ', '').ToUpper())) { throw "Fingerprint mismatch: got $($cert.Thumbprint). Do not continue: check the server address." }
$store = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
$store.Open('ReadWrite'); $store.Add($cert); $store.Close()
Say "Certificate trusted ($($cert.Subject), fingerprint $($cert.Thumbprint))"

$hosts = "$env:windir\System32\drivers\etc\hosts"
$lines = @(Get-Content -LiteralPath $hosts -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch "\s$([regex]::Escape($HostName))(\s|$)" })
$lines += "$ServerIp`t$HostName`t# Saadawy ERP"
Set-Content -LiteralPath $hosts -Value $lines -Encoding ASCII
& ipconfig.exe /flushdns | Out-Null
Say "$HostName -> $ServerIp"

# HTTPS to the server (certificate + server), independent of name resolution…
$out = & curl.exe -s --ssl-no-revoke --max-time 10 --cacert $crt --resolve "$($HostName):443:$ServerIp" "https://$HostName/api/v1/system/health"
if ($LASTEXITCODE -ne 0 -or $out -notmatch '"status"') { throw "https://$HostName does not answer from this device. Is the master host on, and on the same network?" }
# …then the name itself.
$resolved = try { @([Net.Dns]::GetHostAddresses($HostName) | ForEach-Object { $_.IPAddressToString }) } catch { @() }
if ($resolved -notcontains $ServerIp) { Write-Host "!! this device does not resolve $HostName yet: restart it, or use https://$ServerIp" -ForegroundColor Yellow }
Write-Host "Ready: https://$HostName" -ForegroundColor Green
if (-not $NoBrowser) { Start-Process "https://$HostName" }
