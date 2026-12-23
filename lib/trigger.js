import { productionBlockReason } from './live-release.js';
import { log } from './config.js';
import { reportTriggerAlert } from './trigger-alert.js';

function required(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

export function effectiveTriggerDryRun(triggerMode, requestedDryRun = false) {
  if (triggerMode === 'shadow') return true;
  if (triggerMode === 'managed') return requestedDryRun;
  if (triggerMode === 'native' && requestedDryRun) return true;
  if (triggerMode === 'native') {
    throw new Error('Build trigger mode is native; use trigger:dry to inspect the intent or opt in with trigger_mode: managed');
  }
  throw new Error(`Unsupported build trigger mode: ${triggerMode}`);
}

export function buildIntentFromEnvironment(build, environment = process.env) {
  return {
    provider: build.provider,
    purpose: build.purpose,
    appRole: build.appRole,
    workflowId: build.workflowId,
    commitSha: required(environment.BUILD_COMMIT_SHA, 'BUILD_COMMIT_SHA'),
    branch: required(environment.BUILD_BRANCH, 'BUILD_BRANCH').replace(/^refs\/heads\//, ''),
    pullRequest: environment.BUILD_PULL_REQUEST || null,
    ...(environment.BUILD_TARGET_BRANCH ? { targetBranch: environment.BUILD_TARGET_BRANCH } : {}),
    ...(environment.BUILD_REBUILD_AFTER ? { rebuildAfter: environment.BUILD_REBUILD_AFTER } : {}),
    sourceDeliveryId: environment.BUILD_SOURCE_DELIVERY_ID || null,
  };
}

export async function runManagedBuildTrigger(provider, github, intent, dryRun = false, { alertStore } = {}) {
  log(`--- Managed Build Trigger (${intent.purpose}) ---`);
  log(`Provider: ${provider.name}; workflow: ${intent.workflowId}; branch: ${intent.branch}; commit: ${intent.commitSha.substring(0, 7)}`);

  await github.refreshEnvironment?.();
  const pull = intent.pullRequest ? github.getPullRequestSource(intent.pullRequest) : null;
  if (intent.pullRequest) {
    if (pull?.state === 'CLOSED' || pull?.state === 'MERGED') {
      return { action: 'superseded', reason: 'pull_request_closed' };
    }
    if (pull?.state !== 'OPEN' || !pull.headRefName || typeof pull.isCrossRepository !== 'boolean') {
      throw new Error('Could not verify the current GitHub PR source');
    }
    if (pull.headRefName !== intent.branch) return { action: 'superseded', reason: 'branch_changed' };
  }
  const currentCommit = pull ? pull.headRefOid : github.getBranchHead(intent.branch);
  if (!currentCommit) {
    throw new Error(`Could not verify the current GitHub source commit for ${intent.pullRequest ? `PR #${intent.pullRequest}` : intent.branch}`);
  }
  if (currentCommit !== intent.commitSha) {
    log(`Build intent is superseded by ${currentCommit.substring(0, 7)}; not starting the older commit`);
    return {
      action: 'superseded',
      provider: provider.name,
      expectedCommitSha: intent.commitSha,
      currentCommitSha: currentCommit,
    };
  }

  if (pull && intent.targetBranch) {
    const currentTarget = pull.baseRefName;
    if (!currentTarget) throw new Error('Could not verify the current PR target branch');
    if (currentTarget !== intent.targetBranch) return { action: 'superseded', reason: 'target_changed' };
  }
  let result;
  try {
    if (intent.purpose === 'production' && !intent.pullRequest) {
      const live = await provider.getLiveRelease(github);
      const reason = productionBlockReason(live, intent.commitSha);
      if (reason === 'already_live') return { action: 'superseded', reason };
      // Acknowledge a duplicate, but let the delivery queue retry if the
      // source cannot be verified. Some profiles have no scheduled recovery.
      if (reason) {
        throw Object.assign(new Error('Could not verify the live production commit'), {
          statusCode: 503, retryAfter: 5, beforeBuildStart: true,
        });
      }
    }
    result = await provider.trigger(intent, { dryRun, isCrossRepository: pull?.isCrossRepository === true });
  } catch (error) {
    if (!dryRun) await reportTriggerAlert(github, intent, { error }, alertStore);
    throw error;
  }
  if (!dryRun && ['started', 'existing'].includes(result.action) && result.runId) {
    await reportTriggerAlert(github, intent, { result }, alertStore);
  }
  if (result.action === 'existing') {
    log(`Build #${result.number || result.runId} already exists for this commit (${result.executionProgress})`);
  } else if (result.action === 'waiting') {
    log(`Build #${result.number || result.runId} is active before Apple exposes its commit; not starting a duplicate`);
  } else if (result.action === 'would_start') {
    log(`[DRY RUN] Would start ${intent.purpose} build for ${intent.branch} at ${intent.commitSha.substring(0, 7)}`);
  } else {
    log(`Started ${intent.purpose} build #${result.number || result.runId} for ${intent.branch} at ${intent.commitSha.substring(0, 7)}`);
  }
  return result;
}

export async function waitForBuildCompletion(
  provider,
  runId,
  { intervalMs = 30000, timeoutMs = 45 * 60 * 1000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await provider.getRun(runId);
    log(`Build #${run.number || run.runId}: ${run.executionProgress}${run.completionStatus ? `/${run.completionStatus}` : ''}`);
    if (run.executionProgress === 'COMPLETE') return run;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for build run ${runId}`);
}
