# Ensures the Omni GCP worker reconnect task also runs on a schedule.
#
# The task originally had only a logon trigger, so an unattended GCP worker restart
# left the SSH tunnel and ADB transport down until someone signed in again.
# connect-gcp-worker.ps1 is idempotent, so repeating it is safe and self-healing.
#
# A repetition attached to the logon trigger is not enough: it only becomes active
# at the next logon, so NextRunTime stays empty. A time trigger is scheduled
# immediately, which is what makes recovery unattended.

$ErrorActionPreference = 'Stop'

$taskName = 'Omni GCP Android Worker'
$interval = New-TimeSpan -Minutes 5

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) {
    Write-Output 'TASK=missing'
    exit 1
}

$hasTimeTrigger = $task.Triggers | Where-Object {
    $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and $_.Repetition.Interval
}

if ($hasTimeTrigger) {
    Write-Output 'WATCHDOG_ALREADY_CONFIGURED=true'
} else {
    $watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
        -RepetitionInterval $interval -RepetitionDuration (New-TimeSpan -Days 1)
    # An omitted duration is how Task Scheduler expresses "repeat indefinitely".
    $watchdog.Repetition.Duration = $null
    $watchdog.Repetition.StopAtDurationEnd = $false

    $triggers = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -ne 'MSFT_TaskTimeTrigger' })
    $triggers += $watchdog
    Set-ScheduledTask -TaskName $taskName -Trigger $triggers | Out-Null
    Write-Output 'WATCHDOG_CONFIGURED=true'
}

$verified = Get-ScheduledTask -TaskName $taskName
foreach ($trigger in $verified.Triggers) {
    Write-Output ("TRIGGER={0} ENABLED={1} INTERVAL={2} DURATION={3}" -f `
        $trigger.CimClass.CimClassName, $trigger.Enabled, `
        $trigger.Repetition.Interval, $trigger.Repetition.Duration)
}
$info = Get-ScheduledTaskInfo -TaskName $taskName
Write-Output ("TASK_STATE={0}" -f $verified.State)
Write-Output ("NEXT_RUN={0}" -f $info.NextRunTime)
if (-not $info.NextRunTime) {
    Write-Output 'WATCHDOG_SCHEDULED=false'
    exit 1
}
Write-Output 'WATCHDOG_SCHEDULED=true'
