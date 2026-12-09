#Requires -Version 5.1
# Runs INSIDE Windows Sandbox (a brand-new Windows each time): installs the release, uses it like the shop would,
# restarts and crashes it, updates it, uninstalls and reinstalls it — and writes every result to C:\Results.
$ErrorActionPreference = 'Stop'
$R = 'C:\Results'
New-Item -ItemType Directory -Force $R | Out-Null
Start-Transcript -Path "$R\sandbox-transcript.log" | Out-Null
$results = [ordered]@{}
$t0 = Get-Date
function Step([string]$name, [scriptblock]$body) {
  $s = Get-Date
  Write-Host "`n######## $name" -ForegroundColor Magenta
  try {
    $detail = & $body
    $results[$name] = [ordered]@{ ok = $true; seconds = [int]((Get-Date) - $s).TotalSeconds; detail = "$detail" }
  } catch {
    $results[$name] = [ordered]@{ ok = $false; seconds = [int]((Get-Date) - $s).TotalSeconds; detail = "$($_.Exception.Message)" }
    Write-Host "FAILED: $($_.Exception.Message)" -ForegroundColor Red
    New-Item -ItemType Directory -Force "$R\logs" | Out-Null
    Copy-Item 'C:\SaadawyERP\logs\*' "$R\logs\" -Force -ErrorAction SilentlyContinue
  }
  $results | ConvertTo-Json -Depth 5 | Set-Content "$R\results.json" -Encoding UTF8
}
function Check($cond, [string]$msg) { if (-not $cond) { throw $msg } }

$Install = 'C:\SaadawyERP'
$Release = 'C:\Release'
$HostName = 'erp.saadawy.local'
# By address, like the phones and tablets; name resolution is its own step below.
$script:Base = "https://$HostName/api/v1"
$OwnerPw = 'Saadawy2026!'   # test-only account inside a throw-away sandbox

# Signed-in HTTP session with the CSRF header, like the browser.
$script:web = $null; $script:csrf = ''
function Api([string]$method, [string]$path, $body = $null, [hashtable]$headers = @{}) {
  $h = @{ 'X-CSRF-Token' = $script:csrf } + $headers
  $p = @{ Method = $method; Uri = "$script:Base$path"; WebSession = $script:web; Headers = $h; UseBasicParsing = $true; TimeoutSec = 120 }
  if ($body -ne $null) { $p.Body = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Depth 8)); $p.ContentType = 'application/json; charset=utf-8' }
  try { $r = Invoke-WebRequest @p } catch { throw "$method $path -> $([int]$_.Exception.Response.StatusCode) $($_.ErrorDetails.Message)" }
  $j = if ($r.Content) { [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json } else { $null }
  # Only an object carrying csrfToken (on an array, $j.csrfToken would enumerate to nulls and wipe the token).
  if ($j -is [pscustomobject] -and $j.PSObject.Properties['csrfToken']) { $script:csrf = $j.csrfToken }
  return $j
}
function Login {
  $script:web = New-Object Microsoft.PowerShell.Commands.WebRequestSession
  $script:csrf = ''
  Api POST '/auth/login' @{ username = 'owner'; password = $OwnerPw } | Out-Null
}
function Health { return Invoke-RestMethod -Uri "$script:Base/system/health" -UseBasicParsing -TimeoutSec 10 }
function Wait-Up([int]$seconds = 90) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) { try { $h = Health; if ($h.status) { return $h } } catch { }; Start-Sleep 2 }
  throw "no answer from $script:Base within $seconds s"
}

Step 'machine' { "$((Get-CimInstance Win32_OperatingSystem).Caption) build $((Get-CimInstance Win32_OperatingSystem).BuildNumber), $([int]((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)) GB RAM, PowerShell $($PSVersionTable.PSVersion)" }

Step 'install' {
  New-Item -ItemType Directory -Force 'C:\NAS' | Out-Null
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Release\install.ps1" -Unattended -SetPrivateNetwork -SecondaryBackupDir 'C:\NAS' *>&1 | Tee-Object -FilePath "$R\install-output.log" | Out-Null
  Check ($LASTEXITCODE -eq 0) "install.ps1 exit code $LASTEXITCODE"
  $script:ip = (Get-Content -Raw "$Install\config\install.json" | ConvertFrom-Json).serverIp
  $script:Base = "https://$($script:ip)/api/v1"
  $h = Wait-Up
  Check ($h.database -eq 'up') 'database not up'
  "version $($h.version), $($h.migrations) migrations, arabicSearchIndexed=$($h.arabicSearchIndexed)"
}

