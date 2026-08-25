param(
  [string]$Username = 'tim-owner',
  [string]$Instance = 'omni-android-worker-1',
  [string]$Zone = 'us-east1-b',
  [string]$Project = 'project-23e647c6-9f3e-44dd-bd5'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $env:TEMP 'omni-owner-room-deploy'
$credentialNote = Join-Path (Split-Path -Parent $repo) '.tmp\realomni-owner-room-credentials.txt'
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $staging 'owner-secrets') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $staging 'scripts') | Out-Null
Copy-Item (Join-Path $repo 'hub') (Join-Path $staging 'hub') -Recurse -Force
if (Test-Path (Join-Path $staging 'hub\data')) { Remove-Item (Join-Path $staging 'hub\data') -Recurse -Force }
if (Test-Path (Join-Path $staging 'hub\tests')) { Remove-Item (Join-Path $staging 'hub\tests') -Recurse -Force }
Copy-Item (Join-Path $repo 'scripts\worker') (Join-Path $staging 'scripts\worker') -Recurse -Force

$generator = @'
const { randomBytes, scryptSync } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const [bootstrapPath, notePath, username] = process.argv.slice(2);
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
let password = '';
for (let i=0;i<28;i++) password += alphabet[randomBytes(1)[0] % alphabet.length];
const salt = randomBytes(16);
const hash = scryptSync(password, salt, 32);
writeFileSync(bootstrapPath, JSON.stringify({username,displayName:'Tim — Owner',salt:salt.toString('hex'),hash:hash.toString('hex')})+'\n');
writeFileSync(notePath, `RealOmni Owner Room\nURL: https://realomni.deadbread.space/owner/\nUsername: ${username}\nPassword: ${password}\n\nThis is separate from the normal operator login. Store it in a password manager, then securely remove this note.\n`);
'@
$generatorPath = Join-Path $staging 'generate-owner-auth.cjs'
Set-Content -LiteralPath $generatorPath -Value $generator -Encoding utf8
& node $generatorPath (Join-Path $staging 'owner-secrets\bootstrap.json') $credentialNote $Username
if ($LASTEXITCODE -ne 0) { throw 'Owner credential generation failed.' }
Remove-Item $generatorPath -Force

& gcloud compute ssh $Instance --zone $Zone --project $Project --command 'rm -rf /tmp/omni-owner-room-deploy' | Out-Null
& gcloud compute scp --recurse $staging "${Instance}:/tmp/" --zone $Zone --project $Project | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Owner Room upload failed.' }
& gcloud compute ssh $Instance --zone $Zone --project $Project --command 'OMNI_PAYLOAD_DIR=/tmp/omni-owner-room-deploy bash /tmp/omni-owner-room-deploy/scripts/worker/install-hub.sh; status=$?; rm -rf /tmp/omni-owner-room-deploy; exit $status'
if ($LASTEXITCODE -ne 0) { throw 'Owner Room deployment failed.' }
Remove-Item $staging -Recurse -Force
Write-Output 'OWNER_ROOM_DEPLOYED=true'
Write-Output 'OWNER_ROOM_URL=https://realomni.deadbread.space/owner/'
Write-Output "OWNER_CREDENTIAL_NOTE=$credentialNote"
Write-Output 'OWNER_CREDENTIALS_PRINTED=false'
