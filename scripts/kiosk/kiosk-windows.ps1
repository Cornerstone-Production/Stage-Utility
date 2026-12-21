# The Stage Utility kiosk launcher: finds the server, then opens the browser on it.
#
# install-windows.ps1 downloads this from the server and puts it in
# %ProgramData%\StageUtility as kiosk.ps1, where a scheduled task runs it at logon
# and every minute. kiosk-update-windows.ps1 replaces it when the server has a
# newer one, so this file is the whole launcher: nothing about it is baked in at
# install time. Where it lives is the state folder (device-id, token, server), and
# the discovery port comes from the `port` file beside it. It only reads there: the
# installer locks that folder to administrators, with read for this account.
#
# What it writes is in this account's %LOCALAPPDATA%\StageUtility (it reads an older
# launcher's bound-to in the state folder when there is none there): bound-to, the
# browser profile, and kiosk.log, one [kiosk] line for each failure or decision
# (never one a minute for a launch that worked), kept under 256 KB with one older
# file beside it.
#
# Plain ASCII with no byte-order mark, and it is served byte for byte: the digest
# the server publishes for it, and the release's signature of it, are over exactly
# these bytes. .gitattributes pins it `-text` so no checkout converts its line
# ends. See scripts/lint-powershell.ps1.
$ErrorActionPreference = 'Stop'
$StateDir = $PSScriptRoot
$RunDir = Join-Path $env:LOCALAPPDATA 'StageUtility'
$LogFile = Join-Path $RunDir 'kiosk.log'
$token = ''

# One line to the console and to kiosk.log, with the token taken out. Saying it
# must never be what stops the launcher, so a log that cannot be written is said
# on the console only.
function Write-KioskLog {
  [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '',
    Justification = 'The line is for whoever looks at this console as well as the log, and must not become a return value.')]
  param([string]$Text)
  $line = '[kiosk] ' + ($Text -replace '[\r\n]+', ' ')
  # A real token is 48 hex characters; anything much shorter would take letters
  # out of every word.
  if ($token.Length -ge 16) { $line = $line.Replace($token, '<token>') }
  Write-Host $line
  try {
    New-Item -ItemType Directory -Force -Path $RunDir | Out-Null
    if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 256KB) {
      Move-Item -Force -LiteralPath $LogFile -Destination "$LogFile.1"
    }
    Add-Content -LiteralPath $LogFile -Value ('{0} {1}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ'), $line)
  } catch {
    Write-Host "[kiosk] could not write $LogFile ($($_.Exception.Message))"
  }
}

# Anything not handled below stops the launcher, says why, and fails the task so
# Task Scheduler shows it.
trap {
  Write-KioskLog "stopped: $($_.Exception.Message)"
  exit 1
}

# A file in the state folder, trimmed: '' when it is missing or empty.
function Read-StateFile([string]$Name) {
  $file = Join-Path $StateDir $Name
  if (-not (Test-Path -LiteralPath $file)) { return '' }
  $text = Get-Content -LiteralPath $file -Raw
  if ($null -eq $text) { return '' }
  return $text.Trim()
}

# The UDP port the server answers discovery on: the `port` file the installer
# wrote, or 8789 when there is none or it is not a port.
$Port = 8789
$parsed = 0
if ([int]::TryParse((Read-StateFile 'port'), [ref]$parsed) -and $parsed -gt 0 -and $parsed -le 65535) { $Port = $parsed }

# The device's id and secret, or nothing to open: an /enroll with no token can
# never be claimed, so the launcher stops and says so rather than showing it.
$id    = Read-StateFile 'device-id'
$token = Read-StateFile 'token'
if (-not $id -or -not $token) {
  Write-KioskLog "no device id or token in $StateDir, so there is no screen to open; run the installer again"
  exit 1
}
$boundFile = Join-Path $RunDir 'bound-to'
# Where a launcher before this one kept it. An older install's updater can put this
# launcher in place without the installer moving that file, so it is read when
# there is none in $RunDir, and forgotten with it.
$legacyBoundFile = Join-Path $StateDir 'bound-to'
$serverFile = Join-Path $StateDir 'server'

# Every adapter's MAC, for the server to tell this PC by. None is a probe without
# them, not a launcher that stops.
function Get-MacAddress {
  try {
    Get-NetAdapter | Where-Object Status -ne 'Disabled' |
      ForEach-Object { '"' + ($_.MacAddress -replace '-', ':').ToLower() + '"' }
  } catch {
    Write-KioskLog "could not list the network adapters ($($_.Exception.Message)); probing without MAC addresses"
  }
}

# More than one server can answer in the two seconds. The answer kept is the one
# from the server this screen remembers, else one from a server that says it is
# set up there, else the first.
function Select-Reply($replies, $bound) {
  if ($bound) {
    $mine = $replies | Where-Object { $_ -match ('"serverId":"' + [regex]::Escape($bound) + '"') } | Select-Object -First 1
    if ($mine) { return $mine }
  }
  $claimed = $replies | Where-Object { $_ -match '"claimed":true' } | Select-Object -First 1
  if ($claimed) { return $claimed }
  return $replies | Select-Object -First 1
}

