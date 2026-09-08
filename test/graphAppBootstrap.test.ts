import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createGraphAppRegistration, REQUIRED_DELEGATED_SCOPES } from '../src/graphAppBootstrap.js';

const GRAPH_SCOPES = [
  { id: 'scope-app-rw', value: 'Application.ReadWrite.All' },
  { id: 'scope-role-rw', value: 'AppRoleAssignment.ReadWrite.All' },
  { id: 'scope-grant-rw', value: 'DelegatedPermissionGrant.ReadWrite.All' },
  { id: 'scope-dir-r', value: 'Directory.Read.All' },
];

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: status === 200 ? 'OK' : 'Error',
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const noContentResponse = () => ({
  ok: true,
  status: 204,
  statusText: 'No Content',
  json: async () => { throw new Error('no body'); },
  text: async () => '',
});

const output = { appendLine: () => undefined } as never;
const realFetch = globalThis.fetch;

afterEach(() => { globalThis.fetch = realFetch; });

describe('graphAppBootstrap', () => {
  it('creates the app with the vscode redirect URI and all four delegated scopes, then grants consent', async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      requests.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (method === 'GET' && url.includes('/servicePrincipals?')) {
        return jsonResponse({ value: [{ id: 'graph-sp-id', oauth2PermissionScopes: GRAPH_SCOPES }] });
      }
      if (method === 'POST' && url.endsWith('/applications')) {
        return jsonResponse({ id: 'app-obj-id', appId: 'new-app-id' });
      }
      if (method === 'PATCH' && url.endsWith('/applications/app-obj-id')) {
        return noContentResponse();
      }
      if (method === 'POST' && url.endsWith('/servicePrincipals')) {
        return jsonResponse({ id: 'new-sp-id' });
      }
      if (method === 'POST' && url.endsWith('/oauth2PermissionGrants')) {
        return jsonResponse({ id: 'grant-id' });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }) as typeof fetch;

    const created = await createGraphAppRegistration('tok', 'https://graph.microsoft.com', 'Azure Runbooks Workbench', output);

    assert.equal(created.appId, 'new-app-id');
    assert.equal(created.consentGranted, true);

    const appCreate = requests.find(r => r.method === 'POST' && r.url.endsWith('/applications'))?.body as Record<string, any>;
    assert.equal(appCreate.displayName, 'Azure Runbooks Workbench');
    assert.equal(appCreate.signInAudience, 'AzureADMyOrg');
    assert.deepEqual(appCreate.publicClient, { redirectUris: ['https://vscode.dev/redirect', 'http://localhost'] });

    // The Windows broker (WAM) redirect URI embeds the new app's own client id,
    // so it must be PATCHed on after creation.
    const patch = requests.find(r => r.method === 'PATCH')?.body as Record<string, any>;
    assert.deepEqual(patch.publicClient.redirectUris, [
      'https://vscode.dev/redirect',
      'http://localhost',
      'ms-appx-web://Microsoft.AAD.BrokerPlugin/new-app-id',
    ]);
    assert.equal(appCreate.requiredResourceAccess[0].resourceAppId, '00000003-0000-0000-c000-000000000000');
    assert.deepEqual(
      appCreate.requiredResourceAccess[0].resourceAccess,
      GRAPH_SCOPES.map(s => ({ id: s.id, type: 'Scope' }))
    );

    const grant = requests.find(r => r.url.endsWith('/oauth2PermissionGrants'))?.body as Record<string, any>;
    assert.equal(grant.clientId, 'new-sp-id');
    assert.equal(grant.consentType, 'AllPrincipals');
    assert.equal(grant.resourceId, 'graph-sp-id');
    assert.equal(grant.scope, REQUIRED_DELEGATED_SCOPES.join(' '));
  });

  it('still returns the appId when the admin consent grant is denied', async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/servicePrincipals?')) {
        return jsonResponse({ value: [{ id: 'graph-sp-id', oauth2PermissionScopes: GRAPH_SCOPES }] });
      }
      if (method === 'POST' && url.endsWith('/applications')) {
        return jsonResponse({ id: 'app-obj-id', appId: 'new-app-id' });
      }
      if (method === 'PATCH' && url.endsWith('/applications/app-obj-id')) {
        return noContentResponse();
      }
      if (method === 'POST' && url.endsWith('/servicePrincipals')) {
        return jsonResponse({ id: 'new-sp-id' });
      }
      if (method === 'POST' && url.endsWith('/oauth2PermissionGrants')) {
        return jsonResponse({ error: { code: 'Authorization_RequestDenied' } }, 403);
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }) as typeof fetch;

    const created = await createGraphAppRegistration('tok', 'https://graph.microsoft.com', 'Azure Runbooks Workbench', output);
    assert.equal(created.appId, 'new-app-id');
    assert.equal(created.consentGranted, false);
  });

  it('fails with the permission name when a delegated scope cannot be resolved', async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/servicePrincipals?')) {
        return jsonResponse({ value: [{ id: 'graph-sp-id', oauth2PermissionScopes: GRAPH_SCOPES.slice(0, 2) }] });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }) as typeof fetch;

    await assert.rejects(
      () => createGraphAppRegistration('tok', 'https://graph.microsoft.com', 'x', output),
      /DelegatedPermissionGrant\.ReadWrite\.All/
    );
  });
});
