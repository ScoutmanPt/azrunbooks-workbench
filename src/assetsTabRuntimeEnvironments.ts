import * as fs from 'fs';
import * as path from 'path';
import type { AzureAutomationAccount, AzureService } from './azureService';
import type { TabState, RuntimeEnvironmentItem } from './assetsShared';
import { esc, errMsg, isAzureResourceNotFoundError, renderTabToolbar, runtimeVersionChoices, SUPPORTED_RUNTIME_VERSIONS } from './assetsShared';
import type { WorkspaceManager } from './workspaceManager';

const RUNTIME_VERSIONS = SUPPORTED_RUNTIME_VERSIONS;

export async function loadRuntimeEnvironments(
  azure: AzureService,
  account: AzureAutomationAccount,
  workspace?: WorkspaceManager
): Promise<TabState<RuntimeEnvironmentItem>> {
  const localItems = workspace ? readLocalRuntimeEnvironments(workspace, account.name) : [];
  try {
    const azureItems = await azure.listRuntimeEnvironments(account.subscriptionId, account.resourceGroupName, account.name);
    const localByName = new Map(localItems.map(item => [item.name.toLowerCase(), item]));
    const merged = new Map<string, RuntimeEnvironmentItem>();

    for (const item of localItems) {
      merged.set(item.name.toLowerCase(), item);
    }

    for (const item of azureItems) {
      const key = item.name.toLowerCase();
      const local = localByName.get(key);
      merged.set(key, {
        name: item.name,
        language: item.language ?? local?.language,
        version: item.version ?? local?.version,
        description: item.description ?? local?.description,
        provisioningState: item.provisioningState,
        defaultPackages: item.defaultPackages ?? local?.defaultPackages,
        source: local ? 'both' : 'azure',
        inLocal: Boolean(local),
        inAzure: true,
      });
    }

    const items = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return {
      items,
      loading: false,
    };
  } catch (e) {
    if (localItems.length > 0 || isAzureResourceNotFoundError(e)) {
      return { items: localItems, loading: false };
    }
    return { items: [], loading: false, error: errMsg(e) };
  }
}

function runtimeManifestPath(workspace: WorkspaceManager, accountName: string): string {
  return path.join(workspace.accountDirForAccount(accountName), 'pipelines', 'jsons', `runtimeEnvironments.${accountName}.json`);
}

function normalizeRuntimeEnvironment(item: Partial<RuntimeEnvironmentItem> & { name?: string }): RuntimeEnvironmentItem | undefined {
  const name = item.name?.trim();
  if (!name) { return undefined; }
  return {
    name,
    language: item.language,
    version: item.version,
    description: item.description,
    provisioningState: item.provisioningState,
    defaultPackages: item.defaultPackages,
    source: 'local',
    inLocal: true,
    inAzure: false,
  };
}

export function readLocalRuntimeEnvironments(workspace: WorkspaceManager, accountName: string): RuntimeEnvironmentItem[] {
  const manifestPath = runtimeManifestPath(workspace, accountName);
  if (!fs.existsSync(manifestPath)) { return []; }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      runtimeEnvironments?: Array<Partial<RuntimeEnvironmentItem> & { name?: string }>;
    };
    return (parsed.runtimeEnvironments ?? [])
      .map(normalizeRuntimeEnvironment)
      .filter((item): item is RuntimeEnvironmentItem => Boolean(item))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  } catch {
    return [];
  }
}

export function upsertLocalRuntimeEnvironment(
  workspace: WorkspaceManager,
  accountName: string,
  item: RuntimeEnvironmentItem
): void {
  const manifestPath = runtimeManifestPath(workspace, accountName);
  const existing = readLocalRuntimeEnvironments(workspace, accountName);
  const key = item.name.toLowerCase();
  const next = [
    ...existing.filter(env => env.name.toLowerCase() !== key),
    { ...item, source: undefined, inLocal: undefined, inAzure: undefined, provisioningState: undefined },
  ].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ runtimeEnvironments: next }, null, 2) + '\n', 'utf8');
}

export function removeLocalRuntimeEnvironment(
  workspace: WorkspaceManager,
  accountName: string,
  name: string
): void {
  const manifestPath = runtimeManifestPath(workspace, accountName);
  if (!fs.existsSync(manifestPath)) { return; }
  const next = readLocalRuntimeEnvironments(workspace, accountName)
    .filter(env => env.name.toLowerCase() !== name.toLowerCase())
    .map(env => ({ ...env, source: undefined, inLocal: undefined, inAzure: undefined }));
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ runtimeEnvironments: next }, null, 2) + '\n', 'utf8');
}

