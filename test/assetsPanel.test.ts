import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { _testState } from 'vscode';
import { AssetsPanel } from '../src/assetsPanel.js';
import { executeDeployModuleToAzure } from '../src/deployModuleCommands.js';
import { loadModules, renderModulesPane } from '../src/assetsTabModules.js';
import { loadRuntimeEnvironments, upsertLocalRuntimeEnvironment } from '../src/assetsTabRuntimeEnvironments.js';
import { WorkspaceManager } from '../src/workspaceManager.js';

const account = {
  name: 'aa-test',
  resourceGroupName: 'rg-test',
  subscriptionId: 'sub-1',
  subscriptionName: 'Sub One',
  location: 'northeurope',
  id: '/subscriptions/sub-1/resourceGroups/rg-test/providers/Microsoft.Automation/automationAccounts/aa-test',
};

describe('Managed Automation Account Resources screen', () => {
  let tmpDir: string;
  let workspace: WorkspaceManager;
  let outputLines: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arw-assets-'));
    _testState.workspaceFolders = [{ uri: { fsPath: tmpDir } }];
    _testState.webviewPanels.length = 0;
    _testState.messages.info.length = 0;
    _testState.messages.warn.length = 0;
    _testState.messages.error.length = 0;
    _testState.ui = {};
    outputLines = [];
    workspace = new WorkspaceManager();
    workspace.ensureAccountFolder(account.name);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    _testState.workspaceFolders = undefined;
  });

  it('renders local, Azure, and merged source indicators across every resource grid', async () => {
    seedLocalResources(workspace);
    seedLocalModule(workspace, 'LocalModule', '1.0.0');
    seedLocalModule(workspace, 'SharedModule', '1.0.0');
    upsertLocalRuntimeEnvironment(workspace, account.name, {
      name: 'LocalRuntime',
      language: 'PowerShell',
      version: '7.6',
    });
    upsertLocalRuntimeEnvironment(workspace, account.name, {
      name: 'SharedRuntime',
      language: 'PowerShell',
      version: '7.6',
    });

    const azure = createAzureMock();
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'runtimeEnvironments');

    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);
    const html = webviewPanel.webview.html;

    assert.ok(html.includes('Runtime Environments'));
    assert.ok(html.includes('id="module-runtime"'));
    assert.ok(html.includes('Classic PowerShell Modules'));
    assert.ok(html.includes('LocalRuntime (PowerShell - 7.6 - local only)'));
    assert.ok(html.includes('SharedRuntime (PowerShell - 7.6 - local + Azure)'));
    assert.ok(html.includes('AzureRuntime (PowerShell - 7.6 - Azure)'));
    assert.ok(html.includes('LocalVariable'));
    assert.ok(html.includes('AzureVariable'));
    assert.ok(html.includes('SharedVariable'));
    assert.ok(html.includes('LocalCredential'));
    assert.ok(html.includes('AzureCredential'));
    assert.ok(html.includes('SharedCredential'));
    assert.ok(html.includes('LocalConnection'));
    assert.ok(html.includes('AzureConnection'));
    assert.ok(html.includes('SharedConnection'));
    assert.ok(html.includes('LocalCertificate'));
    assert.ok(html.includes('AzureCertificate'));
    assert.ok(html.includes('SharedCertificate'));
    assert.ok(html.includes('LocalRuntime'));
    assert.ok(html.includes('AzureRuntime'));
    assert.ok(html.includes('SharedRuntime'));
    assert.ok(countOccurrences(html, 'Local only') >= 5);
    assert.ok(countOccurrences(html, 'Azure') >= 5);
    assert.ok(countOccurrences(html, 'Local + Azure') >= 4);

    const modules = await loadModules(azure as any, account, workspace.localModulesDir);
    assert.deepEqual(modules.items.map(item => [item.name, item.source]), [
      ['AzureModule', 'azure'],
      ['LocalModule', 'local'],
      ['SharedModule', 'both'],
    ]);
    assert.ok(renderModulesPane(modules, [
      { name: 'SharedRuntime', language: 'PowerShell', version: '7.6', source: 'both' },
    ]).includes('Local + Azure'));
    assert.ok(renderModulesPane(modules, [
      { name: 'SharedRuntime', language: 'PowerShell', version: '7.6', source: 'both' },
    ]).includes('SharedRuntime (PowerShell - 7.6 - local + Azure)'));
  });

  it('shows local-only resources when the Automation Account is not available in Azure', async () => {
    seedLocalResources(workspace);
    seedLocalModule(workspace, 'LocalModule', '1.0.0');
    upsertLocalRuntimeEnvironment(workspace, account.name, {
      name: 'LocalRuntime',
      language: 'PowerShell',
      version: '7.6',
    });

    const azure = createAzureMock({ listMode: 'notFound' });
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'runtimeEnvironments');

    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);
    const html = webviewPanel.webview.html;
    assert.ok(html.includes('LocalVariable'));
    assert.ok(html.includes('LocalCredential'));
    assert.ok(html.includes('LocalConnection'));
    assert.ok(html.includes('LocalCertificate'));
    assert.ok(html.includes('LocalModule'));
    assert.ok(html.includes('LocalRuntime'));
    assert.ok(html.includes('Local only'));
    assert.equal(html.includes('ResourceNotFound'), false);
  });

  it('shows empty grids without Azure 404 errors when the Automation Account is missing', async () => {
    const azure = createAzureMock({ listMode: 'notFound' });
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'variables');

    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);
    const html = webviewPanel.webview.html;
    assert.equal(html.includes('ResourceNotFound'), false);
    assert.equal(html.includes('ARMResourceNotFoundFix'), false);
    assert.equal(html.includes('Error: The Resource'), false);
    assert.ok(html.includes('No variables found.'));
    assert.ok(html.includes('No credentials found.'));
    assert.ok(html.includes('No connections found.'));
    assert.ok(html.includes('No certificates found.'));
    assert.ok(html.includes('No modules found.'));
    assert.ok(html.includes('No runtime environments found.'));
  });

  it('creates runtime environments locally and falls back to local on Azure 404 in Auto mode', async () => {
    const createCalls: string[] = [];
    const azure = createAzureMock({
      listMode: 'notFound',
      createRuntimeEnvironment: async (_sub, _rg, _accountName, request) => {
        createCalls.push(request.name);
        throw Object.assign(new Error('404 ResourceNotFound: Automation Account not found'), { code: 'ResourceNotFound' });
      },
    });
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'runtimeEnvironments');

    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);

    await webviewPanel.webview.__fireMessage({
      type: 'submitRuntimeEnvironmentForm',
      formData: runtimeForm('LocalRuntime', 'local'),
    });
    assert.deepEqual(createCalls, []);

    let runtimes = await loadRuntimeEnvironments(azure as any, account, workspace);
    assert.ok(runtimes.items.some(item => item.name === 'LocalRuntime' && item.source === 'local'));

    await webviewPanel.webview.__fireMessage({
      type: 'submitRuntimeEnvironmentForm',
      formData: runtimeForm('AutoRuntime', 'auto'),
    });
    assert.deepEqual(createCalls, ['AutoRuntime']);

    runtimes = await loadRuntimeEnvironments(azure as any, account, workspace);
    assert.ok(runtimes.items.some(item => item.name === 'AutoRuntime' && item.source === 'local'));
    assert.ok(_testState.messages.info.some(message => message.includes('AutoRuntime') && message.includes('saved locally')));
    assert.ok(outputLines.some(line => line.includes('saved runtime environment "AutoRuntime" locally')));
  });

  it('renders Create In controls for variables, credentials, connections, and modules', async () => {
    const panel = createPanel(createAzureMock());
    await panel.openForAccount(account, 'variables');
    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);

    assert.ok(webviewPanel.webview.html.includes('id="module-target"'));
    assert.ok(webviewPanel.webview.html.includes('id="module-runtime"'));
    assert.ok(webviewPanel.webview.html.includes('Auto - Azure if available, otherwise local'));

    await webviewPanel.webview.__fireMessage({ type: 'showNewForm', tab: 'variables' });
    assert.ok(webviewPanel.webview.html.includes('id="f-target"'));
    assert.ok(webviewPanel.webview.html.includes('Local manifest only'));

    await webviewPanel.webview.__fireMessage({ type: 'cancelForm' });
    await webviewPanel.webview.__fireMessage({ type: 'showNewForm', tab: 'credentials' });
    assert.ok(webviewPanel.webview.html.includes('id="f-target"'));

    await webviewPanel.webview.__fireMessage({ type: 'cancelForm' });
    await webviewPanel.webview.__fireMessage({ type: 'showNewForm', tab: 'connections' });
    assert.ok(webviewPanel.webview.html.includes('id="f-target"'));
  });

  it('passes the selected execution environment to module deploys from the grid', async () => {
    await workspace.initWorkspace(account.name, account.resourceGroupName, account.subscriptionId, account.subscriptionName, account.location);
    seedLocalModule(workspace, 'Az.Accounts', '2.15.0');
    const imported: Array<{ runtimeEnvironment: string; moduleName: string; contentUri: string }> = [];
    const listRuntimeCalls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true } as Response)) as typeof fetch;
    try {
      const azure = {
        listRuntimeEnvironments: async () => {
          listRuntimeCalls.push('called');
          return [];
        },
        importPackageToRuntimeEnvironment: async (_sub: string, _rg: string, _accountName: string, runtimeEnvironment: string, moduleName: string, contentUri: string) => {
          imported.push({ runtimeEnvironment, moduleName, contentUri });
        },
        importModuleToAutomation: async () => {
          throw new Error('classic module import should not be used');
        },
      };
      _testState.ui.showQuickPick = [
        { label: '$(package) Use PowerShell Gallery (direct)', value: 'psgallery' },
      ];

      await executeDeployModuleToAzure(
        { moduleName: 'Az.Accounts', runtimeEnvironment: 'PS76' },
        {} as any,
        azure as any,
        workspace,
        { appendLine: (line: string) => outputLines.push(line), append: () => undefined, show: () => undefined } as any,
        { refreshRuntimeEnvironmentsManifest: async () => undefined } as any
      );

      assert.deepEqual(listRuntimeCalls, []);
      assert.deepEqual(imported, [{
        runtimeEnvironment: 'PS76',
        moduleName: 'Az.Accounts',
        contentUri: 'https://www.powershellgallery.com/api/v2/package/Az.Accounts/2.15.0',
      }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('honors Create In targets for variables, credentials, and connections', async () => {
    const calls: string[] = [];
    const azure = createAzureMock({
      createOrUpdateVariable: async (_sub, _rg, _accountName, name) => { calls.push(`variable:${name}`); },
      createOrUpdateCredential: async (_sub, _rg, _accountName, name) => { calls.push(`credential:${name}`); },
      createOrUpdateConnection: async (_sub, _rg, _accountName, name) => { calls.push(`connection:${name}`); },
    });
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'variables');
    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);

    await webviewPanel.webview.__fireMessage({
      type: 'submitVariableForm',
      formData: variableForm('LocalVariableOnly', 'local'),
    });
    await webviewPanel.webview.__fireMessage({
      type: 'submitCredentialForm',
      formData: credentialForm('LocalCredentialOnly', 'local'),
    });
    await webviewPanel.webview.__fireMessage({
      type: 'submitConnectionForm',
      formData: connectionForm('LocalConnectionOnly', 'local'),
    });

    assert.deepEqual(calls, []);
    let settings = workspace.readLocalSettings(account.name);
    assert.equal(settings.Assets.Variables.LocalVariableOnly, 'value');
    assert.equal(settings.Assets.Credentials.LocalCredentialOnly.Username, 'user@example.com');
    assert.equal(settings.Assets.Credentials.LocalCredentialOnly.Password, 'secret');
    assert.equal(settings.Assets.Connections.LocalConnectionOnly.SubscriptionID, 'sub-local');

    await webviewPanel.webview.__fireMessage({
      type: 'submitVariableForm',
      formData: variableForm('AzureVariableOnly', 'azure'),
    });
    await webviewPanel.webview.__fireMessage({
      type: 'submitCredentialForm',
      formData: credentialForm('AzureCredentialOnly', 'azure'),
    });
    await webviewPanel.webview.__fireMessage({
      type: 'submitConnectionForm',
      formData: connectionForm('AzureConnectionOnly', 'azure'),
    });

    assert.deepEqual(calls, [
      'variable:AzureVariableOnly',
      'credential:AzureCredentialOnly',
      'connection:AzureConnectionOnly',
    ]);
    settings = workspace.readLocalSettings(account.name);
    assert.equal(settings.Assets.Variables.AzureVariableOnly, undefined);
    assert.equal(settings.Assets.Credentials.AzureCredentialOnly, undefined);
    assert.equal(settings.Assets.Connections.AzureConnectionOnly, undefined);
  });

  it('falls back to local for variables, credentials, and connections in Auto mode when Azure is missing', async () => {
    const calls: string[] = [];
    const azure = createAzureMock({
      createOrUpdateVariable: async (_sub, _rg, _accountName, name) => {
        calls.push(`variable:${name}`);
        throw notFound();
      },
      createOrUpdateCredential: async (_sub, _rg, _accountName, name) => {
        calls.push(`credential:${name}`);
        throw notFound();
      },
      createOrUpdateConnection: async (_sub, _rg, _accountName, name) => {
        calls.push(`connection:${name}`);
        throw notFound();
      },
    });
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'variables');
    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);

    await webviewPanel.webview.__fireMessage({
      type: 'submitVariableForm',
      formData: variableForm('AutoVariable', 'auto'),
    });
    await webviewPanel.webview.__fireMessage({
      type: 'submitCredentialForm',
      formData: credentialForm('AutoCredential', 'auto'),
    });
    await webviewPanel.webview.__fireMessage({
      type: 'submitConnectionForm',
      formData: connectionForm('AutoConnection', 'auto'),
    });

    assert.deepEqual(calls, [
      'variable:AutoVariable',
      'credential:AutoCredential',
      'connection:AutoConnection',
    ]);
    const settings = workspace.readLocalSettings(account.name);
    assert.equal(settings.Assets.Variables.AutoVariable, 'value');
    assert.equal(settings.Assets.Credentials.AutoCredential.Username, 'user@example.com');
    assert.equal(settings.Assets.Connections.AutoConnection.SubscriptionID, 'sub-local');
    assert.ok(_testState.messages.info.some(message => message.includes('AutoVariable') && message.includes('saved locally')));
    assert.ok(_testState.messages.info.some(message => message.includes('AutoCredential') && message.includes('saved locally')));
    assert.ok(_testState.messages.info.some(message => message.includes('AutoConnection') && message.includes('saved locally')));
  });

  it('deletes local-only resources without calling Azure delete APIs', async () => {
    seedLocalResources(workspace);
    upsertLocalRuntimeEnvironment(workspace, account.name, {
      name: 'LocalRuntime',
      language: 'PowerShell',
      version: '7.6',
    });
    const deleted: string[] = [];
    const azure = createAzureMock({
      listMode: 'notFound',
      deleteRuntimeEnvironment: async (_sub, _rg, _accountName, name) => {
        deleted.push(`runtime:${name}`);
      },
      deleteVariable: async (_sub, _rg, _accountName, name) => {
        deleted.push(`variable:${name}`);
      },
    });
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'runtimeEnvironments');
    _testState.ui.showWarningMessage = ['Delete', 'Delete'];

    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);
    await webviewPanel.webview.__fireMessage({ type: 'deleteSelected', tab: 'runtimeEnvironments', names: ['LocalRuntime'] });
    await webviewPanel.webview.__fireMessage({ type: 'deleteSelected', tab: 'variables', names: ['LocalVariable'] });

    assert.deepEqual(deleted, []);
    assert.equal(loadRuntimeManifest().some(item => item.name === 'LocalRuntime'), false);
    assert.equal(workspace.readLocalSettings(account.name).Assets.Variables.LocalVariable, undefined);
  });

  it('edits local-only grid assets without looking them up in Azure', async () => {
    seedLocalResources(workspace);
    const azureCalls: string[] = [];
    const azure = {
      ...createAzureMock({
        listMode: 'notFound',
        createOrUpdateVariable: async (_sub: string, _rg: string, _accountName: string, name: string) => { azureCalls.push(`variable:${name}`); },
        createOrUpdateCredential: async (_sub: string, _rg: string, _accountName: string, name: string) => { azureCalls.push(`credential:${name}`); },
        createOrUpdateConnection: async (_sub: string, _rg: string, _accountName: string, name: string) => { azureCalls.push(`connection:${name}`); },
        createOrUpdateCertificate: async (_sub: string, _rg: string, _accountName: string, name: string) => { azureCalls.push(`certificate:${name}`); },
      }),
      getVariable: async () => { throw new Error('Azure variable lookup should not run'); },
      getCredential: async () => { throw new Error('Azure credential lookup should not run'); },
      getConnection: async () => { throw new Error('Azure connection lookup should not run'); },
      getCertificate: async () => { throw new Error('Azure certificate lookup should not run'); },
    };
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'variables');
    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);

    await webviewPanel.webview.__fireMessage({ type: 'showEditForm', tab: 'variables', name: 'LocalVariable' });
    assert.ok(webviewPanel.webview.html.includes('value="local"'));
    await webviewPanel.webview.__fireMessage({ type: 'submitVariableForm', formData: variableForm('LocalVariable', 'auto') });

    await webviewPanel.webview.__fireMessage({ type: 'showEditForm', tab: 'credentials', name: 'LocalCredential' });
    assert.ok(webviewPanel.webview.html.includes('value="local-user"'));
    await webviewPanel.webview.__fireMessage({ type: 'submitCredentialForm', formData: credentialForm('LocalCredential', 'auto') });

    await webviewPanel.webview.__fireMessage({ type: 'showEditForm', tab: 'connections', name: 'LocalConnection' });
    assert.ok(webviewPanel.webview.html.includes('value="SubscriptionID"'));
    await webviewPanel.webview.__fireMessage({ type: 'submitConnectionForm', formData: connectionForm('LocalConnection', 'auto') });

    await webviewPanel.webview.__fireMessage({ type: 'showEditForm', tab: 'certificates', name: 'LocalCertificate' });
    assert.ok(webviewPanel.webview.html.includes('AAA'));
    await webviewPanel.webview.__fireMessage({
      type: 'submitCertificateForm',
      formData: { name: 'LocalCertificate', base64Value: 'CCC', isExportable: true, description: 'local cert edited', password: '' },
    });

    assert.deepEqual(azureCalls, []);
    const settings = workspace.readLocalSettings(account.name);
    assert.equal(settings.Assets.Variables.LocalVariable, 'value');
    assert.equal(settings.Assets.Credentials.LocalCredential.Username, 'user@example.com');
    assert.equal(settings.Assets.Connections.LocalConnection.SubscriptionID, 'sub-local');
    assert.equal(settings.Assets.Certificates.LocalCertificate.Base64, 'CCC');
    assert.equal(settings.Assets.Certificates.LocalCertificate.__description, 'local cert edited');
  });

  it('syncs only the current tab local assets to Azure', async () => {
    seedLocalResources(workspace);
    const calls: string[] = [];
    const azure = createAzureMock({
      createOrUpdateVariable: async (_sub, _rg, _accountName, name) => { calls.push(`variable:${name}`); },
      createOrUpdateCredential: async (_sub, _rg, _accountName, name) => { calls.push(`credential:${name}`); },
    });
    const panel = createPanel(azure);
    await panel.openForAccount(account, 'variables');
    const webviewPanel = _testState.webviewPanels.at(-1);
    assert.ok(webviewPanel);
    assert.ok(webviewPanel.webview.html.includes('id="btn-sync-variables"'));

    await webviewPanel.webview.__fireMessage({ type: 'syncTab', tab: 'variables' });
    assert.deepEqual(calls.sort(), ['variable:LocalVariable', 'variable:SharedVariable']);

    await webviewPanel.webview.__fireMessage({ type: 'syncTab', tab: 'credentials' });
    assert.deepEqual(calls.sort(), [
      'credential:LocalCredential',
      'credential:SharedCredential',
      'variable:LocalVariable',
      'variable:SharedVariable',
    ]);
  });

  function createPanel(azure: Record<string, unknown>): AssetsPanel {
    return new AssetsPanel(
      vscode.Uri.file('/tmp/arw-ext'),
      azure as any,
      { appendLine: (line: string) => outputLines.push(line), append: () => undefined, show: () => undefined } as any,
      {} as any,
      {} as any,
      workspace,
      { refreshRuntimeEnvironmentsManifest: async () => undefined } as any
    );
  }

  function loadRuntimeManifest(): Array<{ name: string }> {
    const manifestPath = path.join(workspace.accountDirForAccount(account.name), 'pipelines', 'jsons', `runtimeEnvironments.${account.name}.json`);
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8')).runtimeEnvironments;
  }
});

