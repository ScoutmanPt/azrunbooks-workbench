/**
 * One-time bootstrap that creates the Graph client app registration used by
 * "Manage App Permissions".
 *
 * Creating an app registration is itself a Graph write (POST /applications,
 * needs Application.ReadWrite.All) — a scope the built-in VS Code app can never
 * carry. So this module signs the user in once through the Microsoft Graph
 * Command Line Tools first-party public client (device-code flow) and uses
 * that token to create the registration, its service principal, and the
 * tenant-wide admin consent grant. All later auth goes through the created app
 * via VS Code's Microsoft auth provider.
 */
import * as vscode from 'vscode';
import type { CloudEndpoints } from './cloudConfig';
import { buildDirectoryObjectSearchFilter } from './azureService';

/** Microsoft Graph Command Line Tools — first-party public client, pre-registered in tenants. */
const BOOTSTRAP_CLIENT_ID = '14d82eec-204b-4c2f-b7e8-296a70dab67e';

/** Microsoft Graph resource appId (same in all clouds). */
const GRAPH_RESOURCE_APP_ID = '00000003-0000-0000-c000-000000000000';

/** Delegated Graph permissions the workbench requests at sign-in. */
export const REQUIRED_DELEGATED_SCOPES = [
  'Application.ReadWrite.All',
  'AppRoleAssignment.ReadWrite.All',
  'DelegatedPermissionGrant.ReadWrite.All',
  'Directory.Read.All',
] as const;

export interface CreatedGraphApp {
  appId: string;
  consentGranted: boolean;
}

/**
 * Runs a device-code sign-in as the Graph Command Line Tools client against the
 * given tenant, requesting just enough to create the app registration and grant
 * consent. Returns undefined when the user gives up or the code expires.
 */
export async function acquireBootstrapToken(tenantId: string, cloud: CloudEndpoints): Promise<string | undefined> {
  const loginBase = cloud.activeDirectoryEndpoint.replace(/\/$/, '');
  const scope = [
    `${cloud.graphEndpoint}/Application.ReadWrite.All`,
    `${cloud.graphEndpoint}/DelegatedPermissionGrant.ReadWrite.All`,
  ].join(' ');

  try {
    const dcRes = await fetch(`${loginBase}/${tenantId}/oauth2/v2.0/devicecode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: BOOTSTRAP_CLIENT_ID, scope }).toString(),
    });
    if (!dcRes.ok) { return undefined; }
    const dc = await dcRes.json() as {
      device_code: string; user_code: string; verification_uri: string;
      expires_in: number; interval: number;
    };

    await vscode.env.clipboard.writeText(dc.user_code);
    const choice = await vscode.window.showInformationMessage(
      `One-time setup: sign in as an administrator of the tenant. Go to ${dc.verification_uri} and enter code  ${dc.user_code}  (copied to clipboard).`,
      { modal: true },
      'Open Browser'
    );
    if (choice === 'Open Browser') {
      await vscode.env.openExternal(vscode.Uri.parse(dc.verification_uri));
    }

    const deadline = Date.now() + dc.expires_in * 1000;
    const interval = (dc.interval ?? 5) * 1000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, interval));
      const tokenRes = await fetch(`${loginBase}/${tenantId}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: BOOTSTRAP_CLIENT_ID,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: dc.device_code,
        }).toString(),
      });
      const data = await tokenRes.json() as { access_token?: string; error?: string };
      if (data.access_token) { return data.access_token; }
      if (data.error && data.error !== 'authorization_pending' && data.error !== 'slow_down') { break; }
    }
  } catch { /* fall through */ }
  return undefined;
}

/**
 * Creates the app registration (public client with the vscode.dev redirect URI
 * and the delegated Graph permissions), its service principal, and — when the
 * signed-in user is privileged enough — the tenant-wide admin consent grant.
 */
