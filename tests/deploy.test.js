import test from 'node:test';
import assert from 'node:assert/strict';

import { recoverMissedProductionBuild, runDeployCheck } from '../lib/deploy.js';

async function withWorkflowId(workflowId, fn) {
  const previousWorkflowId = process.env.XCODE_WORKFLOW_ID;
  process.env.XCODE_WORKFLOW_ID = workflowId;

  try {
    await fn();
  } finally {
    if (previousWorkflowId === undefined) {
      delete process.env.XCODE_WORKFLOW_ID;
    } else {
      process.env.XCODE_WORKFLOW_ID = previousWorkflowId;
    }
  }
}

async function withTriggerRecovery(fn) {
  const previous = process.env.RECOVER_MISSED_XCODE_BUILDS;
  process.env.RECOVER_MISSED_XCODE_BUILDS = 'true';

  try {
    await withWorkflowId('workflow-1', fn);
  } finally {
    if (previous === undefined) {
      delete process.env.RECOVER_MISSED_XCODE_BUILDS;
    } else {
      process.env.RECOVER_MISSED_XCODE_BUILDS = previous;
    }
  }
}

function createASC(overrides = {}) {
  return {
    checkBuildInReview: async () => ({ inReview: false }),
    checkRejectedVersion: async () => ({ rejected: false }),
    checkVersionWithUnresolvedIssues: async () => ({ hasUnresolvedIssues: false }),
    getLiveProductionBuild: async () => ({ live: false, buildId: null }),
    getTestFlightReadyBuilds: async () => [],
    getBuildSource: async () => ({
      found: true,
      commitSha: 'abcdef1234567890',
      workflowId: 'workflow-1',
      workflowName: 'Publish to App Store',
    }),
    getBuildByNumber: async buildNumber => ({
      buildId: `build-${buildNumber}`,
      version: buildNumber === '101' ? '1.2.4' : '1.2.3',
    }),
    getOrCreateAppStoreVersion: async version => ({
      exists: true,
      versionId: `version-${version}`,
      state: 'PREPARE_FOR_SUBMISSION',
    }),
    selectBuildForVersion: async () => {},
    updateReleaseNotes: async () => {},
    submitForReview: async () => {},
    removeReviewSubmissionItem: async () => {},
    waitForVersionEditable: async () => 'PREPARE_FOR_SUBMISSION',
    getWorkflowBranchReference: async () => ({ id: 'main-ref', name: 'main' }),
    ...overrides,
  };
}

function createGitHub(overrides = {}) {
  return {
    getReleaseTagCommit: async () => null,
    findPRFromCommit: () => 123,
    getPRDetails: () => ({ title: 'Release build' }),
    extractReleaseNotes: () => 'Release build',
    addPRComment: () => true,
    upsertPRComment: () => 'created',
    upsertIssue: () => ({ number: 456, url: 'https://github.test/issues/456', action: 'created' }),
    closeIssueByMarker: () => false,
    ...overrides,
  };
}

test('surfaces App Store requirements on the release PR without hiding the failure', async () => {
  await withWorkflowId('workflow-1', async () => {
    const failure = new Error('API Error 409: This resource cannot be reviewed');
    failure.statusCode = 409;
    failure.reviewSubmissionId = 'submission-1';
    failure.reviewSubmissionItemId = 'item-1';
    failure.appStoreErrors = [{
      code: 'STATE_ERROR.SCREENSHOT_REQUIRED.APP_IPAD_PRO_3GEN_129',
      title: 'App screenshot missing (APP_IPAD_PRO_3GEN_129)',
      detail: 'A screenshot with type ipadPro129 is required but was not provided',
    }];
    const events = [];
    let posted = null;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
      getBuildByNumber: async () => ({ buildId: 'build-161', version: '1.2' }),
      submitForReview: async () => { throw failure; },
      removeReviewSubmissionItem: async itemId => {
        events.push(`delete:${itemId}`);
      },
    });
    const github = createGitHub({
      upsertIssue: () => {
        events.push('issue');
        return { number: 456, url: 'https://github.test/issues/456', action: 'created' };
      },
      upsertPRComment: (prNumber, marker, comment) => {
        events.push('comment');
        posted = { prNumber, marker, comment };
        return 'created';
      },
    });

    await assert.rejects(runDeployCheck(asc, github, false), error => error === failure);
    assert.equal(posted.prNumber, 123);
    assert.match(posted.marker, /version-1\.2:161/);
    assert.match(posted.comment, /App screenshot missing \(APP_IPAD_PRO_3GEN_129\)/);
    assert.match(posted.comment, /ipadPro129 is required/);
    assert.match(posted.comment, /Build #161 remains selected for version 1\.2/);
    assert.match(posted.comment, /A new build is not required/);
    assert.match(posted.comment, /Track remediation in \[#456\]/);
    assert.deepEqual(events, ['issue', 'comment', 'delete:item-1']);
  });
});

test('keeps a failed draft when the release PR cannot be notified', async () => {
  await withWorkflowId('workflow-1', async () => {
    const failure = new Error('Submission failed');
    failure.reviewSubmissionId = 'submission-1';
    let deleted = false;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
      getBuildByNumber: async () => ({ buildId: 'build-161', version: '1.2' }),
      submitForReview: async () => { throw failure; },
      removeReviewSubmissionItem: async () => {
        deleted = true;
        return { removed: true, state: 'READY_FOR_REVIEW' };
      },
    });
    const github = createGitHub({ upsertPRComment: () => false });

    await assert.rejects(runDeployCheck(asc, github, false), error => error === failure);
    assert.equal(deleted, false);
  });
});

