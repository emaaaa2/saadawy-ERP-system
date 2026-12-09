#Requires -Version 5.1
<#
.SYNOPSIS
  تثبيت Saadawy ERP على الجهاز الرئيسي (Windows 10/11). يتشغل كمسؤول (Run as administrator).

.DESCRIPTION
  1. يثبت PostgreSQL 17 كخدمة ويندوز (لو مش متثبت)، ويخليها تسمع على الجهاز نفسه بس.
  2. يعمل قاعدة البيانات ومستخدمها بإعداد لغة يفهم العربي.
  3. ينسخ البرنامج إلى InstallDir ويكتب ملف .env بأسرار عشوائية.
  4. يطبق تحديثات قاعدة البيانات (migrations).
  5. يسجل خدمتين بتبدأ مع الجهاز قبل تسجيل الدخول: SaadawyERP-API و SaadawyERP-Web (HTTPS).
  6. يفتح البورتات 80 و443 في الجدار الناري للشبكة الخاصة بس.
  7. يتأكد إن https://erp.saadawy.local شغال، ويطبع الخطوات الجاية.

  آمن لو اتشغل تاني: بيكمل اللي ناقص ومش بيغير الأسرار أو البيانات الموجودة.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -SecondaryBackupDir '\\NAS\saadawy-backups'
#>
[CmdletBinding()]
param(
  [string]$InstallDir = 'C:\SaadawyERP',
  [string]$HostName = 'erp.saadawy.local',
  [string]$ServerIp = '',
  [string]$SecondaryBackupDir = '',
  [int]$ApiPort = 3000,
  # Switch the network to "Private" if Windows marked it "Public" (otherwise the other devices cannot connect).
  [switch]$SetPrivateNetwork,
  # No questions (tests / scripted installs).
  [switch]$Unattended
)

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $Here 'scripts\lib.ps1')
Assert-Admin

