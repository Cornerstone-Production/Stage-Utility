# run-windows.ps1 — does a detached child survive the scheduled task stopping?
#
# Task Scheduler can terminate a task's descendants, and this has never been
# exercised. PowerShell's Start-Process detaches by default, so the shape is
# closer to launchd than to systemd - but that is an expectation, not a result,
# and assuming it by analogy is how the systemd cgroup difference would have
# reached a Sunday morning.
#
# Windows also has a separate, unproven question this test does NOT cover: it
# locks open executables, so replacing node.exe while the task runs may fail
# outright. If that shows up, the answer is stop-swap-start on Windows only -
# a documented platform exception, not a redesign. Do not work around it here.

$ErrorActionPreference = "Stop"

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = (Get-Command node).Source
$taskName = "StageSurvivalTest"
$log = Join-Path $env:TEMP ("survival-" + [guid]::NewGuid() + ".log")

function Cleanup {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
}

try {
  Cleanup
  New-Item -ItemType File -Path $log -Force | Out-Null

  # SURVIVAL_LOG has to reach the task, and a scheduled task does not inherit
  # this shell's environment - so it is passed through the command line.
  $inner = "`$env:SURVIVAL_LOG='$log'; & '$node' '$here\parent.ts'"
  $action = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -Command `"$inner`""
  $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

  Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal | Out-Null
  Start-ScheduledTask -TaskName $taskName

  # Wait for the CHILD TO EXIST before stopping the task.
  #
  # This waited on PARENT-START, which is one step too early: the parent writes
  # that line and only THEN spawns. Stopping in the gap tore down a parent that
  # had no child yet, so nothing could survive and the log came back holding
  # PARENT-START and nothing else -- which is exactly what a real survival
  # failure looks like. Seen twice in a row on a runner, on a change that
  # touched only renderer files.
  #
  # PARENT-SPAWNED is the precondition the test actually needs: it means there
  # IS a detached child, so tearing down now asks the question this file exists
  # to ask. Same false-alarm reasoning as the earlier PARENT-START wait, one
  # step further along.
  #
  # PARENT-SPAWN-FAILED (parent.ts's spawnWorker) ends the wait immediately: the child is
  # never coming, and burning the full deadline on a question already answered
  # just delays the diagnosis by a minute.
  #
  # The deadline and poll are also in scripts/survival/lib.sh, which the two
  # shell runners source. PowerShell cannot source a bash file, so these two
  # have to be changed together.
  $deadline = (Get-Date).AddSeconds(60)
  do {
    Start-Sleep -Milliseconds 250
    $started = Get-Content $log -Raw -ErrorAction SilentlyContinue
  } while (-not ($started -match "PARENT-SPAWNED") -and -not ($started -match "PARENT-SPAWN-FAILED") `
           -and (Get-Date) -lt $deadline)

  if (-not ($started -match "PARENT-SPAWNED")) {
    # Deliberately a DIFFERENT message: nothing was ever torn down, so this says
    # nothing about whether a child survives. Reported as a failure because the
    # test did not run, not because the behaviour is wrong.
    # Says WHICH of the three it was, because they need different fixes: a task
    # that never ran at all, a parent that ran and never got to its spawn, and a
    # spawn that threw. Mirrored in lib.sh's spawn_diagnosis.
    $how =
      if ($started -match "PARENT-SPAWN-FAILED (?<msg>.*)") {
        "started but could not spawn its child: $($Matches.msg.Trim())"
      } elseif ($started -match "PARENT-START") {
        "started but never spawned its child within 60s"
      } else {
        "never started, within 60s"
      }
    Write-Host "  windows survival: INCONCLUSIVE - the scheduled task $how"
    Write-Host "  Nothing was torn down, so this does not indicate a survival failure."
    exit 1
  }

  Stop-ScheduledTask -TaskName $taskName
  # Until the worker has finished or is gone, not a fixed number of seconds
  # (lib.sh's wait_for_finish; the numbers are changed together). A worker that
  # never wrote START has no pid to watch and gets the grace.
  $finishBy = (Get-Date).AddSeconds(60)
  $graceBy = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $finishBy) {
    $content = Get-Content $log -Raw -ErrorAction SilentlyContinue
    if ($content -match "FINISHED") { break }
    if ($content -match "(?m)^START pid=(?<pid>\d+) ") {
      if (-not (Get-Process -Id ([int]$Matches.pid) -ErrorAction SilentlyContinue)) { break }
    } elseif ((Get-Date) -ge $graceBy) {
      break
    }
    Start-Sleep -Milliseconds 250
  }

  $content = Get-Content $log -Raw -ErrorAction SilentlyContinue
  if ($content -and $content -match "FINISHED") {
    Write-Host "  windows survival: detached child outlived Stop-ScheduledTask and finished"
  } else {
    Write-Host "  windows survival: FAILED - the child did not finish after the task was stopped"
    Write-Host "  --- log ---"
    if ($content) { $content -split "`n" | ForEach-Object { Write-Host "    $_" } }
    Write-Host "  An update on Windows cannot be trusted while this fails: the swap"
    Write-Host "  would be interrupted partway through."
    exit 1
  }
} finally {
  Cleanup
}
