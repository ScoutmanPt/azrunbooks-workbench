# Findings & Fix Plan — GitHub Issues #7, #8, #9

## Blast-radius validation (fixes checked against the rest of the codebase)

Before implementing, checked every caller of the functions the fix plan touches to confirm nothing else breaks.

### ⚠️ Real regression risk found: `lastModifiedTime` type contract

`RunbookSummary.lastModifiedTime` is typed as `Date` (`src/azureService.ts:29`), and `documentationGenerator.ts:852-854` calls `.toISOString()` directly on it:
```ts
function formatDate(d: Date): string {
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}
```
The SDK currently hands back a real `Date` object (ms-rest-js deserializes date-time fields into `Date`). A raw `fetch` + `JSON.parse()` replacement for `listRunbooks` returns `lastModifiedTime` as a plain ISO **string** instead. Left unconverted, this would throw `TypeError: d.toISOString is not a function` the next time someone generates documentation for an account with runbooks — a real regression, not a hypothetical one.

**Fix requirement added to Part 1 below**: the raw-fetch replacement must wrap the parsed value as `item.properties?.lastModifiedTime ? new Date(item.properties.lastModifiedTime) : undefined` so `RunbookSummary.lastModifiedTime` keeps returning a `Date`, matching its existing type and every consumer's expectation.

### Fixed as a side effect (not a regression)

The current SDK-based `listRunbooks` has a pre-existing bug: the first page sets `accountLocation: rb.location`, but the paginated (`nextLink`) loop branch never sets `accountLocation` at all — it's silently `undefined` for any runbook beyond page 1. The single-pass raw-fetch rewrite in Part 1 applies the same field mapping to every page uniformly, so this gets corrected incidentally.

### Everything else checked out clean

- **Callers of `listRunbooks`/`listHybridWorkerGroups`** (`rbCommands.ts`, `schedulesPanel.ts`, `documentationGenerator.ts`, `accountsTreeProvider.ts`, `runbookCommands.ts`, and all test files) only depend on the return shape, which stays identical — no call-site changes needed.
- **`client.runbook`** is also used elsewhere for `getContent`/`deleteMethod` (`azureService.ts:375,500`) — those stay on the SDK untouched; only the two list methods (`listByAutomationAccount`/`listByAutomationAccountNext`) are bypassed for `listRunbooks`. `client.hybridRunbookWorkerGroup` has no other callers, so bypassing it for `listHybridWorkerGroups` removes its only use with no other impact.
- **Endpoint/auth consistency**: the raw-fetch replacements use `this.auth.getResourceManagerEndpoint()` + `this.auth.getAccessToken()` — exactly what the SDK client itself is constructed with (`automationClient()`, `azureService.ts:171-181`) and what every other raw-fetch method in the file already uses (`publishRunbook`, `createRunbook`, `listRuntimeEnvironments`, etc.) — no cross-cloud inconsistency introduced.
- **`RuntimeEnvironmentChoice`/`RuntimeEnvironmentCandidate`** (`runbookCommands.ts:22-36`) already carry `language`/`version` fields, so `isRuntimeEnvironmentCompatibleWithRunbookType` can be applied directly to the QuickPick candidates in `promptForRuntimeEnvironment` with no adapter needed.
- **Test mocks**: `showQuickPick` in `test/mock-vscode.ts:232` ignores the `items` array entirely and returns canned values by call order — so reordering/tagging candidates in Part 3 won't break any existing test assertion, and no existing test asserts on QuickPick item `description` text either.

## Findings

All three open issues on `ScoutmanPt/azrunbooks-workbench` were validated against the current code. All three are real, reproducible bugs.

### Issue #9 — "When I create ps1 runbook from VSCode it will only create as 5.1 runtime"

**Valid.** Two disconnected QuickPicks in `src/runbookCommands.ts` let the runtime-environment prompt silently override the PowerShell version chosen in the type prompt.

- The type QuickPick (`getRunbookTypeChoices`, ~line 255; used in `createRunbook`, ~line 855) correctly offers `PowerShell72` / `PowerShell7` / `PowerShell` and captures the user's choice in `typeChoice.value`.
- Immediately after, `promptForRuntimeEnvironment` (~line 361, called at ~line 865) shows a second QuickPick, "Select Runtime Environment." Its filter (~line 372) matches only on `language`, not version:
  ```ts
  const compatible = runtimeEnvironments
    .filter(item => (item.language ?? '').toLowerCase() === language)
    .map(runtimeEnvironmentChoice);
  ```
  The list is alphabetically sorted (`mergedRuntimeEnvironments`, `name.localeCompare`), so an environment named e.g. `PowerShell-5.1` sorts before `PowerShell-7.1`/`PowerShell-7.2` and becomes the pre-highlighted default.