test('keeps a review item when submission may already have succeeded', async () => {
  await withWorkflowId('workflow-1', async () => {
    const failure = new Error('PATCH response was lost');
    failure.ambiguousResult = true;
    failure.code = 'EAMBIGUOUSRESULT';
    failure.reviewSubmissionId = 'submission-1';
    failure.reviewSubmissionItemId = 'item-1';
    let deleted = false;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
      getBuildByNumber: async () => ({ buildId: 'build-161', version: '1.2' }),
      submitForReview: async () => { throw failure; },
      removeReviewSubmissionItem: async () => { deleted = true; },
    });

    await assert.rejects(runDeployCheck(asc, createGitHub(), false), error => error === failure);
    assert.equal(deleted, false);
  });
});

test('syncs repository metadata from production head and honors managed release notes', async () => {
  await withWorkflowId('workflow-1', async () => {
    const events = [];
    let issueResolution = null;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
      getBuildByNumber: async () => ({ buildId: 'build-161', version: '1.2' }),
      getAppStoreVersionLocalizations: async () => ([
        { id: 'localization-en-US', attributes: { locale: 'en-US' } },
      ]),
      updateAppStoreVersionLocalization: async (_id, attributes) => events.push(['metadata', attributes]),
      updateReleaseNotes: async () => assert.fail('PR-title notes must not replace managed whats_new'),
      selectBuildForVersion: async () => events.push(['select']),
      submitForReview: async () => events.push(['submit']),
    });
    const github = createGitHub({
      getProductionHead: () => 'production-head',
      getRepositoryTree: (directory, ref) => {
        assert.equal(directory, 'AppStore');
        assert.equal(ref, 'production-head');
        return [
          { path: 'AppStore', type: 'tree', sha: 'root' },
          { path: 'AppStore/en-US/whats_new.txt', type: 'blob', sha: 'notes' },
        ];
      },
      getRepositoryBlob: sha => Buffer.from(sha === 'notes' ? 'Repository notes\n' : ''),
      closeIssueByMarker: (marker, comment) => {
        issueResolution = { marker, comment };
        return { number: 456 };
      },
    });

    await runDeployCheck(asc, github, false, { metadataPath: 'AppStore' });
    assert.deepEqual(events, [
      ['metadata', { whatsNew: 'Repository notes' }],
      ['select'],
      ['submit'],
    ]);
    assert.deepEqual(issueResolution, {
      marker: '<!-- merge4appstore:release-issue:version-1.2 -->',
      comment: 'Build #161 was successfully submitted to App Store review. Fixing release PR: #123.',
    });
  });
});

test('attributes and selects a candidate by its exact App Store build id', async () => {
  await withWorkflowId('workflow-1', async () => {
    let selectedBuildId = null;
    let attributedCommit = null;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '101', version: '1.2', buildId: 'build-target' },
      ]),
      getBuildSource: async (buildId, buildNumber) => {
        assert.equal(buildId, 'build-target');
        assert.equal(buildNumber, '101');
        return {
          found: true,
          commitSha: 'target-commit-sha',
          workflowId: 'workflow-1',
          workflowName: 'Publish to App Store',
        };
      },
      getBuildByNumber: async () => assert.fail('must not reselect a build by number'),
      selectBuildForVersion: async (_versionId, buildId) => {
        selectedBuildId = buildId;
      },
    });
    const github = createGitHub({
      findPRFromCommit: commitSha => {
        attributedCommit = commitSha;
        return 123;
      },
    });

    await runDeployCheck(asc, github, false);

    assert.equal(attributedCommit, 'target-commit-sha');
    assert.equal(selectedBuildId, 'build-target');
  });
});

