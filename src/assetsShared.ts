import type { AzureAutomationAccount } from './azureService';

// ── Tab identifier ────────────────────────────────────────────────────────────

export type AssetTab = 'variables' | 'credentials' | 'connections' | 'certificates' | 'modules' | 'runtimeEnvironments';

// ── State shapes ──────────────────────────────────────────────────────────────

export interface TabState<T> {
  items: T[];
  loading: boolean;
  error?: string;
}

export interface AssetFormState {
  open: boolean;
  mode: 'new' | 'edit';
  tab: AssetTab;
  loading: boolean;
  error?: string;
  editName?: string;
  prefill?: Record<string, unknown>;
}

export interface ModuleItem {
  name: string;
  version: string;
  source: AssetSource;
  isGlobal?: boolean;          // true = Azure's own preloaded/built-in module (azure-source only)
  provisioningState?: string;  // azure only
  inLocal?: boolean;           // true = present in the local debug cache (.settings/cache/modules)
  inAzure?: boolean;           // true = present (imported) in this Automation Account
}

export interface RuntimeEnvironmentItem {
  name: string;
  language?: string;
  version?: string;
  description?: string;
  provisioningState?: string;
  defaultPackages?: Record<string, string>;
  source?: AssetSource;
  inLocal?: boolean;
  inAzure?: boolean;
}

export interface AssetsPanelState {
  account: AzureAutomationAccount;
  activeTab: AssetTab;
  variables: TabState<VariableItem>;
  credentials: TabState<CredentialItem>;
  connections: TabState<ConnectionItem>;
  certificates: TabState<CertificateItem>;
  modules: TabState<ModuleItem>;
  runtimeEnvironments: TabState<RuntimeEnvironmentItem>;
  form: AssetFormState;
}

// ── Per-tab item shapes ───────────────────────────────────────────────────────

export type VariableType = 'String' | 'Integer' | 'Boolean' | 'DateTime';

export interface VariableItem {
  name: string;
  value: string | undefined;
  isEncrypted: boolean;
  description?: string;
  source?: AssetSource;
  inLocal?: boolean;
  inAzure?: boolean;
}

export interface CredentialItem {
  name: string;
  userName: string | undefined;
  description?: string;
  source?: AssetSource;
  inLocal?: boolean;
  inAzure?: boolean;
}

export interface ConnectionItem {
  name: string;
  connectionType: string | undefined;
  description?: string;
  source?: AssetSource;
  inLocal?: boolean;
  inAzure?: boolean;
}

export interface CertificateItem {
  name: string;
  thumbprint: string | undefined;
  expiryTime: string | undefined;
  description?: string;
  isExportable: boolean;
  source?: AssetSource;
  inLocal?: boolean;
  inAzure?: boolean;
}

export type AssetSource = 'local' | 'azure' | 'both';
export type AssetCreateTarget = 'auto' | 'local' | 'azure';

// ── Message types (webview → extension host) ──────────────────────────────────

export type AssetsPanelMessage =
  | { type: 'switchTab'; tab: AssetTab }
  | { type: 'refresh' }
  | { type: 'showNewForm'; tab: AssetTab }
  | { type: 'showEditForm'; tab: AssetTab; name: string }
  | { type: 'cancelForm' }
  | { type: 'submitVariableForm';            formData: VariableFormData }
  | { type: 'submitCredentialForm';          formData: CredentialFormData }
  | { type: 'submitConnectionForm';          formData: ConnectionFormData }
  | { type: 'submitCertificateForm';         formData: CertificateFormData }
  | { type: 'browseCertificateFile';         current: { name: string; isExportable: boolean; description: string } }
  | { type: 'submitRuntimeEnvironmentForm';  formData: RuntimeEnvironmentFormData }
  | { type: 'deleteSelected'; tab: AssetTab; names: string[] }
  | { type: 'syncTab'; tab: AssetTab; runtimeEnvironment?: string }
  | { type: 'exportCsv' }
  | { type: 'exportHtml' }
  | { type: 'exportPdf' }
  | { type: 'exportMd' }
  | { type: 'moduleAction'; action: 'installGallery' | 'importLocal' | 'deployToAzure' | 'uninstallLocal' | 'removeFromAzure'; moduleName?: string; target?: AssetCreateTarget; runtimeEnvironment?: string }
  | { type: 'runtimeEnvironmentAction'; action: 'create' | 'editPackages'; name?: string };

