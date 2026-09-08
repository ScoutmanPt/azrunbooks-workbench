import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';
import type { TokenCredential, AccessToken } from '@azure/core-auth';
import { AzureCloudName, CLOUD_CONFIG } from './cloudConfig';


/**
 * TokenCredential implementation backed by vscode.authentication.getSession.
 * No dependency on @azure/identity or any Azure extension.
 */
/** Extracts the tenant id (tid claim) from a JWT access token. */
function decodeTid(token: string): string | undefined {
  try {
    const parts = token.split('.');
    if (parts.length < 2) { return undefined; }
    const pad = parts[1].length % 4 === 0 ? '' : '='.repeat(4 - (parts[1].length % 4));
    const decoded = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
    return (JSON.parse(decoded) as Record<string, unknown>).tid as string | undefined;
  } catch {
    return undefined;
  }
}

class VsCodeSessionCredential implements TokenCredential {
  constructor(private readonly getTokenValue: (scopes: string | string[]) => Promise<string | undefined>) {}

  async getToken(scopes: string | string[]): Promise<AccessToken | null> {
    const token = await this.getTokenValue(scopes);
    if (!token) { return null; }
    return {
      token,
      expiresOnTimestamp: Date.now() + 55 * 60 * 1000,
    };
  }
}

/**
 * AuthManager handles Azure authentication via VS Code's native auth API
 * (MSAL under the hood). No dependency on the deprecated Azure Account extension.
 *
 * Uses vscode.authentication.getSession which leverages the built-in
 * Microsoft auth provider - the same mechanism used by the Bicep, Functions,
 * and Azure Resources extensions.
 */
export class AuthManager {
  private _session: vscode.AuthenticationSession | undefined;
  private _suppressSilentSignIn = false;
  private _pnpAppId: string | undefined;
  private readonly _onDidSignInChange = new vscode.EventEmitter<boolean>();
  readonly onDidSignInChange = this._onDidSignInChange.event;

  constructor(_context: vscode.ExtensionContext) {}

  get isSignedIn(): boolean {
    return this._session !== undefined;
  }

  get accountName(): string {
    return this._session?.account.label ?? '';
  }

  get scopes(): readonly string[] {
    return this._session?.scopes ?? [];
  }

  get shouldAttemptSilentSignIn(): boolean {
    return !this._suppressSilentSignIn;
  }

  /**
   * Returns a TokenCredential backed by the current VS Code auth session.
   * Compatible with both Track 1 (@azure/ms-rest-js) and Track 2 SDK clients.
   */
  getCredential(): TokenCredential {
    return new VsCodeSessionCredential((scopes) => this.acquireAccessToken(scopes, true));
  }

  async signIn(silent = false): Promise<boolean> {
    try {
      this._session = await this.getSessionForScopes(this.defaultScopes, silent);

      if (this._session) {
        this._suppressSilentSignIn = false;
        this._onDidSignInChange.fire(true);
        return true;
      }
      return false;
    } catch (err) {
      if (!silent) {
        void vscode.window.showErrorMessage(`Sign-in failed: ${String(err)}`);
      }
      return false;
    }
  }

  async signOut(): Promise<void> {
    this._session = undefined;
    this._suppressSilentSignIn = true;
    this._onDidSignInChange.fire(false);
    void vscode.window.showInformationMessage('Signed out of Azure Runbooks Workbench.');
  }