test('retries issue cleanup from observed review state without repeating submission', async () => {
  await withWorkflowId('workflow-1', async () => {
    let submissions = 0;
    let passes = 0;
    let cleanupAttempts = 0;
    const asc = createASC({
      checkBuildInReview: async () => {
        passes += 1;
        return passes === 1 ? { inReview: false } : {
          inReview: true,
          version: '1.2',
          versionId: 'version-1.2',
          buildNumber: '161',
          state: 'WAITING_FOR_REVIEW',
        };
      },
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
      getBuildByNumber: async () => ({ buildId: 'build-161', version: '1.2' }),
      submitForReview: async () => { submissions += 1; },
    });
    const github = createGitHub({
      closeIssueByMarker: () => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) throw new Error('GitHub unavailable');
        return { number: 456 };
      },
    });

    await runDeployCheck(asc, github, false);
    await runDeployCheck(asc, github, false);

    assert.equal(submissions, 1);
    assert.equal(cleanupAttempts, 2);
  });
});

test('reconstructs version state from observed App Review and live release state', async () => {
  await withWorkflowId('workflow-1', async () => {
    const events = [];
    const asc = createASC({
      checkBuildInReview: async () => ({
        inReview: true,
        version: '1.2',
        versionId: 'version-1.2',
        buildId: 'build-161',
        buildNumber: '161',
        state: 'IN_REVIEW',
      }),
      getBuildSource: async () => ({ found: true, commitSha: 'a'.repeat(40) }),
      getLiveProductionBuild: async () => ({
        live: true,
        version: '1.1',
        buildId: 'build-160',
        buildNumber: '160',
      }),
    });

    await runDeployCheck(asc, createGitHub(), false, {
      onVersionSubmitted: details => events.push(['submitted', details]),
      onVersionReleased: details => events.push(['released', details]),
    });

    assert.deepEqual(events, [
      ['submitted', {
        version: '1.2',
        versionId: 'version-1.2',
        buildId: 'build-161',
        state: 'IN_REVIEW',
      }],
      ['released', { version: '1.1', buildId: 'build-160' }],
    ]);
  });
});

test('records a successful submission after App Store Connect accepts it', async () => {
  await withWorkflowId('workflow-1', async () => {
    const events = [];
    const asc = createASC({
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
    });

    await runDeployCheck(asc, createGitHub(), false, {
      onVersionSubmitted: details => events.push(details),
    });

    assert.deepEqual(events, [{
      version: '1.2',
      versionId: 'version-1.2',
      buildId: 'build-161',
      state: 'SUBMITTED',
    }]);
  });
});

test('retries reconciliation if durable version state cannot be recorded', async () => {
  await withWorkflowId('workflow-1', async () => {
    const stateFailure = new Error('version state unavailable');
    let submissions = 0;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
      submitForReview: async () => { submissions += 1; },
    });

    await assert.rejects(
      runDeployCheck(asc, createGitHub(), false, {
        onVersionSubmitted: async () => { throw stateFailure; },
      }),
      error => error === stateFailure,
    );
    assert.equal(submissions, 1);
  });
});

test('metadata reconciliation retries the blocked build without recovering an Xcode build', async () => {
  await withTriggerRecovery(async () => {
    let submitted = false;
    const asc = createASC({
      checkVersionWithUnresolvedIssues: async () => ({
        hasUnresolvedIssues: true,
        buildNumber: '161',
        version: '1.2',
        versionId: 'version-1.2',
        state: 'PREPARE_FOR_SUBMISSION',
        blockReason: 'unresolved_review',
      }),
      getWorkflowRunStatus: async () => assert.fail('metadata reconciliation must skip trigger recovery'),
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '161', version: '1.2', buildId: 'build-161' },
      ]),
      getBuildByNumber: async () => ({ buildId: 'build-161', version: '1.2' }),
      getAppStoreVersionLocalizations: async () => ([
        { id: 'localization-en-US', attributes: { locale: 'en-US' } },
      ]),
      updateAppStoreVersionLocalization: async () => {},
      submitForReview: async () => { submitted = true; },
    });
    const github = createGitHub({
      getProductionHead: () => 'metadata-head',
      getRepositoryTree: () => ([
        { path: 'AppStore', type: 'tree', sha: 'root' },
        { path: 'AppStore/en-US/promotional_text.txt', type: 'blob', sha: 'promo' },
      ]),
      getRepositoryBlob: () => Buffer.from('Updated\n'),
    });

    await runDeployCheck(asc, github, false, {
      metadataPath: 'AppStore',
      reconcileMetadata: true,
    });
    assert.equal(submitted, true);
  });
});