export function renderRuntimeEnvironmentsPane(state: TabState<RuntimeEnvironmentItem>): string {
  if (state.loading) { return '<div class="loading-state">Loading runtime environments…</div>'; }
  if (state.error)   { return `<div class="error-state">${esc(state.error)}</div>`; }

  const intro = `
    <div class="asset-note">
      Runtime Environments define the execution runtime and default packages used by newer Azure Automation runbooks.
      imported modules remain in the <strong>Modules</strong> tab.
    </div>`;

  const rows = state.items.length === 0
    ? '<div class="empty-state">No runtime environments found. Use New to create one.</div>'
    : state.items.map(item => {
        const packages = item.defaultPackages && Object.keys(item.defaultPackages).length > 0
          ? Object.entries(item.defaultPackages).map(([name, version]) => `${name}@${version}`).join(', ')
          : '';
        const source = item.source ?? (item.inLocal && item.inAzure ? 'both' : item.inLocal ? 'local' : 'azure');
        const sourceBadge = source === 'local'
          ? `<span class="cell-tag mod-local" title="Exists only in the local pipeline manifest">Local only</span>`
          : source === 'both'
            ? `<span class="cell-tag mod-both" title="Exists in the local pipeline manifest and in Azure">Local + Azure</span>`
            : `<span class="cell-tag mod-azure" title="Exists in Azure">Azure</span>`;
        return `
        <div class="grid-row cols-runtimes" data-tab="runtimeEnvironments" data-name="${esc(item.name)}" data-search="${esc([
          item.name,
          item.language,
          item.version,
          item.description,
          item.provisioningState,
          source,
          packages,
        ].filter(Boolean).join(' ').toLowerCase())}">
          <div class="cb-col"><input class="row-cb" type="checkbox" value="${esc(item.name)}" /></div>
          <div class="cell cell-name">${esc(item.name)}</div>
          <div class="cell cell-muted">${esc([item.language, item.version].filter(Boolean).join(' '))}</div>
          <div class="cell cell-muted">${esc(packages || item.description || '')}</div>
          <div class="cell">${sourceBadge}</div>
          <div class="cell">${item.provisioningState ? `<span class="cell-tag">${esc(item.provisioningState)}</span>` : ''}</div>
        </div>`;
      }).join('');

  return `
    ${renderTabToolbar('runtimeEnvironments')}
    ${intro}
    <div class="grid-container">
      <div class="grid-header cols-runtimes">
        <div class="cell"><input id="sel-all-runtimeEnvironments" type="checkbox" /></div>
        <div class="cell">Name</div>
        <div class="cell">Runtime</div>
        <div class="cell">Packages / Description</div>
        <div class="cell">Source</div>
        <div class="cell">State</div>
      </div>
      ${rows}
    </div>`;
}

// ── Form rendering ────────────────────────────────────────────────────────────

