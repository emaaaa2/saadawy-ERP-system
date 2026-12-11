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
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\client-setup.ps1 -ServerIp 192.168.1.10 -Cashier  (جهاز كاشير: اختصار "Saadawy POS" بطباعة إيصال من غير نافذة)
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$ServerIp,
  [string]$HostName = 'erp.saadawy.local',
  # SHA-1 fingerprint printed by install.ps1; when given, a different certificate is refused.
  [string]$Fingerprint = '',
  # Till: a desktop shortcut that opens the POS and prints receipts straight to the receipt printer (no print dialog).
  [switch]$Cashier,
  # Receipt printer name as Windows shows it (default: the first printer named like XP-80 / POS-80 / 80mm).
  [string]$ReceiptPrinter = '',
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

if ($Cashier) {
  # Silent printing goes to the Windows default printer, so that must be the receipt printer.
  $printers = @(Get-CimInstance Win32_Printer)
  $receipt = if ($ReceiptPrinter) { $printers | Where-Object { $_.Name -eq $ReceiptPrinter } } else { $printers | Where-Object { $_.Name -match 'XP-?80|POS-?80|80 ?mm' } | Select-Object -First 1 }
  if ($receipt) {
    # Stop Windows from moving the default to whatever printed last (e.g. the barcode printer).
    Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Windows' -Name LegacyDefaultPrinterMode -Value 1 -Type DWord
    Invoke-CimMethod -InputObject $receipt -MethodName SetDefaultPrinter | Out-Null
    Say "Default printer: $($receipt.Name)"
  } else {
    Write-Host "!! receipt printer not found. Install the Xprinter driver, then run again with -ReceiptPrinter '<name>' (names: $(($printers.Name) -join ', '))" -ForegroundColor Yellow
  }

  $browser = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $browser) { throw 'Neither Chrome nor Edge is installed.' }
  # Its own browser profile: --kiosk-printing only applies here, so the normal browser keeps the print dialog
  # (barcode labels go through it to pick the label printer).
  $profileDir = Join-Path $env:ProgramData 'SaadawyERP\pos-browser'
  New-Item -ItemType Directory -Force $profileDir | Out-Null
  & icacls.exe $profileDir /grant '*S-1-5-32-545:(OI)(CI)M' /Q | Out-Null  # Users: modify
  $shell = New-Object -ComObject WScript.Shell
  $lnk = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'Saadawy POS.lnk'))
  $lnk.TargetPath = $browser
  $lnk.Arguments = "--app=https://$HostName/pos --kiosk-printing --user-data-dir=`"$profileDir`" --no-first-run"
  $lnk.IconLocation = "$browser,0"
  $lnk.Save()
  Say "Desktop shortcut 'Saadawy POS': receipts print without a dialog to the default printer"
}

if (-not $NoBrowser) { Start-Process "https://$HostName$(if ($Cashier) { '/pos' })" }
