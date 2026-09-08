import * as fs from 'fs';
import * as path from 'path';
import type { AzureAutomationAccount, AzureService } from './azureService';
import type { TabState, ModuleItem, RuntimeEnvironmentItem } from './assetsShared';
import { esc, errMsg, isAzureResourceNotFoundError } from './assetsShared';

// ── Data loading ──────────────────────────────────────────────────────────────

export async function loadModules(
  azure: AzureService,
  account: AzureAutomationAccount,
  localModulesDir: string
): Promise<TabState<ModuleItem>> {
  const localModules = readLocalModules(localModulesDir);
  try {
    const azureModules = await azure.listImportedModules(account.subscriptionId, account.resourceGroupName, account.name);

    const azureNames = new Set(azureModules.map(m => m.name.toLowerCase()));
    const localNames = new Set(localModules.map(m => m.name.toLowerCase()));

    const items: ModuleItem[] = [
      // Local-only modules first
      ...localModules
        .filter(m => !azureNames.has(m.name.toLowerCase()))
        .map(m => ({ name: m.name, version: m.version, source: 'local' as const, inLocal: true, inAzure: false })),
      // Azure modules — mark if also present locally
      ...azureModules.map(m => ({
        name: m.name,
        version: m.version,
        source: localNames.has(m.name.toLowerCase()) ? 'both' as const : 'azure' as const,
        isGlobal: m.isGlobal,
        provisioningState: m.provisioningState,
        inLocal: localNames.has(m.name.toLowerCase()),
        inAzure: true,
      })),
    ];

    items.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return { items, loading: false };
  } catch (e) {
    if (localModules.length > 0 || isAzureResourceNotFoundError(e)) {
      return {
        items: localModules
          .map(m => ({ name: m.name, version: m.version, source: 'local' as const, inLocal: true, inAzure: false }))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
        loading: false,
      };
    }
    return { items: [], loading: false, error: errMsg(e) };
  }
}

