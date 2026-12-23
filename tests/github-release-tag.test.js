import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubAPI } from '../lib/github.js';

function client(status, body) {
  return new GitHubAPI('example', 'ios', 'main', {
    environment: {},
    mirror: null,
    fetchImpl: async url => {
      assert.equal(url, 'https://api.github.com/repos/example/ios/commits/refs%2Ftags%2Fv1.8-360');
      return Response.json(body, { status });
    },
  });
}

test('resolves a fully qualified release tag to a lowercase commit SHA', async () => {
  const github = client(200, { sha: 'AB'.repeat(20) });
  assert.equal(await github.getReleaseTagCommit('v1.8-360'), 'ab'.repeat(20));
});

test('returns null for GitHub missing release tag responses', async () => {
  for (const [status, message] of [
    [404, 'Not Found'],
    [422, 'No commit found for SHA: refs/tags/v1.8-360'],
  ]) {
    const github = client(status, { message });
    assert.equal(await github.getReleaseTagCommit('v1.8-360'), null);
  }
});

test('does not mistake GitHub errors or malformed commits for a missing release tag', async () => {
  for (const status of [403, 422, 429, 503]) {
    const github = client(status, { message: 'Unexpected error' });
    await assert.rejects(github.getReleaseTagCommit('v1.8-360'), { statusCode: status });
  }
  for (const sha of [undefined, 'abc123', 'g'.repeat(40), ['a'.repeat(40)]]) {
    await assert.rejects(client(200, { sha }).getReleaseTagCommit('v1.8-360'), /valid commit/);
  }
});

test('rejects references outside the release tag format before making a request', async () => {
  await assert.rejects(client(200, {}).getReleaseTagCommit('v1.8-360~1'), /Invalid production release tag/);
});
