<#
.SYNOPSIS
  Creates or updates Azure Automation Runtime (Execution) Environments via the Azure REST API.
  Reads from <PipelineRoot>/jsons/runtimeEnvironments.<AccountName>.json.

  This manifest is regenerated automatically every time "Generate CI/CD Pipeline" or
  "Sync CI/CD Pipeline" runs — it reflects the environments currently defined on the
  linked account, so no manual edits are expected here.

.PARAMETER AccountName     Name of the Automation Account.
.PARAMETER ResourceGroup   Resource group containing the account.
.PARAMETER SubscriptionId  Azure subscription ID.
.PARAMETER PipelineRoot    Folder that contains the jsons/ subfolder with runtimeEnvironments.<ManifestAccountName>.json.
.PARAMETER ManifestAccountName Account name used in runtimeEnvironments.<account>.json.
                               Defaults to AccountName.
#>
param(
  [Parameter(Mandatory)] [string] $AccountName,
  [Parameter(Mandatory)] [string] $ResourceGroup,
  [Parameter(Mandatory)] [string] $SubscriptionId,
  [Parameter(Mandatory)] [string] $PipelineRoot,
  [string] $ManifestAccountName = ''
)

if (-not $ManifestAccountName) {
  $ManifestAccountName = $AccountName
}

$manifest = Join-Path $PipelineRoot 'jsons' ("runtimeEnvironments.{0}.json" -f $ManifestAccountName)
if (-not (Test-Path $manifest)) {
  Write-Host "No runtime environments manifest at $manifest — skipping."
  exit 0
}

$data = Get-Content $manifest -Raw | ConvertFrom-Json
$environments = @($data.runtimeEnvironments)

if ($environments.Count -eq 0) {
  Write-Host "Runtime environments manifest is empty — skipping."
  exit 0
}

# Safely reads an optional JSON property without tripping Set-StrictMode
# PropertyNotFoundStrict errors when the key is absent from the object.
function Get-JsonProp {
  param($Object, [string]$Name)
  $prop = $Object.PSObject.Properties[$Name]
  if ($prop) { return $prop.Value } else { return $null }
}

$baseUrl = "https://management.azure.com/subscriptions/$SubscriptionId/resourceGroups/$ResourceGroup" +
           "/providers/Microsoft.Automation/automationAccounts/$AccountName"
$apiVer  = 'api-version=2024-10-23'
$headers = 'Content-Type=application/json'

$resourceGroupLocation = $null

foreach ($env in $environments) {
  # Azure's built-in environments (PowerShell-5.1, Python-3.10, ...) are named
  # "<language>-<version>" and reject any PUT with Forbidden — skip them.
  if ($env.name -ieq ("{0}-{1}" -f $env.language, $env.version)) {
    Write-Host "-> Runtime environment: $($env.name) — skipped (system-generated, non-editable)"
    continue
  }

  Write-Host "-> Runtime environment: $($env.name) [$($env.language) $($env.version)]"

  $location = Get-JsonProp $env 'location'
  if (-not $location) {
    if (-not $resourceGroupLocation) {
      $resourceGroupLocation = az group show --name $ResourceGroup --query location --output tsv
    }
    $location = $resourceGroupLocation
  }

  $description     = Get-JsonProp $env 'description'
  $defaultPackages = Get-JsonProp $env 'defaultPackages'

  $props = [ordered]@{
    runtime = [ordered]@{
      language = $env.language
      version  = $env.version
    }
  }
  if ($description)     { $props.description     = [string]$description }
  if ($defaultPackages) { $props.defaultPackages  = $defaultPackages }

  $body = @{ location = $location; properties = $props } | ConvertTo-Json -Depth 10 -Compress

  $output = az rest --method put `
    --url "$baseUrl/runtimeEnvironments/$([Uri]::EscapeDataString($env.name))?$apiVer" `
    --body $body --headers $headers --subscription $SubscriptionId 2>&1

  if ($LASTEXITCODE -ne 0) {
    $text = $output | Out-String
    if ($text -match 'System-generated') {
      Write-Warning "Skipped '$($env.name)': system-generated runtime environments cannot be modified."
    } else {
      Write-Host $text
      Write-Error "Failed: runtime environment '$($env.name)'"
    }
  }
}

Write-Host "Runtime environment deployment complete."
