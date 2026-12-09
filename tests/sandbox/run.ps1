#Requires -Version 5.1
<#
.SYNOPSIS
  Clean-machine installation test (phase 19): opens Windows Sandbox — a brand-new Windows that is thrown away when it
  closes — maps the release folder into it read-only and runs in-sandbox.ps1. Results land in .local\sandbox\results.

  Needs the "Windows Sandbox" Windows feature (Windows 10/11 Pro). Build the release first: npm run release.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tests\sandbox\run.ps1
#>
[CmdletBinding()]
param([int]$TimeoutMinutes = 60)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$release = Get-ChildItem (Join-Path $root 'release') -Directory -Filter 'SaadawyERP-*' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $release) { throw 'No release folder: run npm run release first.' }
if (-not (Test-Path "$env:windir\System32\WindowsSandbox.exe")) { throw 'Windows Sandbox is not enabled (Turn Windows features on or off > Windows Sandbox, then restart).' }
$work = Join-Path $root '.local\sandbox'
$results = Join-Path $work 'results'
New-Item -ItemType Directory -Force $results | Out-Null
# Empty it (not delete: an open shell or monitor may be sitting in the folder).
Get-ChildItem $results -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
if (Get-ChildItem $results -File -Recurse) { throw "Could not empty $results (a file is open there)." }

$wsb = @"
<Configuration>
  <MemoryInMB>6144</MemoryInMB>
  <Networking>Enable</Networking>
  <vGPU>Disable</vGPU>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$($release.FullName)</HostFolder><SandboxFolder>C:\Release</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$PSScriptRoot</HostFolder><SandboxFolder>C:\Test</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$results</HostFolder><SandboxFolder>C:\Results</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\Test\in-sandbox.ps1</Command>
  </LogonCommand>
</Configuration>
"@
$wsbFile = Join-Path $work 'saadawy-install-test.wsb'
Set-Content -LiteralPath $wsbFile -Value $wsb -Encoding UTF8
Write-Host "Starting Windows Sandbox with $($release.Name) …"
Start-Process $wsbFile
$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
while (-not (Test-Path (Join-Path $results 'done.txt')) -and (Get-Date) -lt $deadline) {
  Start-Sleep 15
  if (Test-Path (Join-Path $results 'results.json')) {
    $r = Get-Content -Raw (Join-Path $results 'results.json') | ConvertFrom-Json
    Write-Host ("  steps done: {0}" -f (($r.PSObject.Properties | Where-Object { $_.Value.ok -ne $null } | ForEach-Object { "$($_.Name)=$(if ($_.Value.ok) {'ok'} else {'FAIL'})" }) -join ', '))
  }
}
if (-not (Test-Path (Join-Path $results 'done.txt'))) { throw "Timed out after $TimeoutMinutes min; see $results" }
$r = Get-Content -Raw (Join-Path $results 'results.json') | ConvertFrom-Json
$r.PSObject.Properties | ForEach-Object { if ($_.Value.ok -ne $null) { '{0,-48} {1,-5} {2,4}s  {3}' -f $_.Name, $(if ($_.Value.ok) { 'OK' } else { 'FAIL' }), $_.Value.seconds, $_.Value.detail } }
Write-Host "total: $($r.totalMinutes) min — results in $results"
Get-Process WindowsSandbox*, WindowsSandboxClient* -ErrorAction SilentlyContinue | Stop-Process -Force