# What this screen remembers, and puts in every probe as boundTo: a server that
# says it is set up there, forgotten when that same server says it no longer is.
# Every other server ignores a screen that names somebody else, so remembering one
# that merely answered would keep a released screen away from them for good. An
# answer that does not say either way, from a server older than the field, is
# remembered. True when it has just forgotten its server.
#
# A binding that cannot be written or removed is said in the log and leaves the
# file as it was: the screen still opens on the server that answered.
function Save-Binding {
  param($reply, $bound)
  $srv = if ($reply -match '"serverId":"([^"]+)"') { $matches[1] } else { '' }
  $claimed = if ($reply -match '"claimed":(true|false)') { $matches[1] } else { '' }
  if (-not $srv) { return $false }
  try {
    if ($claimed -ne 'false') {
      New-Item -ItemType Directory -Force -Path $RunDir | Out-Null
      $srv | Set-Content -NoNewline $boundFile
      return $false
    }
    if ($srv -ne $bound) { return $false }
    foreach ($file in @($boundFile, $legacyBoundFile)) {
      if (Test-Path $file) { Remove-Item $file }
    }
  } catch {
    Write-KioskLog "could not record the server binding in $boundFile ($($_.Exception.Message))"
    return $false
  }
  Write-KioskLog "server $srv no longer has this screen set up; forgot it, so any server can set it up"
  return $true
}

# One probe, and every answer within two seconds, at most eight: a host that
# keeps sending to the probe's port must not hold the screen off its display. The
# replies are unicast, so nothing has to be open on this machine.
function Send-Probe {
  [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingEmptyCatchBlock', '',
    Justification = 'A receive timeout is how the two seconds end, and a send that fails is the same as nobody answering: both leave no replies, and the caller tries again.')]
  param($probe)
  $client = New-Object System.Net.Sockets.UdpClient
  $replies = @()
  try {
    $client.EnableBroadcast = $true
    $bytes = [Text.Encoding]::UTF8.GetBytes($probe)
    $null = $client.Send($bytes, $bytes.Length, '255.255.255.255', $Port)
    $remote = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
    $deadline = [DateTime]::UtcNow.AddSeconds(2)
    while ($replies.Count -lt 8) {
      $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
      # 0 would mean wait for ever.
      if ($left -le 0) { break }
      $client.Client.ReceiveTimeout = $left
      $replies += [Text.Encoding]::UTF8.GetString($client.Receive([ref]$remote))
    }
  } catch { } finally { $client.Close() }
  return $replies
}

# One probe: the answer kept, remembered, and the address it gives. An answer that
# makes this screen forget its server is followed straight away by one more probe
# without it, so a server with its Screens page open can answer in this boot
# rather than the next. If none does, the address the old server gave stands.
function Find-Server {
  param([bool]$Unreachable = $false)
  $bound = if (Test-Path $boundFile) { Get-Content $boundFile } elseif (Test-Path $legacyBoundFile) { Get-Content $legacyBoundFile } else { '' }
  $macs = (Get-MacAddress) -join ','
  $probe = '{"stageUtility":"discover","v":1,"id":"' + $id + '","macs":[' + $macs +
           '],"hostname":"' + $env:COMPUTERNAME + '","os":"Windows"'
  if ($bound) { $probe += ',"boundTo":"' + $bound + '"' }
  if ($Unreachable) { $probe += ',"unreachable":true' }
  $probe += '}'

  $replies = @(Send-Probe $probe)
  if (-not $replies) { return '' }
  $reply = Select-Reply $replies $bound
  $url = if ($reply -match '"url":"([^"]+)"') { $matches[1] } else { '' }
  if (Save-Binding $reply $bound) {
    $again = Find-Server $Unreachable
    if ($again) { $url = $again }
  }
  return $url
}

if (Test-Path $serverFile) {
  $url = Read-StateFile 'server'
} else {
  $url = ''; $fails = 0
  while (-not $url) {
    # Say we cannot reach our server only after a real effort, as the Linux and
    # Mac agents do, so another server offers a screen whose own server is gone.
    $url = Find-Server ($fails -gt 30)
    if (-not $url) {
      $fails++
      # Two seconds while the server might still be booting, then thirty so a
      # screen left on overnight is not shouting all night.
      Start-Sleep -Seconds $(if ($fails -lt 10) { 2 } else { 30 })
    }
  }
}

$target = "$url/enroll?device=$id&token=$token"

$chrome = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

# --no-first-run and the crash flags together stop the "Restore pages?" bar after
# a power cut, which otherwise sits over the display until somebody walks to it.
if ($chrome) {
  & $chrome --kiosk --noerrdialogs --disable-infobars --no-first-run `
    --disable-session-crashed-bubble --user-data-dir="$RunDir\browser" $target
} else {
  Start-Process $target
}