  async selectCloud(): Promise<void> {
    const items = Object.values(CLOUD_CONFIG).map(c => ({
      label: c.displayName,
      description: c.name,
      cloud: c.name as AzureCloudName,
    }));

    const current = this.getCloudName();
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Select Azure Cloud Environment',
      placeHolder: `Current: ${CLOUD_CONFIG[current].displayName}`,
    });

    if (picked && picked.cloud !== current) {
      const config = vscode.workspace.getConfiguration('runbookWorkbench');
      await config.update('cloud', picked.cloud, vscode.ConfigurationTarget.Global);
      // Force a new sign-in after cloud change
      this._session = undefined;
      this._suppressSilentSignIn = true;
      this._onDidSignInChange.fire(false);
      void vscode.window.showInformationMessage(
        `Cloud changed to ${picked.label}. Please sign in again.`
      );
    }
  }

  getCloudName(): AzureCloudName {
    const config = vscode.workspace.getConfiguration('runbookWorkbench');
    return (config.get<AzureCloudName>('cloud') ?? 'AzureCloud');
  }

  getResourceManagerEndpoint(): string {
    return CLOUD_CONFIG[this.getCloudName()].resourceManagerEndpoint;
  }

  getGraphEndpoint(): string {
    return CLOUD_CONFIG[this.getCloudName()].graphEndpoint;
  }

  getBlobEndpointBase(storageAccountName: string): string {
    const suffix = CLOUD_CONFIG[this.getCloudName()].blobEndpointSuffix;
    return `https://${storageAccountName}${suffix}`;
  }

  /** Returns a Bearer token scoped to Microsoft Graph.
   *
   * All Graph tokens come from VS Code's Microsoft auth provider. The built-in
   * VS Code app cannot hold directory permissions (first-party preauthorization,
   * AADSTS65002), so directory work uses the user's own app registration (the
   * PnP App ID) via the provider's VSCODE_CLIENT_ID / VSCODE_TENANT scope
   * modifiers. That app registration needs the redirect URI
   * https://vscode.dev/redirect under "Mobile and desktop applications".
   */
  setPnpAppId(id: string): void { this._pnpAppId = id || undefined; }

  async getGraphToken(tenantId?: string): Promise<string> {
    const base = CLOUD_CONFIG[this.getCloudName()].graphEndpoint;
    const tenant = tenantId ?? this.getTenantIdFromSession();

    // 1. Preferred: the user's Graph client app through VS Code auth.
    if (this._pnpAppId) {
      const scopes = [
        `VSCODE_CLIENT_ID:${this._pnpAppId}`,
        `VSCODE_TENANT:${tenant ?? 'common'}`,
        'offline_access',
        `${base}/Application.ReadWrite.All`,
        `${base}/AppRoleAssignment.ReadWrite.All`,
        `${base}/DelegatedPermissionGrant.ReadWrite.All`,
        `${base}/Directory.Read.All`,
      ];
      const token = await this.getGraphSessionToken(scopes, tenant);
      if (token) { return token; }
    }

    // 2. Fallback: /.default on the VS Code app — works only if admin pre-consented.
    const token = await this.acquireAccessToken(
      [`${base}/.default`, ...(tenant ? [`VSCODE_TENANT:${tenant}`] : [])], false
    );
    if (token) { return token; }

    throw new Error(
      'Unable to acquire a Microsoft Graph token with directory permissions. ' +
      'Create an Entra app registration with redirect URI https://vscode.dev/redirect under ' +
      '"Mobile and desktop applications", grant it the required delegated Graph permissions, ' +
      'and set its client ID as the PnP App ID. An administrator may need to consent.'
    );
  }

  /**
   * Acquires a Graph session, preferring silent auth, then interactive; if the
   * resulting account is not in the expected tenant (guest scenarios, multiple
   * signed-in accounts), re-prompts with the account picker.
   */
  private async getGraphSessionToken(scopes: string[], expectedTenant?: string): Promise<string | undefined> {
    const tenantMatches = (session: vscode.AuthenticationSession | undefined): session is vscode.AuthenticationSession =>
      !!session?.accessToken && (!expectedTenant || decodeTid(session.accessToken) === expectedTenant);

    try {
      const silent = await vscode.authentication.getSession('microsoft', scopes, { silent: true });
      if (tenantMatches(silent)) { return silent.accessToken; }
    } catch { /* fall through to interactive */ }

    try {
      const session = await vscode.authentication.getSession('microsoft', scopes, { createIfNone: true });
      if (tenantMatches(session)) { return session.accessToken; }
    } catch { /* fall through to account picker */ }

    // Wrong account for the tenant, or auth failed — let the user pick another account.
    try {
      const session = await vscode.authentication.getSession('microsoft', scopes, {
        createIfNone: true,
        clearSessionPreference: true,
      });
      if (session?.accessToken) { return session.accessToken; }
    } catch { /* surfaced by caller */ }
    return undefined;
  }

  private getTenantIdFromSession(): string | undefined {
    // Try to extract from the current ARM session JWT (tid claim).
    const token = this._session?.accessToken;
    const tid = token ? decodeTid(token) : undefined;
    if (tid) { return tid; }
    // Fallback: ask the Azure CLI.
    try {
      const result = execFileSync('az', ['account', 'show', '--query', 'tenantId', '-o', 'tsv'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return result || undefined;
    } catch {}
    return undefined;
  }

  /** Returns the raw Bearer token for direct REST calls. */
  async getAccessToken(): Promise<string> {
    const token = await this.acquireAccessToken(this.defaultScopes, false);
    if (token) { return token; }
    throw new Error('Unable to acquire an Azure Resource Manager access token. Sign in with Azure in VS Code or run "az login".');
  }

  dispose(): void {
    this._onDidSignInChange.dispose();
  }

  private get defaultScopes(): string[] {
    const cloud = this.getCloudName();
    const endpoints = CLOUD_CONFIG[cloud];
    return [endpoints.audience, 'offline_access'];
  }

  private async acquireAccessToken(scopes: string | string[], silent: boolean): Promise<string | undefined> {
    const normalizedScopes = Array.isArray(scopes) ? scopes : [scopes];

    const session = await this.getSessionForScopes(normalizedScopes, silent);
    if (session?.accessToken) {
      this._session = session;
      this._suppressSilentSignIn = false;
      return session.accessToken;
    }

    const cliToken = this.getAzureCliAccessToken(this.scopeToResource(normalizedScopes));
    if (cliToken) { return cliToken; }

    return undefined;
  }

  private async getSessionForScopes(scopes: string[], silent: boolean): Promise<vscode.AuthenticationSession | undefined> {
    try {
      return await vscode.authentication.getSession(
        'microsoft',
        scopes,
        { createIfNone: !silent, silent }
      );
    } catch (err) {
      const message = String(err);
      // The built-in Microsoft auth provider does not always issue ARM tokens
      // for arbitrary scopes; fall back to Azure CLI in that case.
      if (message.includes('token for scope')) {
        return undefined;
      }
      if (!silent) {
        throw err;
      }
      return undefined;
    }
  }

  private scopeToResource(scopes: string[]): string {
    const first = scopes[0] ?? CLOUD_CONFIG[this.getCloudName()].resourceManagerEndpoint;
    return first.replace(/\/\.default$/, '').replace(/\/$/, '');
  }

  private getAzureCliAccessToken(resource: string): string | undefined {
    try {
      const token = execFileSync(
        'az',
        ['account', 'get-access-token', '--resource', resource, '--query', 'accessToken', '-o', 'tsv'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim();
      return token || undefined;
    } catch {
      return undefined;
    }
  }
}