test('recovers a missed production workflow trigger for a merged PR', async () => {
  await withTriggerRecovery(async () => {
    let started = null;
    const asc = createASC({
      getWorkflowRunStatus: async () => ({ found: false, unknownActiveBranchRun: null }),
      getWorkflowBranchReference: async () => ({ id: 'main-ref', name: 'main' }),
      startWorkflowBuild: async (workflowId, sourceReferenceId) => {
        started = { workflowId, sourceReferenceId };
        return { runId: 'run-1', number: 140, executionProgress: 'PENDING' };
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
    });

    const result = await recoverMissedProductionBuild(asc, github, false);

    assert.deepEqual(started, {
      workflowId: 'workflow-1',
      sourceReferenceId: 'main-ref',
    });
    assert.deepEqual(result, { waiting: true });
  });
});

test('uses bounded asynchronous GitHub lookups during trigger recovery', async () => {
  await withTriggerRecovery(async () => {
    const calls = [];
    const asc = createASC({
      getWorkflowRunStatus: async () => ({ found: true, executionProgress: 'COMPLETE', completionStatus: 'SUCCEEDED' }),
    });
    const github = createGitHub({
      getProductionHead: () => { throw new Error('synchronous head lookup used'); },
      findPRFromCommit: () => { throw new Error('synchronous PR lookup used'); },
      getProductionHeadAsync: async options => {
        calls.push(['head', options]);
        return 'a'.repeat(40);
      },
      findPRFromCommitAsync: async (commitSha, options) => {
        calls.push(['pull', commitSha, options]);
        return '123';
      },
    });

    const result = await recoverMissedProductionBuild(asc, github, false);

    assert.deepEqual(calls, [
      ['head', { strict: true }],
      ['pull', 'a'.repeat(40), { strict: true }],
    ]);
    assert.deepEqual(result, { waiting: false, commitSha: 'a'.repeat(40) });
  });
});

test('does not duplicate an existing production run for the release commit', async () => {
  await withTriggerRecovery(async () => {
    let started = false;
    const asc = createASC({
      getWorkflowRunStatus: async () => ({
        found: true,
        runId: 'run-1',
        number: 140,
        executionProgress: 'RUNNING',
        completionStatus: null,
      }),
      startWorkflowBuild: async () => {
        started = true;
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
    });

    const result = await recoverMissedProductionBuild(asc, github, false);

    assert.equal(started, false);
    assert.deepEqual(result, { waiting: true });
  });
});

test('waits for an active branch run whose commit metadata is not populated', async () => {
  await withTriggerRecovery(async () => {
    let started = false;
    const asc = createASC({
      getWorkflowRunStatus: async () => ({
        found: false,
        unknownActiveBranchRun: {
          runId: 'run-1',
          number: 140,
          executionProgress: 'PENDING',
        },
      }),
      startWorkflowBuild: async () => {
        started = true;
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
    });

    const result = await recoverMissedProductionBuild(asc, github, false);

    assert.equal(started, false);
    assert.deepEqual(result, { waiting: true });
  });
});

test('does not trigger production for a direct push without a merged PR', async () => {
  await withTriggerRecovery(async () => {
    let queriedRuns = false;
    const asc = createASC({
      getWorkflowRunStatus: async () => {
        queriedRuns = true;
        return { found: false };
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
      findPRFromCommit: () => null,
    });

    const result = await recoverMissedProductionBuild(asc, github, false);

    assert.equal(queriedRuns, false);
    assert.deepEqual(result, { waiting: false, commitSha: 'abcdef1234567890' });
  });
});

test('fails the deploy pass after an ambiguous recovered build start', async () => {
  await withTriggerRecovery(async () => {
    let inspectedCandidates = false;
    const ambiguous = new Error('build start response was lost');
    ambiguous.code = 'EAMBIGUOUSRESULT';
    ambiguous.ambiguousResult = true;
    const asc = createASC({
      getWorkflowRunStatus: async () => ({ found: false, unknownActiveBranchRun: null }),
      startWorkflowBuild: async () => { throw ambiguous; },
      getTestFlightReadyBuilds: async () => {
        inspectedCandidates = true;
        return [{ buildNumber: '139', version: '1.1', buildId: 'build-139' }];
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
    });

    await assert.rejects(runDeployCheck(asc, github, false), error => error === ambiguous);

    assert.equal(inspectedCandidates, false);
  });
});

test('fails the deploy pass after a retryable build-status lookup failure', async () => {
  await withTriggerRecovery(async () => {
    let inspectedCandidates = false;
    const outage = new Error('Xcode Cloud unavailable');
    outage.statusCode = 503;
    outage.retryAfter = 5;
    const asc = createASC({
      getWorkflowRunStatus: async () => { throw outage; },
      getTestFlightReadyBuilds: async () => {
        inspectedCandidates = true;
        return [{ buildNumber: '139', version: '1.1', buildId: 'build-139' }];
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
    });

    await assert.rejects(runDeployCheck(asc, github, false), error => error === outage);

    assert.equal(inspectedCandidates, false);
  });
});

test('fails visibly when the production head cannot be resolved', async () => {
  await withTriggerRecovery(async () => {
    let inspectedCandidates = false;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => {
        inspectedCandidates = true;
        return [];
      },
    });
    const github = createGitHub({ getProductionHead: () => null });

    await assert.rejects(
      runDeployCheck(asc, github, false),
      error => error.statusCode === 503 && /production branch head/.test(error.message),
    );
    assert.equal(inspectedCandidates, false);
  });
});

test('fails visibly while Xcode Cloud has no production branch reference', async () => {
  await withTriggerRecovery(async () => {
    let inspectedCandidates = false;
    const asc = createASC({
      getWorkflowRunStatus: async () => ({ found: false }),
      getWorkflowBranchReference: async () => null,
      getTestFlightReadyBuilds: async () => {
        inspectedCandidates = true;
        return [];
      },
    });
    const github = createGitHub({ getProductionHead: () => 'abcdef1234567890' });

    await assert.rejects(
      runDeployCheck(asc, github, false),
      error => error.statusCode === 503 && /branch reference/.test(error.message),
    );
    assert.equal(inspectedCandidates, false);
  });
});

test('dry run reports recovery without starting Xcode Cloud', async () => {
  await withTriggerRecovery(async () => {
    let started = false;
    const asc = createASC({
      getWorkflowRunStatus: async () => ({ found: false, unknownActiveBranchRun: null }),
      getWorkflowBranchReference: async () => ({ id: 'main-ref', name: 'main' }),
      startWorkflowBuild: async () => {
        started = true;
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
    });

    const result = await recoverMissedProductionBuild(asc, github, true);

    assert.equal(started, false);
    assert.deepEqual(result, { waiting: true });
  });
});

test('does not submit an older production build while the current build is processing', async () => {
  await withTriggerRecovery(async () => {
    let submitted = false;
    const asc = createASC({
      getWorkflowRunStatus: async () => ({
        found: true,
        runId: 'run-140',
        number: 140,
        executionProgress: 'COMPLETE',
        completionStatus: 'SUCCEEDED',
      }),
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '139', version: '1.1', buildId: 'build-139' },
      ]),
      getBuildSource: async () => ({
        found: true,
        commitSha: 'older1234567890',
        workflowId: 'workflow-1',
        workflowName: 'Publish to App Store',
      }),
      submitForReview: async () => {
        submitted = true;
      },
    });
    const github = createGitHub({
      getProductionHead: () => 'abcdef1234567890',
    });

    await runDeployCheck(asc, github, false);

    assert.equal(submitted, false);
  });
});

test('does not resubmit the same rejected build on cron runs', async () => {
  await withWorkflowId('workflow-1', async () => {
    let submitted = false;
    const asc = createASC({
      checkRejectedVersion: async () => ({
        rejected: true,
        blockReason: 'rejected',
        version: '1.2.3',
        state: 'REJECTED',
        buildNumber: '100',
        versionId: 'version-123',
      }),
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '100', version: '1.2.3', buildId: 'build-100' },
        { buildNumber: '99', version: '1.2.2', buildId: 'build-99' },
      ]),
      submitForReview: async () => {
        submitted = true;
      },
    });

    await runDeployCheck(asc, createGitHub(), false);

    assert.equal(submitted, false);
  });
});