// ── Per-tab form data ─────────────────────────────────────────────────────────

export interface VariableFormData {
  name: string;
  value: string;
  type: VariableType;
  isEncrypted: boolean;
  description: string;
  target?: AssetCreateTarget;
}

export interface CredentialFormData {
  name: string;
  userName: string;
  password: string;
  description: string;
  target?: AssetCreateTarget;
}

export interface ConnectionFormData {
  name: string;
  connectionType: string;
  description: string;
  fieldKeys: string[];
  fieldValues: string[];
  target?: AssetCreateTarget;
}

export interface CertificateFormData {
  name: string;
  base64Value: string;
  isExportable: boolean;
  description: string;
  password: string;
}

export interface RuntimeEnvironmentFormData {
  name: string;
  language: string;
  version: string;
  description: string;
  target: AssetCreateTarget;
  packageKeys: string[];
  packageVersions: string[];
}

// ── Supported runtime versions (single source of truth) ──────────────────────

export const SUPPORTED_RUNTIME_VERSIONS: Record<string, string[]> = {
  PowerShell: ['7.6', '7.4', '7.2', '5.1'],
  Python:     ['3.10', '3.8'],
};

/**
 * Version choices for a runtime language. Azure exposes no API that lists the
 * supported runtime versions (the portal hardcodes its dropdown too), so we
 * merge the known baseline above with versions observed on the account's
 * existing runtime environments. New Azure runtimes then appear here as soon
 * as any environment on the account uses one, even before the extension is
 * updated. Sorted newest first, matching the portal.
 */
export function runtimeVersionChoices(
  language: string,
  existingEnvironments?: Array<{ language?: string; version?: string }>
): string[] {
  const versions = new Set(SUPPORTED_RUNTIME_VERSIONS[language] ?? []);
  for (const env of existingEnvironments ?? []) {
    if (env.version && (env.language ?? '').toLowerCase() === language.toLowerCase()) {
      versions.add(env.version);
    }
  }
  const parts = (v: string) => v.split(/[^0-9]+/).filter(Boolean).map(Number);
  return [...versions].sort((a, b) => {
    const pa = parts(a);
    const pb = parts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
      if (diff !== 0) { return diff; }
    }
    return 0;
  });
}

// ── Utilities ─────────────────────────────────────────────────────────────────

export function esc(s: string | undefined | null): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function csvEsc(s: string): string {
  if (/[",\n]/.test(s)) { return '"' + s.replace(/"/g, '""') + '"'; }
  return s;
}

export function formatDt(iso: string | undefined | null): string {
  if (!iso) { return ''; }
  try { return new Date(iso).toLocaleString(); } catch { return iso; }
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) { return e.message; }
  return String(e);
}

export function isAzureResourceNotFoundError(e: unknown): boolean {
  const msg = errMsg(e).toLowerCase();
  return msg.includes('404')
    || msg.includes('resourcenotfound')
    || msg.includes('resource not found')
    || msg.includes('could not be found')
    || msg.includes('was not found');
}

export function renderCreateTargetField(target: string = 'auto'): string {
  return `
    <div class="form-field">
      <label class="form-label required">Create In</label>
      <select class="form-input" id="f-target">
        <option value="auto"${target === 'auto' ? ' selected' : ''}>Auto - Azure if available, otherwise local</option>
        <option value="local"${target === 'local' ? ' selected' : ''}>Local manifest only</option>
        <option value="azure"${target === 'azure' ? ' selected' : ''}>Azure only</option>
      </select>
    </div>`;
}

// ── Shared toolbar HTML ───────────────────────────────────────────────────────

export function renderTabToolbar(tab: AssetTab): string {
  return `
    <div class="pane-toolbar">
      <input class="search-box" id="search-${tab}" type="text" placeholder="Search ${tab}…" />
      <button class="btn btn-primary" id="btn-new-${tab}">+ New</button>
      <button class="btn btn-secondary" id="btn-sync-${tab}">Sync</button>
      <button class="btn btn-danger" id="btn-delete-${tab}">Delete</button>
    </div>`;
}
