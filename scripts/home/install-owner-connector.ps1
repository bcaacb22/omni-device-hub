param(
  [Parameter(Mandatory=$true)][string]$Server,
  [Parameter(Mandatory=$true)][string]$Token,
  [string]$AdbPath = '',
  [string]$TaskName = 'RealOmni Owner Home Connector'
)
$ErrorActionPreference = 'Stop'
if ($Server -notmatch '^https://') { throw 'Server must use HTTPS.' }
if ($Token.Length -lt 32) { throw 'Connector token is missing or incomplete.' }
$node = (Get-Command node -ErrorAction Stop).Source
if (-not $AdbPath) { $AdbPath = (Get-Command adb -ErrorAction Stop).Source }
$source = Join-Path $PSScriptRoot 'realomni-home-connector.mjs'
if (-not (Test-Path $source)) { throw "Missing $source" }

$installDir = Join-Path $env:LOCALAPPDATA 'RealOmni\OwnerConnector'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$scriptTarget = Join-Path $installDir 'realomni-home-connector.mjs'
$configTarget = Join-Path $installDir 'connector.json'
Copy-Item -LiteralPath $source -Destination $scriptTarget -Force
$configJson = @{ server=$Server.TrimEnd('/'); token=$Token; adbPath=$AdbPath } | ConvertTo-Json
[IO.File]::WriteAllText($configTarget, $configJson, (New-Object Text.UTF8Encoding($false)))
$acl = Get-Acl $configTarget
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($env:USERNAME, 'FullControl', 'Allow')
$acl.SetAccessRule($rule)
Set-Acl -LiteralPath $configTarget -AclObject $acl

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$scriptTarget`" `"$configTarget`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Output "CONNECTOR_INSTALLED=true"
Write-Output "CONNECTOR_TASK=$TaskName"
Write-Output "CONNECTOR_CONFIG=$configTarget"
Write-Output "CONNECTOR_CONFIG_ACL=owner-only"