test('submits a newer build after a rejection', async () => {
  await withWorkflowId('workflow-1', async () => {
    let selectedBuildId = null;
    let submittedVersionId = null;
    const asc = createASC({
      checkRejectedVersion: async () => ({
        rejected: true,
        blockReason: 'rejected',
        version: '1.2.3',
        state: 'REJECTED',
        buildNumber: '100',
        versionId: 'version-123',
      }),
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '101', version: '1.2.4', buildId: 'build-101' },
        { buildNumber: '100', version: '1.2.3', buildId: 'build-100' },
      ]),
      selectBuildForVersion: async (_versionId, buildId) => {
        selectedBuildId = buildId;
      },
      submitForReview: async versionId => {
        submittedVersionId = versionId;
      },
    });

    await runDeployCheck(asc, createGitHub(), false);

    assert.equal(selectedBuildId, 'build-101');
    assert.equal(submittedVersionId, 'version-1.2.4');
  });
});

test('withdraws the current review and submits a newer production build without PR attribution', async () => {
  await withWorkflowId('workflow-1', async () => {
    const events = [];
    const asc = createASC({
      checkBuildInReview: async () => ({
        inReview: true,
        version: '1.2.3',
        state: 'WAITING_FOR_REVIEW',
        buildNumber: '100',
        versionId: 'version-123',
      }),
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '101', version: '1.2.3', buildId: 'build-101' },
        { buildNumber: '100', version: '1.2.3', buildId: 'build-100' },
      ]),
      getBuildByNumber: async () => ({ buildId: 'build-101', version: '1.2.3' }),
      cancelReview: async versionId => {
        events.push(['cancel', versionId]);
        return { success: true };
      },
      waitForVersionEditable: async versionId => {
        events.push(['editable', versionId]);
        return 'PREPARE_FOR_SUBMISSION';
      },
      selectBuildForVersion: async (versionId, buildId) => events.push(['select', versionId, buildId]),
      submitForReview: async versionId => events.push(['submit', versionId]),
    });
    const github = createGitHub({ findPRFromCommit: () => null });

    await runDeployCheck(asc, github, false);

    assert.deepEqual(events, [
      ['cancel', 'version-123'],
      ['editable', 'version-123'],
      ['select', 'version-1.2.3', 'build-101'],
      ['submit', 'version-1.2.3'],
    ]);
  });
});

