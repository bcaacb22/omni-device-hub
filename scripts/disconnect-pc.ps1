# Detaches this personal computer from the GCP control plane, for the acceptance
# test "RealOmni must continue operating with the personal computer disconnected".
#
# Reversible: run connect-gcp-worker.ps1 (or re-enable the scheduled task) to restore.
# Pass -Restore to undo.

param([switch]$Restore)

$ErrorActionPreference = 'Continue'

$taskName = 'Omni GCP Android Worker'
$adbPath = 'C:\Users\ogt\AppData\Local\Microsoft\WinGet\Packages\Genymobile.scrcpy_Microsoft.Winget.Source_8wekyb3d8bbwe\scrcpy-win64-v4.0\adb.exe'

if ($Restore) {
    Enable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
    Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Write-Output 'RESTORE_REQUESTED=true'
    Write-Output ("TASK_STATE={0}" -f (Get-ScheduledTask -TaskName $taskName).State)
    exit 0
}

# Stop the watchdog first, or it rebuilds the tunnel within five minutes.
Disable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
Write-Output ("TASK_STATE={0}" -f (Get-ScheduledTask -TaskName $taskName).State)

$tunnels = Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like '*google_compute_engine*' }
foreach ($tunnel in @($tunnels)) {
    Stop-Process -Id $tunnel.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output ("TUNNEL_STOPPED={0}" -f $tunnel.ProcessId)
}

# Remove any Windows ADB server so no personal-computer ADB endpoint exists at all.
if (Test-Path $adbPath) {
    & $adbPath kill-server 2>$null | Out-Null
    Write-Output 'LOCAL_ADB_SERVER_STOPPED=true'
}

$localHub = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like '*server.mjs*' }
foreach ($proc in @($localHub)) {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output ("LOCAL_HUB_STOPPED={0}" -f $proc.ProcessId)
}

foreach ($port in 3036, 5557) {
    $listening = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    Write-Output ("LOCAL_LISTENER_{0}={1}" -f $port, (@($listening).Count))
}
$remaining = Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -like '*google_compute_engine*' }
Write-Output ("REMAINING_TUNNELS={0}" -f (@($remaining).Count))
Write-Output 'PC_DISCONNECTED=true'
