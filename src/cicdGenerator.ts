import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { execFileSync } from 'child_process';
import { MODULE_SOURCE_MARKER, sanitizeName, type LinkedAccount, type ModuleSourceMarker, type WorkspaceManager } from './workspaceManager';
import type { AzureService } from './azureService';
import {
  CERTIFICATE_BASE64_KEY, CERTIFICATE_PASSWORD_KEY, CERTIFICATE_EXPORTABLE_KEY, CERTIFICATE_DESCRIPTION_KEY,
} from './assetHelpers';

// ── Minimal ZIP writer (DEFLATE, no external deps) ───────────────────────────
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) { c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); }
    t[i] = c;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) { crc = CRC32_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8); }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function collectZipEntries(dir: string, prefix = ''): Array<{ name: string; data: Buffer }> {
  const entries: Array<{ name: string; data: Buffer }> = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryName = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) {
      entries.push(...collectZipEntries(path.join(dir, item.name), entryName));
    } else {
      entries.push({ name: entryName, data: fs.readFileSync(path.join(dir, item.name)) });
    }
  }
  return entries;
}

function writeZipArchive(sourceDir: string, destZip: string): void {
  const entries = collectZipEntries(sourceDir);
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.data, { level: 6 });
    const checksum = crc32(entry.data);

    const lh = Buffer.alloc(30 + nameBytes.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(checksum, 14); lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(entry.data.length, 22);
    lh.writeUInt16LE(nameBytes.length, 26); lh.writeUInt16LE(0, 28);
    nameBytes.copy(lh, 30);
    localParts.push(lh, compressed);

    const cd = Buffer.alloc(46 + nameBytes.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 8); cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(dosTime, 12); cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(checksum, 16); cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28); cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36); cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBytes.copy(cd, 46);
    cdParts.push(cd);

    offset += lh.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(destZip, Buffer.concat([...localParts, cdBuf, eocd]));
}

type PipelinePlatform = 'github' | 'azdo' | 'gitlab';
type PipelineChoice = PipelinePlatform | 'both' | 'all';
type DeploymentScope = 'full' | 'runbooksEnvironmentsModulesCertificates';

type ScopeDefinition = {
  readonly label: string;
  readonly pathFilters: string[];
  readonly githubScript: string[];
  readonly azdoScript: string[];
  readonly gitlabScript: string[];
};

export class CiCdGenerator {
  constructor(
    private readonly workspace: WorkspaceManager,
    private readonly outputChannel: vscode.OutputChannel,
    private readonly azure: AzureService,
    private readonly extensionPath?: string,
    private readonly version: string = 'unknown'
  ) {}

  async generate(accountName?: string): Promise<void> {
    const account = this.workspace.getLinkedAccount(accountName);
    if (!account) {
      void vscode.window.showErrorMessage('No linked account. Run "Initialize Runbook Workspace" first.');
      return;
    }

    const choice = await vscode.window.showQuickPick(
      [
        { label: '$(github) GitHub Actions', value: 'github' as PipelineChoice },
        { label: '$(azure-devops) Azure DevOps', value: 'azdo' as PipelineChoice },
        { label: '$(gitlab) GitLab', value: 'gitlab' as PipelineChoice },
        { label: 'GitHub Actions + Azure DevOps', value: 'both' as PipelineChoice },
        { label: 'GitHub Actions + Azure DevOps + GitLab', value: 'all' as PipelineChoice },
      ],
      { title: 'Generate CI/CD Pipeline for' }
    );
    if (!choice) { return; }

    // Confirm the two values that get baked as literal text into the generated pipeline
    // file — the account tree only shows the account name, not its resource group, so
    // this is the one point where a stale/typo'd value would otherwise go unnoticed.
    const resourceGroup = await vscode.window.showInputBox({
      title: 'Resource Group',
      prompt: `Resource group containing the "${account.accountName}" Automation Account.`,
      value: account.resourceGroup,
      ignoreFocusOut: true,
      validateInput: v => v.trim() ? undefined : 'Resource group is required.',
    });
    if (!resourceGroup) { return; }
    // Safe to correct in place — resourceGroup isn't part of any local folder path, so
    // every other feature (fetch, publish, manifests) benefits from the fix too.
    this.workspace.updateLinkedAccountResourceGroup(account.accountName, resourceGroup.trim());

    const targetAccountName = await vscode.window.showInputBox({
      title: 'Automation Account Name',
      prompt: 'Name of the Automation Account this pipeline deploys to (usually the same as above).',
      value: account.accountName,
      ignoreFocusOut: true,
      validateInput: v => v.trim() ? undefined : 'Automation Account name is required.',
    });
    if (!targetAccountName) { return; }

    const stagesChoice = await vscode.window.showQuickPick(
      [
        {
          label: 'Single environment',
          description: `Deploys straight to "${targetAccountName.trim()}" / "${resourceGroup.trim()}"`,
          multiStage: false,
        },
        {
          label: '$(layers) Multi-stage: Dev → Test → Prod',
          description: `Deploys to "${targetAccountName.trim()}-dev" → "-test" → "-prod" (same suffix pattern for the resource group), one after another`,
          multiStage: true,
        },
      ],
      { title: 'Deployment Stages' }
    );
    if (!stagesChoice) { return; }

    const scope = await vscode.window.showQuickPick(
      [
        { label: 'Full Automation Account', value: 'full' as DeploymentScope, description: 'Provision account (Bicep) + deploy modules, runbooks, and assets (PowerShell)' },
        { label: 'Just Runbooks/Environments/Modules/Certificates', value: 'runbooksEnvironmentsModulesCertificates' as DeploymentScope, description: 'Deploy Runtime Environments, modules, runbooks, and certificates only' },
      ],
      { title: 'Deployment Scope' }
    );
    if (!scope) { return; }

    const rootPath = (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? '';
    if (!rootPath) {
      void vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }

    // account.accountName stays the real linked/folder name throughout (copyDeployAssets,
    // pipelineFilePath) — only the resource group correction is safe to fold into the
    // object used for Azure-facing manifest exports; the account-name confirmation only
    // ever reaches the pipeline text via `target`, further down.
    const correctedAccount: LinkedAccount = { ...account, resourceGroup: resourceGroup.trim() };

    await this.copyDeployAssets(rootPath, account.accountName);
    await this.exportSchedulesManifest(rootPath, correctedAccount);
    await this.exportRuntimeEnvironmentsManifest(rootPath, correctedAccount);
    const selectedPlatforms = this.resolvePlatforms(choice.value);
    const target = { resourceGroup: resourceGroup.trim(), accountName: targetAccountName.trim() };

    for (const platform of selectedPlatforms) {
      const filePath = this.pipelineFilePath(rootPath, account.accountName, platform);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const content = stagesChoice.multiStage
        ? this.renderMultiStagePipeline(platform, account, scope.value, target)
        : this.renderPipeline(platform, account, scope.value, target);
      fs.writeFileSync(filePath, content, 'utf8');
      this.outputChannel.appendLine(`[cicd] ${this.platformLabel(platform)} (${scope.label}) → ${filePath}`);
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(filePath));
    }
  }