test('does not resubmit a draft build with unresolved review issues when no newer build exists', async () => {
  await withWorkflowId('workflow-1', async () => {
    let submitted = false;
    const asc = createASC({
      checkVersionWithUnresolvedIssues: async () => ({
        hasUnresolvedIssues: true,
        blockReason: 'unresolved_review',
        version: '1.2.3',
        state: 'PREPARE_FOR_SUBMISSION',
        buildNumber: '100',
        versionId: 'version-123',
      }),
      getTestFlightReadyBuilds: async () => ([
        { buildNumber: '100', version: '1.2.3', buildId: 'build-100' },
      ]),
      submitForReview: async () => {
        submitted = true;
      },
    });

    await runDeployCheck(asc, createGitHub(), false);

    assert.equal(submitted, false);
  });
});

function promotionGitHub({ merged = true, headTree = 'tree' } = {}) {
  return createGitHub({
    productionBranch: 'main',
    getBranchSnapshot: ref => ({ sha: ref === 'main' ? 'merge' : ref, treeSha: ref === 'main' ? 'tree' : headTree }),
    findPRFromCommitAsync: async () => merged ? '147' : null,
    getPRDetailsAsync: async () => ({ headRefOid: 'preview' }),
    getProductionHead: () => 'merge',
  });
}

test('unmerged production previews stay in TestFlight even with recovery disabled', async () => {
  await withWorkflowId('workflow-1', async () => {
    let selected = false;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => [{ buildId: 'preview-build', buildNumber: '200', version: '1.4' }],
      getBuildSource: async () => ({ found: true, commitSha: 'preview', workflowId: 'workflow-1' }),
      selectBuildForVersion: async () => { selected = true; },
    });
    await runDeployCheck(asc, promotionGitHub({ merged: false }), false, { productionPullRequests: true });
    assert.equal(selected, false);
  });
});

test('a merge promotes the exact preview build across differing merge and head SHAs', async () => {
  await withWorkflowId('workflow-1', async () => {
    const events = [];
    const asc = createASC({
      getTestFlightReadyBuilds: async () => [{ buildId: 'preview-build', buildNumber: '200', version: '1.4' }],
      getBuildSource: async () => ({ found: true, commitSha: 'preview', workflowId: 'workflow-1' }),
      selectBuildForVersion: async (_version, id) => events.push(['selected', id]),
      submitForReview: async () => events.push(['submitted']),
    });
    await runDeployCheck(asc, promotionGitHub(), false, { productionPullRequests: true });
    assert.deepEqual(events, [['selected', 'preview-build'], ['submitted']]);
  });
});

