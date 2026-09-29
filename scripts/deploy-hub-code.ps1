# Deploys Hub code to the GCP worker without touching the database or the key.
#
# install-hub.sh keeps the existing /var/lib/omni-hub data when the payload has no
# data/ directory, so this path never copies the inventory encryption key again.

param(
    [string]$Instance = 'omni-android-worker-1',
    [string]$Zone = 'us-east1-b'
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
# pscp --recurse names the remote directory after the local one and needs the parent
# to exist, so stage under a fixed folder name and copy into /tmp/.
$staging = Join-Path $env:TEMP 'omni-hub-code'
$project = 'project-23e647c6-9f3e-44dd-bd5'
$instance = $Instance
$zone = $Zone

if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging | Out-Null
New-Item -ItemType Directory -Path (Join-Path $staging 'scripts') | Out-Null

# Exclude private runtime data before copying: it includes APK archives and can
# exhaust the operator disk before the old post-copy cleanup ever runs.
$stagedHub = Join-Path $staging 'hub'
New-Item -ItemType Directory -Path $stagedHub | Out-Null
Get-ChildItem (Join-Path $repo 'hub') -Force |
    Where-Object { $_.Name -notin @('data', 'tests') } |
    ForEach-Object { Copy-Item $_.FullName $stagedHub -Recurse -Force }
Copy-Item (Join-Path $repo 'scripts\worker') (Join-Path $staging 'scripts\worker') -Recurse -Force
# Worker tests are not part of the deployed payload, and their fixtures must never
# reach a production host (the secret guard below rejects any .db in the payload).
$stagedWorkerTests = Join-Path $staging 'scripts\worker\tests'
if (Test-Path $stagedWorkerTests) { Remove-Item $stagedWorkerTests -Recurse -Force }

# Publish the home connector as a small authenticated download so a Linux host
# does not need a checkout of this repository before it can enroll.
$downloads = Join-Path $staging 'hub\public\downloads'
$homeScripts = Join-Path $repo 'scripts\home'
New-Item -ItemType Directory -Path $downloads -Force | Out-Null
& tar.exe -czf (Join-Path $downloads 'realomni-owner-connector-linux.tar.gz') `
    -C $homeScripts 'install-owner-connector.sh' 'realomni-home-connector.mjs'
if ($LASTEXITCODE -ne 0) { throw 'Linux connector archive creation failed.' }
& tar.exe -czf (Join-Path $downloads 'realomni-owner-connector-macos.tar.gz') `
    -C $homeScripts 'install-owner-connector-macos.sh' 'realomni-home-connector.mjs'
if ($LASTEXITCODE -ne 0) { throw 'macOS connector archive creation failed.' }

$leaked = Get-ChildItem $staging -Recurse -File |
    Where-Object { $_.Name -match '\.key$' -or $_.Name -match '\.db(-wal|-shm)?$' }
if ($leaked) {
    $leaked | ForEach-Object { Write-Output ("REFUSED_SECRET_IN_PAYLOAD={0}" -f $_.Name) }
    throw 'Deployment payload must not contain database or key material.'
}
Write-Output ("PAYLOAD_FILES={0}" -f (Get-ChildItem $staging -Recurse -File).Count)
Write-Output 'PAYLOAD_CONTAINS_SECRETS=false'
Write-Output 'PAYLOAD_EXCLUDES_TESTS=true'
Write-Output 'LINUX_CONNECTOR_DOWNLOAD_INCLUDED=true'
Write-Output 'MACOS_CONNECTOR_DOWNLOAD_INCLUDED=true'

& gcloud compute ssh $instance --zone $zone --project $project --command 'rm -rf /tmp/omni-hub-code' | Out-Null
& gcloud compute scp --recurse $staging "${instance}:/tmp/" --zone $zone --project $project | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'scp of Hub code failed.' }

# Keep the installer's exit status: cleanup must not mask a failed install.
& gcloud compute ssh $instance --zone $zone --project $project `
    --command 'bash /tmp/omni-hub-code/scripts/worker/install-hub.sh; status=$?; rm -rf /tmp/omni-hub-code; exit $status'
if ($LASTEXITCODE -ne 0) { throw "Remote Hub install failed (exit $LASTEXITCODE)." }

Remove-Item $staging -Recurse -Force
Write-Output 'DEPLOY_RESULT=ok'
