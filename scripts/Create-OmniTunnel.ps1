# Create-OmniTunnel.ps1
# Saved at: C:\Users\ogt\RealOmni\omni-device-hub\scripts\Create-OmniTunnel.ps1

$PROJECT_ID = "project-23e647c6-9f3e-44dd-bd5"
$ZONE       = "us-east1-b"
$VM_NAME    = "omni-android-worker-1"
$LOCAL_PORT = "5555"

Clear-Host
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "          REALOMNI SECURE SCRCPY TUNNEL INITIALIZER       " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Clear out old background daemons
Write-Host "[*] Resetting local ADB server..." -ForegroundColor Yellow
& adb kill-server
Start-Sleep -Seconds 1

# 2. Build the secure execution arguments
Write-Host "[*] Launching secure background SSH tunnel to $VM_NAME..." -ForegroundColor Yellow
Write-Host "    Forwarding Remote Loopback 127.0.0.1:$LOCAL_PORT -> Local localhost:$LOCAL_PORT" -ForegroundColor Gray

$tunnelArgs = @(
    "compute", "ssh", $VM_NAME,
    "--zone=$ZONE",
    "--project=$PROJECT_ID",
    "--ssh-flag=-L $LOCAL_PORT:127.0.0.1:$LOCAL_PORT",
    "--ssh-flag=-N" 
)

# FIXED: Explicitly calling gcloud.cmd handles the Windows path execution lookup perfectly
$tunnelProcess = Start-Process gcloud.cmd -ArgumentList $tunnelArgs -PassThru -WindowStyle Minimized

Write-Host "[*] Waiting for tunnel handshake initialization..." -ForegroundColor Yellow
Start-Sleep -Seconds 8

# 3. Connect the local ADB client
Write-Host "[*] Connecting local ADB client over the tunnel..." -ForegroundColor Yellow
& adb connect 127.0.0.1:$LOCAL_PORT

# 4. Check status and launch scrcpy
$devices = & adb devices
if ($devices -match "127.0.0.1:$LOCAL_PORT\s+device") {
    Write-Host "[+] Connection established successfully!" -ForegroundColor Green
    Write-Host "[*] Launching scrcpy client window..." -ForegroundColor Yellow
    & scrcpy -s 127.0.0.1:$LOCAL_PORT --max-size=1024 --video-bit-rate=2M
} else {
    Write-Host "[!] Error: Android device did not report an active online status over the tunnel." -ForegroundColor Red
    if ($tunnelProcess) { Stop-Process -Id $tunnelProcess.Id -Force }
}