- Back in `createRunbook` (~887-892), `normalizeRunbookTypeForRuntimeEnvironment` (~line 120) collapses any PowerShell version to bare `PowerShell` whenever a runtime environment is attached:
  ```ts
  if (normalizedType.startsWith('powershell')) { return 'PowerShell'; }
  ```
  Azure ignores `runbookType`'s version once a `runtimeEnvironment` is attached, so the actual execution version is fully controlled by whichever environment got picked in the second prompt — silently discarding the user's 7.1/7.2 choice if a 5.1-named environment was (accidentally) selected.
- A version-compatibility helper, `isRuntimeEnvironmentCompatibleWithRunbookType` (~line 93-118), already exists in the file but is dead code — never called anywhere.

### Issue #8 — "Runbooks listed as standard PowerShell 5.1 instead of PWSH 7.6"

**Valid.** `listRunbooks` in `src/azureService.ts` (~lines 313-358) attempts to read `runtimeEnvironment` off the SDK's `Runbook` object:
```ts
runtimeEnvironment: (rb as { runtimeEnvironment?: string }).runtimeEnvironment,
```
But the pinned `@azure/arm-automation@10.1.1` SDK's `Runbook` composite mapper (`node_modules/@azure/arm-automation/src/models/mappers.ts` ~5571-5686) never declares `runtimeEnvironment` as a model property. The ms-rest-js deserializer only copies properties explicitly declared in the mapper — it doesn't pass through unknown fields — so even though Azure's raw REST response includes `properties.runtimeEnvironment`, the SDK object `rb` never has it. The cast always yields `undefined`.

Downstream, `src/accountsTreeProvider.ts` (`RunbookItem`, ~78-135) and `src/workspaceRunbooksTreeProvider.ts` (~248-267) both correctly prefer `runtimeEnvironment` when present and fall back to a `runbookType`-based "Classic PowerShell 5.1" label otherwise — that logic is fine, it's just permanently starved of data.

### Issue #7 — "The HybridWorkerGroups (HWG) doesn't gets listed"

**Valid** — confirms the reporter's own suspicion that the bug traces back to the Azure SDK. `listHybridWorkerGroups` in `src/azureService.ts` (~lines 1125-1143) calls `client.hybridRunbookWorkerGroup.listByAutomationAccount(...)` via the `@azure/arm-automation` SDK client. In v10.1.1, every `hybridRunbookWorkerGroup` operation (`node_modules/@azure/arm-automation/src/operations/hybridRunbookWorkerGroupOperations.ts` lines 214/238/264/297) is hard-wired to `Parameters.apiVersion0`, which resolves (`.../models/parameters.ts` 33-43) to the literal `api-version=2015-10-31` — a 10+ year old API version predating the current Hybrid Runbook Worker Extension-based groups model. Newer-style groups silently don't appear. The tree/UI parsing side (`accountsTreeProvider.ts` ~433-446) is confirmed correct/not at fault.

### Shared root cause for #7/#8, and why a full SDK bump was rejected

`package.json` pins `@azure/arm-automation@^10.1.1`; current published is `11.0.0`. Verified by pulling and inspecting the actual v11 tarball from npm:

- v11's `Runbook`/`RunbookCreateOrUpdateProperties` models do declare `runtimeEnvironment?: string`, and both `runbookOperations` and `hybridRunbookWorkerGroupOperations` default to `api-version=2024-10-23` — so the bump *would* fix both issues at the SDK level.
- But v11 is **not a safe drop-in bump**:
  - `package.json`: `"type": "module"`, `"engines": { "node": ">=22.0.0" }` — ESM-only with a Node ≥22 floor, while this extension only declares `"engines": { "vscode": "^1.96.0" }`, whose bundled Electron/Node is older.
  - Constructor signature changes (`new AutomationClient(credential, subscriptionId, 'status', { baseUri })` → `new AutomationClient(credential, subscriptionId?, options?)` with an `endpoint` field, not `baseUri`).
  - ~10 operation-group properties are renamed (`client.runbook` → `client.runbookOperations`, `client.hybridRunbookWorkerGroup` → `client.hybridRunbookWorkerGroupOperations`, `client.automationAccount` → `client.automationAccountOperations`, etc.) — not a mechanical rename, the grouping itself changed.
  - Pagination changes for every list call: the `nextLink`-loop pattern used ~15 times throughout `azureService.ts` is replaced by `PagedAsyncIterableIterator` (`for await`), with no `xxxNext` method at all.

