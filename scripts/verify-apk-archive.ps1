[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ArchiveDirectory,
    [Parameter(Mandatory = $true)][string]$PackageName,
    [Parameter(Mandatory = $true)][string]$AssignedProxyExitIp,
    [string]$Device = 'omni-device-1',
    [string]$AuroraVersion = '4.8.4',
    [string]$BuildToolsVersion = '34.0.0'
)

$ErrorActionPreference = 'Stop'
$archive = (Resolve-Path -LiteralPath $ArchiveDirectory).Path
$sdkRoot = Join-Path $env:LOCALAPPDATA 'Android\Sdk\build-tools'
$tools = Join-Path $sdkRoot $BuildToolsVersion
$apksigner = Join-Path $tools 'apksigner.bat'
$aapt2 = Join-Path $tools 'aapt2.exe'
if (-not (Test-Path -LiteralPath $apksigner)) { throw "apksigner is missing at $apksigner" }
if (-not (Test-Path -LiteralPath $aapt2)) { throw "aapt2 is missing at $aapt2" }

$apks = @(Get-ChildItem -LiteralPath $archive -Filter '*.apk' -File | Sort-Object Name)
if (-not $apks.Count) { throw 'The archive contains no APK files.' }
$base = $apks | Where-Object Name -eq 'base.apk' | Select-Object -First 1
if (-not $base) { throw 'The archive has no base.apk.' }

$badging = (& $aapt2 dump badging $base.FullName 2>&1) -join "`n"
if ($LASTEXITCODE -ne 0) { throw 'aapt2 could not read base.apk.' }
$packageMatch = [regex]::Match($badging, "package: name='([^']+)' versionCode='([^']+)' versionName='([^']*)'")
if (-not $packageMatch.Success) { throw 'aapt2 did not return package metadata.' }
if ($packageMatch.Groups[1].Value -ne $PackageName) {
    throw "The archive contains $($packageMatch.Groups[1].Value), not $PackageName."
}

$reports = [System.Collections.Generic.List[string]]::new()
$artifacts = [System.Collections.Generic.List[object]]::new()
$signerDigests = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$sourceStampDigests = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

foreach ($apk in $apks) {
    $output = (& $apksigner verify --verbose --print-certs $apk.FullName 2>&1) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw "Signature verification failed for $($apk.Name).`n$output" }
    $reports.Add("===== $($apk.Name) =====`n$output")
    foreach ($match in [regex]::Matches(
        $output,
        'Signer(?: #\d+| \([^\r\n]*\)) certificate SHA-256 digest: ([0-9a-f]+)',
        'IgnoreCase'
    )) {
        [void]$signerDigests.Add($match.Groups[1].Value.ToLowerInvariant())
    }
    foreach ($match in [regex]::Matches($output, 'Source Stamp Signer certificate SHA-256 digest: ([0-9a-f]+)', 'IgnoreCase')) {
        [void]$sourceStampDigests.Add($match.Groups[1].Value.ToLowerInvariant())
    }
    $artifacts.Add([ordered]@{
        name = $apk.Name
        bytes = $apk.Length
        sha256 = (Get-FileHash -LiteralPath $apk.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    })
}

$reportPath = Join-Path $archive 'apksigner-verify.txt'
[IO.File]::WriteAllText($reportPath, (($reports -join "`n`n") + "`n"), [Text.UTF8Encoding]::new($false))
$provenance = [ordered]@{
    schemaVersion = 1
    packageName = $PackageName
    versionName = $packageMatch.Groups[3].Value
    versionCode = $packageMatch.Groups[2].Value
    acquiredAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    acquisition = [ordered]@{
        source = 'Google Play via Aurora Store'
        auroraPackage = 'com.aurora.store'
        auroraVersion = $AuroraVersion
        session = 'anonymous'
        device = $Device
        assignedProxyExitIp = $AssignedProxyExitIp
    }
    verification = [ordered]@{
        tool = "Android SDK apksigner $BuildToolsVersion"
        allSplitsVerified = $true
        signerCertificateSha256 = @($signerDigests | Sort-Object)
        sourceStampCertificateSha256 = @($sourceStampDigests | Sort-Object)
        rawReport = 'apksigner-verify.txt'
    }
    artifacts = @($artifacts)
}
$provenancePath = Join-Path $archive 'provenance.json'
[IO.File]::WriteAllText(
    $provenancePath,
    (($provenance | ConvertTo-Json -Depth 8) + "`n"),
    [Text.UTF8Encoding]::new($false)
)

"PACKAGE_NAME=$PackageName"
"VERSION_NAME=$($provenance.versionName)"
"VERSION_CODE=$($provenance.versionCode)"
"APK_COUNT=$($apks.Count)"
"TOTAL_APK_BYTES=$(($apks | Measure-Object Length -Sum).Sum)"
"SIGNER_CERTIFICATE_COUNT=$($signerDigests.Count)"
"SOURCE_STAMP_CERTIFICATE_COUNT=$($sourceStampDigests.Count)"
"PROVENANCE_PATH=$provenancePath"
"VERIFY_ARCHIVE_RESULT=ok"