  /**
   * Re-copies pipeline scripts and regenerates jsons manifests (modules, schedules)
   * for an already-linked account, without touching the platform YAML pipeline file.
   */
  async sync(accountName?: string): Promise<void> {
    const account = this.workspace.getLinkedAccount(accountName);
    if (!account) {
      void vscode.window.showErrorMessage('No linked account. Run "Initialize Runbook Workspace" first.');
      return;
    }

    const rootPath = (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? '';
    if (!rootPath) {
      void vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }

    if (!(await this.confirmRuntimeEnvironmentMismatches(account))) { return; }

    const confirm = await vscode.window.showWarningMessage(
      `Sync CI/CD Pipeline for '${account.accountName}'? This overwrites files under ` +
      `aaccounts/${account.accountName}/pipelines/scripts and pipelines/jsons. Any manual edits there will be lost.`,
      { modal: true },
      'Sync'
    );
    if (confirm !== 'Sync') { return; }

    await this.copyDeployAssets(rootPath, account.accountName);
    await this.exportSchedulesManifest(rootPath, account);
    await this.exportRuntimeEnvironmentsManifest(rootPath, account);
    this.outputChannel.appendLine(`[cicd] synced scripts + jsons → aaccounts/${account.accountName}/pipelines/`);
    void vscode.window.showInformationMessage(`Synced CI/CD pipeline scripts and jsons for '${account.accountName}'.`);
  }

  /**
   * Reports runbooks whose assigned Runtime Environment (from workspace metadata) doesn't
   * match any Runtime Environment that actually exists on the account — the same mismatch
   * that otherwise only surfaces as a "does not exist" failure mid-deploy (deploy-runbooks.ps1).
   */
  async validate(accountName?: string): Promise<void> {
    const account = this.workspace.getLinkedAccount(accountName);
    if (!account) {
      void vscode.window.showErrorMessage('No linked account. Run "Initialize Runbook Workspace" first.');
      return;
    }

    let mismatches: Array<{ runbookName: string; runtimeEnvironment: string }>;
    try {
      mismatches = await this.findRuntimeEnvironmentMismatches(account);
    } catch (e) {
      void vscode.window.showErrorMessage(`Could not validate runtime environments: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    if (mismatches.length === 0) {
      void vscode.window.showInformationMessage(
        `CI/CD Pipeline for '${account.accountName}' looks consistent — all assigned Runtime Environments exist on the account.`
      );
      return;
    }

    const list = mismatches.map(m => `• ${m.runbookName} → '${m.runtimeEnvironment}'`).join('\n');
    void vscode.window.showWarningMessage(
      `${mismatches.length} runbook(s) in '${account.accountName}' are assigned to a Runtime Environment ` +
      `that does not exist on the account:\n${list}\n\nDeployment will fail for these runbooks unless the ` +
      `Runtime Environment is created (or the assignment corrected) before deploying.`,
      { modal: true }
    );
  }

  /**
   * Installs a local git pre-commit hook (offline — checks assignments against the
   * last-synced runtimeEnvironments manifest, no Azure call) that blocks commits when a
   * runbook is assigned to a Runtime Environment that doesn't exist. Complements
   * validate()/the sync() gate above, which only run when someone is inside VS Code.
   * Wires it up via core.hooksPath -> .githooks so it's shareable across clones.
   */
  async installPreCommitHook(): Promise<void> {
    const rootPath = (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? '';
    if (!rootPath) {
      void vscode.window.showErrorMessage('No workspace folder open.');
      return;
    }
    if (!fs.existsSync(path.join(rootPath, '.git'))) {
      void vscode.window.showErrorMessage('This workspace is not a git repository — initialize git before installing the pre-commit hook.');
      return;
    }
    if (!this.extensionPath) {
      void vscode.window.showErrorMessage('Could not locate the extension\'s bundled hook template.');
      return;
    }

    const currentHooksPath = this.readGitConfig(rootPath, 'core.hooksPath');
    if (currentHooksPath && currentHooksPath !== '.githooks') {
      const choice = await vscode.window.showWarningMessage(
        `This repository's git hooks path is currently set to '${currentHooksPath}'. Installing the pre-commit ` +
        `validation hook will change it to '.githooks', which redirects ALL git hook lookups (pre-commit, ` +
        `pre-push, commit-msg, ...) away from '${currentHooksPath}' — any hooks living there will stop firing ` +
        `unless moved into '.githooks' too. Continue?`,
        { modal: true },
        'Continue'
      );
      if (choice !== 'Continue') { return; }
    }

    const sourcePath = path.join(this.extensionPath, 'resources', 'pipeline-templates', 'githooks', 'pre-commit');
    if (!fs.existsSync(sourcePath)) {
      void vscode.window.showErrorMessage('Pre-commit hook template not found in the extension.');
      return;
    }
    const content = fs.readFileSync(sourcePath, 'utf8');

    const hooksDir   = path.join(rootPath, '.githooks');
    const targetPath = path.join(hooksDir, 'pre-commit');
    if (fs.existsSync(targetPath) && fs.readFileSync(targetPath, 'utf8') !== content) {
      const choice = await vscode.window.showWarningMessage(
        `.githooks/pre-commit already exists with different content. Overwrite it with the current validation hook?`,
        { modal: true },
        'Overwrite'
      );
      if (choice !== 'Overwrite') { return; }
    }

    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(targetPath, content, 'utf8');
    fs.chmodSync(targetPath, 0o755);

    try {
      execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: rootPath });
    } catch (e) {
      void vscode.window.showErrorMessage(`Failed to set git core.hooksPath: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    this.outputChannel.appendLine('[cicd] installed pre-commit hook → .githooks/pre-commit (core.hooksPath set)');
    void vscode.window.showInformationMessage(
      `Pre-commit validation hook installed. Run "git config --unset core.hooksPath" to revert.`
    );
  }

  private readGitConfig(rootPath: string, key: string): string | undefined {
    try {
      const value = execFileSync('git', ['config', key], { cwd: rootPath, encoding: 'utf8' }).trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Finds runbooks whose assigned runtimeEnvironment (workspace metadata) doesn't resolve to
   * an environment that actually exists on the account.
   */
  private async findRuntimeEnvironmentMismatches(
    account: LinkedAccount
  ): Promise<Array<{ runbookName: string; runtimeEnvironment: string }>> {
    const environments = await this.azure.listRuntimeEnvironments(
      account.subscriptionId, account.resourceGroup, account.accountName
    );
    const liveNames = new Set(environments.map(env => env.name.toLowerCase()));

    const mismatches: Array<{ runbookName: string; runtimeEnvironment: string }> = [];
    for (const [runbookName, meta] of Object.entries(account.runbooks ?? {})) {
      const runtimeEnvironment = typeof meta === 'string' ? undefined : meta.runtimeEnvironment;
      if (runtimeEnvironment && !liveNames.has(runtimeEnvironment.toLowerCase())) {
        mismatches.push({ runbookName, runtimeEnvironment });
      }
    }
    return mismatches;
  }

  /**
   * Warns about (and lets the user cancel over) runbook→Runtime Environment assignments that
   * don't exist on the account. A validation-side failure doesn't block the caller — it's
   * reported to the output channel and treated as "nothing to warn about".
   */
  private async confirmRuntimeEnvironmentMismatches(account: LinkedAccount): Promise<boolean> {
    let mismatches: Array<{ runbookName: string; runtimeEnvironment: string }>;
    try {
      mismatches = await this.findRuntimeEnvironmentMismatches(account);
    } catch (e) {
      this.outputChannel.appendLine(`[cicd] runtime environment validation failed: ${e instanceof Error ? e.message : String(e)}`);
      return true;
    }
    if (mismatches.length === 0) { return true; }

    const list = mismatches.map(m => `• ${m.runbookName} → '${m.runtimeEnvironment}'`).join('\n');
    const choice = await vscode.window.showWarningMessage(
      `${mismatches.length} runbook(s) are assigned to a Runtime Environment that does not exist on ` +
      `'${account.accountName}':\n${list}\n\nDeployment will fail for these runbooks unless the Runtime ` +
      `Environment is created (or the assignment corrected) before deploying. Continue anyway?`,
      { modal: true },
      'Continue'
    );
    return choice === 'Continue';
  }

  private resolvePlatforms(choice: PipelineChoice): PipelinePlatform[] {
    switch (choice) {
      case 'both':
        return ['github', 'azdo'];
      case 'all':
        return ['github', 'azdo', 'gitlab'];
      default:
        return [choice];
    }
  }

  private platformLabel(platform: PipelinePlatform): string {
    switch (platform) {
      case 'github': return 'GitHub Actions';
      case 'azdo': return 'Azure DevOps';
      case 'gitlab': return 'GitLab';
    }
  }

  private pipelinesDir(rootPath: string, accountName: string): string {
    return path.join(rootPath, 'aaccounts', accountName, 'pipelines');
  }

  private pipelineFilePath(rootPath: string, accountName: string, platform: PipelinePlatform): string {
    switch (platform) {
      case 'github': return path.join(rootPath, '.github', 'workflows', this.githubWorkflowFileName(accountName));
      case 'azdo':   return path.join(rootPath, this.azureDevOpsFileName(accountName));
      case 'gitlab': return path.join(rootPath, this.gitLabFileName(accountName));
    }
  }

  private githubWorkflowFileName(accountName: string): string {
    return `deploy-runbooks-${sanitizeName(accountName)}.yml`;
  }

  private azureDevOpsFileName(accountName: string): string {
    return `azure-pipelines-${sanitizeName(accountName)}.yml`;
  }

  private gitLabFileName(accountName: string): string {
    return `.gitlab-ci-${sanitizeName(accountName)}.yml`;
  }

  private pipelineFileHeader(commentChar: string): string {
    const sep = `${commentChar} ${'='.repeat(63)}`;
    return [
      sep,
      `${commentChar} Azure Runbooks Workbench v${this.version} by @scoutmanpt`,
      `${commentChar} https://www.pdragon.co`,
      `${commentChar} Generated: ${new Date().toISOString().slice(0, 10)}`,
      sep,
      '',
    ].join('\n');
  }