export async function createGraphAppRegistration(
  token: string,
  graphBase: string,
  displayName: string,
  output: vscode.OutputChannel,
): Promise<CreatedGraphApp> {
  const base = graphBase.replace(/\/$/, '');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}/v1.0${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Graph ${method} ${path} failed: ${res.status} ${res.statusText}${text ? ` – ${text.substring(0, 300)}` : ''}`);
    }
    // PATCH returns 204 No Content
    const text = await res.text().catch(() => '');
    return (text ? JSON.parse(text) : {}) as T;
  };

  // 1. Resolve the Graph service principal and the delegated scope ids by value.
  const filter = encodeURIComponent(`appId eq '${GRAPH_RESOURCE_APP_ID}'`);
  const spList = await request<{ value?: Array<{ id?: string; oauth2PermissionScopes?: Array<{ id?: string; value?: string }> }> }>(
    'GET', `/servicePrincipals?$filter=${filter}&$select=id,oauth2PermissionScopes`
  );
  const graphSp = spList.value?.[0];
  if (!graphSp?.id) {
    throw new Error('Microsoft Graph service principal was not found in this tenant.');
  }
  const scopeIds = REQUIRED_DELEGATED_SCOPES.map(value => {
    const scope = (graphSp.oauth2PermissionScopes ?? []).find(s => s.value === value);
    if (!scope?.id) { throw new Error(`Delegated Graph permission "${value}" was not found on the Graph service principal.`); }
    return scope.id;
  });

  // 2. Create the app registration. VS Code's auth may complete at any of
  //    these: the vscode.dev web redirect, the localhost loopback, or — on
  //    Windows — the OS account broker (WAM), whose URI embeds the app's own
  //    client ID and therefore has to be PATCHed on afterwards.
  const app = await request<{ id?: string; appId?: string }>('POST', '/applications', {
    displayName,
    signInAudience: 'AzureADMyOrg',
    isFallbackPublicClient: true,
    publicClient: { redirectUris: ['https://vscode.dev/redirect', 'http://localhost'] },
    requiredResourceAccess: [{
      resourceAppId: GRAPH_RESOURCE_APP_ID,
      resourceAccess: scopeIds.map(id => ({ id, type: 'Scope' })),
    }],
  });
  if (!app.appId || !app.id) {
    throw new Error('Application was created but no appId was returned.');
  }
  await request('PATCH', `/applications/${app.id}`, {
    publicClient: {
      redirectUris: [
        'https://vscode.dev/redirect',
        'http://localhost',
        `ms-appx-web://Microsoft.AAD.BrokerPlugin/${app.appId}`,
      ],
    },
  });
  output.appendLine(`[GraphAppBootstrap] created app registration "${displayName}" (${app.appId})`);

  // 3. Create its service principal (required for the consent grant).
  const sp = await request<{ id?: string }>('POST', '/servicePrincipals', { appId: app.appId });

  // 4. Grant tenant-wide admin consent; not fatal — without it the first
  //    sign-in simply shows the standard consent prompt.
  let consentGranted = false;
  if (sp.id) {
    try {
      await request('POST', '/oauth2PermissionGrants', {
        clientId: sp.id,
        consentType: 'AllPrincipals',
        resourceId: graphSp.id,
        scope: REQUIRED_DELEGATED_SCOPES.join(' '),
      });
      consentGranted = true;
      output.appendLine('[GraphAppBootstrap] tenant-wide admin consent granted');
    } catch (e) {
      output.appendLine(`[GraphAppBootstrap] admin consent grant failed (first sign-in will prompt instead): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { appId: app.appId, consentGranted };
}

/**
 * Searches app registrations by display name (or client ID) using the bootstrap
 * token from acquireBootstrapToken — its Application.ReadWrite.All scope already
 * covers read access, so no separate read-only sign-in is needed to search.
 */
export async function searchGraphApplications(
  token: string,
  graphBase: string,
  query: string,
): Promise<Array<{ appId: string; displayName: string }>> {
  const base = graphBase.replace(/\/$/, '');
  const q = query.trim();
  const filter = q ? buildDirectoryObjectSearchFilter(q) : 'displayName ne null';
  const res = await fetch(`${base}/v1.0/applications?$filter=${encodeURIComponent(filter)}&$top=20&$select=appId,displayName`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Application search failed: ${res.status} ${res.statusText}${text ? ` – ${text.substring(0, 300)}` : ''}`);
  }
  const data = await res.json() as { value?: Array<{ appId?: string; displayName?: string }> };
  return (data.value ?? [])
    .map(a => ({ appId: a.appId ?? '', displayName: a.displayName ?? '' }))
    .filter(a => a.appId);
}
