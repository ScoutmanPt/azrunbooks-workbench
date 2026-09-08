# Manual Testing Guide

- [ ] **Resources.1** Action: right-click an account folder and choose `Azure Runbooks Workbench` > `Manage Execution Environments` - Expected: the Managed Automation Account Resources panel opens on `Runtime Environments`.
- [ ] **Resources.2** Action: with no Azure Automation Account available, create a Runtime Environment using `Auto` - Expected: a local save message appears and the runtime is written to the local manifest.
- [ ] **Resources.3** Action: create a Runtime Environment using `Local manifest only` - Expected: no Azure error appears and the row shows `Local only`.
- [ ] **Resources.4** Action: create or sync matching local and Azure resources - Expected: matching rows show `Local + Azure`.
- [ ] **Resources.5** Action: delete a local-only Runtime Environment - Expected: it is removed from the local manifest and no Azure delete error appears.
- [ ] **Resources.6** Action: open Variables, Credentials, Connections, Certificates, Modules, and Runtime Environments - Expected: every grid shows a source indicator for each row.
- [ ] **Resources.7** Action: create a Variable, Credential, and Connection using `Local manifest only` - Expected: each resource is written locally and no Azure error appears.
- [ ] **Resources.8** Action: create a Variable, Credential, and Connection using `Azure only` - Expected: each resource is created in Azure and no local mock entry is written.
- [ ] **Resources.9** Action: create or import a Module with `Create In` set to `Auto` - Expected: the local install/import completes and the Deploy to Azure flow starts when a module can be resolved.
- [ ] **Resources.10** Action: open Modules after creating Runtime Environments - Expected: the Modules toolbar shows an `Execution Environment` dropdown with `Classic PowerShell Modules` plus available environments.
- [ ] **Resources.11** Action: select an Execution Environment and click `Deploy to Azure` for a local module - Expected: the module import targets the selected Runtime Environment without asking for that choice again later.
