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
# browser profile, start.html (the page the browser opens, which carries the token
# so that no command line does), and kiosk.log, one [kiosk] line for each failure
# or decision (never one a minute for a launch that worked), kept under 256 KB with
# one older file beside it.
#
# A discovery reply is unauthenticated: anything on the LAN can send one. Its url
# goes to the browser and its serverId into every later probe, so both are held to
# the shapes a server sends, the same rules as install-linux.sh's launcher
# (Get-ServerUrl and Test-ServerId below), or the reply is not used. The `server`
# file is held to the same address rule, and is used only when SYSTEM or
# Administrators own it: anything else falls back to discovery and says why.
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

# Only these characters reach the probe's JSON and the start page's script, so
# nothing read off this machine can end a string in either.
function Get-CleanText([string]$Text) { return $Text -creplace '[^A-Za-z0-9._:-]', '' }

$OnWindows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT

# The ports a browser will not connect to: the Fetch standard's bad ports
# (fetch.spec.whatwg.org/#port-blocking), which Chromium blocks. A server on one
# would look down for ever. The same list as install-linux.sh's BAD_PORTS, which
# scripts/kiosk-windows-update.test.ts holds this to.
$BadPorts = @(1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080)

# $Text as a server's address, http://<host>[:<port>] with nothing after it (no
# scheme means http://, trailing slashes are dropped), or '' when it is not one. A
# port is 1-65535 and not a bad port, a host does not end in ".", and a host whose
# last label is a number (decimal, or 0x hex) is an IPv4 address of four 0-255
# octets, because a browser refuses anything else. The rules of install-linux.sh's
# server_url, case-sensitive as bash's [[ =~ ]] is.
function Get-ServerUrl([string]$Text) {
  $u = $Text
  if (-not $u.Contains('://')) { $u = 'http://' + $u }
  $u = $u.TrimEnd('/')
  if ($u -cnotmatch '\Ahttps?://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?\z') { return '' }
  $hostPart = $matches[1]
  $portPart = $matches[3]
  if ($portPart) {
    $n = [int]$portPart
    if ($n -lt 1 -or $n -gt 65535 -or $BadPorts -contains $n) { return '' }
  }
  if ($hostPart.EndsWith('.')) { return '' }
  $o = '(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  $last = $hostPart.Substring($hostPart.LastIndexOf('.') + 1)
  if ($last -cmatch '\A(0[xX][0-9A-Fa-f]*|[0-9]+)\z' -and $hostPart -cnotmatch "\A$o\.$o\.$o\.$o\z") { return '' }
  return $u
}

# Whether $Text is a server's id as a server sends it, bounded.
function Test-ServerId([string]$Text) { return $Text -cmatch '\A[A-Za-z0-9._-]{1,128}\z' }

# A string field of a reply, or ''.
function Get-ReplyField([string]$Reply, [string]$Name) {
  if ($Reply -cmatch ('"' + $Name + '":"([^"]*)"')) { return $matches[1] }
  return ''
}

# The server this screen remembers, from $File, or '' when it holds anything else.
function Read-Binding([string]$File) {
  if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return '' }
  $text = ([string](Get-Content -LiteralPath $File -Raw)).Trim()
  if (Test-ServerId $text) { return $text }
  return ''
}

# The SID that owns $Path; '' off Windows, where the tests run this and files have
# no Windows owner.
function Get-FileOwnerSid([string]$Path) {
  if (-not $OnWindows) { return '' }
  return (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value
}

# Why the `server` file is not one to trust, or '' when it is. An administrator
# writes it (the installer, from STAGE_SERVER), so one SYSTEM or Administrators do
# not own was written by somebody else, who could point this screen, and its token,
# at a server of their own: it is ignored, and the server found by discovery. A link
# is never followed, as the installer follows none.
function Get-ServerFileProblem {
  try {
    $item = Get-Item -LiteralPath $serverFile -Force
    if ($item.PSIsContainer) { return 'it is a folder' }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return 'it is a link' }
    $owner = Get-FileOwnerSid $serverFile
  } catch {
    return "its owner could not be read ($($_.Exception.Message))"
  }
  if ($owner -and $owner -notin @('S-1-5-18', 'S-1-5-32-544')) { return "it is owned by $owner, not SYSTEM or Administrators" }
  return ''
}

