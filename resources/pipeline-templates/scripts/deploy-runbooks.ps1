<#
.SYNOPSIS
  Creates or updates runbooks in an Azure Automation Account.
  Handles both new accounts (runbook does not yet exist) and updates.
  If the runbook is assigned a Runtime Environment in .settings/aaccounts.json
  (the same metadata the extension maintains interactively via Publish / Set
  Execution Environment), that assignment is applied after upload.

.PARAMETER AccountName     Name of the Automation Account.
.PARAMETER ResourceGroup   Resource group containing the account.
.PARAMETER SubscriptionId  Azure subscription ID.
.PARAMETER AccountPath     Folder that contains the runbook .ps1 / .py files.
.PARAMETER RootPath        Workspace root containing .settings/aaccounts.json.
                            Defaults to the folder 4 levels up from this script
                            (<root>/aaccounts/<account>/pipelines/scripts/).
.PARAMETER MetadataAccountName Account name to read from .settings/aaccounts.json.
                               Defaults to AccountName. Use the source/local account
                               name when deploying to suffixed targets like -dev/-test/-prod.
#>
param(
  [Parameter(Mandatory)] [string] $AccountName,
  [Parameter(Mandatory)] [string] $ResourceGroup,
  [Parameter(Mandatory)] [string] $SubscriptionId,
  [Parameter(Mandatory)] [string] $AccountPath,
  [string] $RootPath = '',
  [string] $MetadataAccountName = ''
)

if (-not (Test-Path $AccountPath)) {
  throw "Runbook folder not found: $AccountPath"
}

if (-not $RootPath) {
  $RootPath = (Resolve-Path (Join-Path $PSScriptRoot '../../../..')).Path
}
if (-not $MetadataAccountName) {
  $MetadataAccountName = $AccountName
}

# Safely reads an optional JSON property without tripping Set-StrictMode
# PropertyNotFoundStrict errors when the key is absent from the object.
function Get-JsonProp {
  param($Object, [string]$Name)
  $prop = $Object.PSObject.Properties[$Name]
  if ($prop) { return $prop.Value } else { return $null }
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

$files = @(Get-ChildItem -Path $AccountPath -File |
           Where-Object { $_.Extension -in '.ps1', '.py' })

if ($files.Count -eq 0) {
  Write-Host "No runbook files found in $AccountPath — skipping."
  exit 0
}

foreach ($file in $files) {
  $runbookName = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
  $runbookType = if ($file.Extension -eq '.py') { 'Python3' } else { 'PowerShell' }

  Write-Host "-> Deploying $runbookName ($runbookType)"

  # Check whether the runbook already exists
  $existing = az automation runbook show `
    --automation-account-name $AccountName `
    --resource-group $ResourceGroup `
    --name $runbookName `
    --subscription $SubscriptionId 2>$null

  if (-not $existing) {
    Write-Host "   Creating runbook '$runbookName'..."
    az automation runbook create `
      --automation-account-name $AccountName `
      --resource-group $ResourceGroup `
      --name $runbookName `
      --type $runbookType `
      --subscription $SubscriptionId

    if ($LASTEXITCODE -ne 0) {
      Write-Error "Failed to create runbook '$runbookName'"
      continue
    }
  }

  # Upload draft content
  az automation runbook replace-content `
    --automation-account-name $AccountName `
    --resource-group $ResourceGroup `
    --name $runbookName `
    --content "@$($file.FullName)" `
    --subscription $SubscriptionId

  if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to upload content for '$runbookName'"
    continue
  }

  # Publish
  az automation runbook publish `
    --automation-account-name $AccountName `
    --resource-group $ResourceGroup `
    --name $runbookName `
    --subscription $SubscriptionId

  if ($LASTEXITCODE -ne 0) {
    Write-Error "Failed to publish '$runbookName'"
    continue
  }

  # Apply Runtime Environment assignment, if any, recorded in .settings/aaccounts.json.
  # Re-applied after publish since Azure may reset it during the draft upload/publish cycle.
  $runtimeEnvironment = Get-RunbookRuntimeEnvironment -RootPath $RootPath -AccountName $MetadataAccountName -RunbookName $runbookName
  if ($runtimeEnvironment) {
    Write-Host "   Assigning runtime environment '$runtimeEnvironment'..."
    $patchBody = @{ properties = @{ runbookType = $runbookType; runtimeEnvironment = $runtimeEnvironment } } | ConvertTo-Json -Depth 5 -Compress

    az rest --method patch `
      --url ("https://management.azure.com/subscriptions/$SubscriptionId/resourceGroups/$ResourceGroup" +
             "/providers/Microsoft.Automation/automationAccounts/$AccountName/runbooks/$($runbookName)?api-version=2024-10-23") `
      --body $patchBody --headers 'Content-Type=application/json' --subscription $SubscriptionId

    if ($LASTEXITCODE -ne 0) {
      Write-Error "Failed to assign runtime environment for '$runbookName'"
    }
  }
}

Write-Host "Runbook deployment complete."