test('merge conflict resolutions cannot promote a preview with different contents', async () => {
  await withWorkflowId('workflow-1', async () => {
    let submitted = false;
    const asc = createASC({
      getTestFlightReadyBuilds: async () => [{ buildId: 'preview-build', buildNumber: '200', version: '1.4' }],
      getBuildSource: async () => ({ found: true, commitSha: 'preview', workflowId: 'workflow-1' }),
      submitForReview: async () => { submitted = true; },
    });
    await runDeployCheck(asc, promotionGitHub({ headTree: 'other-tree' }), false, { productionPullRequests: true });
    assert.equal(submitted, false);
  });
});

test('switching to a public workflow cannot resubmit already-live code as a new version', async () => {
  await withWorkflowId('workflow-1', async () => {
    let queriedCandidates = false;
    const asc = createASC({
      getLiveProductionBuild: async () => ({ live: true, version: '1.11', buildNumber: '1725', buildId: 'live' }),
      getBuildSource: async id => { assert.equal(id, 'live'); return { found: true, commitSha: 'merge' }; },
      getTestFlightReadyBuilds: async () => { queriedCandidates = true; return [{ buildId: 'old-beta', version: '1.12', buildNumber: '1723' }]; },
    });
    await runDeployCheck(asc, promotionGitHub(), false, { productionPullRequests: true });
    assert.equal(queriedCandidates, false);
  });
});

test('a new production merge can promote a preview while the older merge remains live', async () => {
  await withWorkflowId('workflow-1', async () => {
    let submitted = false;
    const asc = createASC({
      getLiveProductionBuild: async () => ({ live: true, version: '1.11', buildNumber: '1725', buildId: 'live' }),
      getBuildSource: async id => ({ found: true, commitSha: id === 'live' ? 'previous-production' : 'preview', workflowId: 'workflow-1' }),
      getTestFlightReadyBuilds: async () => [{ buildId: 'new-preview', version: '1.12', buildNumber: '1773' }],
      submitForReview: async () => { submitted = true; },
    });
    await runDeployCheck(asc, promotionGitHub(), false, { productionPullRequests: true });
    assert.equal(submitted, true);
  });
});

test('unverifiable live source cannot approve another preview submission', async () => {
  const asc = createASC({
    getLiveProductionBuild: async () => ({ live: true, buildNumber: '1725', buildId: 'live' }),
    getBuildSource: async () => ({ found: false }),
  });
  await assert.rejects(runDeployCheck(asc, promotionGitHub(), false, { productionPullRequests: true }), /Could not verify the live production source/);
});

const releasedSha = 'a'.repeat(40);
const liveBuild = { live: true, version: '1.8', buildNumber: '360', buildId: 'live-360' };

test('expired Xcode Cloud history cannot rebuild the released PR or submit a duplicate', async () => {
  await withTriggerRecovery(async () => {
    const calls = [];
    const asc = createASC({
      getLiveProductionBuild: async () => liveBuild,
      getWorkflowRunStatus: async () => { calls.push('history'); return { found: false }; },
      startWorkflowBuild: async () => { calls.push('started'); return { number: 366 }; },
      getTestFlightReadyBuilds: async () => { calls.push('candidates'); return []; },
      getBuildSource: async () => assert.fail('the tag survives Xcode Cloud history expiry'),
    });
    const github = createGitHub({
      getProductionHead: () => releasedSha,
      getReleaseTagCommit: async tag => { calls.push(tag); return releasedSha; },
    });
    const releases = [];
    const options = { onVersionReleased: release => releases.push(release) };
    await runDeployCheck(asc, github, false, options);
    await runDeployCheck(asc, github, true, options);
    assert.deepEqual(calls, ['v1.8-360', 'v1.8-360']);
    assert.deepEqual(releases, [{ version: '1.8', buildId: 'live-360' }]);
  });
});

test('a different build of the live commit cannot be submitted even on a metadata retry', async () => {
  await withWorkflowId('workflow-1', async () => {
    for (const reconcileMetadata of [false, true]) {
      const calls = [];
      const asc = createASC({
        getLiveProductionBuild: async () => liveBuild,
        getTestFlightReadyBuilds: async () => [
          { buildId: 'duplicate', version: '1.9', buildNumber: '366' },
          { buildId: 'older', version: '1.9', buildNumber: '365' },
        ],
        getBuildSource: async id => {
          calls.push(id);
          return { found: true, workflowId: 'workflow-1', commitSha: releasedSha };
        },
        selectBuildForVersion: async () => calls.push('selected'),
        submitForReview: async () => calls.push('submitted'),
      });
      const github = createGitHub({ getProductionHead: () => releasedSha, getReleaseTagCommit: async () => releasedSha });
      await runDeployCheck(asc, github, false, { reconcileMetadata });
      assert.deepEqual(calls, ['duplicate']);
    }
  });
});