export function renderRuntimeEnvironmentsFormBody(
  prefill: Record<string, unknown>,
  existingItems?: RuntimeEnvironmentItem[]
): string {
  const name     = esc(String(prefill['name']        ?? ''));
  const language = esc(String(prefill['language']    ?? ''));
  const version  = esc(String(prefill['version']     ?? ''));
  const desc     = esc(String(prefill['description'] ?? ''));
  const target   = String(prefill['target']          ?? 'auto');

  // Normalise package map from either source (prefill arrays on error-restore, or Record on edit)
  let pkgMap: Record<string, string> = {};
  if (prefill['defaultPackages'] && !Array.isArray(prefill['defaultPackages'])) {
    pkgMap = prefill['defaultPackages'] as Record<string, string>;
  } else if (Array.isArray(prefill['packageKeys'])) {
    const keys = prefill['packageKeys'] as string[];
    const vers = Array.isArray(prefill['packageVersions']) ? prefill['packageVersions'] as string[] : [];
    keys.forEach((k, i) => { if (k) { pkgMap[k] = vers[i] ?? ''; } });
  }

  const allLanguages = Object.keys(RUNTIME_VERSIONS);

  // Render version options for the currently selected language (or all, hidden).
  // Baseline versions merged with those seen on the account's environments.
  const versionSections = allLanguages.map(lang => {
    const versions = runtimeVersionChoices(lang, existingItems);
    return `<div id="ver-opts-${lang}" class="ver-opts"${language !== lang ? ' style="display:none"' : ''}>
      <select class="form-input" id="f-version">
        <option value="" disabled ${version === '' ? 'selected' : ''}>Select version…</option>
        ${versions.map(v => `<option value="${esc(v)}"${version === v ? ' selected' : ''}>${esc(v)}</option>`).join('')}
      </select>
    </div>`;
  }).join('');

  const pkgRows = Object.entries(pkgMap).map(([k, v]) => `
    <div class="field-row">
      <input class="form-input pkg-name" value="${esc(k)}" placeholder="Package name" />
      <input class="form-input pkg-ver"  value="${esc(v)}" placeholder="Version" />
      <button class="field-row-btn" type="button" title="Remove">&times;</button>
    </div>`).join('');

  const emptyPkgRow = `
    <div class="field-row">
      <input class="form-input pkg-name" placeholder="Package name" />
      <input class="form-input pkg-ver"  placeholder="Version" />
      <button class="field-row-btn" type="button" title="Remove">&times;</button>
    </div>`;

  return `
    <div class="form-field">
      <label class="form-label required">Name</label>
      <input class="form-input" id="f-name" type="text" value="${name}" placeholder="RuntimeEnvironmentName" />
    </div>
    <div class="form-field">
      <label class="form-label required">Language</label>
      <select class="form-input" id="f-language">
        <option value="" disabled ${language === '' ? 'selected' : ''}>Select language…</option>
        ${allLanguages.map(l => `<option value="${esc(l)}"${language === l ? ' selected' : ''}>${esc(l)}</option>`).join('')}
      </select>
    </div>
    <div class="form-field">
      <label class="form-label required">Runtime Version</label>
      <div id="version-container">${versionSections}</div>
    </div>
    <div class="form-field">
      <label class="form-label">Description</label>
      <input class="form-input" id="f-description" type="text" value="${desc}" placeholder="Optional description" />
    </div>
    <div class="form-field">
      <label class="form-label required">Create In</label>
      <select class="form-input" id="f-target">
        <option value="auto"${target === 'auto' ? ' selected' : ''}>Auto - Azure if available, otherwise local</option>
        <option value="local"${target === 'local' ? ' selected' : ''}>Local manifest only</option>
        <option value="azure"${target === 'azure' ? ' selected' : ''}>Azure only</option>
      </select>
    </div>
    <div class="form-field">
      <label class="form-label">Default Packages</label>
      <div class="field-rows" id="pkg-rows-container">${Object.keys(pkgMap).length > 0 ? pkgRows : emptyPkgRow}</div>
      <button class="add-field-btn" id="add-pkg-row" type="button">+ Add package</button>
    </div>`;
}

export function renderRuntimeEnvironmentsSubmitButton(): string {
  return `<button class="btn btn-primary" id="f-submit-runtime">Create</button>`;
}

export const RUNTIME_ENVIRONMENTS_FORM_SCRIPT = `
  (function() {
    const RUNTIME_VERSIONS = ${JSON.stringify(RUNTIME_VERSIONS)};

    // ── Language → version sections ──────────────────────────────────────────
    const langSelect = document.getElementById('f-language');
    if (langSelect) {
      langSelect.addEventListener('change', () => {
        const lang = langSelect.value;
        document.querySelectorAll('.ver-opts').forEach(el => { el.style.display = 'none'; });
        const section = document.getElementById('ver-opts-' + lang);
        if (section) { section.style.display = ''; }
      });
    }

    // ── Add / remove package rows ────────────────────────────────────────────
    const addPkgBtn = document.getElementById('add-pkg-row');
    if (addPkgBtn) {
      addPkgBtn.addEventListener('click', () => {
        const container = document.getElementById('pkg-rows-container');
        if (!container) return;
        const row = document.createElement('div');
        row.className = 'field-row';
        row.innerHTML = '<input class="form-input pkg-name" placeholder="Package name" />'
          + '<input class="form-input pkg-ver" placeholder="Version" />'
          + '<button class="field-row-btn" type="button" title="Remove">&times;</button>';
        row.querySelector('.field-row-btn')?.addEventListener('click', () => row.remove());
        container.appendChild(row);
      });
      document.querySelectorAll('#pkg-rows-container .field-row-btn').forEach(btn => {
        btn.addEventListener('click', () => btn.closest('.field-row')?.remove());
      });
    }

    // ── Submit ───────────────────────────────────────────────────────────────
    document.getElementById('f-submit-runtime')?.addEventListener('click', () => {
      const versionEl = document.querySelector('#version-container .ver-opts:not([style*="none"]) #f-version')
        || document.getElementById('f-version');
      const pkgNames = Array.from(document.querySelectorAll('#pkg-rows-container .pkg-name')).map(el => el.value);
      const pkgVers  = Array.from(document.querySelectorAll('#pkg-rows-container .pkg-ver')).map(el => el.value);
      vscode.postMessage({ type: 'submitRuntimeEnvironmentForm', formData: {
        name:            document.getElementById('f-name')?.value        || '',
        language:        langSelect?.value                               || '',
        version:         versionEl?.value                                || '',
        description:     document.getElementById('f-description')?.value || '',
        target:          document.getElementById('f-target')?.value      || 'auto',
        packageKeys:     pkgNames,
        packageVersions: pkgVers,
      }});
    });
  })();`;