Step 'secure by default' {
  $api = Get-NetTCPConnection -LocalPort 3000 -State Listen
  Check (@($api | Where-Object { $_.LocalAddress -ne '127.0.0.1' }).Count -eq 0) "API listens on $($api.LocalAddress -join ',')"
  $pg = Get-NetTCPConnection -LocalPort 5432 -State Listen
  Check (@($pg | Where-Object { $_.LocalAddress -notin '127.0.0.1', '::1' }).Count -eq 0) "PostgreSQL listens on $($pg.LocalAddress -join ',')"
  $acl = (Get-Acl "$Install\.env").Access | ForEach-Object { $_.IdentityReference.Value }
  Check (-not ($acl -match 'Users|Everyone')) ".env readable by: $($acl -join ', ')"
  foreach ($s in 'postgresql-x64-17', 'SaadawyERP-API', 'SaadawyERP-Web') { Check ((Get-Service $s).StartType -eq 'Automatic') "$s not automatic" }
  $h = Health
  Check ($h.arabicSearchIndexed -eq $true) 'Arabic search not indexed'
  'API and database on 127.0.0.1 only, .env admin-only, 3 services automatic, Arabic search indexed'
}

Step 'name resolution diagnostics' {
  # Is the hosts file honoured at all here, and is ".local" special (mDNS)? Compare with a test name.
  $hostsFile = "$env:windir\System32\drivers\etc\hosts"
  Add-Content -LiteralPath $hostsFile -Value "127.0.0.1`tsaadawy-test.lan`t# test" -Encoding ASCII
  & ipconfig.exe /flushdns | Out-Null
  $r = { param($n) try { (@([Net.Dns]::GetHostAddresses($n) | ForEach-Object { $_.IPAddressToString })) -join ',' } catch { 'FAIL: ' + $_.Exception.InnerException.Message } }
  $dns = Get-Service Dnscache -ErrorAction SilentlyContinue
  $rd = try { (Resolve-DnsName $HostName -ErrorAction Stop | ForEach-Object { "$($_.Section):$($_.IPAddress)" }) -join ',' } catch { 'FAIL: ' + $_.Exception.Message }
  $tail = (Get-Content -LiteralPath $hostsFile | Select-Object -Last 3) -join ' | '
  "Dnscache=$($dns.Status)/$($dns.StartType); hosts tail: $tail; .NET $HostName=[$(& $r $HostName)]; .NET saadawy-test.lan=[$(& $r 'saadawy-test.lan')]; Resolve-DnsName=[$rd]"
}

Step 'the name erp.saadawy.local on the server' {
  $addr = @([Net.Dns]::GetHostAddresses($HostName) | ForEach-Object { $_.IPAddressToString })
  Check ($addr -contains '127.0.0.1') "resolves to: $($addr -join ', ')"
  $page = Invoke-WebRequest -Uri "https://$HostName/" -UseBasicParsing
  Check ($page.Content -match '<div id="root">') 'web app not served by name'
  "$HostName -> 127.0.0.1, https by name works"
}

Step 'http gives the certificate, then redirects' {
  $ip = (Get-Content -Raw "$Install\config\install.json" | ConvertFrom-Json).serverIp
  $crt = Invoke-WebRequest -Uri "http://$ip/saadawy-ca.crt" -UseBasicParsing
  Check ($crt.StatusCode -eq 200 -and $crt.RawContentLength -gt 300) 'certificate not served'
  $code = & curl.exe -s -o NUL -w '%{http_code}' "http://$ip/products"
  Check ($code -in '301', '308') "http answered $code instead of redirecting to https"
  $page = Invoke-WebRequest -Uri "https://$ip/" -UseBasicParsing
  Check ($page.Content -match '<div id="root">') 'web app not served'
  "cert $($crt.RawContentLength) bytes; http → https; https://$ip serves the app with a trusted certificate"
}

Step 'first run + a day of work' {
  $script:web = New-Object Microsoft.PowerShell.Commands.WebRequestSession
  $s = Api POST '/setup' @{ companyNameAr = 'سعداوي'; branchNameAr = 'الفرع الرئيسي'; admin = @{ username = 'owner'; displayName = 'المالك'; password = $OwnerPw } }
  Login
  $p = Api POST '/products' @{ nameAr = 'سيروم فيتامين سي تجربة التثبيت'; purchaseCost = '100'; salePrice = '250'; variants = @(@{ openingStock = @(@{ quantity = 10 }) }) }
  $found = Api GET "/products?q=$([uri]::EscapeDataString('فيتامين'))&pageSize=5"
  Check ($found.total -ge 1) 'Arabic search found nothing'
  $dev = Api POST '/devices' @{ code = 'C1'; name = 'كاشير 1' }
  Api POST '/shifts/open' @{ countedCash = '0' } @{ 'X-Device-Id' = $dev.id } | Out-Null
  $cash = (Api GET '/pos/payment-methods' | Where-Object { $_.kind -eq 'CASH' }).id
  $inv = Api POST '/pos/invoices' @{ lines = @(@{ variantId = $p.variants[0].id; quantity = 2 }); payments = @(@{ methodId = $cash; amount = '500.00' }) } @{ 'X-Device-Id' = $dev.id; 'Idempotency-Key' = [guid]::NewGuid().ToString() }
  $tb = Api GET '/ledger/trial-balance'
  Check $tb.balanced 'trial balance not balanced'
  $after = Api GET "/products/$($p.id)"
  Check ($after.variants[0].onHand -eq 8) "stock $($after.variants[0].onHand)"
  $script:productId = $p.id
  "product $($p.code), sale $($inv.number), stock 10 → 8, trial balance balanced"
}

