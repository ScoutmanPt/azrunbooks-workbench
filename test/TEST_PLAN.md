# Managed Automation Account Resources Test Plan

## Scope

Validate the Managed Automation Account Resources webview for local-only, Azure-only, and local-plus-Azure resource states across:

- Variables
- Credentials
- Connections
- Certificates
- Modules
- Runtime Environments

## Automated Coverage

- Render every grid with source indicators for local-only, Azure-only, and merged resources.
- Render local-only resources when Azure list calls fail with a missing Automation Account.
- Create Runtime Environments using `Local manifest only`.
- Create Runtime Environments using `Auto` with Azure 404 fallback to local manifest.
- Render `Create In` on Variables, Credentials, Connections, Modules, and Runtime Environments.
- Create Variables, Credentials, and Connections using `Local manifest only`.
- Create Variables, Credentials, and Connections using `Azure only`.
- Create Variables, Credentials, and Connections using `Auto` with Azure 404 fallback to local settings.
- Delete local-only resources without calling Azure delete APIs.
- Validate modules return local cache entries when Azure module listing fails.
- Render the Modules grid Execution Environment selector from available Runtime Environments.
- Deploy a module from the Modules grid using the selected Execution Environment without showing the older deploy-time Runtime Environment picker.

## Manual Coverage

- Open Explorer context menu: `Azure Runbooks Workbench` > `Manage Execution Environments`.
- Confirm the Resources webview opens directly on `Runtime Environments`.
- Create a Runtime Environment with `Auto` while the Automation Account is missing in Azure.
- Confirm the runtime is written to `aaccounts/<account>/pipelines/jsons/runtimeEnvironments.<account>.json`.
- Confirm each resource grid shows `Local only`, `Azure`, or `Local + Azure` as applicable.