Given this blast radius, a full major-version bump is out of scope for this fix and is called out below as a separate future effort requiring its own sign-off.

## Fix Plan

### Part 1 — Issue #8: real `runtimeEnvironment` on runbook list

**File: `src/azureService.ts`, `listRunbooks` (lines 313-358)**

Replace the `client.runbook.listByAutomationAccount(...)` / `...Next(...)` SDK loop with a raw `fetch`, bypassing the SDK for just this call — mirroring the pattern already used elsewhere in this file for `publishRunbook`, `createRunbook`, `listRuntimeEnvironments`, etc. (each with a comment explaining "SDK's LRO/mapper misbehaves, use direct REST"):

- `GET {endpoint}/subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.Automation/automationAccounts/{account}/runbooks?api-version=2024-10-23`
- Paginate via the JSON body's `nextLink` (`while (nextLink)` loop, not the SDK's).
- Map each `value[]` item's `properties.{runbookType, state, lastModifiedTime, description, runtimeEnvironment}` plus top-level `name`/`location` into the existing `RunbookSummary` shape — same fields, same sort (`localeCompare` on name) — so no downstream changes are needed. **`lastModifiedTime` must be wrapped in `new Date(...)`** (not left as the raw ISO string) to preserve the `Date`-typed contract that `documentationGenerator.ts`'s `formatDate()` relies on (see blast-radius validation above) — this is the one place a naive raw-fetch swap would introduce a real regression.
- On `!res.ok`, throw with the same `X failed: {status} {statusText} - {body}` message style used elsewhere in the file.

No changes needed in `src/accountsTreeProvider.ts` (`RunbookItem`, ~78-135) or `src/workspaceRunbooksTreeProvider.ts` (~248-267) — their "prefer `runtimeEnvironment`, fall back to classic label" logic is already correct; it's just been starved of data.

### Part 2 — Issue #7: Hybrid Worker Groups on a modern API version

**File: `src/azureService.ts`, `listHybridWorkerGroups` (lines 1125-1143)**

Same treatment — replace the SDK call with raw `fetch`:

- `GET {endpoint}/subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.Automation/automationAccounts/{account}/hybridRunbookWorkerGroups?api-version=2024-10-23`
- Paginate via `nextLink`, map `value[]` → `{ name: item.name, groupType: item.properties?.groupType }` — identical return shape to today.

No changes needed in `accountsTreeProvider.ts` (~433-446), `workspaceRunbooksTreeProvider.ts`, `runbookCommands.ts` (~1191-1194), or `documentationGenerator.ts` — all just consume the same shape.

**Design decision**: `listRuntimeEnvironments` treats `404`/`400` as "feature not available / unsupported API version in this cloud" and returns `[]` instead of throwing (for Azure Government/China compatibility). Apply the same defensive fallback to both new raw-fetch calls, since neither has been verified against non-public clouds.

### Part 3 — Issue #9: reconcile the two QuickPicks

**File: `src/runbookCommands.ts`, `promptForRuntimeEnvironment` (lines 361-402)**

