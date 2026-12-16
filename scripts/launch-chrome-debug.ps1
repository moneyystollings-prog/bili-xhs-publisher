param(
  [int]$Port = 9222,
  [string]$ChromePath = ""
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ProfileDir = Join-Path $RepoRoot ".profiles\chrome-debug"
New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null

$Candidates = @()
if ($ChromePath) {
  $Candidates += $ChromePath
} else {
  $Roots = @(
    $env:ProgramFiles,
    ${env:ProgramFiles(x86)},
    $env:LOCALAPPDATA,
    "C:\Program Files",
    "C:\Program Files (x86)"
  ) | Where-Object { $_ -and $_.Trim().Length -gt 0 } | Select-Object -Unique

  foreach ($Root in $Roots) {
    $Candidates += (Join-Path $Root "Google\Chrome\Application\chrome.exe")
  }
  foreach ($Root in $Roots) {
    $Candidates += (Join-Path $Root "Microsoft\Edge\Application\msedge.exe")
  }
}

$ExePath = $Candidates | Where-Object { Test-Path $_ -PathType Leaf } | Select-Object -First 1
if (-not $ExePath) {
  Write-Error "Could not locate Chrome or Edge. Pass -ChromePath explicitly."
  exit 1
}

$ChromeArgs = @(
  "--remote-debugging-port=$Port",
  "--user-data-dir=`"$ProfileDir`"",
  "--no-first-run",
  "--no-default-browser-check"
)

Write-Host "Launching Chrome debug session:"
Write-Host "  Executable : $ExePath"
Write-Host "  Profile Dir: $ProfileDir"
Write-Host "  CDP URL    : http://127.0.0.1:$Port"
Write-Host ""
Write-Host "Connect with: bili-xhs publish <post.md> --cdp http://127.0.0.1:$Port"

Start-Process -FilePath $ExePath -ArgumentList $ChromeArgs
