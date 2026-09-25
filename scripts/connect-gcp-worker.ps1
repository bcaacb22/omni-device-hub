$ErrorActionPreference = 'Stop'

# Tunnel-only operator access to the GCP worker Hub.
# Does not start a local Hub backend or Windows ADB Control Center.

$workerAddress = '34.26.65.147'
$workerUser = 'ogt'
# 15557/15562, not 5557/5562: LDPlayer's Ld9Box network filter drivers hijack
# connections to local ports in the 5555-5585 emulator range even when LDPlayer
# is closed, which wedges ADB forwards while leaving other forwards working.
$localAdbPort = 15557
$workerAdbPort = 5556
$localArmPort = 15562
$workerArmPort = 5562
# Android 15 x86_64 canary: the only vessel where TikTok runs end-to-end
# (ARM64 A15 crashes in gralloc YV12 import; see docs/ARM15_TIKTOK_DIAGNOSIS_2026-09-14.md).
$localCanaryPort = 15561
$workerCanaryPort = 5561
$localHubPort = 3036
$workerHubPort = 3036
$sshPath = 'C:\Windows\System32\OpenSSH\ssh.exe'
$keyPath = 'C:\Users\ogt\.ssh\google_compute_engine'
$adbPath = 'C:\Users\ogt\AppData\Local\Microsoft\WinGet\Packages\Genymobile.scrcpy_Microsoft.Winget.Source_8wekyb3d8bbwe\scrcpy-win64-v4.0\adb.exe'

$adbForward = "127.0.0.1:${localAdbPort}:127.0.0.1:${workerAdbPort}"
$armForward = "127.0.0.1:${localArmPort}:127.0.0.1:${workerArmPort}"
$canaryForward = "127.0.0.1:${localCanaryPort}:127.0.0.1:${workerCanaryPort}"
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
    $_.CommandLine -like "*$adbForward*" -and $_.CommandLine -like "*$armForward*" -and
    $_.CommandLine -like "*$canaryForward*" -and $_.CommandLine -like "*$hubForward*"
})

# A live ssh.exe process does not mean a working tunnel: when the SSH session
# dies at the TCP layer, Windows keeps the listener bound while forwards hang
# (half-open SYN_RECEIVED), and a wedged channel accepts local TCP connects
# that never reach the worker. Probe end-to-end with a real ADB CNXN handshake:
# adbd answers a CNXN packet within milliseconds, so anything that does not
# reply is treated as stale and replaced, not reused.
function Test-TunnelHealthy {
    param([int]$Port)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $attempt = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $attempt.AsyncWaitHandle.WaitOne(4000)) { return $false }
        $client.EndConnect($attempt)
        $stream = $client.GetStream()

        # ADB CONNECT packet, little-endian: command 'CNXN', protocol version,
        # max payload 256 KiB, banner "host::", magic = command XOR 0xFFFFFFFF.
        $banner = [Text.Encoding]::ASCII.GetBytes("host::`0")
        $packet = New-Object System.Collections.Generic.List[byte]
        $packet.AddRange([BitConverter]::GetBytes([uint32]0x4E584E43))
        $packet.AddRange([BitConverter]::GetBytes([uint32]0x01000000))
        $packet.AddRange([BitConverter]::GetBytes([uint32]0x00040000))
        $packet.AddRange([BitConverter]::GetBytes([uint32]$banner.Length))
        $packet.AddRange([BitConverter]::GetBytes([uint32]0))
        # Magic in explicit little-endian bytes: PowerShell 5 parses the hex
        # literal 0xB1A7B1BC as a negative Int32, so a [uint32] cast throws.
        $packet.AddRange([byte[]](0xBC, 0xB1, 0xA7, 0xB1))
        $packet.AddRange($banner)
        $bytes = $packet.ToArray()

        $write = $stream.BeginWrite($bytes, 0, $bytes.Length, $null, $null)
        if (-not $write.AsyncWaitHandle.WaitOne(4000)) { return $false }
        $stream.EndWrite($write)

        # adbd replies with its own CNXN header (24 bytes) when the transport
        # reaches the container; a dead channel never produces bytes.
        $buffer = New-Object byte[] 24
        $read = $stream.BeginRead($buffer, 0, 24, $null, $null)
        if (-not $read.AsyncWaitHandle.WaitOne(6000)) { return $false }
        $count = $stream.EndRead($read)
        return $count -ge 4 -and
            $buffer[0] -eq 0x43 -and $buffer[1] -eq 0x4E -and
            $buffer[2] -eq 0x58 -and $buffer[3] -eq 0x4E
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

$healthyTunnel = @($existingTunnel | Where-Object { Test-TunnelHealthy -Port $localAdbPort })
if ($existingTunnel.Count -gt 0 -and $healthyTunnel.Count -eq 0 -and (Test-Path $adbPath)) {
    & $adbPath disconnect "127.0.0.1:$localAdbPort" 2>$null | Out-Null
}

foreach ($stale in @($tunnels | Where-Object { $_.ProcessId -notin @($healthyTunnel.ProcessId) })) {
    Stop-Process -Id $stale.ProcessId -Force -ErrorAction SilentlyContinue
    if (Test-Path $adbPath) {
        & $adbPath disconnect "127.0.0.1:$localAdbPort" 2>$null | Out-Null
    }
    Start-Sleep -Seconds 1
}

if ($healthyTunnel.Count -eq 0) {
    $sshArguments = @(
        '-N',
        '-L', $adbForward,
        '-L', $armForward,
        '-L', $canaryForward,
        '-L', $hubForward,
        '-i', $keyPath,
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'TCPKeepAlive=yes',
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
[void](Wait-LocalPort -Port $localArmPort)
[void](Wait-LocalPort -Port $localCanaryPort)
[void](Wait-LocalPort -Port $localHubPort)

if (Test-Path $adbPath) {
    & $adbPath connect "127.0.0.1:$localAdbPort" | Out-Null
    & $adbPath connect "127.0.0.1:$localArmPort" | Out-Null
    & $adbPath connect "127.0.0.1:$localCanaryPort" | Out-Null
}

# The scheduled watchdog runs this script every 5 minutes; without this guard
# each healthy run would stack another scrcpy window on the same device.
# ARM phone only — never auto-open the x86 canary.
$scrcpyTarget = "127.0.0.1:$localArmPort"
$scrcpyRunning = @(Get-CimInstance Win32_Process -Filter "Name = 'scrcpy.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine -like "*$scrcpyTarget*"
})
if ($scrcpyRunning.Count -eq 0) {
    # --no-mouse-hover: hover-injected pointers crash Android 15 InputDispatcher
    # (system_server SIGABRT 'addPointers - overlap', scrcpy#5477), killing every
    # capture on the phone. Clicks/drags still inject; only hover is disabled.
    & scrcpy -s $scrcpyTarget --max-size=1024 --video-bit-rate=2M --no-mouse-hover
}