function runtimeForm(name: string, target: 'auto' | 'local' | 'azure') {
  return {
    name,
    language: 'PowerShell',
    version: '7.6',
    description: '',
    target,
    packageKeys: [],
    packageVersions: [],
  };
}

function variableForm(name: string, target: 'auto' | 'local' | 'azure') {
  return {
    name,
    type: 'String',
    value: 'value',
    isEncrypted: false,
    description: '',
    target,
  };
}

function credentialForm(name: string, target: 'auto' | 'local' | 'azure') {
  return {
    name,
    userName: 'user@example.com',
    password: 'secret',
    description: '',
    target,
  };
}

function connectionForm(name: string, target: 'auto' | 'local' | 'azure') {
  return {
    name,
    connectionType: 'Azure',
    description: '',
    fieldKeys: ['SubscriptionID'],
    fieldValues: ['sub-local'],
    target,
  };
}

function seedLocalResources(workspace: WorkspaceManager): void {
  const settings = workspace.readLocalSettings(account.name);
  settings.Assets.Variables.LocalVariable = 'local';
  settings.Assets.Variables.SharedVariable = 'local';
  settings.Assets.Credentials.LocalCredential = { Username: 'local-user', Password: '' };
  settings.Assets.Credentials.SharedCredential = { Username: 'shared-local-user', Password: '' };
  settings.Assets.Connections.LocalConnection = { __connectionType: 'Azure', SubscriptionID: 'sub-local' };
  settings.Assets.Connections.SharedConnection = { __connectionType: 'Azure', SubscriptionID: 'sub-shared' };
  settings.Assets.Certificates.LocalCertificate = { __description: 'local cert', IsExportable: 'true', Base64: 'AAA' };
  settings.Assets.Certificates.SharedCertificate = { __description: 'shared cert', IsExportable: 'false', Base64: 'BBB' };
  workspace.writeLocalSettings(account.name, settings);
}

