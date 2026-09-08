<#
.SYNOPSIS
  Fails fast if any runbook is assigned a Runtime Environment (in .settings/aaccounts.json)
  that doesn't exist EITHER live on the Automation Account OR in the committed
  jsons/runtimeEnvironments.<account>.json manifest. Without this check, the mismatch
  only surfaces later as a raw Azure "BadRequest" deep inside deploy-runbooks.ps1's
  runtime-environment assignment step.

  Checking the local manifest too (not just the live Azure list) matters because the
  preceding "Runtime Environments" deploy step creates/updates environments from that
  same manifest — a name that's only just been created there can lag a moment before a
  live GET reflects it, and this avoids a false failure in that window.

.PARAMETER AccountName     Name of the Automation Account.
.PARAMETER ResourceGroup   Resource group containing the account.
.PARAMETER SubscriptionId  Azure subscription ID.
.PARAMETER AccountPath     Folder that contains the runbook .ps1 / .py files.
.PARAMETER RootPath        Workspace root containing .settings/aaccounts.json.
                            Defaults to the folder 4 levels up from this script
                            (<root>/aaccounts/<account>/pipelines/scripts/).
.PARAMETER MetadataAccountName Account name to read from .settings/aaccounts.json.
                               Defaults to AccountName.
.PARAMETER ManifestAccountName Account name used in runtimeEnvironments.<account>.json.
                               Defaults to MetadataAccountName.
#>
param(
  [Parameter(Mandatory)] [string] $AccountName,
  [Parameter(Mandatory)] [string] $ResourceGroup,
  [Parameter(Mandatory)] [string] $SubscriptionId,
  [Parameter(Mandatory)] [string] $AccountPath,
  [string] $RootPath = '',
  [string] $MetadataAccountName = '',
  [string] $ManifestAccountName = ''
)

if (-not $RootPath) {
  $RootPath = (Resolve-Path (Join-Path $PSScriptRoot '../../../..')).Path
}
if (-not $MetadataAccountName) {
  $MetadataAccountName = $AccountName
}
if (-not $ManifestAccountName) {
  $ManifestAccountName = $MetadataAccountName
}

# Safely reads an optional JSON property without tripping Set-StrictMode
# PropertyNotFoundStrict errors when the key is absent from the object.
function Get-JsonProp {
  param($Object, [string]$Name)
  if ($null -eq $Object) { return $null }
  $prop = $Object.PSObject.Properties[$Name]
  if ($prop) { return $prop.Value } else { return $null }
}

function Get-JsonArrayProp {
  param($Object, [string]$Name)
  $value = Get-JsonProp $Object $Name
  if ($null -eq $value) { return @() }
  return @($value)
}

# Reads the runtimeEnvironment assigned to a runbook from .settings/aaccounts.json,
# if any. The stored value can be a plain runbookType string (legacy shape) or a
# { runbookType, runtimeEnvironment } object.
function Get-RunbookRuntimeEnvironment {
  param([string] $RootPath, [string] $AccountName, [string] $RunbookName)

  $settingsFile = Join-Path $RootPath '.settings' 'aaccounts.json'
  if (-not (Test-Path $settingsFile)) { return $null }

  $settings = Get-Content $settingsFile -Raw | ConvertFrom-Json
  $accounts = @($settings)
  $account  = $accounts | Where-Object { $_.accountName -eq $AccountName } | Select-Object -First 1
  if (-not $account) { return $null }

  $runbooks = Get-JsonProp $account 'runbooks'
  if (-not $runbooks) { return $null }

  $meta = Get-JsonProp $runbooks $RunbookName
  if (-not $meta) { return $null }
  if ($meta -is [string]) { return $null }

  return Get-JsonProp $meta 'runtimeEnvironment'
}

if (-not (Test-Path $AccountPath)) {
  Write-Host "Runbook folder not found: $AccountPath — nothing to validate."
  exit 0
}

$files = @(Get-ChildItem -Path $AccountPath -File |
           Where-Object { $_.Extension -in '.ps1', '.py' })

$assignments = foreach ($file in $files) {
  $runbookName = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
  $runtimeEnvironment = Get-RunbookRuntimeEnvironment -RootPath $RootPath -AccountName $MetadataAccountName -RunbookName $runbookName
  if ($runtimeEnvironment) {
    [pscustomobject]@{ RunbookName = $runbookName; RuntimeEnvironment = $runtimeEnvironment }
  }
}

if (-not $assignments -or @($assignments).Count -eq 0) {
  Write-Host "No runbooks are assigned a Runtime Environment — nothing to validate."
  exit 0
}

$baseUrl = "https://management.azure.com/subscriptions/$SubscriptionId/resourceGroups/$ResourceGroup" +
           "/providers/Microsoft.Automation/automationAccounts/$AccountName"
$apiVer  = 'api-version=2024-10-23'

$existingRaw = az rest --method get `
  --url "$baseUrl/runtimeEnvironments?$apiVer" `
  --subscription $SubscriptionId 2>$null | ConvertFrom-Json
$liveNames = @($existingRaw.value) | ForEach-Object { ([string]$_.name).ToLowerInvariant() }

# The committed runtimeEnvironments manifest is what the preceding "Runtime Environments"
# step just created/updated from. assignedRuntimeEnvironments are only references for
# local UX/pre-commit warnings; they do not define deployable Runtime Environments and
# must not satisfy pipeline validation.
$manifestPath = Join-Path $AccountPath 'pipelines' 'jsons' ("runtimeEnvironments.{0}.json" -f $ManifestAccountName)
$localNames = @()
if (Test-Path $manifestPath) {
  $manifestData = Get-Content $manifestPath -Raw | ConvertFrom-Json
  $localNames = @(Get-JsonArrayProp $manifestData 'runtimeEnvironments') | ForEach-Object { ([string]$_.name).ToLowerInvariant() } | Select-Object -Unique
}
$knownNames = @($liveNames) + @($localNames) | Select-Object -Unique

$mismatches = @($assignments) | Where-Object { $knownNames -notcontains $_.RuntimeEnvironment.ToLowerInvariant() }

if (@($mismatches).Count -eq 0) {
  Write-Host "Runtime environment assignments look consistent — all assigned environments exist on '$AccountName' (live or in the committed manifest)."
  exit 0
}

Write-Host ''
Write-Host "The following runbook(s) are assigned to a Runtime Environment that isn't live on '$AccountName' AND isn't in the committed manifest:" -ForegroundColor Red
foreach ($m in $mismatches) {
  Write-Host "  - $($m.RunbookName) -> '$($m.RuntimeEnvironment)'" -ForegroundColor Red
}
Write-Host ''
Write-Error "Deployment stopped: $(@($mismatches).Count) runbook(s) reference a Runtime Environment that's neither live in Azure nor defined in jsons/runtimeEnvironments.$ManifestAccountName.json. Create the environment (Manage Execution Environments in the extension, then Sync/Validate CI/CD Pipeline to commit it to the manifest) or correct the assignment (Set Execution Environment) before deploying."
exit 1
