import type { AzureAutomationAccount } from './azureService';

// ── Well-known API identifiers ────────────────────────────────────────────────

export type KnownApi = 'graph' | 'sharepoint' | 'azure';
/** Tabs of the add-permission slide-over: known APIs plus Azure RBAC roles. */
export type AddPanelTab = KnownApi | 'rbac';
export type PermissionKind = 'delegated' | 'application';

export const KNOWN_API_APP_IDS: Record<KnownApi, string> = {
  graph:      '00000003-0000-0000-c000-000000000000', // Microsoft Graph
  sharepoint: '00000003-0000-0ff1-ce00-000000000000', // SharePoint Online
  azure:      '797f4846-ba00-4fd7-ba43-dac1f8f63013', // Azure Service Management
};

export const KNOWN_API_LABELS: Record<KnownApi, string> = {
  graph:      'Microsoft Graph',
  sharepoint: 'SharePoint Online',
  azure:      'Azure Service Management',
};

// ── Domain objects ────────────────────────────────────────────────────────────

export interface AppSearchResult {
  /** Graph object ID (application or service principal) */
  id: string;
  appId: string;
  displayName: string;
  /** 'application' = app registration, 'servicePrincipal' = enterprise app / managed identity */
  kind: 'application' | 'servicePrincipal';
  servicePrincipalType?: string;
}

export interface RequiredResourceAccess {
  resourceAppId: string;
  resourceAccess: Array<{ id: string; type: string }>;
}

export interface ConfiguredPermission {
  id: string;
  value: string;
  displayName: string;
  description: string;
  type: 'Scope' | 'Role';   // Delegated = Scope, Application = Role
  resourceAppId: string;
  resourceDisplayName: string;
  adminConsentRequired?: boolean;
}

export interface PermissionEntry {
  id: string;
  value: string;
  displayName: string;
  description: string;
  adminConsentRequired?: boolean;
}

export interface ApiPermissions {
  delegated: PermissionEntry[];
  application: PermissionEntry[];
}

// ── Azure RBAC (role assignments on subscription / resource groups) ──────────

export interface RbacRoleEntry {
  /** Full ARM role definition id (/subscriptions/…/roleDefinitions/<guid>) */
  id: string;
  roleName: string;
  description: string;
}

export type RbacRoleCategory = 'job' | 'privileged';

/**
 * Built-in roles the portal classifies as "Privileged administrator roles"
 * (grant the ability to manage access itself). Role-definition GUIDs are
 * identical in every tenant.
 */
export const PRIVILEGED_ROLE_DEFINITION_IDS = new Set([
  '8e3af657-a8ff-443c-a75c-2fe8c4bcb635', // Owner
  'b24988ac-6180-42a0-ab88-20f7382dd24c', // Contributor
  '18d7d88d-d35e-4fb5-a5c3-7773c20a72d9', // User Access Administrator
  'f58310d9-a9f6-439a-9e8d-f62e7b41a168', // Role Based Access Control Administrator
  '76cc9ee4-d5d3-4a45-a930-26add3d73475', // Access Review Operator Service Role
]);

export function isPrivilegedRole(roleDefinitionId: string): boolean {
  const guid = roleDefinitionId.split('/').pop()?.toLowerCase() ?? '';
  return PRIVILEGED_ROLE_DEFINITION_IDS.has(guid);
}

export interface RbacPanelState {
  loading: boolean;
  error?: string;
  resourceGroups: string[];
  /** '' = entire subscription, otherwise a resource group name */
  scope: string;
  /** Portal-style grouping: job function vs privileged administrator roles */
  category: RbacRoleCategory;
  roles: RbacRoleEntry[];
  pendingRoleIds: string[];
}

// ── Panel state ───────────────────────────────────────────────────────────────

export interface AppPermissionsPanelState {
  account: AzureAutomationAccount;

  // Identity pre-fill
  identityPrincipalId: string;
  identityAppId: string;      // derived from principalId via Graph
  identityLoading: boolean;