function seedLocalModule(workspace: WorkspaceManager, name: string, version: string): void {
  fs.mkdirSync(path.join(workspace.localModulesDir, name, version), { recursive: true });
}

function countOccurrences(input: string, needle: string): number {
  return input.split(needle).length - 1;
}

function notFound(): Error {
  return Object.assign(new Error('404 ResourceNotFound: Automation Account not found'), { code: 'ResourceNotFound' });
}

function createAzureMock(options: {
  listMode?: 'ok' | 'notFound';
  createRuntimeEnvironment?: (
    subscriptionId: string,
    resourceGroupName: string,
    accountName: string,
    request: { name: string; language: string; version: string }
  ) => Promise<void>;
  deleteRuntimeEnvironment?: (subscriptionId: string, resourceGroupName: string, accountName: string, name: string) => Promise<void>;
  deleteVariable?: (subscriptionId: string, resourceGroupName: string, accountName: string, name: string) => Promise<void>;
  createOrUpdateVariable?: (subscriptionId: string, resourceGroupName: string, accountName: string, name: string) => Promise<void>;
  createOrUpdateCredential?: (subscriptionId: string, resourceGroupName: string, accountName: string, name: string) => Promise<void>;
  createOrUpdateConnection?: (subscriptionId: string, resourceGroupName: string, accountName: string, name: string) => Promise<void>;
  createOrUpdateCertificate?: (subscriptionId: string, resourceGroupName: string, accountName: string, name: string) => Promise<void>;
} = {}) {
  const failIfNeeded = () => {
    if (options.listMode === 'notFound') { throw notFound(); }
  };
  return {
    listVariables: async () => {
      failIfNeeded();
      return [
        { name: 'AzureVariable', value: 'azure', isEncrypted: false, description: 'azure var' },
        { name: 'SharedVariable', value: 'azure-shared', isEncrypted: false, description: 'shared var' },
      ];
    },
    listCredentials: async () => {
      failIfNeeded();
      return [
        { name: 'AzureCredential', userName: 'azure-user', description: 'azure cred' },
        { name: 'SharedCredential', userName: 'shared-azure-user', description: 'shared cred' },
      ];
    },
    listConnections: async () => {
      failIfNeeded();
      return [
        { name: 'AzureConnection', connectionType: 'Azure', description: 'azure conn' },
        { name: 'SharedConnection', connectionType: 'Azure', description: 'shared conn' },
      ];
    },
    listCertificates: async () => {
      failIfNeeded();
      return [
        { name: 'AzureCertificate', thumbprint: 'A'.repeat(40), expiryTime: '2027-01-01T00:00:00Z', description: 'azure cert', isExportable: false },
        { name: 'SharedCertificate', thumbprint: 'B'.repeat(40), expiryTime: '2027-01-01T00:00:00Z', description: 'shared cert', isExportable: true },
      ];
    },
    listImportedModules: async () => {
      failIfNeeded();
      return [
        { name: 'AzureModule', version: '2.0.0', provisioningState: 'Succeeded', isGlobal: false },
        { name: 'SharedModule', version: '1.0.0', provisioningState: 'Succeeded', isGlobal: false },
      ];
    },
    listRuntimeEnvironments: async () => {
      failIfNeeded();
      return [
        { name: 'AzureRuntime', language: 'PowerShell', version: '7.6', provisioningState: 'Succeeded', defaultPackages: {} },
        { name: 'SharedRuntime', language: 'PowerShell', version: '7.6', provisioningState: 'Succeeded', defaultPackages: {} },
      ];
    },
    createRuntimeEnvironment: options.createRuntimeEnvironment ?? (async () => undefined),
    createOrUpdateVariable: options.createOrUpdateVariable ?? (async () => undefined),
    createOrUpdateCredential: options.createOrUpdateCredential ?? (async () => undefined),
    createOrUpdateConnection: options.createOrUpdateConnection ?? (async () => undefined),
    createOrUpdateCertificate: options.createOrUpdateCertificate ?? (async () => undefined),
    deleteRuntimeEnvironment: options.deleteRuntimeEnvironment ?? (async () => undefined),
    deleteVariable: options.deleteVariable ?? (async () => undefined),
    deleteCredential: async () => undefined,
    deleteConnection: async () => undefined,
    deleteCertificate: async () => undefined,
  };
}