  private renderPipeline(
    platform: PipelinePlatform,
    account: LinkedAccount,
    scope: DeploymentScope,
    target: { resourceGroup: string; accountName: string }
  ): string {
    // scopeDefinition builds local folder paths (aaccounts/<accountName>/...) from the
    // REAL linked account — those must never change, so it always gets `account`, not
    // `target`. Only the deploy-time identity substituted below can be overridden.
    const definition = this.scopeDefinition(account, scope);
    const template = this.readTemplate(platform);
    const rendered = template
      .replaceAll('{{DEPLOY_SCOPE_LABEL}}', definition.label)
      .replaceAll('{{ACCOUNT_NAME}}', target.accountName)
      .replaceAll('{{RESOURCE_GROUP}}', target.resourceGroup)
      .replaceAll('{{SUBSCRIPTION_ID}}', account.subscriptionId)
      .replace('{{PATH_FILTERS}}', this.renderIndentedLines(definition.pathFilters, this.pathIndent(platform)))
      .replace('{{DEPLOY_SCRIPT}}', this.renderIndentedLines(this.scriptLines(platform, definition), this.scriptIndent(platform)));
    return this.pipelineFileHeader('#') + rendered;
  }

  /**
   * Same idea as renderPipeline(), but for the 3-stage dev/test/prod templates: each
   * stage gets its own {resourceGroup}-<suffix> / {accountName}-<suffix>, all deploying
   * from the same local folder (scopeDefinition still keyed off the real `account`) and
   * the same subscription. {{DEPLOY_SCRIPT}} appears once per stage, so replaceAll here
   * (renderPipeline only needs replace — it appears once in the single-stage templates).
   */
  private renderMultiStagePipeline(
    platform: PipelinePlatform,
    account: LinkedAccount,
    scope: DeploymentScope,
    target: { resourceGroup: string; accountName: string }
  ): string {
    const definition = this.scopeDefinition(account, scope);
    const template = this.readTemplate(platform, true);
    const deployScript = this.renderIndentedLines(this.scriptLines(platform, definition), this.multiStageScriptIndent(platform));
    const rendered = template
      .replaceAll('{{DEPLOY_SCOPE_LABEL}}', definition.label)
      .replaceAll('{{DEV_ACCOUNT_NAME}}', `${target.accountName}-dev`)
      .replaceAll('{{DEV_RESOURCE_GROUP}}', `${target.resourceGroup}-dev`)
      .replaceAll('{{TEST_ACCOUNT_NAME}}', `${target.accountName}-test`)
      .replaceAll('{{TEST_RESOURCE_GROUP}}', `${target.resourceGroup}-test`)
      .replaceAll('{{PROD_ACCOUNT_NAME}}', `${target.accountName}-prod`)
      .replaceAll('{{PROD_RESOURCE_GROUP}}', `${target.resourceGroup}-prod`)
      .replaceAll('{{SUBSCRIPTION_ID}}', account.subscriptionId)
      .replace('{{PATH_FILTERS}}', this.renderIndentedLines(definition.pathFilters, this.pathIndent(platform)))
      .replaceAll('{{DEPLOY_SCRIPT}}', deployScript);
    return this.pipelineFileHeader('#') + rendered;
  }

