import { log } from './config.js';

// Release sync tags outlive Xcode Cloud's run history. The exact build ID
// covers the interval between a version going live and its tag being created.
export async function getLiveRelease(asc, github) {
  const live = await asc.getLiveProductionBuild();
  if (live.live === false) return live;
  if (live.live !== true) throw new Error('Could not determine live production status');

  let commitSha = null;
  if (live.version && live.buildNumber && live.buildNumber !== '0') {
    commitSha = await github.getReleaseTagCommit(`v${live.version}-${live.buildNumber}`);
  }
  if (!commitSha && live.buildId) {
    // Build numbers alone can collide between workflows.
    const source = await asc.getBuildSource(live.buildId);
    if (source.found) commitSha = source.commitSha;
  }
  if (typeof commitSha !== 'string' || !/^[0-9a-f]{40}$/i.test(commitSha)) {
    log('Could not verify the live production commit from the release tag or exact build ID. Deferring production work until the next check.');
    return { ...live, commitSha: null };
  }
  return { ...live, commitSha: commitSha.toLowerCase() };
}

export function productionBlockReason(live, commitSha) {
  if (!live.live) return null;
  if (!live.commitSha) return 'unverified_live_source';
  if (live.commitSha !== commitSha.toLowerCase()) return null;

  log(`Commit ${live.commitSha.slice(0, 7)} is already live as v${live.version} (build #${live.buildNumber}). Skipping duplicate production work.`);
  return 'already_live';
}