test('without a tag, only an exact build ID may establish the live source', async () => {
  await withTriggerRecovery(async () => {
    for (const source of [{ found: true, commitSha: releasedSha }, { found: false }, { found: true, commitSha: 'short' }]) {
      const calls = [];
      const asc = createASC({
        getLiveProductionBuild: async () => liveBuild,
        getBuildSource: async (...args) => { calls.push(args); return source; },
        getWorkflowRunStatus: async () => assert.fail('must not start recovery'),
        getTestFlightReadyBuilds: async () => assert.fail('must not evaluate candidates'),
      });
      await runDeployCheck(asc, createGitHub({ getProductionHead: () => releasedSha }), false);
      assert.deepEqual(calls, [['live-360']]);
    }
  });
});

test('a failed release lookup is never taken as permission to build', async () => {
  await withTriggerRecovery(async () => {
    const asc = createASC({
      getLiveProductionBuild: async () => liveBuild,
      startWorkflowBuild: async () => assert.fail('unexpected production build'),
    });
    const github = createGitHub({
      getProductionHead: () => releasedSha,
      getReleaseTagCommit: async () => { throw new Error('GitHub unavailable'); },
    });
    await assert.rejects(runDeployCheck(asc, github, false), /GitHub unavailable/);
  });
});

test('a new merge can still recover and submit after withdrawal of a duplicate', async () => {
  await withTriggerRecovery(async () => {
    const nextSha = 'b'.repeat(40);
    const calls = [];
    const asc = createASC({
      getLiveProductionBuild: async () => liveBuild,
      getWorkflowRunStatus: async () => calls.length
        ? { found: true, executionProgress: 'COMPLETE', completionStatus: 'SUCCEEDED' }
        : { found: false },
      startWorkflowBuild: async () => { calls.push('started'); return { number: 367 }; },
      checkRejectedVersion: async () => ({
        rejected: true, version: '1.9', versionId: 'v19', buildNumber: '366', state: 'DEVELOPER_REJECTED',
      }),
      getTestFlightReadyBuilds: async () => [{ buildId: 'new', version: '1.9', buildNumber: '367' }],
      getBuildSource: async () => ({ found: true, workflowId: 'workflow-1', commitSha: nextSha }),
      selectBuildForVersion: async (_id, build) => calls.push(build),
      submitForReview: async () => calls.push('submitted'),
    });
    const github = createGitHub({ getProductionHead: () => nextSha, getReleaseTagCommit: async () => releasedSha });
    await runDeployCheck(asc, github, false);
    await runDeployCheck(asc, github, false);
    assert.deepEqual(calls, ['started', 'new', 'submitted']);
  });
});

test('a late duplicate can only be bypassed by a candidate from the current production head', async () => {
  await withWorkflowId('workflow-1', async () => {
    const nextSha = 'b'.repeat(40);
    for (const reconcileMetadata of [true, false]) {
      const commits = { duplicate: releasedSha, stale: 'c'.repeat(40), current: nextSha };
      const selected = [];
      const asc = createASC({
        getLiveProductionBuild: async () => liveBuild,
        getTestFlightReadyBuilds: async () => Object.keys(commits).map((buildId, index) => ({
          buildId, version: '1.9', buildNumber: String(369 - index),
        })),
        getBuildSource: async id => ({ found: true, commitSha: commits[id], workflowId: 'workflow-1' }),
        selectBuildForVersion: async (_id, build) => selected.push(build),
      });
      const github = createGitHub({ getProductionHeadAsync: async () => nextSha, getReleaseTagCommit: async () => releasedSha });
      await runDeployCheck(asc, github, false, { reconcileMetadata });
      assert.deepEqual(selected, ['current']);
    }
  });
});

test('a combined run can defer the lookup error without allowing production work', async () => {
  const calls = [];
  const failure = new Error('GitHub unavailable');
  const asc = createASC({
    getLiveProductionBuild: async () => liveBuild,
    getTestFlightReadyBuilds: async () => assert.fail('must not inspect candidates'),
    startWorkflowBuild: async () => assert.fail('must not start a build'),
  });
  const github = createGitHub({ getReleaseTagCommit: async () => { throw failure; } });
  await runDeployCheck(asc, github, false, { onLiveLookupFailure: error => calls.push(error) });
  assert.deepEqual(calls, [failure]);
});