  private readTemplate(platform: PipelinePlatform, multiStage = false): string {
    const fileName = multiStage
      ? (platform === 'github'
        ? 'github-actions.multistage.yml.template'
        : platform === 'azdo'
          ? 'azure-devops.multistage.yml.template'
          : 'gitlab-ci.multistage.yml.template')
      : (platform === 'github'
        ? 'github-actions.yml.template'
        : platform === 'azdo'
          ? 'azure-devops.yml.template'
          : 'gitlab-ci.yml.template');

    // Always use the built-in template so extension updates are reflected immediately.
    if (this.extensionPath) {
      const builtInTemplate = path.join(this.extensionPath, 'resources', 'pipeline-templates', 'yml', fileName);
      if (fs.existsSync(builtInTemplate)) {
        return fs.readFileSync(builtInTemplate, 'utf8');
      }
    }

    throw new Error(`Pipeline template not found: ${fileName}`);
  }

  private async copyDeployAssets(rootPath: string, accountName: string): Promise<void> {
    if (!this.extensionPath) { return; }
    const sourceDir = path.join(this.extensionPath, 'resources', 'pipeline-templates');
    const targetDir = this.pipelinesDir(rootPath, accountName);

    // Scripts → pipelines/scripts/
    const scriptsDir = path.join(targetDir, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const scripts: Array<{ src: string }> = [
      { src: 'scripts/deploy.ps1' },
      { src: 'scripts/deploy-runtime-environments.ps1' },
      { src: 'scripts/validate-runtime-environments.ps1' },
      { src: 'scripts/deploy-runbooks.ps1' },
      { src: 'scripts/deploy-assets.ps1' },
      { src: 'scripts/deploy-modules.ps1' },
      { src: 'scripts/deploy-schedules.ps1' },
      { src: 'scripts/deploy-infrastructure.ps1' },
    ];
    // Scripts are always overwritten so extension updates are picked up automatically.
    for (const { src } of scripts) {
      const source = path.join(sourceDir, src);
      const target = path.join(scriptsDir, path.basename(src));
      if (!fs.existsSync(source)) { continue; }
      const content = this.pipelineFileHeader('#') + fs.readFileSync(source, 'utf8');
      fs.writeFileSync(target, content, 'utf8');
    }

    // Bicep — also always overwritten (infrastructure template, not user data).
    const bicepsDir = path.join(targetDir, 'biceps');
    fs.mkdirSync(bicepsDir, { recursive: true });
    const bicepSrc = path.join(sourceDir, 'bicep/automation-account.bicep');
    const bicepTgt = path.join(bicepsDir, 'automation-account.bicep');
    if (fs.existsSync(bicepSrc)) {
      const content = this.pipelineFileHeader('//') + fs.readFileSync(bicepSrc, 'utf8');
      fs.writeFileSync(bicepTgt, content, 'utf8');
    }

    // jsons/ — modules manifest is regenerated with local modules.
    const jsonsDir = path.join(targetDir, 'jsons');
    fs.mkdirSync(jsonsDir, { recursive: true });

    // Certificates used to be tracked in a committed jsons/certificates.<account>.json manifest,
    // which meant real base64Value/password secrets could end up in git. Certificates now deploy
    // from local.settings.json (already gitignored), matching Variables/Credentials/Connections.
    // Migrate any pre-existing manifest into local.settings.json once, then remove the committed file.
    this.migrateLegacyCertificatesManifest(accountName, jsonsDir);

    await this.bundleLocalModules(accountName, targetDir, jsonsDir, sourceDir);

    this.outputChannel.appendLine(`[cicd] deploy assets → aaccounts/${accountName}/pipelines/{scripts,biceps,jsons,modules}/`);
  }

  /**
   * One-time migration for workspaces created before certificates moved into local.settings.json.
   * Reads any legacy jsons/certificates.<account>.json manifest, copies real (non-placeholder)
   * entries into local.settings.json.Assets.Certificates (without clobbering values already set
   * locally), then deletes the legacy file so its secrets stop being tracked by git.
   */
  private migrateLegacyCertificatesManifest(accountName: string, jsonsDir: string): void {
    const legacyPath = path.join(jsonsDir, `certificates.${accountName}.json`);
    if (!fs.existsSync(legacyPath)) { return; }

    try {
      const parsed = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as { certificates?: Array<Record<string, unknown>> };
      const settings = this.workspace.readLocalSettings(accountName);
      let migrated = 0;

      for (const cert of parsed.certificates ?? []) {
        const name = String(cert.name ?? '').trim();
        const base64Value = String(cert.base64Value ?? '');
        if (!name || !base64Value) { continue; }
        if (name === 'MyAutomationCertificate' && base64Value === 'BASE64_PFX_CONTENT') { continue; } // unmodified placeholder
        if (settings.Assets.Certificates[name]) { continue; } // don't overwrite a value already set locally

        settings.Assets.Certificates[name] = {
          [CERTIFICATE_BASE64_KEY]: base64Value,
          [CERTIFICATE_EXPORTABLE_KEY]: String(cert.isExportable === true),
          [CERTIFICATE_PASSWORD_KEY]: String(cert.password ?? ''),
          ...(cert.description ? { [CERTIFICATE_DESCRIPTION_KEY]: String(cert.description) } : {}),
        };
        migrated++;
      }

      if (migrated > 0) {
        this.workspace.writeLocalSettings(accountName, settings);
        this.outputChannel.appendLine(
          `[cicd] migrated ${migrated} certificate(s) from legacy jsons/certificates.${accountName}.json into local.settings.json`
        );
        void vscode.window.showWarningMessage(
          `Migrated ${migrated} certificate(s) for '${accountName}' from the legacy committed manifest into local.settings.json. ` +
          `If that manifest was ever committed to git with real certificate data, rotate those certificates — deleting the file does not remove it from git history.`
        );
      }
    } catch (e) {
      this.outputChannel.appendLine(
        `[cicd] failed to migrate legacy certificates manifest for '${accountName}': ${e instanceof Error ? e.message : String(e)}`
      );
    } finally {
      fs.rmSync(legacyPath, { force: true });
    }
  }

  /**
   * Re-bundles local debug modules into the pipeline folders of every linked
   * account that already has a generated pipeline, so modules.<account>.json
   * stays current when modules are installed without a full Generate/Sync.
   */
  async refreshLocalModuleBundles(): Promise<void> {
    if (!this.extensionPath) { return; }
    const rootPath = (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? '';
    if (!rootPath) { return; }
    const sourceDir = path.join(this.extensionPath, 'resources', 'pipeline-templates');
    for (const account of this.workspace.getLinkedAccounts()) {
      const pipelinesDir = this.pipelinesDir(rootPath, account.accountName);
      if (!fs.existsSync(pipelinesDir)) { continue; }  // no pipeline generated for this account yet
      const jsonsDir = path.join(pipelinesDir, 'jsons');
      fs.mkdirSync(jsonsDir, { recursive: true });
      await this.bundleLocalModules(account.accountName, pipelinesDir, jsonsDir, sourceDir);
      this.outputChannel.appendLine(
        `[cicd] modules manifest refreshed → aaccounts/${account.accountName}/pipelines/jsons/modules.${account.accountName}.json`
      );
    }
  }

  /**
   * Re-exports the Runtime Environments manifest for one account right after a
   * create/delete outside of Generate/Sync (Assets panel, "Manage Execution
   * Environments"), so aaccounts/<account>/pipelines/jsons/runtimeEnvironments.<account>.json
   * doesn't go stale until the next full Sync — this manifest is what both the local
   * pre-commit hook and validate() compare runbook assignments against.
   */
  async refreshRuntimeEnvironmentsManifest(accountName: string): Promise<void> {
    const rootPath = (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? '';
    if (!rootPath) { return; }
    const account = this.workspace.getLinkedAccount(accountName);
    if (!account) { return; }
    const pipelinesDir = this.pipelinesDir(rootPath, accountName);
    fs.mkdirSync(path.join(pipelinesDir, 'jsons'), { recursive: true });
    await this.exportRuntimeEnvironmentsManifest(rootPath, account);
  }

  /**
   * Re-exports the Schedules manifest for one account right after a schedule/job-schedule
   * create/delete/unlink outside of Generate/Sync (the Schedules panel), so
   * aaccounts/<account>/pipelines/jsons/schedules.<account>.json doesn't go stale until the
   * next full Sync.
   */
  async refreshSchedulesManifest(accountName: string): Promise<void> {
    const rootPath = (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? '';
    if (!rootPath) { return; }
    const account = this.workspace.getLinkedAccount(accountName);
    if (!account) { return; }
    const pipelinesDir = this.pipelinesDir(rootPath, accountName);
    if (!fs.existsSync(pipelinesDir)) { return; } // no pipeline generated for this account yet
    await this.exportSchedulesManifest(rootPath, account);
  }

  /**
   * Explicitly drops a module's entry (gallery-referenced or local-zip-backed)
   * from every linked account's modules.<account>.json, plus any leftover zip
   * under pipelines/modules/. Unlike `refreshLocalModuleBundles`, this removes
   * gallery-sourced entries too — the user asked to stop deploying this module
   * entirely by uninstalling it, not just to refresh the local-cache bundle.
   */
  async removeModuleFromManifests(moduleName: string): Promise<void> {
    const rootPath = (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) ?? '';
    if (!rootPath) { return; }
    const nameLower = moduleName.toLowerCase();
    for (const account of this.workspace.getLinkedAccounts()) {
      const pipelinesDir = this.pipelinesDir(rootPath, account.accountName);
      if (!fs.existsSync(pipelinesDir)) { continue; }  // no pipeline generated for this account yet
      const manifestPath = path.join(pipelinesDir, 'jsons', `modules.${account.accountName}.json`);
      if (!fs.existsSync(manifestPath)) { continue; }

      let manifest: { modules: Array<Record<string, unknown>> } = { modules: [] };
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as typeof manifest;
        if (!Array.isArray(manifest.modules)) { manifest.modules = []; }
      } catch { continue; }

      const before = manifest.modules.length;
      manifest.modules = manifest.modules.filter((m: Record<string, unknown>) => String(m['name'] ?? '').toLowerCase() !== nameLower);
      if (manifest.modules.length === before) { continue; }  // nothing to remove for this account

      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      const staleZip = path.join(pipelinesDir, 'modules', `${moduleName}.zip`);
      if (fs.existsSync(staleZip)) { fs.rmSync(staleZip); }
      this.outputChannel.appendLine(
        `[cicd] removed "${moduleName}" from aaccounts/${account.accountName}/pipelines/jsons/modules.${account.accountName}.json`
      );
    }
  }

  /**
   * Determines whether a cached module can be deployed straight from the
   * PowerShell Gallery (URI reference — the out-of-the-box Azure Automation
   * way) or must be zipped and staged. Installs newer than the provenance
   * marker are deterministic; older cache entries are resolved by checking the
   * gallery for the exact name/version, falling back to zip when unreachable.
   */
  private async resolveModuleSource(
    modName: string,
    version: string,
    versionDir: string
  ): Promise<{ source: 'gallery'; uri: string } | { source: 'local' }> {
    const markerPath = path.join(versionDir, MODULE_SOURCE_MARKER);
    if (fs.existsSync(markerPath)) {
      try {
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as ModuleSourceMarker;
        if (marker.source === 'gallery' && marker.uri) { return { source: 'gallery', uri: marker.uri }; }
        if (marker.source === 'local') { return { source: 'local' }; }
      } catch { /* unreadable marker — fall through to the gallery check */ }
    }

    const uri = `https://www.powershellgallery.com/api/v2/package/${encodeURIComponent(modName)}/${encodeURIComponent(version)}`;
    try {
      // The gallery answers GET with a redirect to the package blob when it
      // exists (HEAD returns 404). Cancel the body — nothing is downloaded.
      const res = await fetch(uri, { redirect: 'manual' });
      void res.body?.cancel();
      if (res.status >= 200 && res.status < 400) { return { source: 'gallery', uri }; }
    } catch { /* offline — zipping still produces a deployable pipeline */ }
    return { source: 'local' };
  }

  private async bundleLocalModules(accountName: string, pipelinesDir: string, jsonsDir: string, sourceDir: string): Promise<void> {
    const localModulesDir = this.workspace.localModulesDir;
    const modulesOutDir   = path.join(pipelinesDir, 'modules');
    const manifestPath    = path.join(jsonsDir, `modules.${accountName}.json`);

    // Collect cached modules: .settings/cache/modules/<Name>/<Version>/
    const localEntries: Array<{ name: string; zipPath: string }> = [];
    const galleryEntries: Array<{ name: string; version: string; uri: string }> = [];
    if (fs.existsSync(localModulesDir)) {
      for (const modName of fs.readdirSync(localModulesDir)) {
        const modDir = path.join(localModulesDir, modName);
        if (!fs.statSync(modDir).isDirectory()) { continue; }

        // Pick latest version folder
        const versions = fs.readdirSync(modDir, { withFileTypes: true })
          .filter(e => e.isDirectory())
          .map(e => e.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
        if (versions.length === 0) { continue; }

        const version = versions[0];
        const versionDir = path.join(modDir, version);
        const resolved = await this.resolveModuleSource(modName, version, versionDir);

        if (resolved.source === 'gallery') {
          galleryEntries.push({ name: modName, version, uri: resolved.uri });
          // Drop a zip left over from before this module was recognized as gallery-sourced.
          const staleZip = path.join(modulesOutDir, `${modName}.zip`);
          if (fs.existsSync(staleZip)) { fs.rmSync(staleZip); }
          this.outputChannel.appendLine(`[cicd] gallery module referenced → ${modName}@${version} (deployed by URI, no zip)`);
          continue;
        }

        fs.mkdirSync(modulesOutDir, { recursive: true });
        const zipPath = path.join(modulesOutDir, `${modName}.zip`);
        writeZipArchive(versionDir, zipPath);
        localEntries.push({ name: modName, zipPath: `aaccounts/${accountName}/pipelines/modules/${modName}.zip` });
        this.outputChannel.appendLine(`[cicd] local module zipped → pipelines/modules/${modName}.zip`);
      }
    }

    // Read or seed the modules manifest
    let manifest: { modules: Array<Record<string, unknown>> } = { modules: [] };
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as typeof manifest;
        if (!Array.isArray(manifest.modules)) { manifest.modules = []; }
      } catch { manifest = { modules: [] }; }
    } else {
      // Seed with the gallery starter from the template
      const templateSrc = path.join(sourceDir, 'modules.manifest.json.template');
      if (fs.existsSync(templateSrc)) {
        try {
          const tpl = JSON.parse(fs.readFileSync(templateSrc, 'utf8')) as typeof manifest;
          manifest.modules = (tpl.modules ?? []).filter((m: Record<string, unknown>) => m['uri']);
        } catch { /* use empty */ }
      }
    }

    // Regenerated from cache every time: drop stale localPath entries plus any
    // gallery entry for a module we are re-adding (avoids duplicate names).
    const managedNames = new Set([...galleryEntries, ...localEntries].map(e => e.name.toLowerCase()));
    manifest.modules = manifest.modules.filter((m: Record<string, unknown>) =>
      !m['localPath'] && !managedNames.has(String(m['name'] ?? '').toLowerCase())
    );

    for (const entry of galleryEntries) {
      manifest.modules.push({ name: entry.name, uri: entry.uri, version: entry.version });
    }
    for (const entry of localEntries) {
      manifest.modules.push({ name: entry.name, localPath: entry.zipPath });
    }

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  }

  private pathIndent(platform: PipelinePlatform): number {
    switch (platform) {
      case 'github': return 6;
      case 'azdo': return 6;
      case 'gitlab': return 6;
    }
  }

  private scriptIndent(platform: PipelinePlatform): number {
    switch (platform) {
      case 'github': return 10;
      case 'azdo': return 8;
      case 'gitlab': return 4;
    }
  }

  /**
   * Same nesting depth as scriptIndent() for GitHub/GitLab (steps/script sit at the same
   * level in the multi-stage templates), but Azure DevOps nests the deploy step far deeper
   * once it's wrapped in stages → jobs → deployment → strategy → runOnce → deploy → steps.
   */
  private multiStageScriptIndent(platform: PipelinePlatform): number {
    switch (platform) {
      case 'github': return 10;
      case 'azdo': return 22;
      case 'gitlab': return 4;
    }
  }

  private renderIndentedLines(lines: string[], spaces: number): string {
    const indent = ' '.repeat(spaces);
    return lines.map(line => `${indent}${line}`).join('\n');
  }

  private scriptLines(platform: PipelinePlatform, definition: ScopeDefinition): string[] {
    switch (platform) {
      case 'github': return definition.githubScript;
      case 'azdo': return definition.azdoScript;
      case 'gitlab': return definition.gitlabScript;
    }
  }

  private scopeDefinition(account: LinkedAccount, scope: DeploymentScope): ScopeDefinition {
    const accountPath   = `aaccounts/${account.accountName}`;
    const sourceAccountArg = `"${account.accountName.replace(/"/g, '`"')}"`;
    const runbookFilters = [
      `- '${accountPath}/*.ps1'`,
      `- '${accountPath}/*.py'`,
    ];
    const pipelineFilter = `- '${accountPath}/pipelines/**'`;
    const assetsFilter   = `- 'local.settings.json'`;

    const deployScript = `./${accountPath}/pipelines/scripts/deploy.ps1`;

    const selectiveDeployArgs = scope === 'runbooksEnvironmentsModulesCertificates'
      ? [
          `  -AssetScope         Certificates \``,
          `  -SkipInfrastructure \``,
          `  -SkipSchedules`,
        ]
      : [];
    const selectiveGitLabArgs = scope === 'runbooksEnvironmentsModulesCertificates'
      ? ' -AssetScope Certificates -SkipInfrastructure -SkipSchedules'
      : '';

    const githubScript = [
      `& "${deployScript}" \``,
      `  -AccountName    $accountName \``,
      `  -ResourceGroup  $resourceGroup \``,
      `  -SubscriptionId $subscriptionId \``,
      `  -SourceAccountName ${sourceAccountArg}${selectiveDeployArgs.length > 0 ? ' `' : ''}`,
      ...selectiveDeployArgs,
    ];
    const azdoScript = [
      `$localSettingsPath = "$(localSettings.secureFilePath)"`,
      `if (-not $localSettingsPath -or -not (Test-Path $localSettingsPath)) { $localSettingsPath = "$(Build.SourcesDirectory)/local.settings.json" }`,
      `& "${deployScript}" \``,
      `  -AccountName       $accountName \``,
      `  -ResourceGroup     $resourceGroup \``,
      `  -SubscriptionId    $subscriptionId \``,
      `  -LocalSettingsPath $localSettingsPath \``,
      `  -SourceAccountName ${sourceAccountArg}${selectiveDeployArgs.length > 0 ? ' `' : ''}`,
      ...selectiveDeployArgs,
    ];
    const gitlabScript = [
      `- |`,
      `    if [ -f ".secure_files/settings.json" ]; then`,
      `      LOCAL_SETTINGS_PATH="$(pwd)/.secure_files/settings.json"`,
      `    else`,
      `      LOCAL_SETTINGS_PATH="$(pwd)/local.settings.json"`,
      `    fi`,
      `    pwsh -File "${deployScript}" -AccountName "$AUTOMATION_ACCOUNT_NAME" -ResourceGroup "$RESOURCE_GROUP" -SubscriptionId "$SUBSCRIPTION_ID" -LocalSettingsPath "$LOCAL_SETTINGS_PATH" -SourceAccountName "${account.accountName.replace(/"/g, '\\"')}"${selectiveGitLabArgs}`,
    ];

    switch (scope) {
      case 'runbooksEnvironmentsModulesCertificates':
        return {
          label: 'Runbooks, Environments, Modules, Certificates',
          pathFilters: [...runbookFilters, pipelineFilter, assetsFilter],
          githubScript,
          azdoScript,
          gitlabScript,
        };
      case 'full':
      default:
        return {
          label: 'Full Automation Account',
          pathFilters: [...runbookFilters, pipelineFilter, assetsFilter],
          githubScript,
          azdoScript,
          gitlabScript,
        };
    }
  }

  private async exportSchedulesManifest(rootPath: string, account: LinkedAccount): Promise<void> {
    const targetDir = path.join(this.pipelinesDir(rootPath, account.accountName), 'jsons');
    const targetFile = path.join(targetDir, `schedules.${account.accountName}.json`);

    try {
      const [schedules, jobSchedules] = await Promise.all([
        this.azure.listSchedules(account.subscriptionId, account.resourceGroup, account.accountName),
        this.azure.listJobSchedules(account.subscriptionId, account.resourceGroup, account.accountName),
      ]);

      const manifest = {
        schedules: schedules.map(s => {
          const entry: Record<string, unknown> = {
            name: s.name,
            frequency: s.frequency,
            startTime: s.startTime,
            isEnabled: s.isEnabled,
            timeZone: s.timeZone ?? 'UTC',
          };
          if (s.interval)          { entry.interval          = s.interval; }
          if (s.expiryTime)        { entry.expiryTime        = s.expiryTime; }
          if (s.description)       { entry.description       = s.description; }
          if (s.advancedSchedule)  { entry.advancedSchedule  = s.advancedSchedule; }
          return entry;
        }),
        jobSchedules: jobSchedules.map(js => {
          const entry: Record<string, unknown> = {
            scheduleName: js.scheduleName,
            runbookName:  js.runbookName,
          };
          if (js.runOn)      { entry.runOn      = js.runOn; }
          if (js.parameters) { entry.parameters = js.parameters; }
          return entry;
        }),
      };

      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(targetFile, JSON.stringify(manifest, null, 2), 'utf8');
      this.outputChannel.appendLine(`[cicd] schedules exported → ${targetFile} (${schedules.length} schedules, ${jobSchedules.length} links)`);
    } catch (e) {
      this.outputChannel.appendLine(`[cicd] schedule export failed: ${e instanceof Error ? e.message : String(e)}`);
      void vscode.window.showWarningMessage(`Could not export schedules: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Exports the account's currently defined Runtime (Execution) Environments to
   * jsons/runtimeEnvironments.<account>.json. Always regenerated (no secrets involved),
   * mirroring exportSchedulesManifest().
   */
  private async exportRuntimeEnvironmentsManifest(rootPath: string, account: LinkedAccount): Promise<void> {
    const targetDir = path.join(this.pipelinesDir(rootPath, account.accountName), 'jsons');
    const targetFile = path.join(targetDir, `runtimeEnvironments.${account.accountName}.json`);

    let environments: Awaited<ReturnType<AzureService['listRuntimeEnvironments']>> = [];
    try {
      environments = await this.azure.listRuntimeEnvironments(
        account.subscriptionId, account.resourceGroup, account.accountName
      );
    } catch (e) {
      this.outputChannel.appendLine(`[cicd] runtime environments live list failed for '${account.accountName}', exporting local metadata only: ${e instanceof Error ? e.message : String(e)}`);
    }

    try {
      // Azure's built-in environments (PowerShell-5.1, Python-3.10, ...) are named
      // "<language>-<version>" and are non-editable — a PUT against them fails with
      // Forbidden, so they must never land in the deployment manifest.
      const customEnvironments = environments.filter(env =>
        env.name.toLowerCase() !== `${env.language ?? ''}-${env.version ?? ''}`.toLowerCase()
      );

      const deployableEnvironments: Array<Record<string, unknown>> = customEnvironments.map(env => {
        const entry: Record<string, unknown> = {
          name: env.name,
          language: env.language,
          version: env.version,
          location: account.location ?? '',
        };
        if (env.description)     { entry.description     = env.description; }
        if (env.defaultPackages) { entry.defaultPackages  = env.defaultPackages; }
        return entry;
      });

      const deployableNames = new Set(deployableEnvironments.map(env => String(env.name).toLowerCase()));
      const assignedByName = new Map<string, { name: string; language?: string; version?: string }>();
      for (const meta of Object.values(account.runbooks ?? {})) {
        if (typeof meta === 'string' || !meta.runtimeEnvironment) { continue; }
        if (deployableNames.has(meta.runtimeEnvironment.toLowerCase())) { continue; }
        const language = meta.runbookType?.toLowerCase().startsWith('python') ? 'Python' : 'PowerShell';
        const existing = assignedByName.get(meta.runtimeEnvironment.toLowerCase());
        assignedByName.set(meta.runtimeEnvironment.toLowerCase(), {
          name: meta.runtimeEnvironment,
          language: existing?.language ?? language,
          version: existing?.version ?? meta.runtimeEnvironmentVersion,
        });
      }

      const assignedRuntimeEnvironments: Array<{ name: string }> = [];
      for (const env of Array.from(assignedByName.values()).sort((left, right) => left.name.localeCompare(right.name))) {
        if (env.language && env.version) {
          deployableEnvironments.push({
            name: env.name,
            language: env.language,
            version: env.version,
            location: account.location ?? '',
          });
          deployableNames.add(env.name.toLowerCase());
        } else {
          assignedRuntimeEnvironments.push({ name: env.name });
        }
      }

      const manifest: Record<string, unknown> = {
        runtimeEnvironments: deployableEnvironments,
      };
      if (assignedRuntimeEnvironments.length > 0) {
        // References used by offline validation only. Deployment ignores this
        // section; deployable custom environment definitions stay above.
        manifest.assignedRuntimeEnvironments = assignedRuntimeEnvironments;
      }

      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(targetFile, JSON.stringify(manifest, null, 2), 'utf8');
      this.outputChannel.appendLine(`[cicd] runtime environments exported → ${targetFile} (${deployableEnvironments.length} deployable, ${assignedRuntimeEnvironments.length} assignment reference(s), ${environments.length - customEnvironments.length} system-generated skipped)`);
    } catch (e) {
      this.outputChannel.appendLine(`[cicd] runtime environments export failed: ${e instanceof Error ? e.message : String(e)}`);
      void vscode.window.showWarningMessage(`Could not export runtime environments: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

export type { DeploymentScope };
