import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { _testState } from 'vscode';
import { AuthManager } from '../src/authManager.js';

describe('AuthManager', () => {
  beforeEach(() => {
    _testState.config = {};
    _testState.ui = {};
    _testState.messages.info.length = 0;
    _testState.messages.warn.length = 0;
    _testState.messages.error.length = 0;
  });

  it('suppresses silent sign-in after explicit sign-out until sign-in succeeds again', async () => {
    (vscode.authentication as any).getSession = async () => ({
      accessToken: 'token-1',
      account: { label: 'Rodrigo' },
      scopes: ['https://management.azure.com/.default'],
    });

    const auth = new AuthManager({} as vscode.ExtensionContext);

    assert.equal(auth.shouldAttemptSilentSignIn, true);
    assert.equal(await auth.signIn(true), true);
    assert.equal(auth.isSignedIn, true);
    assert.equal(auth.shouldAttemptSilentSignIn, true);

    await auth.signOut();
    assert.equal(auth.isSignedIn, false);
    assert.equal(auth.shouldAttemptSilentSignIn, false);

    assert.equal(await auth.signIn(true), true);
    assert.equal(auth.isSignedIn, true);
    assert.equal(auth.shouldAttemptSilentSignIn, true);
  });

  it('keeps silent sign-in enabled when silent sign-in simply returns no session', async () => {
    (vscode.authentication as any).getSession = async () => undefined;

    const auth = new AuthManager({} as vscode.ExtensionContext);

    assert.equal(await auth.signIn(true), false);
    assert.equal(auth.isSignedIn, false);
    assert.equal(auth.shouldAttemptSilentSignIn, true);
  });

  // Builds a fake JWT whose payload carries the given tid claim.
  const tokenForTenant = (tid: string) =>
    `h.${Buffer.from(JSON.stringify({ tid })).toString('base64url')}.s`;

  it('requests Graph tokens through VS Code auth with the PnP app id and tenant', async () => {
    const calls: Array<{ scopes: string[]; opts: Record<string, unknown> }> = [];
    (vscode.authentication as any).getSession = async (_p: string, scopes: string[], opts: Record<string, unknown>) => {
      calls.push({ scopes, opts });
      return { accessToken: tokenForTenant('tenant-x'), account: { label: 'u' }, scopes };
    };

    const auth = new AuthManager({} as vscode.ExtensionContext);
    auth.setPnpAppId('app-123');

    const token = await auth.getGraphToken('tenant-x');
    assert.equal(token, tokenForTenant('tenant-x'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.silent, true);
    const scopes = calls[0].scopes;
    assert.ok(scopes.includes('VSCODE_CLIENT_ID:app-123'));
    assert.ok(scopes.includes('VSCODE_TENANT:tenant-x'));
    assert.ok(scopes.includes('offline_access'));
    assert.ok(scopes.includes('https://graph.microsoft.com/Application.ReadWrite.All'));
    assert.ok(scopes.includes('https://graph.microsoft.com/AppRoleAssignment.ReadWrite.All'));
    assert.ok(scopes.includes('https://graph.microsoft.com/DelegatedPermissionGrant.ReadWrite.All'));
    assert.ok(scopes.includes('https://graph.microsoft.com/Directory.Read.All'));
  });

  it('falls back to /.default with the tenant when no PnP app id is configured', async () => {
    const calls: Array<string[]> = [];
    (vscode.authentication as any).getSession = async (_p: string, scopes: string[]) => {
      calls.push(scopes);
      return { accessToken: 'default-token', account: { label: 'u' }, scopes };
    };

    const auth = new AuthManager({} as vscode.ExtensionContext);

    const token = await auth.getGraphToken('tenant-y');
    assert.equal(token, 'default-token');
    const scopes = calls.at(-1) ?? [];
    assert.ok(scopes.includes('https://graph.microsoft.com/.default'));
    assert.ok(scopes.includes('VSCODE_TENANT:tenant-y'));
  });

  it('re-prompts with the account picker when interactive auth fails for the tenant', async () => {
    const calls: Array<Record<string, unknown>> = [];
    (vscode.authentication as any).getSession = async (_p: string, scopes: string[], opts: Record<string, unknown>) => {
      calls.push(opts);
      if (opts.silent) { return undefined; }
      if (opts.clearSessionPreference) {
        return { accessToken: tokenForTenant('tenant-z'), account: { label: 'u' }, scopes };
      }
      throw new Error('wrong account');
    };

    const auth = new AuthManager({} as vscode.ExtensionContext);
    auth.setPnpAppId('app-123');

    const token = await auth.getGraphToken('tenant-z');
    assert.equal(token, tokenForTenant('tenant-z'));
    assert.equal(calls.length, 3);
    assert.equal(calls[2].clearSessionPreference, true);
  });

  it('fails with app-registration guidance (and no az instructions) when no token is available', async () => {
    (vscode.authentication as any).getSession = async () => undefined;

    const auth = new AuthManager({} as vscode.ExtensionContext);
    auth.setPnpAppId('app-123');

    // Hide the Azure CLI so the ARM fallback inside acquireAccessToken cannot mint a real token.
    const savedPath = process.env.PATH;
    process.env.PATH = '';
    try {
      await assert.rejects(
        () => auth.getGraphToken('tenant-x'),
        (err: Error) => {
          assert.ok(err.message.includes('vscode.dev/redirect'));
          assert.ok(err.message.includes('PnP App ID'));
          assert.ok(!err.message.includes('az '));
          return true;
        }
      );
    } finally {
      process.env.PATH = savedPath;
    }
  });
});
