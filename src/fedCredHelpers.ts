/**
 * Pure builders for federated identity credentials (workload identity
 * federation) — the "Certificates & secrets → Federated credentials" scenarios
 * for GitLab CI and GitHub Actions.
 */

export const FED_CRED_AUDIENCE = 'api://AzureADTokenExchange';

export interface FedCredDraft {
  name: string;
  issuer: string;
  subject: string;
  audiences: string[];
}

/** Graph credential names allow only [A-Za-z0-9-] and cap at 120 chars. */
export function sanitizeFedCredName(raw: string): string {
  return raw
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 120);
}

/** GitLab branch scenario: CI jobs on a branch of a project can sign in as the app. */
export function buildGitLabFedCred(gitlabUrl: string, projectPath: string, branch: string): FedCredDraft {
  const issuer = gitlabUrl.trim().replace(/\/+$/, '');
  const path = projectPath.trim().replace(/^\/+|\/+$/g, '');
  const lastSegment = path.split('/').pop() ?? path;
  return {
    name: sanitizeFedCredName(`gitlab-${lastSegment}-${branch}`),
    issuer,
    subject: `project_path:${path}:ref_type:branch:ref:${branch.trim()}`,
    audiences: [FED_CRED_AUDIENCE],
  };
}

/** GitHub Actions branch scenario: workflow runs on a branch can sign in as the app. */
export function buildGitHubFedCred(orgRepo: string, branch: string): FedCredDraft {
  const repoPath = orgRepo.trim().replace(/^\/+|\/+$/g, '');
  const repoName = repoPath.split('/').pop() ?? repoPath;
  return {
    name: sanitizeFedCredName(`github-${repoName}-${branch}`),
    issuer: 'https://token.actions.githubusercontent.com',
    subject: `repo:${repoPath}:ref:refs/heads/${branch.trim()}`,
    audiences: [FED_CRED_AUDIENCE],
  };
}

/**
 * Parses a git remote URL (ssh or https form) into host + project path, used
 * to prefill the GitLab/GitHub inputs from the current workspace's repo.
 */
export function parseGitRemoteUrl(url: string): { host: string; path: string } | undefined {
  const trimmed = url.trim();
  // ssh: git@gitlab.com:group/project.git
  const ssh = /^(?:ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+)(?::\d+)?[:/]([\w./-]+?)(?:\.git)?\/?$/.exec(trimmed);
  // https: https://gitlab.com/group/project.git
  const https = /^https?:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/([\w./-]+?)(?:\.git)?\/?$/.exec(trimmed);
  const match = trimmed.startsWith('http') ? https : ssh;
  if (!match) { return undefined; }
  const [, host, path] = match;
  if (!host || !path || !path.includes('/')) { return undefined; }
  return { host, path };
}