$started = Get-Date
New-Item -ItemType Directory -Force $InstallDir, "$InstallDir\logs" | Out-Null
$log = Join-Path $InstallDir ("logs\install-{0:yyyyMMdd-HHmmss}.log" -f $started)
Start-Transcript -Path $log -Append | Out-Null
$printLater = @()
try {
  # ── 0. checks ───────────────────────────────────────────────────────
  Say 'Checking this computer'
  $os = Get-CimInstance Win32_OperatingSystem
  if ([int]$os.BuildNumber -lt 17763) { Fail "Windows 10 1809 or newer is required (this is $($os.Caption) build $($os.BuildNumber))." }
  Ok "$($os.Caption) (build $($os.BuildNumber))"
  $drive = (Split-Path -Qualifier $InstallDir)
  $free = (Get-PSDrive $drive.TrimEnd(':')).Free / 1GB
  if ($free -lt 5) { Fail ("Not enough disk space on {0}: {1:N1} GB free, 5 GB needed." -f $drive, $free) }
  Ok ("{0:N1} GB free on {1}" -f $free, $drive)
  foreach ($port in 80, 443, $ApiPort) {
    $busy = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($busy) {
      $owner = (Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue).Path
      if ($owner -notlike "$InstallDir*") { Fail "Port $port is already used by $owner. Stop that program first." }
    }
  }
  Ok 'ports 80, 443 and the API port are free (or already ours)'

  $lan = Get-LanIp
  if (-not $ServerIp) {
    if (-not $lan) { Fail 'No network connection found. Connect this computer to the shop network first.' }
    $ServerIp = $lan.Ip
  }
  Ok "server address: $ServerIp"
  if ($lan -and $lan.Dhcp) {
    Warn "This computer gets its address automatically (DHCP): $ServerIp may change after a restart."
    Warn 'Reserve it in the router (DHCP reservation) — see DEPLOYMENT.md, "Fixed IP address".'
  }
  $netProfile = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -eq $lan.Alias } | Select-Object -First 1
  if ($netProfile -and $netProfile.NetworkCategory -eq 'Public') {
    if ($SetPrivateNetwork) {
      Set-NetConnectionProfile -InterfaceAlias $netProfile.InterfaceAlias -NetworkCategory Private
      Ok "network '$($netProfile.Name)' set to Private"
    } else {
      Warn "Windows treats network '$($netProfile.Name)' as Public: the other devices will not reach the server."
      Warn 'Re-run with -SetPrivateNetwork, or Settings > Network > Properties > Private.'
    }
  }

  # ── 1. program files ────────────────────────────────────────────────
  Say "Copying the program to $InstallDir"
  if ((Resolve-Path $Here).Path.TrimEnd('\') -ne (Resolve-Path $InstallDir).Path.TrimEnd('\')) {
    Stop-AppServices
    foreach ($d in 'app', 'runtime', 'config', 'scripts') {
      & robocopy.exe (Join-Path $Here $d) (Join-Path $InstallDir $d) /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { Fail "copy of $d failed (robocopy $LASTEXITCODE)" }
    }
    Copy-Item (Join-Path $Here '*.ps1'), (Join-Path $Here 'VERSION') $InstallDir -Force
  }
  foreach ($d in 'storage', 'backups', 'secrets', 'caddy-data', 'client') { New-Item -ItemType Directory -Force (Join-Path $InstallDir $d) | Out-Null }
  Protect-File (Join-Path $InstallDir 'secrets')
  $version = (Get-Content (Join-Path $InstallDir 'VERSION') -TotalCount 1)
  Ok "version $version"

  # ── 2. PostgreSQL ───────────────────────────────────────────────────
  Say 'PostgreSQL 17'
  $superFile = Join-Path $InstallDir 'secrets\postgres-superuser.txt'
  if (-not (Get-Service $PgService -ErrorAction SilentlyContinue)) {
    $installer = Get-ChildItem (Join-Path $Here 'installers') -Filter 'postgresql-17*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $installer) { Fail 'PostgreSQL 17 installer not found in the installers folder.' }
    $super = New-Secret 24
    Write-Utf8 $superFile $super
    Protect-File $superFile
    Ok 'installing (2-5 minutes, no window will appear)...'
    $p = Start-Process -FilePath $installer.FullName -Wait -PassThru -ArgumentList @(
      '--mode', 'unattended', '--unattendedmodeui', 'none',
      '--superpassword', $super, '--serverport', '5432',
      '--servicename', $PgService, '--prefix', "`"$PgHome`"", '--datadir', "`"$InstallDir\pgdata`"",
      '--enable-components', 'server,commandlinetools', '--disable-components', 'pgAdmin,stackbuilder'
    )
    if ($p.ExitCode -ne 0 -or -not (Get-Service $PgService -ErrorAction SilentlyContinue)) { Fail "PostgreSQL installer failed (exit code $($p.ExitCode)). Its log is in $env:TEMP\install-postgresql.log" }
    Ok 'installed as a Windows service'
  } else {
    Ok 'already installed'
    if (-not (Test-Path $superFile)) { Fail "PostgreSQL is installed but its password is not in $superFile. Put the postgres password there (one line) and run again." }
  }
  $super = (Get-Content -LiteralPath $superFile -Raw).Trim()
  if ((Get-Service $PgService).Status -ne 'Running') { Start-Service $PgService }
  Set-Service $PgService -StartupType Automatic

  # Only this computer talks to the database (the devices use the API over HTTPS).
  $listen = Invoke-Psql "SHOW listen_addresses;" $super
  if ($listen -ne 'localhost') {
    Invoke-Psql "ALTER SYSTEM SET listen_addresses = 'localhost';" $super | Out-Null
    Restart-Service $PgService -Force
    (Get-Service $PgService).WaitForStatus('Running', '00:01:00')
    Ok 'database listens on this computer only'
  }

  # ── 3. database + application user ──────────────────────────────────
  Say 'Database'
  $envFile = Join-Path $InstallDir '.env'
  $envNow = Read-EnvFile $envFile
  $appPassword = if ($envNow.DATABASE_URL -match '://saadawy_app:([^@]+)@') { [Uri]::UnescapeDataString($Matches[1]) } else { New-Secret 24 }
  $roleExists = Invoke-Psql "SELECT 1 FROM pg_roles WHERE rolname = 'saadawy_app';" $super
  $pwSql = $appPassword.Replace("'", "''")
  if ($roleExists -ne '1') { Invoke-Psql "CREATE ROLE saadawy_app LOGIN CREATEDB PASSWORD '$pwSql';" $super | Out-Null; Ok 'user saadawy_app created' }
  else { Invoke-Psql "ALTER ROLE saadawy_app LOGIN CREATEDB PASSWORD '$pwSql';" $super | Out-Null; Ok 'user saadawy_app ready' }
  $dbExists = Invoke-Psql "SELECT 1 FROM pg_database WHERE datname = 'saadawy_erp';" $super
  if ($dbExists -ne '1') {
    # ctype must understand Arabic letters: with "C" the search indexes ignore Arabic text.
    Invoke-Psql "CREATE DATABASE saadawy_erp OWNER saadawy_app TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'en-US';" $super | Out-Null
    Ok 'database saadawy_erp created'
  } else { Ok 'database saadawy_erp already exists (kept as is)' }
  $ctype = Invoke-Psql "SELECT datctype FROM pg_database WHERE datname = 'saadawy_erp';" $super
  if ($ctype -in 'C', 'POSIX') { Warn "database locale is '$ctype': Arabic search will not use its indexes (slow with a large catalogue)." }

  # ── 4. configuration (.env) ─────────────────────────────────────────
  Say 'Configuration'
  $dbUrl = "postgresql://saadawy_app:$([Uri]::EscapeDataString($appPassword))@localhost:5432/saadawy_erp?schema=public"
  $backupKeyIsNew = -not $envNow.BACKUP_ENCRYPTION_KEY
  $cfg = [ordered]@{
    NODE_ENV = 'production'
    TZ = 'Africa/Cairo'
    APP_URL = "https://$HostName"
    PORT = "$ApiPort"
    HOST = '127.0.0.1'
    APP_VERSION = $version
    DATABASE_URL = $dbUrl
    SESSION_SECRET = $(if ($envNow.SESSION_SECRET) { $envNow.SESSION_SECRET } else { New-Secret 48 })
    DATA_ENCRYPTION_KEY = $(if ($envNow.DATA_ENCRYPTION_KEY) { $envNow.DATA_ENCRYPTION_KEY } else { New-Secret 32 })
    STORAGE_DIR = "$InstallDir\storage"
    BACKUP_DIR = "$InstallDir\backups"
    BACKUP_SECONDARY_DIR = $(if ($SecondaryBackupDir) { $SecondaryBackupDir } elseif ($envNow.BACKUP_SECONDARY_DIR) { $envNow.BACKUP_SECONDARY_DIR } else { '' })
    BACKUP_ENCRYPTION_KEY = $(if ($envNow.BACKUP_ENCRYPTION_KEY) { $envNow.BACKUP_ENCRYPTION_KEY } else { New-Secret 24 })
    PG_BIN_DIR = "$PgHome\bin"
  }
  # Anything else already in .env (website keys, cloud backup…) is kept.
  foreach ($k in $envNow.Keys) { if (-not $cfg.Contains($k)) { $cfg[$k] = $envNow[$k] } }
  Write-Utf8 $envFile ((($cfg.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join "`r`n") + "`r`n")
  Protect-File $envFile
  Ok ".env written (readable by Administrators and the services only)"
  if ($backupKeyIsNew) { $printLater += $cfg.BACKUP_ENCRYPTION_KEY }
  if (-not $cfg.BACKUP_SECONDARY_DIR) { Warn 'no second backup device yet (BACKUP_SECONDARY_DIR) — backups stay on this computer only.' }

  # ── 5. database updates ─────────────────────────────────────────────
  Say 'Database updates (migrations)'
  $out = Invoke-Migrations $InstallDir $dbUrl
  Ok (($out -split "`n" | Where-Object { $_ -match 'migration|applied|No pending' } | Select-Object -Last 1).Trim())

  # ── 6. HTTPS + services ─────────────────────────────────────────────
  Say 'Windows services'
  Write-Caddyfile $InstallDir $HostName $ServerIp "$ApiPort"
  # Remembered for update.ps1 / uninstall.ps1.
  Write-Utf8 (Join-Path $InstallDir 'config\install.json') (@{ hostName = $HostName; serverIp = $ServerIp; apiPort = $ApiPort; installedAt = $started.ToString('s'); version = $version } | ConvertTo-Json)
  Stop-AppServices
  Install-Service $InstallDir 'SaadawyERP-API'
  Install-Service $InstallDir 'SaadawyERP-Web'
  Start-AppServices
  Ok 'SaadawyERP-API and SaadawyERP-Web start automatically with Windows'

  Say 'Firewall'
  # PowerShell's firewall module first; netsh as a fallback; a machine without Windows Firewall (e.g. a sandbox,
  # or a third-party firewall) gets a warning instead of a failed install.
  $fw = 'none'
  try {
    if (-not (Get-NetFirewallRule -DisplayName 'Saadawy ERP (HTTPS)' -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName 'Saadawy ERP (HTTPS)' -Direction Inbound -Protocol TCP -LocalPort 80, 443 -Action Allow -Profile Private, Domain -ErrorAction Stop | Out-Null
    }
    $fw = 'ok'
  } catch {
    $code = & {
      $ErrorActionPreference = 'Continue'
      & netsh.exe advfirewall firewall delete rule name="Saadawy ERP (HTTPS)" 2>&1 | Out-Null
      & netsh.exe advfirewall firewall add rule name="Saadawy ERP (HTTPS)" dir=in action=allow protocol=TCP localport=80,443 profile=private,domain 2>&1 | Out-Null
      $LASTEXITCODE
    }
    if ($code -eq 0) { $fw = 'ok' }
  }
  if ($fw -eq 'ok') { Ok 'ports 80/443 open for the private network; the database and the API port stay closed' }
  else { Warn 'Windows Firewall is not available here: if another firewall is installed, allow TCP 80 and 443 from the shop network yourself.' }

  # This computer reaches itself by name; its browser trusts the local certificate.
  Set-HostsEntry '127.0.0.1' $HostName
  Say 'Certificate'
  $rootCrt = Join-Path $InstallDir 'caddy-data\pki\authorities\local\root.crt'
  $deadline = (Get-Date).AddSeconds(60)
  while (-not (Test-Path $rootCrt) -and (Get-Date) -lt $deadline) { Start-Sleep 1 }
  if (-not (Test-Path $rootCrt)) { Fail "Caddy did not create its certificate. See $InstallDir\logs\SaadawyERP-Web*.log" }
  $thumb = Import-RootCa $rootCrt
  Copy-Item $rootCrt (Join-Path $InstallDir 'client\saadawy-ca.crt') -Force
  Copy-Item (Join-Path $InstallDir 'client-setup.ps1') (Join-Path $InstallDir 'client\client-setup.ps1') -Force
  Ok "local certificate authority trusted on this computer (fingerprint $thumb)"

  # ── 7. verify ───────────────────────────────────────────────────────
  Say 'Checking that everything answers'
  # 1) HTTPS itself (Caddy + certificate + API), independent of name resolution.
  $h = Wait-Health "https://$HostName/api/v1/system/health" $rootCrt 120 '127.0.0.1'
  if (-not $h) { Fail "https://$HostName does not answer (Caddy or the API service). See the logs in $InstallDir\logs" }
  # 2) The name on this computer (hosts file).
  if (-not (Test-NameResolves $HostName '127.0.0.1')) { Warn "this computer does not resolve $HostName yet: restart it, or open https://$ServerIp" }
  Ok "https://$HostName — database $($h.database), $($h.migrations) migrations, version $($h.version)"
  $h2 = Wait-Health "https://$ServerIp/api/v1/system/health" $rootCrt 60
  if ($h2) { Ok "https://$ServerIp answers too" } else { Warn "https://$ServerIp did not answer from this computer" }
  if ($h.arabicSearchIndexed -eq $false) { Warn 'Arabic search is not indexed (database locale) — see DEPLOYMENT.md.' }

  $setupNeeded = (& curl.exe -s --ssl-no-revoke --cacert $rootCrt --resolve "$($HostName):443:127.0.0.1" "https://$HostName/api/v1/setup/status") -match '"needsSetup":true'
  $mins = [int]((Get-Date) - $started).TotalMinutes
  Write-Host "`n================  Saadawy ERP installed in $mins min  ================" -ForegroundColor Green
  Write-Host "  On this computer:   https://$HostName"
  Write-Host "  Other devices:      run client\client-setup.ps1 -ServerIp $ServerIp  (as administrator), or see DEPLOYMENT.md for phones/tablets"
  Write-Host "  Certificate:        http://$ServerIp/saadawy-ca.crt   fingerprint $thumb"
  if ($setupNeeded) { Write-Host "  First run:          open https://$HostName and fill in the company, branch and admin account" }
  Write-Host "  Status at any time: $InstallDir\status.ps1"
  Write-Host "  Log of this run:    $log"
} finally {
  Stop-Transcript | Out-Null
}

# Shown once, after the transcript stops (so it is never written to the log).
if ($printLater.Count -gt 0) {
  Write-Host "`n  !!!  Backup encryption key — WRITE IT DOWN and keep it away from this computer:" -ForegroundColor Yellow
  Write-Host "       $($printLater[0])" -ForegroundColor Yellow
  Write-Host '       Without it no backup can ever be restored. (It is also in .env, readable by administrators only.)' -ForegroundColor Yellow
}
if (-not $Unattended) { Start-Process "https://$HostName" }