1. After building `compatible` (language-filtered, unchanged), partition it with the existing (currently-dead) `isRuntimeEnvironmentCompatibleWithRunbookType(item, runbookType)` helper into version-compatible vs. version-mismatched groups.
2. Tag mismatched entries' `description` with a warning marker (e.g. "⚠ Different PowerShell/Python version") so they're visibly flagged if the user scrolls to them.
3. Change the default ordering (no `preferredRuntimeEnvironment` match) to: version-compatible entries first (so a real match is what's pre-highlighted), then mismatched entries, then `noneChoice` — and when there are zero version-compatible entries, put `noneChoice` first, mirroring the existing safe default already in the sibling function `pickRuntimeEnvironmentForPublish` (~314-359).
4. Keep the existing `preferredRuntimeEnvironment`-by-name override untouched — `changeRunbookRuntimeEnvironment`/`changeRunbookRuntimeEnvironmentBulk` rely on it to allow deliberate version upgrades.
5. After the user selects, if the choice is version-mismatched, fire a non-blocking `vscode.window.showWarningMessage(...)` naming both the chosen runbook type and the environment's actual version — feedback without blocking.
6. Do not auto-skip the prompt even with exactly one compatible match — "No linked Runtime Environment" must stay a real, reachable option.

No changes to `pickRuntimeEnvironmentForPublish` — its default ordering is already safe (defaults to "None" first).

## Verification

- **`test/runbookCommands.test.ts`**: the `showQuickPick` mock in `test/mock-vscode.ts` currently ignores the `items` it's given and just returns canned values, so testing the *ordering* fix requires overriding `vscode.window.showQuickPick` directly (same pattern already used for `showInformationMessage`/`showWarningMessage` overrides in the `fetchAllRunbooks` describe block). Add cases asserting: given both a `PowerShell-5.1` and `PowerShell-7.2` environment and a `PowerShell72` type choice, the top item is the 7.2 environment; mismatched entries carry the warning description; selecting a mismatched one triggers the warning message. Also re-run the existing `changeRunbookRuntimeEnvironment` preferred-override test unmodified as a regression check.
- **`test/e2e.test.ts`** (real account `aa-etension`, needs `az login` to the right tenant): strengthen `listRunbooks - returns runbooks from aa-etension` to assert `runtimeEnvironment` is populated for a runbook known to be linked to a PWSH 7.x environment, and `listHybridWorkerGroups - returns array` to assert the list is non-empty when the account has groups configured — both currently pass trivially even with the old broken behavior. Needs confirmation that `aa-etension` currently has such a runbook/group, or one created first.
- **Manual, in the extension**: expand Runbooks under `aa-etension` and confirm a PWSH 7.x-linked runbook shows "Env <name>" instead of "Classic PowerShell 5.1"; expand Hybrid Worker Groups and confirm previously-missing ones appear. For #9: run "Create Runbook", pick PowerShell 7.2, confirm the runtime-environment prompt's top/highlighted item is 7.2-compatible (or "No linked Runtime Environment" if none exist), not an alphabetically-earlier 5.1 one.
- Run `npm test` / existing lint before considering done.

## Open items flagged, not blocking

- Full `@azure/arm-automation` v11 migration is a separate, larger effort (Node/ESM floor, ~10 renamed operation groups, pagination rewrite across ~15 methods) — not bundled into this fix.
- The `2024-10-23` API version is confirmed correct for public Azure (matches what v11's SDK itself defaults to, and matches other calls already in this file) but unverified against Azure Government/China; the 404/400→`[]` fallback covers that gap defensively.

## Finding 1 — Issue #9 ("ps1 runbook always creates as 5.1")

**Validation**: Confirmed valid and currently reproducible. The reporter's description ("I have tried both 7.2 and 7.1 and it always creates at 5.1") matches the code exactly — this isn't a stale or already-fixed report.

**Why**: Two QuickPicks in `src/runbookCommands.ts` are disconnected from each other. The first ("Select Runbook Type") correctly captures the chosen PowerShell version (5.1/7.1/7.2). The second ("Select Runtime Environment", `promptForRuntimeEnvironment`, line 361) filters candidates by language only, not version, and lists them alphabetically — so an environment named e.g. `PowerShell-5.1` sorts above `PowerShell-7.2` and becomes the pre-highlighted default. Whatever gets picked there wins: `normalizeRunbookTypeForRuntimeEnvironment` (line 120) collapses the runbook type to bare `PowerShell` whenever any runtime environment is attached, so Azure's actual execution version ends up fully controlled by the second prompt, silently discarding the version chosen in the first one. A version-compatibility helper that would prevent this (`isRuntimeEnvironmentCompatibleWithRunbookType`, line 93) already exists in the file but is never called.

**Fix**: In `promptForRuntimeEnvironment`, partition candidates into version-compatible vs. version-mismatched using the existing (currently unused) `isRuntimeEnvironmentCompatibleWithRunbookType` helper. Order compatible entries first by default (so a real match is what's pre-highlighted, instead of alphabetical order), tag mismatched entries with a visible "⚠ different version" marker, and warn (non-blocking) if the user proceeds with a mismatched pick anyway. "No linked Runtime Environment" stays available as a real option. Full detail in Part 3 above.

**Comment to post on the issue**:

> Thanks for the detailed repro — confirmed this is a real bug, not a stale report.
>
> Root cause: when you pick a runbook type (7.1/7.2/5.1), the extension then shows a second prompt to pick a linked Runtime Environment. That second prompt only filters by language (PowerShell vs Python), not by version, and sorts entries alphabetically — so if a `PowerShell-5.1`-named environment happens to sort first, it becomes the default highlighted choice. Once any runtime environment is attached, Azure's actual execution version is controlled entirely by that environment, not by the version you picked in the first prompt — so the 5.1 environment silently wins even though you selected 7.1/7.2.
>
> Fix in progress: the runtime-environment prompt will filter/reorder so environments matching your chosen PowerShell version are shown first and pre-highlighted, with a clear warning if you pick a mismatched one instead of a silent override. Will link the PR here once it's up.

## Finding 2 — Issue #8 ("Runbooks listed as PowerShell 5.1 instead of PWSH 7.6")

**Validation**: Confirmed valid and currently reproducible. Matches the reporter's screenshot and the raw Management API response they included (`runtimeEnvironment: "pwsh-env-default"` present in Azure's response, but not reflected in the extension's tree).

**Why**: `listRunbooks` in `src/azureService.ts` (lines 313-358) tries to read `runtimeEnvironment` off the object returned by the `@azure/arm-automation@10.1.1` SDK, but that SDK version's `Runbook` model mapper never declares `runtimeEnvironment` as a field — the deserializer only copies explicitly-declared properties, so it's silently stripped from every response before the extension's code ever sees it, even though Azure's raw REST response includes it (as the reporter's own `curl`/API example shows). The tree-view display logic that consumes this field is already correct; it's just permanently starved of data.

**Fix**: Bypass the SDK for this one call — replace it with a direct REST `fetch` against `GET .../runbooks?api-version=2024-10-23`, which does return `properties.runtimeEnvironment`, and map it into the existing `RunbookSummary` shape (with `lastModifiedTime` explicitly wrapped in `new Date(...)` to preserve its existing type contract for the documentation generator). No changes needed to the tree-view code itself. Full detail in Part 1 above.

**Comment to post on the issue**:

> Thanks for including the raw Management API response — that made this easy to pin down.
>
> Root cause: the extension's Azure SDK dependency (`@azure/arm-automation` v10.1.1) doesn't declare `runtimeEnvironment` as a field on its internal Runbook model, so even though Azure's REST API returns it (exactly as your `curl` example shows), the SDK silently drops it before our code ever sees it. The tree-view logic that would show "Env pwsh-env-default" is already correct — it's just never been given the data.
>
> Fix in progress: switching this one lookup to call the REST API directly instead of going through the SDK, so `runtimeEnvironment` comes through correctly. Will link the PR here once it's up.

## Finding 3 — Issue #7 ("Hybrid Worker Groups don't get listed")

**Validation**: Confirmed valid and currently reproducible — and confirms the reporter's own suspicion that the problem is upstream of the extension's own logic, in the SDK layer.

**Why**: `listHybridWorkerGroups` (`src/azureService.ts`, lines 1125-1143) calls the `@azure/arm-automation` SDK's `hybridRunbookWorkerGroup.listByAutomationAccount`. In the pinned v10.1.1 SDK, every operation in that group is hard-wired to `api-version=2015-10-31` — a 10+ year old API version that predates the current Hybrid Runbook Worker Extension-based groups model, so groups created under the modern model simply aren't visible at that API version. The tree-view rendering code is confirmed correct and not at fault.

**Fix**: Bypass the SDK for this one call — replace it with a direct REST `fetch` against `GET .../hybridRunbookWorkerGroups?api-version=2024-10-23` (the modern version), mapping results into the same `{ name, groupType }` shape already used everywhere downstream, so no tree-view changes are needed. Full detail in Part 2 above.

**Comment to post on the issue**:

> Good instinct — you were right that this traces back to the SDK, not the extension's own logic.
>
> Root cause: the Azure SDK version this extension depends on (`@azure/arm-automation` v10.1.1) hard-codes a very old API version (`2015-10-31`) for listing hybrid worker groups — well before the current Hybrid Runbook Worker Extension-based groups model existed, so groups created under that newer model don't show up at all at that API version.
>
> Fix in progress: switching this lookup to call the REST API directly with a current API version (`2024-10-23`) instead of going through the outdated SDK call. Will link the PR here once it's up.
