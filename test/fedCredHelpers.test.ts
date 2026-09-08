import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeFedCredName, buildGitLabFedCred, buildGitHubFedCred, parseGitRemoteUrl, FED_CRED_AUDIENCE,
} from '../src/fedCredHelpers.js';

describe('fedCredHelpers', () => {
  it('builds the GitLab branch credential exactly like the portal instructions', () => {
    const cred = buildGitLabFedCred('https://gitlab.com', 'mygroup/myproject', 'main');
    assert.equal(cred.issuer, 'https://gitlab.com');
    assert.equal(cred.subject, 'project_path:mygroup/myproject:ref_type:branch:ref:main');
    assert.deepEqual(cred.audiences, ['api://AzureADTokenExchange']);
    assert.equal(cred.name, 'gitlab-myproject-main');
  });

  it('normalizes self-hosted GitLab URLs and project paths', () => {
    const cred = buildGitLabFedCred('https://git.contoso.com/', '/team/sub/app/', 'release/v1');
    assert.equal(cred.issuer, 'https://git.contoso.com');
    assert.equal(cred.subject, 'project_path:team/sub/app:ref_type:branch:ref:release/v1');
    assert.equal(cred.name, 'gitlab-app-release-v1');
  });

  it('builds the GitHub Actions branch credential', () => {
    const cred = buildGitHubFedCred('myorg/myrepo', 'main');
    assert.equal(cred.issuer, 'https://token.actions.githubusercontent.com');
    assert.equal(cred.subject, 'repo:myorg/myrepo:ref:refs/heads/main');
    assert.equal(cred.name, 'github-myrepo-main');
    assert.deepEqual(cred.audiences, [FED_CRED_AUDIENCE]);
  });

  it('sanitizes credential names to Graph rules', () => {
    assert.equal(sanitizeFedCredName('my app (test)!'), 'my-app-test');
    assert.equal(sanitizeFedCredName('--already--dashed--'), 'already-dashed');
    assert.equal(sanitizeFedCredName('x'.repeat(200)).length, 120);
  });

  it('parses ssh and https git remote urls', () => {
    assert.deepEqual(parseGitRemoteUrl('git@gitlab.com:group/project.git'), { host: 'gitlab.com', path: 'group/project' });
    assert.deepEqual(parseGitRemoteUrl('https://gitlab.com/group/sub/project.git'), { host: 'gitlab.com', path: 'group/sub/project' });
    assert.deepEqual(parseGitRemoteUrl('https://github.com/org/repo'), { host: 'github.com', path: 'org/repo' });
    assert.deepEqual(parseGitRemoteUrl('ssh://git@git.contoso.com:2222/team/app.git'), { host: 'git.contoso.com', path: 'team/app' });
    assert.equal(parseGitRemoteUrl('not a url'), undefined);
  });
});