# The UDP port the server answers discovery on: the `port` file the installer
# wrote, or 8789 when there is none or it is not a port.
$Port = 8789
$parsed = 0
if ([int]::TryParse((Read-StateFile 'port'), [ref]$parsed) -and $parsed -gt 0 -and $parsed -le 65535) { $Port = $parsed }

# The device's id and secret, or nothing to open: an /enroll with no token can
# never be claimed, so the launcher stops and says so rather than showing it.
$id    = Get-CleanText (Read-StateFile 'device-id')
$token = Get-CleanText (Read-StateFile 'token')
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
# set up there, else the first. A reply whose url or serverId is not a server's
# shape is dropped first, and said, so it can be neither picked nor remembered, nor
# be "the first".
function Select-Reply($replies, $bound) {
  $replies = @($replies | Where-Object {
    $ok = (Get-ServerUrl (Get-ReplyField $_ 'url')) -and (Test-ServerId (Get-ReplyField $_ 'serverId'))
    if (-not $ok) { Write-KioskLog "ignored a discovery reply whose url or serverId is not a Stage Utility server's" }
    $ok
  })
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
  $srv = Get-ReplyField $reply 'serverId'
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
  $bound = if (Test-Path -LiteralPath $boundFile) { Read-Binding $boundFile } else { Read-Binding $legacyBoundFile }
  $macs = (Get-MacAddress) -join ','
  $probe = '{"stageUtility":"discover","v":1,"id":"' + $id + '","macs":[' + $macs +
           '],"hostname":"' + (Get-CleanText $env:COMPUTERNAME) + '","os":"Windows"'
  if ($bound) { $probe += ',"boundTo":"' + $bound + '"' }
  if ($Unreachable) { $probe += ',"unreachable":true' }
  $probe += '}'

  $replies = @(Send-Probe $probe)
  if (-not $replies) { return '' }
  $reply = Select-Reply $replies $bound
  if (-not $reply) { return '' }
  $url = Get-ServerUrl (Get-ReplyField $reply 'url')
  if (Save-Binding $reply $bound) {
    $again = Find-Server $Unreachable
    if ($again) { $url = $again }
  }
  return $url
}

# A server file skips discovery, for networks where broadcast does not cross.
$url = ''
if (Test-Path -LiteralPath $serverFile) {
  $problem = Get-ServerFileProblem
  if ($problem) {
    Write-KioskLog "ignored $serverFile, as $problem; finding the server by discovery instead"
  } else {
    $url = Get-ServerUrl (Read-StateFile 'server')
    if (-not $url) { Write-KioskLog "$serverFile is not an http:// or https:// address with only a host and port; finding the server by discovery instead" }
  }
}
if (-not $url) {
  $fails = 0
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

# That address carries this screen's secret, so the browser is not given it: a
# command line is not the place for a secret, and the browser's error page prints
# the address it failed to load. It opens a page in this account's own folder,
# which waits for the server to answer and then goes there. Every value in it is a
# checked address or cleaned text, so none can end a string. The same page as the
# Linux launcher's.
New-Item -ItemType Directory -Force -Path $RunDir | Out-Null
$start = Join-Path $RunDir 'start.html'
$hostPort = $url.Substring($url.IndexOf('://') + 3)
[IO.File]::WriteAllText($start, @"
<!doctype html>
<meta charset="utf-8">
<title>Stage Utility</title>
<style>html,body{height:100%;margin:0;background:#000;color:#777;font:2vw sans-serif;display:flex;align-items:center;justify-content:center}</style>
<p id="m"></p>
<script>
var server = "$url", host = "$hostPort", target = "$target";
function go() {
  var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, 5000);
  fetch(server + "/api/version", { mode: "no-cors", cache: "no-store", signal: ctl.signal })
    .then(function () { location.replace(target); })
    .catch(function () {
      clearTimeout(t);
      document.getElementById("m").textContent = "Waiting for Stage Utility at " + host;
      setTimeout(go, 3000);
    });
}
go();
</script>
"@)
$page = (New-Object System.Uri $start).AbsoluteUri

$chrome = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

# --no-first-run and the crash flags together stop the "Restore pages?" bar after
# a power cut, which otherwise sits over the display until somebody walks to it.
# -- ends the switches, so nothing after it is read as one.
if ($chrome) {
  & $chrome --kiosk --noerrdialogs --disable-infobars --no-first-run `
    --disable-session-crashed-bubble --user-data-dir="$RunDir\browser" -- $page
} else {
  Start-Process $page
}
