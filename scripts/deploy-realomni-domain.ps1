param(
    [string]$TunnelId = '83c972bd-5de0-4c41-a43d-ef71ea99ea20',
    [string]$Hostname = 'realomni.deadbread.space',
    [string]$Username = 'realomni'
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$staging = Join-Path $env:TEMP 'realomni-domain-deploy'
$credentialSource = Join-Path $env:USERPROFILE ".cloudflared\$TunnelId.json"
$credentialNote = Join-Path (Split-Path -Parent $repo) '.tmp\realomni-domain-credentials.txt'
$zone = 'us-east1-b'
$project = 'project-23e647c6-9f3e-44dd-bd5'
$instance = 'omni-android-worker-1'

if (-not (Test-Path $credentialSource)) {
    throw "Tunnel credential file is missing: $credentialSource"
}
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path (Join-Path $staging 'scripts\worker') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $staging 'domain-secrets') -Force | Out-Null
New-Item -ItemType Directory -Path (Split-Path -Parent $credentialNote) -Force | Out-Null

$workerFiles = @(
    'omni-hub-gateway.mjs',
    'omni-hub-gateway.service',
    'realomni-cloudflared.service',
    'install-realomni-domain.sh'
)
foreach ($file in $workerFiles) {
    Copy-Item (Join-Path $repo "scripts\worker\$file") (Join-Path $staging "scripts\worker\$file") -Force
}
Copy-Item $credentialSource (Join-Path $staging 'domain-secrets\credentials.json') -Force

$config = @"
tunnel: $TunnelId
credentials-file: /etc/cloudflared-realomni/credentials.json
ingress:
  - hostname: $Hostname
    service: http://127.0.0.1:3037
  - service: http_status:404
"@
[IO.File]::WriteAllText((Join-Path $staging 'domain-secrets\config.yml'), $config.Replace("`r`n", "`n"))

$generator = @'
const { randomBytes, scryptSync } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const [authPath, notePath, username, hostname] = process.argv.slice(2);
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%_-';
const random = randomBytes(28);
let password = '';
for (const value of random) password += alphabet[value % alphabet.length];
const salt = randomBytes(24);
const hash = scryptSync(password, salt, 32);
writeFileSync(authPath, JSON.stringify({ username, salt: salt.toString('hex'), hash: hash.toString('hex') }) + '\n');
writeFileSync(notePath, `RealOmni URL: https://${hostname}\nUsername: ${username}\nPassword: ${password}\n`);
'@
$generatorPath = Join-Path $staging 'generate-auth.cjs'
[IO.File]::WriteAllText($generatorPath, $generator.Replace("`r`n", "`n"))
& node $generatorPath (Join-Path $staging 'domain-secrets\auth.json') $credentialNote $Username $Hostname
if ($LASTEXITCODE -ne 0) { throw 'Credential generation failed.' }
Remove-Item $generatorPath -Force

$secretNames = Get-ChildItem (Join-Path $staging 'domain-secrets') -File | Select-Object -ExpandProperty Name
Write-Output ("SECRET_PAYLOAD_FILES={0}" -f ($secretNames -join ','))
Write-Output 'PLAINTEXT_PASSWORD_IN_DEPLOY_PAYLOAD=false'

& gcloud compute ssh $instance --zone $zone --project $project --command 'rm -rf /tmp/realomni-domain-deploy' | Out-Null
& gcloud compute scp --recurse $staging "${instance}:/tmp/" --zone $zone --project $project | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Domain payload transfer failed.' }

& gcloud compute ssh $instance --zone $zone --project $project `
    --command 'bash /tmp/realomni-domain-deploy/scripts/worker/install-realomni-domain.sh; status=$?; rm -rf /tmp/realomni-domain-deploy; exit $status'
if ($LASTEXITCODE -ne 0) { throw "Domain install failed (exit $LASTEXITCODE)." }

Remove-Item $staging -Recurse -Force
Write-Output "CREDENTIAL_NOTE=$credentialNote"
Write-Output 'DEPLOY_REALOMNI_DOMAIN_RESULT=ok'
