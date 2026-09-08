<#
.SYNOPSIS
  Deploys Automation schedules and their runbook links via the Azure REST API.
  Reads from <PipelineRoot>/jsons/schedules.<AccountName>.json.

  Schedule properties (startTime, expiryTime) are stored as UTC ISO-8601 strings.
  The script adjusts startTime to the nearest valid future occurrence so the API
  does not reject a start time that is already in the past.

.PARAMETER AccountName     Name of the Automation Account.
.PARAMETER ResourceGroup   Resource group containing the account.
.PARAMETER SubscriptionId  Azure subscription ID.
.PARAMETER PipelineRoot    Folder that contains the jsons/ subfolder with schedules.<AccountName>.json.
#>
param(
  [Parameter(Mandatory)] [string] $AccountName,
  [Parameter(Mandatory)] [string] $ResourceGroup,
  [Parameter(Mandatory)] [string] $SubscriptionId,
  [Parameter(Mandatory)] [string] $PipelineRoot
)

$manifest = Join-Path $PipelineRoot 'jsons' ("schedules.{0}.json" -f $AccountName)
if (-not (Test-Path $manifest)) {
  Write-Host "No schedule manifest at $manifest — skipping."
  exit 0
}

$data         = Get-Content $manifest -Raw | ConvertFrom-Json
$schedules    = @($data.schedules)
$jobSchedules = @($data.jobSchedules)

if ($schedules.Count -eq 0) {
  Write-Host "Schedule manifest is empty — skipping."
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
$apiVer  = 'api-version=2023-11-01'
$headers = 'Content-Type=application/json'

# ── Schedules ─────────────────────────────────────────────────────────────────
foreach ($sched in $schedules) {
  Write-Host "-> Schedule: $($sched.name) [$($sched.frequency)]"

  # Advance startTime into the future if it has already passed
  $startTime    = [DateTimeOffset]::UtcNow.AddMinutes(10)
  $schedStart   = Get-JsonProp $sched 'startTime'
  if ($schedStart) {
    $parsed = [DateTimeOffset]::Parse($schedStart, [System.Globalization.CultureInfo]::InvariantCulture)
    if ($parsed -gt [DateTimeOffset]::UtcNow.AddMinutes(5)) {
      $startTime = $parsed
    }
  }

  $isEnabled      = Get-JsonProp $sched 'isEnabled'
  $timeZone       = Get-JsonProp $sched 'timeZone'
  $interval       = Get-JsonProp $sched 'interval'
  $expiryTime     = Get-JsonProp $sched 'expiryTime'
  $description    = Get-JsonProp $sched 'description'
  $advancedSched  = Get-JsonProp $sched 'advancedSchedule'

  $props = [ordered]@{
    startTime   = $startTime.ToString('o')
    frequency   = $sched.frequency
    isEnabled   = if ($null -ne $isEnabled) { [bool]$isEnabled } else { $true }
    timeZone    = if ($timeZone) { [string]$timeZone } else { 'UTC' }
  }
  if ($interval)      { $props.interval         = [int]$interval }
  if ($expiryTime)    { $props.expiryTime       = [string]$expiryTime }
  if ($description)   { $props.description      = [string]$description }
  if ($advancedSched) { $props.advancedSchedule = $advancedSched }

  $body = @{ name = $sched.name; properties = $props } | ConvertTo-Json -Depth 10 -Compress

  az rest --method put `
    --url "$baseUrl/schedules/$([Uri]::EscapeDataString($sched.name))?$apiVer" `
    --body $body --headers $headers --subscription $SubscriptionId

  if ($LASTEXITCODE -ne 0) { Write-Error "Failed: schedule '$($sched.name)'" }
}

# ── Job schedules (runbook links) ─────────────────────────────────────────────
if ($jobSchedules.Count -gt 0) {
  # Fetch existing links so we don't create duplicates
  $existingRaw = az rest --method get `
    --url "$baseUrl/jobSchedules?$apiVer" `
    --subscription $SubscriptionId 2>$null | ConvertFrom-Json
  $existing = @($existingRaw.value) | ForEach-Object {
    "$($_.properties.schedule.name)|$($_.properties.runbook.name)"
  }

  foreach ($link in $jobSchedules) {
    $key = "$($link.scheduleName)|$($link.runbookName)"
    if ($existing -contains $key) {
      Write-Host "-> Job schedule already exists: $($link.runbookName) ← $($link.scheduleName) (skip)"
      continue
    }

    Write-Host "-> Job schedule: $($link.runbookName) ← $($link.scheduleName)"
    $runOn      = Get-JsonProp $link 'runOn'
    $parameters = Get-JsonProp $link 'parameters'

    $linkProps = [ordered]@{
      schedule = @{ name = $link.scheduleName }
      runbook  = @{ name = $link.runbookName }
      runOn    = if ($runOn) { [string]$runOn } else { '' }
    }
    if ($parameters) { $linkProps.parameters = $parameters }

    $body = @{ properties = $linkProps } | ConvertTo-Json -Depth 10 -Compress
    $linkId = [System.Guid]::NewGuid().ToString()

    az rest --method put `
      --url "$baseUrl/jobSchedules/$($linkId)?$apiVer" `
      --body $body --headers $headers --subscription $SubscriptionId

    if ($LASTEXITCODE -ne 0) { Write-Error "Failed: job schedule '$($link.runbookName) ← $($link.scheduleName)'" }
  }
}

Write-Host "Schedule deployment complete."