  // Search view
  searchQuery: string;
  searchResults: AppSearchResult[];
  searchLoading: boolean;
  searchError?: string;
  /** True when the error came from the built-in VS Code app lacking directory permissions — offers the create-app action. */
  searchErrorCanCreateApp?: boolean;

  // Detail view (null = search view is active)
  selectedApp: SelectedAppState | null;

  // Add-permissions slide-over
  addPanel: AddPanelState | null;
}

export interface FederatedCredential {
  id: string;
  name: string;
  issuer: string;
  subject: string;
  audiences: string[];
}

export interface RoleAssignmentEntry {
  /** Full ARM id of the assignment (used for deletion) */
  id: string;
  roleName: string;
  roleDefinitionId: string;
  scope: string;
  privileged: boolean;
}

export interface SelectedAppState {
  id: string;
  appId: string;
  displayName: string;
  kind: 'application' | 'servicePrincipal';
  servicePrincipalType?: string;
  /** Object ID of the backing app registration (set when kind = servicePrincipal and the app exists in this tenant). */
  linkedAppObjectId?: string;
  permissions: ConfiguredPermission[];
  loading: boolean;
  error?: string;
  saving: boolean;
  saveError?: string;
  // Federated identity credentials — only when the app has a registration in this tenant
  fedCreds: FederatedCredential[];
  fedCredsLoading: boolean;
  fedCredsError?: string;
  // Azure RBAC role assignments of the app's service principal (in this subscription)
  roleAssignments: RoleAssignmentEntry[];
  roleAssignmentsLoading: boolean;
  roleAssignmentsError?: string;
}

export interface AddPanelState {
  appObjectId: string;         // object ID of the application being edited
  servicePrincipalId?: string; // object ID when editing direct service principal permissions
  allowDelegated: boolean;
  currentRequiredAccess: RequiredResourceAccess[];
  currentPermissionIds: string[];
  tab: AddPanelTab;
  kind: PermissionKind;
  search: string;
  pendingSelections: Partial<Record<KnownApi, Partial<Record<PermissionKind, string[]>>>>;
  // per-API permissions cache (undefined = not yet loaded)
  cache: Partial<Record<KnownApi, ApiPermissions>>;
  /** Azure RBAC tab state (loaded on first visit) */
  rbac?: RbacPanelState;
  loading: boolean;
  error?: string;
  saving: boolean;
  saveError?: string;
}

// ── Messages (webview → host) ─────────────────────────────────────────────────

export type AppPermissionsMessage =
  | { type: 'search'; query: string }
  | { type: 'selectApp'; id: string; appId: string; displayName: string; kind: 'application' | 'servicePrincipal'; servicePrincipalType?: string }
  | { type: 'backToSearch' }
  | { type: 'removePermission'; resourceAppId: string; permissionId: string }
  | { type: 'removeAllPermissions' }
  | { type: 'showAddPanel' }
  | { type: 'closeAddPanel' }
  | { type: 'addPanelSwitchTab'; tab: AddPanelTab }
  | { type: 'addPanelSwitchKind'; kind: PermissionKind }
  | { type: 'addPanelSearch'; query: string }
  | { type: 'addPanelTogglePermission'; permissionId: string; checked: boolean }
  | { type: 'rbacSelectScope'; scope: string }
  | { type: 'rbacSelectCategory'; category: RbacRoleCategory }
  | { type: 'rbacToggleRole'; roleId: string; checked: boolean }
  | { type: 'addPermissions' }
  | { type: 'createGraphApp' }
  | { type: 'createAppRegistration' }
  | { type: 'addFedCred' }
  | { type: 'removeFedCred'; id: string }
  | { type: 'removeRoleAssignment'; id: string }
  | { type: 'refresh' };

// ── Utilities ─────────────────────────────────────────────────────────────────

export function esc(s: string | undefined | null): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
