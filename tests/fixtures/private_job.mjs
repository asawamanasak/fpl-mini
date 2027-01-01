// A stand-in for GitHub Actions: signs the same kind of token and can play the private league job without Python.
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const REPO = 'asawamanasak/fpl-mini';
const ISSUER = 'https://token.actions.githubusercontent.com';
const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
export const jwks = { keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }] };

export function jobToken(runId = '1001', over = {}, key = pair.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const body = `${enc({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })}.${enc({
    iss: ISSUER, aud: 'fplsawadika-private-leagues', iat: now, nbf: now - 5, exp: now + 300, repository: REPO, ref: 'refs/heads/main',
    workflow_ref: `${REPO}/.github/workflows/private_leagues.yml@refs/heads/main`, event_name: 'workflow_dispatch', run_id: runId, ...over,
  })}`;
  return `${body}.${crypto.sign('sha256', Buffer.from(body), key).toString('base64url')}`;
}

export async function jobCall(base, jobId, action, { token = jobToken(), method = 'POST', body = {}, query = '' } = {}) {
  const raw = typeof body === 'string' || body === undefined;
  const res = await fetch(`${base}/api/private-jobs/${action}?job=${jobId}${query}`, {
    method, headers: { Authorization: `Bearer ${token}` }, body: method === 'GET' ? undefined : (raw ? body : JSON.stringify(body)),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

/** Claim, upload the smallest valid page, publish and confirm. */
export async function playJob(base, jobId, { runId = '1001', reachable = true, teams = 4 } = {}) {
  const opts = { token: jobToken(runId) };
  const claim = await jobCall(base, jobId, 'claim', opts);
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  const files = [];
  for (const path of ['index.html', 'assets/dashboard-app.js', 'assets/styles.css', `data/leagues/${claim.json.league_id}.json`]) {
    const up = await jobCall(base, jobId, 'file', { ...opts, method: 'PUT', body: `test ${path}`, query: `&path=${encodeURIComponent(path)}` });
    files.push({ path, sha256: up.json.sha256 });
  }
  const finish = await jobCall(base, jobId, 'finish', { ...opts, body: { files, entry: { name: 'Test League' }, teams_count: teams, current_gw: 3, content_digest: claim.json.build_id } });
  if (finish.status !== 200) return { claim, finish };
  return { claim, finish, confirm: await jobCall(base, jobId, 'confirm', { ...opts, body: { reachable } }) };
}