function readLocalModules(localModulesDir: string): Array<{ name: string; version: string }> {
  if (!fs.existsSync(localModulesDir)) { return []; }
  const results: Array<{ name: string; version: string }> = [];
  for (const entry of fs.readdirSync(localModulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) { continue; }
    const moduleRoot = path.join(localModulesDir, entry.name);
    const versions = fs.readdirSync(moduleRoot, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
    if (versions.length) {
      results.push({ name: entry.name, version: versions[0] });
    }
  }
  return results;
}

// ── Rendering ─────────────────────────────────────────────────────────────────

export function renderModulesPane(state: TabState<ModuleItem>, runtimeEnvironments: RuntimeEnvironmentItem[] = []): string {
  if (state.loading) { return '<div class="loading-state">Loading modules…</div>'; }
  if (state.error)   { return `<div class="error-state">${esc(state.error)}</div>`; }
  const runtimeOptions = [
    '<option value="">Classic PowerShell Modules</option>',
    ...runtimeEnvironments.map(env => {
      const source = env.source ?? (env.inLocal && env.inAzure ? 'both' : env.inLocal ? 'local' : 'azure');
      const details = [env.language, env.version, source === 'local' ? 'local only' : source === 'both' ? 'local + Azure' : 'Azure'].filter(Boolean).join(' - ');
      return `<option value="${esc(env.name)}">${esc(env.name)}${details ? ` (${esc(details)})` : ''}</option>`;
    }),
  ].join('');

  const intro = `
    <div class="asset-note">
      <strong>Imported to Azure</strong> and <strong>Azure built-in</strong> rows reflect the live, already-installed state of this Automation Account — not a PowerShell Gallery search.
      <strong>Local only</strong> rows are workspace-local debug modules from <code>.settings/cache/modules</code> that have not been deployed.
      Runtime Environment packages are managed in the <strong>Runtime Environments</strong> tab.
    </div>`;

  const rows = state.items.length === 0
    ? '<div class="empty-state">No modules found. Use the buttons above to install or import one.</div>'
    : state.items.map(m => {
        const sourceBadge = m.source === 'local'
          ? `<span class="cell-tag mod-local" title="Only in your local debug cache (.settings/cache/modules) — not deployed to this Automation Account">Local only</span>`
          : m.source === 'both'
            ? `<span class="cell-tag mod-both" title="Present in the local debug cache and imported into this Automation Account">Local + Azure</span>`
          : m.isGlobal
            ? `<span class="cell-tag mod-builtin" title="Ships with every Automation Account by default — you did not import this">Azure built-in</span>`
            : `<span class="cell-tag mod-azure" title="Imported into this Automation Account and live on Azure right now">Imported to Azure</span>`;
        const provState = m.provisioningState && m.provisioningState.toLowerCase() !== 'succeeded'
          ? `<span class="cell-muted"> · ${esc(m.provisioningState)}</span>`
          : '';
        const search = [m.name, m.version, m.source, m.isGlobal ? 'built-in global' : '', m.provisioningState].filter(Boolean).join(' ').toLowerCase();
        return `
        <div class="grid-row cols-mods mod-row" data-name="${esc(m.name)}" data-source="${m.source}" data-search="${esc(search)}">
          <div class="cell cell-name">${esc(m.name)}</div>
          <div class="cell cell-muted">${esc(m.version)}</div>
          <div class="cell">${sourceBadge}${provState}</div>
          <div class="cell mod-actions">
            ${m.inLocal && !m.inAzure
              ? `<button class="btn btn-secondary btn-xs mod-deploy-btn" data-name="${esc(m.name)}" title="Deploy to Azure Automation">&#8679; Deploy to Azure</button>`
              : ''}
            ${m.inLocal
              ? `<button class="btn btn-danger btn-xs mod-uninstall-local-btn" data-name="${esc(m.name)}" title="Delete from the local debug cache (.settings/cache/modules)">Uninstall Local</button>`
              : ''}
            ${m.inAzure && !m.isGlobal
              ? `<button class="btn btn-danger btn-xs mod-remove-azure-btn" data-name="${esc(m.name)}" title="Delete this module from the Automation Account">Remove from Azure</button>`
              : ''}
          </div>
        </div>`;
      }).join('');

  return `
    <div class="pane-toolbar mod-toolbar">
      <input class="search-box" id="search-modules" type="text" placeholder="Search modules…" />
      <label class="module-target-label" for="module-target">Create In</label>
      <select class="form-input module-target" id="module-target">
        <option value="auto" selected>Auto - Azure if available, otherwise local</option>
        <option value="local">Local manifest only</option>
        <option value="azure">Azure only</option>
      </select>
      <label class="module-target-label" for="module-runtime">Execution Environment</label>
      <select class="form-input module-runtime" id="module-runtime">
        ${runtimeOptions}
      </select>
      <button class="btn btn-primary" id="btn-install-gallery">&#8659; From Gallery</button>
      <button class="btn btn-secondary" id="btn-import-local">&#8625; Import Local</button>
      <button class="btn btn-secondary" id="btn-sync-modules">Sync</button>
    </div>
    ${intro}
    <div class="grid-container">
      <div class="grid-header cols-mods">
        <div class="cell">Module</div>
        <div class="cell">Version</div>
        <div class="cell">Source</div>
        <div class="cell"></div>
      </div>
      ${rows}
    </div>`;
}

export const MODULES_CSS = `
  .cols-mods { grid-template-columns: 2.2fr 0.8fr 1.6fr 2.2fr; }
  .mod-toolbar { flex-wrap: wrap; gap: 8px; }
  .module-target-label { color: var(--muted); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; }
  .module-target { width: 260px; flex: 0 1 260px; min-width: 220px; }
  .module-runtime { width: 260px; flex: 0 1 260px; min-width: 220px; }
  .asset-note { margin: 0 16px 10px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted); background: color-mix(in srgb, var(--surface) 78%, transparent); line-height: 1.45; }
  .asset-note code { color: var(--fg); }
  .mod-actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
  .btn-xs { font-size: 12px; padding: 3px 9px; }
  .mod-local { background: color-mix(in srgb, var(--accent) 14%, transparent); }
  .mod-azure { background: color-mix(in srgb, #4ec9b0 22%, transparent); color: #4ec9b0; border-color: color-mix(in srgb, #4ec9b0 40%, transparent); }
  .mod-both { background: color-mix(in srgb, #dcdcaa 22%, transparent); color: #dcdcaa; border-color: color-mix(in srgb, #dcdcaa 40%, transparent); }
  .mod-builtin { background: color-mix(in srgb, #cccccc 20%, transparent); color: var(--muted); border-color: color-mix(in srgb, #cccccc 40%, transparent); }
`;

export const MODULES_SCRIPT = `
  document.getElementById('btn-install-gallery')?.addEventListener('click', () => {
    vscode.postMessage({
      type: 'moduleAction',
      action: 'installGallery',
      target: document.getElementById('module-target')?.value || 'auto',
      runtimeEnvironment: document.getElementById('module-runtime')?.value || ''
    });
  });
  document.getElementById('btn-import-local')?.addEventListener('click', () => {
    vscode.postMessage({
      type: 'moduleAction',
      action: 'importLocal',
      target: document.getElementById('module-target')?.value || 'auto',
      runtimeEnvironment: document.getElementById('module-runtime')?.value || ''
    });
  });
  document.getElementById('btn-sync-modules')?.addEventListener('click', () => {
    vscode.postMessage({
      type: 'syncTab',
      tab: 'modules',
      runtimeEnvironment: document.getElementById('module-runtime')?.value || ''
    });
  });
  document.querySelectorAll('.mod-deploy-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      vscode.postMessage({
        type: 'moduleAction',
        action: 'deployToAzure',
        moduleName: name,
        runtimeEnvironment: document.getElementById('module-runtime')?.value || ''
      });
    });
  });
  document.querySelectorAll('.mod-uninstall-local-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      vscode.postMessage({ type: 'moduleAction', action: 'uninstallLocal', moduleName: name });
    });
  });
  document.querySelectorAll('.mod-remove-azure-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      vscode.postMessage({ type: 'moduleAction', action: 'removeFromAzure', moduleName: name });
    });
  });
`;
