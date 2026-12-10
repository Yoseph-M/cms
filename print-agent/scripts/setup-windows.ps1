$ErrorActionPreference = 'Stop'
$InstallRoot = Join-Path $env:LOCALAPPDATA 'CMS\PrintAgent'
$TaskName = 'CMS Print Agent'

function Read-Required($Prompt, $Default = '') {
  while ($true) {
    $suffix = if ($Default) { " [$Default]" } else { '' }
    $value = Read-Host "$Prompt$suffix"
    if (!$value -and $Default) { $value = $Default }
    if ($value) { return $value.Trim() }
    Write-Host 'A value is required.' -ForegroundColor Yellow
  }
}

Write-Host ''
Write-Host 'CMS Print Agent setup' -ForegroundColor Cyan
Write-Host 'This runs once. The agent will start automatically whenever you sign in.'
Write-Host ''

$node = Get-Command node -ErrorAction SilentlyContinue
if (!$node) {
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (!$winget) {
    Write-Host 'Node.js is missing, and Windows Package Manager is unavailable.' -ForegroundColor Red
    Write-Host 'Install Node.js LTS from https://nodejs.org, then double-click setup.cmd again.'
    Read-Host 'Press Enter to close'
    exit 1
  }
  Write-Host 'Installing the Node.js LTS runtime required by the print agent...'
  winget install --id OpenJS.NodeJS.LTS --exact --source winget --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) { throw 'Node.js installation failed. Install Node.js LTS, then double-click setup.cmd again.' }
  $env:PATH = "$env:ProgramFiles\nodejs;$env:PATH"
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (!$node) { throw 'Node.js installed, but this setup window cannot find it yet. Close this window and run setup.cmd again.' }
}

$sourceRoot = Split-Path -Parent $PSScriptRoot
if (!(Test-Path (Join-Path $sourceRoot 'package.json'))) {
  throw 'Could not find the agent package files next to this installer.'
}

$apiUrl = Read-Required 'CMS backend API URL (include /api, e.g. https://cms.example.com/api)'
if ($apiUrl -notmatch '^https?://.+/api/?$') {
  throw 'Enter the backend URL ending in /api, for example https://cms.example.com/api.'
}
$secureToken = Read-Host 'Agent token from CMS Settings > Print Agents' -AsSecureString
$tokenPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($tokenPointer) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($tokenPointer) }
$agentName = Read-Required 'Name for this computer' $env:COMPUTERNAME
$station = 'kitchen'

$printers = @(Get-Printer -ErrorAction SilentlyContinue | Sort-Object Name)
if ($printers.Count -gt 0) {
  Write-Host ''
  Write-Host 'Installed printer queues:'
  for ($i = 0; $i -lt $printers.Count; $i++) { Write-Host "  $($i + 1). $($printers[$i].Name)" }
  $queue = ''
  while (!$queue) {
    $choice = Read-Host "Type the number of the printer to use (1-$($printers.Count))"
    $index = 0
    if ([int]::TryParse($choice, [ref]$index) -and $index -ge 1 -and $index -le $printers.Count) {
      $queue = $printers[$index - 1].Name
    } else { Write-Host 'Choose one of the listed numbers.' -ForegroundColor Yellow }
  }
} else {
  Write-Host 'Windows did not report any installed printers. You can continue, then add the printer in Windows and CMS.' -ForegroundColor Yellow
  $queue = ''
}

New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
Remove-Item (Join-Path $InstallRoot 'dist') -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item (Join-Path $sourceRoot 'dist') (Join-Path $InstallRoot 'dist') -Recurse -Force
Copy-Item (Join-Path $sourceRoot 'package.json') $InstallRoot -Force
Copy-Item (Join-Path $sourceRoot 'package-lock.json') $InstallRoot -Force
Push-Location $InstallRoot
try { npm ci --omit=dev }
finally { Pop-Location }

$envText = @"
CMS_API_URL=$apiUrl
AGENT_TOKEN=$token
AGENT_NAME=$agentName
STATION=$station
LOG_LEVEL=info
POLL_INTERVAL_MS=3000
HEARTBEAT_INTERVAL_MS=30000
RECONNECT_DELAY_MS=5000
MAX_RECONNECT_DELAY_MS=60000
"@
Set-Content -Path (Join-Path $InstallRoot '.env') -Value $envText -Encoding utf8

$nodePath = (Get-Command node).Source
$entryPoint = Join-Path $InstallRoot 'dist\index.js'
$action = New-ScheduledTaskAction -Execute $nodePath -Argument "`"$entryPoint`"" -WorkingDirectory $InstallRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -User "$env:USERDOMAIN\$env:USERNAME" -RunLevel Limited -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host ''
Write-Host 'Setup complete. The agent is running and will start when this Windows user signs in.' -ForegroundColor Green
if ($queue) {
  Write-Host "Use this exact queue name in CMS Settings > Printers: $queue"
}
Write-Host "Installed at: $InstallRoot"
Read-Host 'Press Enter to close'