Step 'backup + restore test on the installed system' {
  Login
  $b = Api POST '/backups/run'
  Check ($b.status -eq 'SUCCESS') "backup $($b.status): $($b.error)"
  Check (@($b.copies | Where-Object { $_.target -eq 'SECONDARY' -and $_.ok }).Count -eq 1) 'no copy on the second device'
  $v = Api POST "/backups/$($b.id)/verify"
  Check $v.verifyResult.ok "restore test: $($v.verifyResult.error) $($v.verifyResult.mismatches -join '; ')"
  "backup $($b.name) $([int]($b.sizeBytes / 1KB)) KB, copied to C:\NAS, restore test: $($v.verifyResult.tables) tables / $($v.verifyResult.rows) rows match"
}

Step 'services restart (like a reboot)' {
  Restart-Service 'postgresql-x64-17' -Force
  Restart-Service 'SaadawyERP-API' -Force
  Restart-Service 'SaadawyERP-Web' -Force
  $h = Wait-Up 120
  Api GET '/auth/me' | Out-Null   # the session survived
  "back in $([int]$h.uptimeSeconds) s uptime; session still valid"
}

Step 'crash of the server process' {
  # By path (WMI process queries are not available in every Windows edition / sandbox).
  $node = Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$Install\runtime\node.exe" } | Select-Object -First 1
  Check $node 'node process not found'
  Stop-Process -Id $node.Id -Force
  Start-Sleep 3
  $h = Wait-Up 90
  Check ($h.uptimeSeconds -lt 120) 'not restarted'
  "killed node.exe; WinSW restarted it (uptime $($h.uptimeSeconds) s)"
}

Step 'status.ps1' {
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Install\status.ps1" *>&1
  $out | Out-File "$R\status-output.log" -Encoding UTF8
  Check ($LASTEXITCODE -eq 0) "status reported $LASTEXITCODE problem(s)"
  'all green'
}

Step 'client device setup' {
  $ip = (Get-Content -Raw "$Install\config\install.json" | ConvertFrom-Json).serverIp
  $crtPath = "$Install\client\saadawy-ca.crt"
  $thumb = (New-Object Security.Cryptography.X509Certificates.X509Certificate2($crtPath)).Thumbprint
  New-Item -ItemType Directory -Force 'C:\ClientKit' | Out-Null
  Copy-Item "$Install\client\client-setup.ps1" 'C:\ClientKit\'   # without the .crt: it must download it over http
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\ClientKit\client-setup.ps1' -ServerIp $ip -Fingerprint $thumb -NoBrowser *>&1 | Out-File "$R\client-output.log" -Encoding UTF8
  Check ($LASTEXITCODE -eq 0) 'client-setup failed'
  "downloaded and verified the certificate ($thumb), $HostName → $ip"
}

Step 'update to a new version' {
  Copy-Item $Release 'C:\Release2' -Recurse
  $newVersion = "$((Get-Content "$Release\VERSION" -TotalCount 1))-update-test"
  Set-Content 'C:\Release2\VERSION' $newVersion -Encoding ASCII
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\Release2\update.ps1' *>&1 | Out-File "$R\update-output.log" -Encoding UTF8
  Check ($LASTEXITCODE -eq 0) "update.ps1 exit $LASTEXITCODE"
  $h = Wait-Up
  Check ($h.version -eq $newVersion) "running $($h.version)"
  Login
  Check ((Api GET "/products/$($script:productId)").variants[0].onHand -eq 8) 'data changed by the update'
  $pre = Api GET '/backups' | Where-Object { $_.kind -eq 'MANUAL' } | Select-Object -First 1
  "now $newVersion; data intact; pre-update backup $($pre.name)"
}

Step 'uninstall (keep data) + reinstall' {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Install\uninstall.ps1" *>&1 | Out-File "$R\uninstall-output.log" -Encoding UTF8
  Check (-not (Get-Service 'SaadawyERP-API' -ErrorAction SilentlyContinue)) 'service still there'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Release\install.ps1" -Unattended *>&1 | Out-File "$R\reinstall-output.log" -Encoding UTF8
  Check ($LASTEXITCODE -eq 0) "reinstall exit $LASTEXITCODE"
  Wait-Up | Out-Null
  Login
  Check ((Api GET "/products/$($script:productId)").variants[0].onHand -eq 8) 'data lost'
  'services removed, data kept; reinstall found the same database, login and data intact'
}

$results['totalMinutes'] = [math]::Round(((Get-Date) - $t0).TotalMinutes, 1)
$results | ConvertTo-Json -Depth 5 | Set-Content "$R\results.json" -Encoding UTF8
Copy-Item "$Install\logs\*" "$R\" -ErrorAction SilentlyContinue
Stop-Transcript | Out-Null
Set-Content "$R\done.txt" (Get-Date -Format s)
