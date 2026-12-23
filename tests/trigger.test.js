import test from 'node:test';
import assert from 'node:assert/strict';
import { runManagedBuildTrigger } from '../lib/trigger.js';
import { XcodeCloudBuildProvider } from '../lib/build-provider.js';

const source = { state: 'OPEN', headRefOid: 'head', headRefName: 'fix', baseRefName: 'main', isCrossRepository: false };
const intent = { purpose: 'pull_request', workflowId: 'uat', branch: 'fix', commitSha: 'head', pullRequest: '147' };
const unusedProvider = { trigger: async () => assert.fail('superseded jobs must not reach Apple') };

test('a queued trigger cannot build the wrong track after a PR retarget', async () => {
  const result = await runManagedBuildTrigger(unusedProvider, {
    getPullRequestSource: () => source,
  }, { ...intent, targetBranch: 'develop' });
  assert.deepEqual(result, { action: 'superseded', reason: 'target_changed' });
});

test('queued PR builds stop after closure, merge or a branch rename', async () => {
  for (const [change, reason] of [
    [{ state: 'CLOSED' }, 'pull_request_closed'], [{ state: 'MERGED' }, 'pull_request_closed'],
    [{ headRefName: 'renamed' }, 'branch_changed'],
  ]) {
    const github = { getPullRequestSource: () => ({ ...source, ...change }) };
    assert.deepEqual(await runManagedBuildTrigger(unusedProvider, github, intent), { action: 'superseded', reason });
  }
});

test('fork PRs can use an Apple PR relationship and never use a same-named upstream branch', async () => {
  const github = { getPullRequestSource: () => ({ ...source, isCrossRepository: true }) };
  const asc = {
    getWorkflowBranchReference: async () => assert.fail('the upstream branch belongs to a different repository'),
    getWorkflowPullRequest: async () => null,
    getWorkflowRunStatus: async (_workflow, _sha, branch, pr, _prId, branchId) => {
      assert.equal(branch, null);
      assert.equal(branchId, null);
      assert.equal(pr, intent.pullRequest);
      return { found: false };
    },
  };
  const provider = new XcodeCloudBuildProvider(asc);
  await assert.rejects(runManagedBuildTrigger(provider, github, intent, true), { code: 'SOURCE_PULL_REQUEST_NOT_FOUND' });
  asc.getWorkflowPullRequest = async () => ({ id: 'apple-pr' });
  const preview = await runManagedBuildTrigger(provider, github, intent, true);
  assert.equal(preview.pullRequestId, 'apple-pr');
});

test('replayed production pushes cannot rebuild a released or unverifiable source', async () => {
  const sha = 'a'.repeat(40);
  const production = { purpose: 'production', workflowId: 'release', branch: 'main', commitSha: sha };
  const asc = {
    getLiveProductionBuild: async () => ({ live: true, version: '1.8', buildNumber: '360', buildId: 'live' }),
    getBuildSource: async () => ({ found: false }),
    getWorkflowBranchReference: async () => ({ id: 'ref' }),
    getWorkflowRunStatus: async () => ({ found: false }),
    startWorkflowBuild: async () => assert.fail('must not rebuild the live release'),
  };
  const provider = new XcodeCloudBuildProvider(asc);
  const github = { getBranchHead: () => sha, getReleaseTagCommit: async () => sha };
  assert.deepEqual(await runManagedBuildTrigger(provider, github, production), {
    action: 'superseded', reason: 'already_live',
  });
  github.getReleaseTagCommit = async () => null;
  await assert.rejects(runManagedBuildTrigger(provider, github, production, true), {
    statusCode: 503, retryAfter: 5, beforeBuildStart: true,
  });
  github.getReleaseTagCommit = async () => 'b'.repeat(40);
  assert.equal((await runManagedBuildTrigger(provider, github, production, true)).action, 'would_start');
});
