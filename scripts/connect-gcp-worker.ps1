$ErrorActionPreference = 'Stop'

# Tunnel-only operator access to the GCP worker Hub.
# Does not start a local Hub backend or Windows ADB Control Center.

$workerAddress = '34.26.65.147'
$workerUser = 'ogt'
$localAdbPort = 5557
$workerAdbPort = 5556
$localHubPort = 3036
$workerHubPort = 3036
$sshPath = 'C:\Windows\System32\OpenSSH\ssh.exe'
$keyPath = 'C:\Users\ogt\.ssh\google_compute_engine'
$adbPath = 'C:\Users\ogt\AppData\Local\Microsoft\WinGet\Packages\Genymobile.scrcpy_Microsoft.Winget.Source_8wekyb3d8bbwe\scrcpy-win64-v4.0\adb.exe'

$adbForward = "127.0.0.1:${localAdbPort}:127.0.0.1:${workerAdbPort}"
$hubForward = "127.0.0.1:${localHubPort}:127.0.0.1:${workerHubPort}"

function Stop-LocalListenersOnPort {
    param([int]$Port, [string]$NamePattern)
    $listeners = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
    foreach ($listener in @($listeners)) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)" -ErrorAction SilentlyContinue
        if (-not $proc) { continue }
        if ($proc.Name -match $NamePattern -or $proc.CommandLine -match $NamePattern) {
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
}

# Free 3036 so the SSH Hub forward can bind loopback, and so the operator
# UI cannot attach to a personal-computer Hub backend.
Stop-LocalListenersOnPort -Port $localHubPort -NamePattern 'node|server\.mjs'

$tunnels = Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" | Where-Object {
    $_.CommandLine -and
    $_.CommandLine -like "*google_compute_engine*" -and
    (
        $_.CommandLine -like "*${localAdbPort}:127.0.0.1:*" -or
        $_.CommandLine -like "*127.0.0.1:${localAdbPort}:127.0.0.1:*" -or
        $_.CommandLine -like "*${localHubPort}:127.0.0.1:*" -or
        $_.CommandLine -like "*127.0.0.1:${localHubPort}:127.0.0.1:*"
    )
}
$existingTunnel = @($tunnels | Where-Object {
    $_.CommandLine -like "*$adbForward*" -and $_.CommandLine -like "*$hubForward*"
})

foreach ($stale in @($tunnels | Where-Object { $_.ProcessId -notin @($existingTunnel.ProcessId) })) {
    Stop-Process -Id $stale.ProcessId -Force -ErrorAction SilentlyContinue
    if (Test-Path $adbPath) {
        & $adbPath disconnect "127.0.0.1:$localAdbPort" 2>$null | Out-Null
    }
    Start-Sleep -Seconds 1
}

if (-not $existingTunnel -or $existingTunnel.Count -eq 0) {
    $sshArguments = @(
        '-N',
        '-L', $adbForward,
        '-L', $hubForward,
        '-i', $keyPath,
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'GatewayPorts=no',
        "$workerUser@$workerAddress"
    )
    Start-Process -FilePath $sshPath -ArgumentList $sshArguments -WindowStyle Hidden
}

function Wait-LocalPort {
    param([int]$Port)
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        $hit = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -in @('127.0.0.1', '::1') }
        if ($hit) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

[void](Wait-LocalPort -Port $localAdbPort)
[void](Wait-LocalPort -Port $localHubPort)

if (Test-Path $adbPath) {
    & $adbPath connect "127.0.0.1:$localAdbPort" | Out-Null
}