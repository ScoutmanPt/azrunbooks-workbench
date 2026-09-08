<#
.SYNOPSIS
  Deploys Automation assets (variables, credentials, connections, certificates)
  via the Azure REST API. All values, including certificate base64Value/password,
  are read from local.settings.json — the same gitignored file used for every
  other secret-bearing asset, delivered to CI/CD as a secure file/secret.

.PARAMETER AccountName        Name of the Automation Account.
.PARAMETER ResourceGroup      Resource group containing the account.
.PARAMETER SubscriptionId     Azure subscription ID.
.PARAMETER LocalSettingsPath  Path to local.settings.json.
.PARAMETER AssetScope         Which assets to deploy: All or Certificates.
.PARAMETER SettingsAccountName Account name to read from local.settings.json.
                               Defaults to AccountName.
#>
param(
  [Parameter(Mandatory)] [string] $AccountName,
  [Parameter(Mandatory)] [string] $ResourceGroup,
  [Parameter(Mandatory)] [string] $SubscriptionId,
  [Parameter(Mandatory)] [string] $LocalSettingsPath,
  [ValidateSet('All', 'Certificates')] [string] $AssetScope = 'All',
  [string] $SettingsAccountName = ''
)

if (-not $SettingsAccountName) {
  $SettingsAccountName = $AccountName
}

# ── Load settings ──────────────────────────────────────────────────────────────
if (-not (Test-Path $LocalSettingsPath)) {
  Write-Host "Settings file not found: $LocalSettingsPath — skipping assets."
  exit 0
}

$allSettings     = Get-Content $LocalSettingsPath -Raw | ConvertFrom-Json
$accountSettings = @($allSettings.aaccounts) |
                   Where-Object { $_.accountName -eq $SettingsAccountName } |
                   Select-Object -First 1

if (-not $accountSettings) {
  Write-Host "No settings for '$SettingsAccountName' in $LocalSettingsPath — skipping assets."
  exit 0
}

$baseUrl = "https://management.azure.com/subscriptions/$SubscriptionId/resourceGroups/$ResourceGroup" +
           "/providers/Microsoft.Automation/automationAccounts/$AccountName"
$apiVer  = 'api-version=2023-11-01'
$headers = 'Content-Type=application/json'

# ── Variables ─────────────────────────────────────────────────────────────────
if ($AssetScope -eq 'All' -and $accountSettings.Assets.Variables) {
  foreach ($entry in $accountSettings.Assets.Variables.PSObject.Properties) {
    Write-Host "-> Variable: $($entry.Name)"
    $body = @{
      name       = $entry.Name
      properties = @{
        value       = (ConvertTo-Json $entry.Value -Compress)
        isEncrypted = $false
      }
    } | ConvertTo-Json -Depth 5 -Compress

    az rest --method put `
      --url "$baseUrl/variables/$($entry.Name)?$apiVer" `
      --body $body --headers $headers --subscription $SubscriptionId

    if ($LASTEXITCODE -ne 0) { Write-Error "Failed: variable '$($entry.Name)'" }
  }
}

# ── Credentials ───────────────────────────────────────────────────────────────
if ($AssetScope -eq 'All' -and $accountSettings.Assets.Credentials) {
  foreach ($entry in $accountSettings.Assets.Credentials.PSObject.Properties) {
    Write-Host "-> Credential: $($entry.Name)"
    $body = @{
      name       = $entry.Name
      properties = @{
        userName = [string]$entry.Value.Username
        password = [string]$entry.Value.Password
      }
    } | ConvertTo-Json -Depth 5 -Compress

    az rest --method put `
      --url "$baseUrl/credentials/$($entry.Name)?$apiVer" `
      --body $body --headers $headers --subscription $SubscriptionId

    if ($LASTEXITCODE -ne 0) { Write-Error "Failed: credential '$($entry.Name)'" }
  }
}

# ── Connections ───────────────────────────────────────────────────────────────
if ($AssetScope -eq 'All' -and $accountSettings.Assets.Connections) {
  foreach ($entry in $accountSettings.Assets.Connections.PSObject.Properties) {
    $connectionType = ''
    $description    = ''
    $fieldValues    = @{}
    foreach ($field in $entry.Value.PSObject.Properties) {
      switch ($field.Name) {
        '__connectionType' { $connectionType = [string]$field.Value }
        '__description'    { $description    = [string]$field.Value }
        default            { $fieldValues[$field.Name] = [string]$field.Value }
      }
    }
    Write-Host "-> Connection: $($entry.Name) [$connectionType]"
    $body = @{
      name       = $entry.Name
      properties = @{
        connectionType        = @{ name = $connectionType }
        fieldDefinitionValues = $fieldValues
        description           = $description
      }
    } | ConvertTo-Json -Depth 10 -Compress

    az rest --method put `
      --url "$baseUrl/connections/$($entry.Name)?$apiVer" `
      --body $body --headers $headers --subscription $SubscriptionId

    if ($LASTEXITCODE -ne 0) { Write-Error "Failed: connection '$($entry.Name)'" }
  }
}

# ── Certificates ──────────────────────────────────────────────────────────────
if ($accountSettings.Assets.Certificates) {
  foreach ($entry in $accountSettings.Assets.Certificates.PSObject.Properties) {
    $cert = $entry.Value
    $base64Value = [string]$cert.Base64

    if (-not $base64Value) {
      Write-Host "-> Skipping certificate '$($entry.Name)': no Base64 value set in local.settings.json."
      continue
    }

    try {
      [void][Convert]::FromBase64String($base64Value)
    } catch {
      Write-Warning "Skipping certificate '$($entry.Name)': Base64 is not valid Base64."
      continue
    }

    Write-Host "-> Certificate: $($entry.Name)"
    $certProps = @{
      base64Value  = $base64Value
      isExportable = ([string]$cert.IsExportable) -eq 'true'
      description  = [string]($cert.__description ?? '')
    }
    if ($cert.Password) { $certProps.password = [string]$cert.Password }

    $body = @{
      name       = $entry.Name
      properties = $certProps
    } | ConvertTo-Json -Depth 5 -Compress

    az rest --method put `
      --url "$baseUrl/certificates/$($entry.Name)?$apiVer" `
      --body $body --headers $headers --subscription $SubscriptionId

    if ($LASTEXITCODE -ne 0) { Write-Error "Failed: certificate '$($entry.Name)'" }
  }
}

Write-Host "Asset deployment complete."
