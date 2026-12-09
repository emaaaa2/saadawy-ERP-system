# Shared helpers for the Saadawy ERP Windows scripts (dot-sourced). Windows PowerShell 5.1 compatible.
$ErrorActionPreference = 'Stop'
$PgService = 'postgresql-x64-17'
$PgHome = 'C:\Program Files\PostgreSQL\17'
$Services = @('SaadawyERP-API', 'SaadawyERP-Web')

function Say([string]$m) { Write-Host "`n>> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host "   OK  $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "   !!  $m" -ForegroundColor Yellow }
function Fail([string]$m) { Write-Host "`nXX  $m" -ForegroundColor Red; throw $m }

function Assert-Admin {
  $p = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Fail 'Run this script as Administrator (right-click PowerShell > Run as administrator).'
  }
}

# Cryptographically random URL-safe secret.
function New-Secret([int]$bytes = 32) {
  $b = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  return ([Convert]::ToBase64String($b)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

# Reads KEY=VALUE lines of a .env file into a hashtable.
function Read-EnvFile([string]$path) {
  $h = @{}
  if (Test-Path $path) {
    foreach ($line in Get-Content -LiteralPath $path -Encoding UTF8) {
      if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*)$') { $h[$Matches[1]] = $Matches[2] }
    }
  }
  return $h
}

# Only Administrators and SYSTEM may read a secret file.
function Protect-File([string]$path) {
  & icacls.exe $path /inheritance:r /grant:r '*S-1-5-32-544:(F)' '*S-1-5-18:(F)' | Out-Null
}

# Writes text as UTF-8 without BOM (what Node, Caddy and WinSW expect).
function Write-Utf8([string]$path, [string]$text) {
  [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding($false)))
}

# Runs SQL as the PostgreSQL superuser; returns trimmed output.
function Invoke-Psql([string]$sql, [string]$superPassword, [string]$database = 'postgres') {
  # Windows PowerShell 5.1 turns any stderr line of a program into an error: judge by the exit code instead.
  $ErrorActionPreference = 'Continue'
  $env:PGPASSWORD = $superPassword
  try {
    $out = $sql | & "$PgHome\bin\psql.exe" -h localhost -p 5432 -U postgres -d $database -v ON_ERROR_STOP=1 -qAt 2>&1
    if ($LASTEXITCODE -ne 0) { Fail "psql: $out" }
    return ($out | Out-String).Trim()
  } finally {
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
  }
}

# The machine's LAN IPv4 (the adapter with a default gateway).
function Get-LanIp {
  $cfg = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1
  if (-not $cfg) { $cfg = Get-NetIPConfiguration | Where-Object { $_.IPv4Address -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1 }
  if (-not $cfg) { return $null }
  return @{ Ip = $cfg.IPv4Address[0].IPAddress; Alias = $cfg.InterfaceAlias; Dhcp = ((Get-NetIPInterface -InterfaceAlias $cfg.InterfaceAlias -AddressFamily IPv4).Dhcp -eq 'Enabled') }
}

# Waits for the API health check through HTTPS (curl.exe ships with Windows 10 1803+). Returns the JSON or $null.
# $connectTo: check HTTPS for the name at a given address, independently of DNS / the hosts file (curl --resolve).
function Wait-Health([string]$url, [string]$caFile, [int]$seconds = 90, [string]$connectTo = '') {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    $curlArgs = @('-s', '--ssl-no-revoke', '--max-time', '5')
    if ($caFile -and (Test-Path $caFile)) { $curlArgs += @('--cacert', $caFile) }
    if ($connectTo) { $curlArgs += @('--resolve', "$(([Uri]$url).Host):443:$connectTo") }
    $curlArgs += $url
    $out = & curl.exe @curlArgs 2>$null
    if ($LASTEXITCODE -eq 0 -and $out -match '"status"') { return ($out | ConvertFrom-Json) }
    Start-Sleep -Seconds 2
  }
  return $null
}

function Install-Service([string]$installDir, [string]$id) {
  $svcDir = Join-Path $installDir 'services'
  New-Item -ItemType Directory -Force $svcDir | Out-Null
  Copy-Item (Join-Path $installDir "runtime\winsw.exe") (Join-Path $svcDir "$id.exe") -Force
  Copy-Item (Join-Path $installDir "config\$id.xml") (Join-Path $svcDir "$id.xml") -Force
  if (-not (Get-Service $id -ErrorAction SilentlyContinue)) {
    & (Join-Path $svcDir "$id.exe") install | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "could not register service $id" }
  }
}

function Stop-AppServices {
  foreach ($s in $Services) {
    $svc = Get-Service $s -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -ne 'Stopped') { Stop-Service $s -Force; $svc.WaitForStatus('Stopped', '00:00:30') }
  }
}

function Start-AppServices {
  foreach ($s in $Services) { Start-Service $s }
}

# Runs the database migrations with the bundled Node and Prisma.
function Invoke-Migrations([string]$installDir, [string]$databaseUrl) {
  # Judge by the exit code (Prisma prints notices on stderr); no update notice, no online version check.
  $ErrorActionPreference = 'Continue'
  $env:PRISMA_HIDE_UPDATE_MESSAGE = '1'
  $env:CHECKPOINT_DISABLE = '1'
  $env:DATABASE_URL = $databaseUrl
  try {
    $out = & (Join-Path $installDir 'runtime\node.exe') (Join-Path $installDir 'app\api\node_modules\prisma\build\index.js') migrate deploy --schema (Join-Path $installDir 'app\api\prisma\schema.prisma') 2>&1
    if ($LASTEXITCODE -ne 0) { Fail "database migration failed:`n$out" }
    return ($out | Out-String)
  } finally {
    Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
  }
}

function Write-Caddyfile([string]$installDir, [string]$hostName, [string]$ip, [string]$port) {
  $t = Get-Content -Raw -Encoding UTF8 (Join-Path $installDir 'config\Caddyfile.template')
  $t = $t.Replace('__INSTALL__', $installDir.Replace('\', '/')).Replace('__HOST__', $hostName).Replace('__IP__', $ip).Replace('__PORT__', $port)
  Write-Utf8 (Join-Path $installDir 'config\Caddyfile') $t
}

function Set-HostsEntry([string]$ip, [string]$hostName) {
  $hosts = "$env:windir\System32\drivers\etc\hosts"
  $lines = @(Get-Content -LiteralPath $hosts -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch "\s$([regex]::Escape($hostName))(\s|$)" })
  $lines += "$ip`t$hostName`t# Saadawy ERP"
  Set-Content -LiteralPath $hosts -Value $lines -Encoding ASCII
  # Windows may still hold an old "name not found" answer: make it re-read the hosts file now.
  & ipconfig.exe /flushdns | Out-Null
  Clear-DnsClientCache -ErrorAction SilentlyContinue
}

# Does this computer resolve the name to the expected address?
function Test-NameResolves([string]$hostName, [string]$expectedIp) {
  try { return @([Net.Dns]::GetHostAddresses($hostName) | ForEach-Object { $_.IPAddressToString }) -contains $expectedIp } catch { return $false }
}

function Import-RootCa([string]$certFile) {
  $cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2($certFile)
  $store = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
  $store.Open('ReadWrite'); $store.Add($cert); $store.Close()
  return $cert.Thumbprint
}
