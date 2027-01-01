/**
 * Private customer leagues (audit A8).
 *
 * The repo, its Actions logs and GitHub Pages are public, so nothing about a customer may go there.
 *   - Settings live in D1 (private_leagues + one row per version for undo).
 *   - Pages live in the PRIVATE_KV namespace and are served at /p/<secret key>/.
 *   - GitHub only receives a random job ID. The job proves who it is with a GitHub OIDC token,
 *     fetches the settings from here, builds the pages and uploads them.
 *   - A build goes live by moving one pointer in D1, after every file has arrived.
 */

export const PRIVATE_JOB_AUDIENCE = 'fplsawadika-private-leagues';
const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
const ACCESS_KEY_RE = /^k[a-f0-9]{40}$/;
const JOB_ID_RE = /^[a-f0-9]{32}$/;
const OPEN_STATUSES = "('dispatched','running','waiting')";
const STUCK_ALERT_MS = 30 * 60000;
const STUCK_RELEASE_MS = 90 * 60000;
const SYNC_INTERVAL_MS = 60 * 60000;
const SYNC_RETRY_MS = 3 * 3600000;
const MAX_JOB_ROUNDS = 40;
const MAX_DISPATCH_PER_TICK = 5;
const MAX_FILE_BYTES = 24 * 1024 * 1024;
const MAX_STATE_PARTS = 8;
const DELETE_AFTER_DAYS = 30;
const KEEP_CONFIG_VERSIONS = 20;

const FILE_PATH_RE = /^(?:index\.html|assets\/[A-Za-z0-9._-]+\.(?:js|css)|data\/[A-Za-z0-9._-]+\.json|data\/leagues\/\d{1,12}\.json|data\/leagues\/\d{1,12}\/[A-Za-z0-9._-]+\.json)$/;
const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
};

// Fields an admin can set. `overrides` is merged over the generated league entry for custom-rule plans.
const PARAM_FIELDS = [
  'league_name', 'short_name', 'tier', 'plan', 'status', 'currency', 'prize_model', 'weekly_prize', 'monthly_champ',
  'monthly_runner', 'penalty_tiers', 'entry_fee', 'total_pool', 'season_prizes', 'no_cup', 'cup_prize',
  'non_prize_teams', 'expires_at', 'overrides',
];
// Never settable: they decide who a league belongs to and whether it is public.
const LOCKED_OVERRIDE_KEYS = ['id', 'season', 'tenant_group', 'visibility', 'is_default', 'include_in_sitemap', 'billing_note', 'contact_handle', 'internal_note'];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS private_leagues (
    league_id TEXT PRIMARY KEY,
    access_key TEXT NOT NULL UNIQUE,
    config_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    entry_json TEXT DEFAULT '',
    teams_count INTEGER NOT NULL DEFAULT 0,
    current_gw INTEGER NOT NULL DEFAULT 0,
    current_build TEXT DEFAULT '',
    previous_build TEXT DEFAULT '',
    content_digest TEXT DEFAULT '',
    state_parts INTEGER NOT NULL DEFAULT 0,
    auto_sync INTEGER NOT NULL DEFAULT 1,
    last_sync_at TEXT,
    reachable_at TEXT,
    last_alert TEXT DEFAULT '',
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS private_league_versions (
    league_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    config_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (league_id, version)
  )`,
  `CREATE TABLE IF NOT EXISTS private_league_jobs (
    job_id TEXT PRIMARY KEY,
    league_id TEXT NOT NULL,
    order_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'sync',
    status TEXT NOT NULL DEFAULT 'dispatched',
    round INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL DEFAULT 1,
    build_id TEXT DEFAULT '',
    run_id TEXT DEFAULT '',
    error_code TEXT DEFAULT '',
    error_detail TEXT DEFAULT '',
    alerted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  // One open job per league. This index is what makes a double click or two admins safe.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_private_league_jobs_open
    ON private_league_jobs (league_id) WHERE status IN ${OPEN_STATUSES}`,
  `CREATE INDEX IF NOT EXISTS idx_private_league_jobs_updated ON private_league_jobs (status, updated_at)`,
  `CREATE TABLE IF NOT EXISTS private_league_files (
    build_id TEXT NOT NULL,
    path TEXT NOT NULL,
    league_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (build_id, path)
  )`,
];

let _tablesReady = false;
export async function ensurePrivateTables(db) {
  if (_tablesReady) return;
  await db.batch(SCHEMA.map(sql => db.prepare(sql)));
  _tablesReady = true;
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function parseJson(text, fallback = null) {
  try { return JSON.parse(text); } catch (_) { return fallback; }
}

const changesOf = res => Number(res && res.meta && res.meta.changes) || 0;

export const isPrivateStoreReady = env => Boolean(env && env.DB && env.PRIVATE_KV);

export const buildPrivateUrl = (siteOrigin, accessKey) => `${siteOrigin}/p/${accessKey}/`;

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

function validateOverrides(raw) {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: {} };
  const value = typeof raw === 'string' ? parseJson(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'overrides must be a JSON object' };
  if (JSON.stringify(value).length > 24000) return { ok: false, error: 'overrides is too large' };
  const locked = Object.keys(value).filter(k => LOCKED_OVERRIDE_KEYS.includes(k));
  if (locked.length) return { ok: false, error: `overrides cannot set: ${locked.join(', ')}` };
  return { ok: true, value };
}

/** Only the fields that were sent change. Everything else keeps its saved value. */
export function mergeParams(saved, sent, sanitize, leagueId) {
  const src = (sent && typeof sent === 'object' && !Array.isArray(sent)) ? sent : {};
  const merged = { ...(saved || {}) };
  for (const field of PARAM_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(src, field) && src[field] !== undefined) merged[field] = src[field];
  }
  const overrides = validateOverrides(merged.overrides);
  if (!overrides.ok) return { ok: false, error: overrides.error };
  const clean = sanitize({ ...merged, league_id: leagueId }, leagueId);
  if (!clean) return { ok: false, error: 'Invalid numeric league_id in params' };
  const params = {};
  for (const field of PARAM_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(clean, field)) params[field] = clean[field];
  }
  params.league_name = String(merged.league_name || '').replace(/[\r\n\x00-\x1f]/g, ' ').trim().slice(0, 80);
  params.overrides = overrides.value;
  return { ok: true, params };
}

export function diffParams(before, after) {
  if (!before) return [];
  return PARAM_FIELDS
    .filter(f => JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null))
    .map(f => ({ field: f, before: before[f] ?? null, after: after[f] ?? null }));
}

export async function getPrivateLeague(db, leagueId) {
  await ensurePrivateTables(db);
  return db.prepare('SELECT * FROM private_leagues WHERE league_id = ? AND deleted_at IS NULL').bind(String(leagueId)).first();
}

/** League config entries in the same shape as config/leagues_config.json, for the admin page and order checks. */
export async function loadPrivateConfigMap(env, siteOrigin) {
  if (!env || !env.DB) return {};
  await ensurePrivateTables(env.DB);
  const { results } = await env.DB.prepare('SELECT * FROM private_leagues WHERE deleted_at IS NULL').all();
  const out = {};
  for (const row of results || []) {
    const params = parseJson(row.config_json, {});
    out[row.league_id] = {
      name: params.league_name || `League ${row.league_id}`,
      ...parseJson(row.entry_json, {}),
      id: Number(row.league_id),
      plan: params.plan || 'standard',
      tier: Number(params.tier) === 2 ? 2 : 1,
      status: params.status || 'active',
      expires_at: params.expires_at || undefined,
      visibility: 'private',
      tenant_group: `private_${row.league_id}`,
      created_at: String(row.created_at || '').slice(0, 10),
      _private: { teams_count: row.teams_count, url: row.current_build ? buildPrivateUrl(siteOrigin, row.access_key) : '' },
    };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Jobs: claim in D1 first, then tell GitHub
// ---------------------------------------------------------------------------------------------

async function dispatchJob(env, deps, jobId) {
  const gh = deps.resolveGitHubOnboardConfig(env);
  if (!gh.token) return { ok: false, reason: 'missing_token', error: 'GITHUB_DISPATCH_TOKEN secret is not configured on Cloudflare Worker.' };
  try {
    const resp = await deps.fetchUpstreamWithTimeout(
      `https://api.github.com/repos/${gh.safeRepo}/actions/workflows/${gh.safeWorkflow}/dispatches`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${gh.token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'FPLSaWaDiKa-Worker-Private/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        // Workflow inputs are public. The job ID says nothing about the customer.
        body: JSON.stringify({ ref: gh.safeBranch, inputs: { job_id: jobId } }),
      },
      6000
    );
    if (resp && (resp.status === 204 || resp.ok)) {
      if (resp.body) await resp.body.cancel().catch(() => {});
      return { ok: true };
    }
    const detail = await deps.readBoundedText(resp, 320);
    return { ok: false, reason: 'github_error', error: `GitHub HTTP ${resp ? resp.status : 502}${detail ? `: ${detail}` : ''}` };
  } catch (err) {
    return { ok: false, reason: 'github_error', error: String((err && err.message) || 'GitHub dispatch network error').slice(0, 200) };
  }
}

/** Close a league's open job and free the order that was waiting for it. */
const supersedeStmts = (db, leagueId, nowIso) => [
  db.prepare(`
    UPDATE league_orders SET onboard_status = 'failed', updated_at = CURRENT_TIMESTAMP
    WHERE onboard_status IN (SELECT 'dispatched:' || job_id FROM private_league_jobs WHERE league_id = ? AND status IN ${OPEN_STATUSES})
  `).bind(leagueId),
  db.prepare(`UPDATE private_league_jobs SET status = 'superseded', updated_at = ? WHERE league_id = ? AND status IN ${OPEN_STATUSES}`)
    .bind(nowIso, leagueId),
];

const insertJobStmt = (db, jobId, leagueId, orderId, kind, version, nowIso) => db.prepare(`
  INSERT INTO private_league_jobs (job_id, league_id, order_id, kind, status, version, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'dispatched', ?, ?, ?)
`).bind(jobId, leagueId, orderId, kind, version, nowIso, nowIso);

async function setJobFailed(db, job, code, detail) {
  const nowIso = new Date().toISOString();
  const stmts = [db.prepare(`
    UPDATE private_league_jobs SET status = 'failed', error_code = ?, error_detail = ?, updated_at = ?
    WHERE job_id = ? AND status IN ${OPEN_STATUSES}
  `).bind(code, String(detail || '').slice(0, 2000), nowIso, job.job_id)];
  if (job.order_id) {
    stmts.push(db.prepare(`
      UPDATE league_orders SET onboard_status = 'failed', updated_at = CURRENT_TIMESTAMP
      WHERE order_id = ? AND onboard_status = ?
    `).bind(job.order_id, `dispatched:${job.job_id}`));
  }
  const res = await db.batch(stmts);
  return changesOf(res[0]) === 1;
}

/**
 * Save settings and start a job in one transaction. Throws nothing for the expected conflicts:
 * returns { ok:false, status, code } instead.
 */
export async function launchPrivateLeague(env, deps, { leagueId, orderId, sentParams, expectedVersion, dryRun, force }) {
  const db = env.DB;
  const existing = await getPrivateLeague(db, leagueId);
  const saved = existing ? parseJson(existing.config_json, {}) : null;
  const merged = mergeParams(saved, sentParams, deps.sanitizeCloudOnboardParams, leagueId);
  if (!merged.ok) return { ok: false, status: 400, code: 'invalid_params', error: merged.error };
  const changes = diffParams(saved, merged.params);
  const currentVersion = existing ? Number(existing.version) : 0;

  if (dryRun) return { ok: true, dryRun: true, exists: Boolean(existing), version: currentVersion, changes, params: merged.params };
  if (existing && changes.length && Number(expectedVersion) !== currentVersion) {
    return {
      ok: false, status: 409, code: 'confirm_changes', version: currentVersion, changes,
      error: `League ${leagueId} already has saved settings. Review the changes, then confirm version ${currentVersion}.`,
    };
  }

  const nowIso = new Date().toISOString();
  const jobId = randomHex(16);
  const version = existing ? (changes.length ? currentVersion + 1 : currentVersion) : 1;
  const configJson = JSON.stringify(merged.params);
  const stmts = [];
  if (force) stmts.push(...supersedeStmts(db, leagueId, nowIso));
  if (!existing) {
    // A league deleted earlier comes back with a new link; its old one stays dead.
    stmts.push(db.prepare('DELETE FROM private_leagues WHERE league_id = ? AND deleted_at IS NOT NULL').bind(leagueId));
    stmts.push(db.prepare('DELETE FROM private_league_versions WHERE league_id = ?').bind(leagueId));
    stmts.push(db.prepare(`
      INSERT INTO private_leagues (league_id, access_key, config_json, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)
    `).bind(leagueId, `k${randomHex(20)}`, configJson, nowIso, nowIso));
  } else if (changes.length) {
    stmts.push(db.prepare('UPDATE private_leagues SET config_json = ?, version = ?, auto_sync = 1, updated_at = ? WHERE league_id = ?')
      .bind(configJson, version, nowIso, leagueId));
  }
  if (!existing || changes.length) {
    // The primary key (league, version) makes two admins saving at once fail instead of overwriting each other.
    stmts.push(db.prepare('INSERT INTO private_league_versions (league_id, version, config_json, created_at) VALUES (?, ?, ?, ?)')
      .bind(leagueId, version, configJson, nowIso));
    stmts.push(db.prepare('DELETE FROM private_league_versions WHERE league_id = ? AND version <= ?')
      .bind(leagueId, version - KEEP_CONFIG_VERSIONS));
  }
  stmts.push(insertJobStmt(db, jobId, leagueId, orderId || '', 'launch', version, nowIso));
  const gh = deps.resolveGitHubOnboardConfig(env);
  if (orderId) {
    stmts.push(db.prepare(`
      UPDATE league_orders SET onboard_status = ?, onboard_run_url = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?
    `).bind(`dispatched:${jobId}`, gh.workflowUrl, orderId));
  }
  try {
    await db.batch(stmts);
  } catch (err) {
    if (/UNIQUE|constraint/i.test(String(err && err.message))) {
      return {
        ok: false, status: 409, code: 'already_dispatched', workflow_url: gh.workflowUrl,
        error: `A job for league ${leagueId} is already in progress. Wait for it to finish or retry with force_redispatch.`,
      };
    }
    console.warn('private launch save failed:', err && err.message);
    return { ok: false, status: 500, code: 'save_failed', error: 'Could not save the launch. Nothing was started. Please try again.' };
  }

  const sent = await dispatchJob(env, deps, jobId);
  if (!sent.ok) {
    await setJobFailed(db, { job_id: jobId, order_id: orderId || '' }, sent.reason, sent.error);
    return {
      ok: false, status: sent.reason === 'missing_token' ? 503 : 502, code: sent.reason, reason: sent.reason,
      workflow_url: gh.workflowUrl, error: sent.error,
    };
  }
  return { ok: true, jobId, version, changes, exists: Boolean(existing), onboardStatus: `dispatched:${jobId}`, workflowUrl: gh.workflowUrl };
}

async function startSyncJob(env, deps, row) {
  const jobId = randomHex(16);
  try {
    await insertJobStmt(env.DB, jobId, row.league_id, '', 'sync', row.version, new Date().toISOString()).run();
  } catch (_) {
    return { ok: false, code: 'already_dispatched', error: 'A job for this league is already in progress.' };
  }
  const sent = await dispatchJob(env, deps, jobId);
  if (!sent.ok) await setJobFailed(env.DB, { job_id: jobId, order_id: '' }, sent.reason, sent.error);
  return sent.ok ? { ok: true, jobId } : { ok: false, code: sent.reason, error: sent.error };
}

async function alertAdmin(env, deps, subject, lines) {
  if (!env.ADMIN_NOTIFY_EMAIL) return;
  await deps.sendTransactionalEmail(env, {
    to: env.ADMIN_NOTIFY_EMAIL,
    subject: `[ALERT] ${subject}`,
    text: lines.join('\n'),
    html: lines.map(l => `<p>${deps.escapeHtmlEmail(l)}</p>`).join(''),
  });
}

/** Every 15 minutes: continue unfinished rounds, report stuck jobs and start the next syncs. */
export async function runPrivateLeagueTick(env, deps, nowMs = Date.now()) {
  const summary = { event: 'private_leagues_tick', stuck: 0, released: 0, resumed: 0, synced: 0 };
  if (!isPrivateStoreReady(env)) return { ...summary, skipped: 'store_not_configured' };
  const db = env.DB;
  await ensurePrivateTables(db);
  const iso = ms => new Date(ms).toISOString();

  const stuck = await db.prepare(`
    SELECT * FROM private_league_jobs WHERE status IN ('dispatched','running') AND updated_at < ?
  `).bind(iso(nowMs - STUCK_ALERT_MS)).all();
  for (const job of stuck.results || []) {
    const release = job.updated_at < iso(nowMs - STUCK_RELEASE_MS);
    if (release && await setJobFailed(db, job, 'stuck', 'No answer from GitHub for 90 minutes')) summary.released += 1;
    if (!job.alerted_at) {
      await db.prepare('UPDATE private_league_jobs SET alerted_at = ? WHERE job_id = ?').bind(iso(nowMs), job.job_id).run();
      await alertAdmin(env, deps, `Private league job is stuck (League ${job.league_id})`, [
        `League ID: ${job.league_id}`, `Order ID: ${job.order_id || '-'}`,
        'The GitHub job has not answered for more than 30 minutes.',
        deps.resolveGitHubOnboardConfig(env).workflowUrl,
      ]);
      summary.stuck += 1;
    }
  }

  const waiting = await db.prepare(`SELECT * FROM private_league_jobs WHERE status = 'waiting' ORDER BY updated_at LIMIT ?`)
    .bind(MAX_DISPATCH_PER_TICK).all();
  for (const job of waiting.results || []) {
    const upd = await db.prepare(`
      UPDATE private_league_jobs SET status = 'dispatched', round = round + 1, updated_at = ? WHERE job_id = ? AND status = 'waiting'
    `).bind(iso(nowMs), job.job_id).run();
    if (changesOf(upd) !== 1) continue;
    const sent = await dispatchJob(env, deps, job.job_id);
    if (sent.ok) summary.resumed += 1;
    else await db.prepare("UPDATE private_league_jobs SET status = 'waiting' WHERE job_id = ? AND status = 'dispatched'").bind(job.job_id).run();
  }

  const due = await db.prepare(`
    SELECT l.* FROM private_leagues l
    WHERE l.deleted_at IS NULL AND l.auto_sync = 1 AND l.current_build != '' AND COALESCE(l.last_sync_at, '') < ?1
      AND NOT EXISTS (
        SELECT 1 FROM private_league_jobs j WHERE j.league_id = l.league_id
          AND (j.status IN ${OPEN_STATUSES} OR (j.status = 'failed' AND j.updated_at > ?2))
      )
    ORDER BY COALESCE(l.last_sync_at, '') LIMIT 50
  `).bind(iso(nowMs - SYNC_INTERVAL_MS), iso(nowMs - SYNC_RETRY_MS)).all();
  for (const row of due.results || []) {
    if (summary.synced >= MAX_DISPATCH_PER_TICK) break;
    if (closedReason(parseJson(row.config_json, {}), nowMs)) continue;
    const res = await startSyncJob(env, deps, row);
    if (res.ok) summary.synced += 1;
    else if (res.code !== 'already_dispatched') break; // GitHub is down or not configured: try again next tick
  }
  console.log(JSON.stringify(summary));
  return summary;
}

async function deleteKvPrefix(env, prefix) {
  let cursor;
  do {
    const page = await env.PRIVATE_KV.list({ prefix, cursor });
    await Promise.all(page.keys.map(k => env.PRIVATE_KV.delete(k.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

async function deleteUnusedBuilds(env, leagueId) {
  const row = await env.DB.prepare('SELECT current_build, previous_build FROM private_leagues WHERE league_id = ?').bind(leagueId).first();
  const keep = new Set([row && row.current_build, row && row.previous_build].filter(Boolean));
  const open = await env.DB.prepare(`SELECT build_id FROM private_league_jobs WHERE league_id = ? AND status = 'running'`).bind(leagueId).first();
  if (open && open.build_id) keep.add(open.build_id);
  const { results } = await env.DB.prepare('SELECT DISTINCT build_id FROM private_league_files WHERE league_id = ?').bind(leagueId).all();
  for (const { build_id: buildId } of results || []) {
    if (keep.has(buildId)) continue;
    await deleteKvPrefix(env, `b/${buildId}/`);
    await env.DB.prepare('DELETE FROM private_league_files WHERE build_id = ?').bind(buildId).run();
  }
}

/** Daily: erase deleted leagues after 30 days, and files of builds nobody uses any more. */
export async function runPrivateLeagueCleanup(env, nowMs = Date.now()) {
  if (!isPrivateStoreReady(env)) return { private_erased: 0 };
  const db = env.DB;
  await ensurePrivateTables(db);
  const cutoff = new Date(nowMs - DELETE_AFTER_DAYS * 86400000).toISOString();
  const gone = await db.prepare('SELECT league_id FROM private_leagues WHERE deleted_at IS NOT NULL AND deleted_at < ?').bind(cutoff).all();
  for (const { league_id: lid } of gone.results || []) await erasePrivateLeague(env, lid);
  const rest = await db.prepare('SELECT league_id FROM private_leagues').all();
  for (const { league_id: lid } of rest.results || []) await deleteUnusedBuilds(env, lid);
  await db.prepare(`DELETE FROM private_league_jobs WHERE status NOT IN ${OPEN_STATUSES} AND updated_at < ?`).bind(cutoff).run();
  return { private_erased: (gone.results || []).length };
}

async function erasePrivateLeague(env, leagueId) {
  const db = env.DB;
  const { results } = await db.prepare('SELECT DISTINCT build_id FROM private_league_files WHERE league_id = ?').bind(leagueId).all();
  for (const { build_id: buildId } of results || []) await deleteKvPrefix(env, `b/${buildId}/`);
  await deleteKvPrefix(env, `s/${leagueId}/`);
  await db.batch(['private_league_files', 'private_league_versions', 'private_league_jobs', 'private_leagues']
    .map(table => db.prepare(`DELETE FROM ${table} WHERE league_id = ?`).bind(leagueId)));
}

// ---------------------------------------------------------------------------------------------
// Endpoints for the GitHub job
// ---------------------------------------------------------------------------------------------

let _jwks = { keys: [], at: 0 };

function b64urlToBytes(text) {
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

async function getSigningKey(deps, kid) {
  const find = () => _jwks.keys.find(k => k.kid === kid && k.kty === 'RSA');
  // Refetch for an unknown key (GitHub rotates them), but at most once a minute.
  if (!find() && Date.now() - _jwks.at > 60000 || Date.now() - _jwks.at > 3600000) {
    const resp = await deps.fetchUpstreamWithTimeout(`${OIDC_ISSUER}/.well-known/jwks`, {}, 5000);
    if (resp && resp.ok) _jwks = { keys: (await resp.json()).keys || [], at: Date.now() };
  }
  return find();
}

/** Accept only a token issued by GitHub for this repo, this workflow file and the main branch. */
export async function verifyJobToken(request, env, deps) {
  const token = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const decode = part => JSON.parse(new TextDecoder().decode(b64urlToBytes(part)));
    const header = decode(parts[0]);
    if (header.alg !== 'RS256') return null;
    const jwk = await getSigningKey(deps, header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      'jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
    );
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!valid) return null;
    const claims = decode(parts[1]);
    const gh = deps.resolveGitHubOnboardConfig(env);
    const now = Math.floor(Date.now() / 1000);
    const ref = `refs/heads/${gh.safeBranch}`;
    const ok = claims.iss === OIDC_ISSUER
      && claims.aud === PRIVATE_JOB_AUDIENCE
      && Number(claims.exp) > now - 30 && Number(claims.nbf || 0) < now + 60
      && claims.repository === gh.safeRepo
      && claims.ref === ref
      && claims.workflow_ref === `${gh.safeRepo}/.github/workflows/${gh.safeWorkflow}@${ref}`
      && claims.event_name === 'workflow_dispatch'
      && /^\d{1,20}$/.test(String(claims.run_id || ''));
    return ok ? { runId: String(claims.run_id) } : null;
  } catch (_) {
    return null;
  }
}

const jobJson = (deps, body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...deps.SHARED_SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

async function readBytes(request, maxBytes) {
  if (Number(request.headers.get('Content-Length') || 0) > maxBytes) return null;
  const buf = await request.arrayBuffer();
  return buf.byteLength > maxBytes ? null : buf;
}

export async function handlePrivateJobRequest(request, env, ctx, url, deps) {
  const json = (body, status) => jobJson(deps, body, status);
  if (!isPrivateStoreReady(env)) return json({ success: false, error: 'Private league storage is not configured' }, 503);
  const identity = await verifyJobToken(request, env, deps);
  if (!identity) return json({ success: false, error: 'Unauthorized' }, 401);
  const jobId = String(url.searchParams.get('job') || '');
  const action = url.pathname.replace(/\/+$/, '').split('/').pop();
  if (!JOB_ID_RE.test(jobId)) return json({ success: false, error: 'Invalid job' }, 400);

  const db = env.DB;
  await ensurePrivateTables(db);
  const nowIso = new Date().toISOString();

  if (action === 'claim' && request.method === 'POST') {
    const buildId = randomHex(12);
    const upd = await db.prepare(`
      UPDATE private_league_jobs SET status = 'running', run_id = ?, build_id = ?, updated_at = ?
      WHERE job_id = ? AND (status = 'dispatched' OR (status = 'running' AND run_id = ?))
    `).bind(identity.runId, buildId, nowIso, jobId, identity.runId).run();
    if (changesOf(upd) !== 1) return json({ success: false, error: 'Job is not waiting to start' }, 409);
    const job = await db.prepare('SELECT * FROM private_league_jobs WHERE job_id = ?').bind(jobId).first();
    const league = await getPrivateLeague(db, job.league_id);
    if (!league) {
      await setJobFailed(db, job, 'league_deleted', '');
      return json({ success: false, error: 'League no longer exists' }, 410);
    }
    // Always build the newest saved settings, even if they changed after this job was created.
    await db.prepare('UPDATE private_league_jobs SET version = ? WHERE job_id = ?').bind(league.version, jobId).run();
    return json({
      success: true, league_id: league.league_id, kind: job.kind, round: job.round, build_id: buildId, version: league.version,
      params: parseJson(league.config_json, {}), entry: parseJson(league.entry_json, null), created_at: String(league.created_at).slice(0, 10),
      content_digest: league.current_build ? league.content_digest : '', state_parts: league.state_parts,
    });
  }

  const job = await db.prepare("SELECT * FROM private_league_jobs WHERE job_id = ? AND run_id = ?").bind(jobId, identity.runId).first();
  if (!job) return json({ success: false, error: 'Unknown job' }, 404);

  if (action === 'confirm' && job.status === 'done') return json({ success: true });
  if (job.status !== 'running') return json({ success: false, error: 'Job is no longer running' }, 409);

  if (action === 'state') {
    const part = Number(url.searchParams.get('part') || 0);
    if (!Number.isInteger(part) || part < 0 || part >= MAX_STATE_PARTS) return json({ success: false, error: 'Invalid part' }, 400);
    if (request.method === 'GET') {
      const saved = await env.PRIVATE_KV.get(`s/${job.league_id}/${part}`, 'stream');
      return saved
        ? new Response(saved, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } })
        : json({ success: false, error: 'No saved state' }, 404);
    }
    if (request.method === 'PUT') {
      const buf = await readBytes(request, MAX_FILE_BYTES);
      if (!buf) return json({ success: false, error: 'Part is too large' }, 413);
      await env.PRIVATE_KV.put(`s/${job.league_id}/${part}`, buf);
      if (url.searchParams.get('parts')) {
        const parts = Math.min(MAX_STATE_PARTS, Math.max(1, Number(url.searchParams.get('parts')) || 1));
        await db.prepare('UPDATE private_leagues SET state_parts = ? WHERE league_id = ?').bind(parts, job.league_id).run();
      }
      await db.prepare('UPDATE private_league_jobs SET updated_at = ? WHERE job_id = ?').bind(nowIso, jobId).run();
      return json({ success: true });
    }
  }

  if (action === 'file' && request.method === 'PUT') {
    const path = String(url.searchParams.get('path') || '');
    if (!FILE_PATH_RE.test(path)) return json({ success: false, error: 'Path not allowed' }, 400);
    const leagueInPath = path.match(/^data\/leagues\/(\d+)/);
    if (leagueInPath && leagueInPath[1] !== job.league_id) return json({ success: false, error: 'Path belongs to another league' }, 400);
    const buf = await readBytes(request, MAX_FILE_BYTES);
    if (!buf || !buf.byteLength) return json({ success: false, error: 'File is empty or too large' }, 413);
    const sha = await sha256Hex(buf);
    await env.PRIVATE_KV.put(`b/${job.build_id}/${path}`, buf);
    await db.batch([
      db.prepare(`
        INSERT OR REPLACE INTO private_league_files (build_id, path, league_id, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?)
      `).bind(job.build_id, path, job.league_id, sha, buf.byteLength, nowIso),
      db.prepare('UPDATE private_league_jobs SET updated_at = ? WHERE job_id = ?').bind(nowIso, jobId),
    ]);
    return json({ success: true, sha256: sha });
  }

  if (request.method !== 'POST') return json({ success: false, error: 'Method not allowed' }, 405);
  const bodyRes = await deps.readBodyWithByteLimit(request, 262144);
  const body = bodyRes.ok ? parseJson(bodyRes.text) : null;
  if (!body || typeof body !== 'object') return json({ success: false, error: 'Invalid JSON body' }, 400);

  if (action === 'fail') return failJob(env, deps, job, body, json);
  if (action === 'finish') return finishJob(env, ctx, deps, job, body, json);
  if (action === 'confirm') return confirmReachable(env, deps, job, body, json);
  return json({ success: false, error: 'Unknown action' }, 404);
}

async function failJob(env, deps, job, body, json) {
  const code = /^[a-z0-9_]{1,40}$/.test(String(body.code || '')) ? body.code : 'job_failed';
  const detail = String(body.detail || '').slice(0, 2000);
  if (body.retry === true && job.round < MAX_JOB_ROUNDS) {
    await env.DB.prepare(`
      UPDATE private_league_jobs SET status = 'waiting', error_code = ?, error_detail = ?, updated_at = ? WHERE job_id = ? AND status = 'running'
    `).bind(code, detail, new Date().toISOString(), job.job_id).run();
    return json({ success: true, status: 'waiting' });
  }
  await setJobFailed(env.DB, job, code, detail);
  // A sync that keeps failing the same way sends one email, not one per attempt.
  const alertKey = `${job.kind}:${code}`;
  const upd = await env.DB.prepare('UPDATE private_leagues SET last_alert = ? WHERE league_id = ? AND (last_alert != ? OR ? = ?)')
    .bind(alertKey, job.league_id, alertKey, job.kind, 'launch').run();
  if (changesOf(upd) === 1) {
    await alertAdmin(env, deps, `Private league ${job.kind} failed (League ${job.league_id})`, [
      `League ID: ${job.league_id}`, `Order ID: ${job.order_id || '-'}`, `Reason: ${code}`, detail || '-',
      'Customers still see the last good version, if there was one.',
    ]);
  }
  return json({ success: true, status: 'failed' });
}

async function finishJob(env, ctx, deps, job, body, json) {
  const db = env.DB;
  const nowIso = new Date().toISOString();
  const league = await getPrivateLeague(db, job.league_id);
  if (!league) return json({ success: false, error: 'League no longer exists' }, 410);
  const url = buildPrivateUrl(deps.resolvePublicSiteOrigin(env), league.access_key);
  // A repeated call after a lost answer must not fail
  if (league.current_build === job.build_id) return json({ success: true, build_id: job.build_id, url });

  if (body.unchanged === true) {
    if (!league.current_build || Number(league.version) !== Number(job.version)) return json({ success: false, error: 'Nothing is published yet' }, 409);
    await db.prepare('UPDATE private_leagues SET last_sync_at = ? WHERE league_id = ?').bind(nowIso, job.league_id).run();
    return json({ success: true, build_id: league.current_build, url });
  }

  const teams = Number(body.teams_count);
  const gw = Number(body.current_gw);
  // An empty league must never replace a page or be announced as ready (Med #14).
  if (!Number.isInteger(teams) || teams < 1) return json({ success: false, code: 'no_teams', error: 'League has no teams' }, 422);
  if (!Number.isInteger(gw) || gw < 0 || gw > 38) return json({ success: false, code: 'bad_gw', error: 'Invalid gameweek' }, 422);

  const wanted = Array.isArray(body.files) ? body.files : [];
  const { results } = await db.prepare('SELECT path, sha256 FROM private_league_files WHERE build_id = ?').bind(job.build_id).all();
  const stored = new Map((results || []).map(r => [r.path, r.sha256]));
  const missing = wanted.filter(f => !f || stored.get(f.path) !== f.sha256);
  const hasCore = ['index.html', `data/leagues/${job.league_id}.json`, 'assets/dashboard-app.js', 'assets/styles.css'].every(p => stored.has(p));
  if (!hasCore || missing.length || wanted.length !== stored.size) {
    return json({ success: false, code: 'incomplete_upload', error: `Upload is incomplete (${missing.length} file(s) missing)` }, 422);
  }
  const entryJson = JSON.stringify(body.entry && typeof body.entry === 'object' ? body.entry : {});
  if (entryJson.length > 200000) return json({ success: false, error: 'entry is too large' }, 413);

  const upd = await db.prepare(`
    UPDATE private_leagues
    SET previous_build = current_build, current_build = ?, entry_json = ?, teams_count = ?, current_gw = ?, content_digest = ?,
        last_sync_at = ?, updated_at = ?
    WHERE league_id = ? AND deleted_at IS NULL AND version = ?
      AND EXISTS (SELECT 1 FROM private_league_jobs WHERE job_id = ? AND status = 'running')
  `).bind(job.build_id, entryJson, teams, gw, String(body.content_digest || '').slice(0, 64), nowIso, nowIso, job.league_id, job.version, job.job_id).run();
  if (changesOf(upd) !== 1) {
    return json({ success: false, code: 'settings_changed', error: 'Settings changed while this job was running' }, 409);
  }
  const cleanup = deleteUnusedBuilds(env, job.league_id).catch(err => console.warn('private cleanup failed:', err && err.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(cleanup); else await cleanup;
  return json({ success: true, build_id: job.build_id, url });
}

/** The job opened the public link and got this build. Only now may an order go live and the customer get an email. */
async function confirmReachable(env, deps, job, body, json) {
  const db = env.DB;
  const league = await getPrivateLeague(db, job.league_id);
  if (!league || !league.current_build) return json({ success: false, error: 'Nothing to confirm' }, 409);
  if (body.reachable !== true) {
    return failJob(env, deps, job, { code: 'unreachable', detail: 'The page is published but its link did not open. Check the Worker route /p/*.' }, json);
  }
  const nowIso = new Date().toISOString();
  const closed = await db.batch([
    db.prepare("UPDATE private_league_jobs SET status = 'done', error_code = '', error_detail = '', updated_at = ? WHERE job_id = ? AND status = 'running'")
      .bind(nowIso, job.job_id),
    db.prepare("UPDATE private_leagues SET reachable_at = ?, last_alert = '' WHERE league_id = ?").bind(nowIso, job.league_id),
  ]);
  if (changesOf(closed[0]) !== 1) return json({ success: false, error: 'Job is no longer running' }, 409);
  if (!job.order_id) return json({ success: true });

  await deps.ensureLeagueOrdersTable(db);
  const row = await db.prepare(`
    SELECT order_id, access_token_hash, league_id, league_name, currency, lang, amount_satang, customer_email, status, delivered_url, onboard_status, review_flags
    FROM league_orders WHERE order_id = ? AND league_id = ?
  `).bind(job.order_id, job.league_id).first();
  const pending = `dispatched:${job.job_id}`;
  if (!row || row.onboard_status !== pending) return json({ success: false, error: 'Order is not waiting for this job' }, 409);

  // This only proves that the page is up. Money is confirmed by an admin or the slip check, so an
  // unpaid order stays where it is and only a paying customer gets the "ready" email.
  const prev = String(row.status || '');
  const goesLive = prev === 'paid' || prev === 'quote_requested';
  const deliveredUrl = buildPrivateUrl(deps.resolvePublicSiteOrigin(env), league.access_key);
  const flags = (goesLive || prev === 'live') ? String(row.review_flags || '') : deps.addReviewFlag(row.review_flags, 'deployed_unverified');
  const upd = await db.prepare(`
    UPDATE league_orders
    SET status = ?, review_flags = ?, delivered_url = ?, onboard_status = 'completed', onboard_run_url = ?, updated_at = CURRENT_TIMESTAMP
    WHERE order_id = ? AND onboard_status = ? AND status = ?
  `).bind(
    goesLive ? 'live' : prev, flags, deliveredUrl,
    `https://github.com/${deps.resolveGitHubOnboardConfig(env).safeRepo}/actions/runs/${job.run_id}`,
    job.order_id, pending, prev
  ).run();
  if (changesOf(upd) !== 1) return json({ success: false, error: 'Order changed at the same time' }, 409);
  const email = goesLive
    ? await deps.sendOrderStatusEmail(env, row, 'live', { deliveredUrl })
    : { sent: false, reason: prev === 'live' ? 'already_live' : 'payment_not_verified' };
  const audit = deps.formatEmailAuditStatus([['customer_live_callback', email]]);
  if (audit) await db.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(audit, job.order_id).run().catch(() => {});
  return json({ success: true, status: goesLive ? 'live' : prev, email_sent: Boolean(email && email.sent) });
}

// ---------------------------------------------------------------------------------------------
// Customer pages
// ---------------------------------------------------------------------------------------------

function closedReason(params, nowMs = Date.now()) {
  if (params.status === 'paused' || params.status === 'archived') return 'paused';
  const todayIct = new Date(nowMs + 7 * 3600000).toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(params.expires_at || '') && params.expires_at < todayIct ? 'expired' : '';
}

const PRIVATE_PAGE_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  // The link is the key, so no other site or log may receive it.
  'Referrer-Policy': 'strict-origin',
  'X-Frame-Options': 'SAMEORIGIN',
};

function messagePage(deps, status, th, en) {
  const html = `<!DOCTYPE html><html lang="th"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>FPLSaWaDiKa</title><style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;line-height:1.6;background:Canvas;color:CanvasText}main{max-width:32rem;padding:1.5rem}a{display:inline-block;padding:.75rem 0;min-height:1.5rem;color:LinkText}</style></head><body><main><h1>${th[0]}</h1><p>${th[1]}</p><p lang="en"><strong>${en[0]}</strong><br>${en[1]}</p><a href="/">www.fplsawadika.com</a></main></body></html>`;
  return new Response(html, {
    status,
    headers: { ...deps.SHARED_SECURITY_HEADERS, ...PRIVATE_PAGE_HEADERS, 'Content-Type': CONTENT_TYPES.html, 'Cache-Control': 'no-store, no-transform' },
  });
}

export async function servePrivateLeague(request, env, url, deps) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  // Same answer for a wrong link, a rotated link and a deleted league.
  const notFound = () => messagePage(deps, 404,
    ['ไม่พบหน้านี้', 'ลิงก์อาจเปลี่ยนไปแล้ว ขอลิงก์ล่าสุดจากหัวหน้าลีกของคุณ'],
    ['Page not found', 'The link may have changed. Ask your league admin for the latest one.']);
  if (!isPrivateStoreReady(env)) return notFound();
  const match = url.pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
  if (!match || !ACCESS_KEY_RE.test(match[1])) return notFound();
  if (!match[2]) return Response.redirect(`${url.origin}/p/${match[1]}/${url.search}`, 301);

  await ensurePrivateTables(env.DB);
  const league = await env.DB.prepare(`
    SELECT league_id, config_json, current_build, previous_build FROM private_leagues WHERE access_key = ? AND deleted_at IS NULL
  `).bind(match[1]).first();
  if (!league || !league.current_build) return notFound();
  if (closedReason(parseJson(league.config_json, {}))) {
    return messagePage(deps, 403,
      ['ลีกนี้หยุดใช้งานชั่วคราว', 'หัวหน้าลีกติดต่อทีมงานเพื่อเปิดใช้งานต่อได้'],
      ['This league is paused', 'The league admin can contact us to turn it back on.']);
  }

  let path = match[2].slice(1) || 'index.html';
  let buildId = league.current_build;
  // Scripts and styles are pinned to the build of the page that asks for them, so a page opened
  // just before a new build goes live keeps working.
  const pinned = path.match(/^b\/([a-f0-9]{24})\/(.+)$/);
  if (pinned) {
    if (pinned[1] !== league.current_build && pinned[1] !== league.previous_build) return notFound();
    [, buildId, path] = pinned;
  }
  if (!FILE_PATH_RE.test(path)) return notFound();
  const body = await env.PRIVATE_KV.get(`b/${buildId}/${path}`, 'stream');
  if (!body) return notFound();
  const cache = pinned ? 'private, max-age=31536000, immutable' : (path === 'index.html' ? 'private, no-cache, no-transform' : 'private, max-age=60');
  return new Response(request.method === 'HEAD' ? null : body, {
    headers: {
      ...deps.SHARED_SECURITY_HEADERS,
      ...PRIVATE_PAGE_HEADERS,
      'Content-Type': CONTENT_TYPES[path.split('.').pop()],
      'Cache-Control': cache,
      'X-Private-Build': buildId,
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Admin page
// ---------------------------------------------------------------------------------------------

async function listPrivateLeagues(env, deps) {
  const db = env.DB;
  const site = deps.resolvePublicSiteOrigin(env);
  const [leagues, jobs, versions] = await db.batch([
    db.prepare('SELECT * FROM private_leagues ORDER BY created_at DESC'),
    db.prepare('SELECT * FROM private_league_jobs ORDER BY created_at DESC LIMIT 300'),
    db.prepare('SELECT league_id, version, config_json, created_at FROM private_league_versions ORDER BY version DESC'),
  ]);
  const latestJob = new Map();
  for (const job of jobs.results) if (!latestJob.has(job.league_id)) latestJob.set(job.league_id, job);
  return leagues.results.map(row => {
    const job = latestJob.get(row.league_id);
    const params = parseJson(row.config_json, {});
    return {
      league_id: row.league_id,
      name: parseJson(row.entry_json, {}).name || params.league_name || `League ${row.league_id}`,
      url: row.current_build && !row.deleted_at ? buildPrivateUrl(site, row.access_key) : '',
      params,
      version: row.version,
      versions: versions.results.filter(v => v.league_id === row.league_id)
        .map(v => ({ version: v.version, created_at: v.created_at, params: parseJson(v.config_json, {}) })),
      teams_count: row.teams_count,
      current_gw: row.current_gw,
      closed: closedReason(params),
      can_restore_build: Boolean(row.previous_build),
      auto_sync: Boolean(row.auto_sync),
      last_sync_at: row.last_sync_at,
      reachable_at: row.reachable_at,
      deleted_at: row.deleted_at,
      job: job ? {
        kind: job.kind, status: job.status, round: job.round, error_code: job.error_code, error_detail: job.error_detail,
        order_id: job.order_id, created_at: job.created_at, updated_at: job.updated_at,
      } : null,
    };
  });
}

export async function handlePrivateAdminRequest(request, env, deps, actor) {
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: deps.ADMIN_JSON_HEADERS });
  if (!isPrivateStoreReady(env)) {
    if (request.method === 'GET') return json({ success: true, configured: false, leagues: [] });
    return json({ success: false, code: 'store_not_configured', error: 'PRIVATE_KV or DB is not connected to this Worker yet.' }, 503);
  }
  const db = env.DB;
  await ensurePrivateTables(db);
  if (request.method === 'GET') return json({ success: true, configured: true, leagues: await listPrivateLeagues(env, deps) });
  if (request.method !== 'POST') return json({ success: false, error: 'Method not allowed' }, 405);

  const bodyRes = await deps.readBodyWithByteLimit(request, 4096);
  const body = bodyRes.ok ? parseJson(bodyRes.text) : null;
  const lid = String((body && body.league_id) || '');
  const action = String((body && body.action) || '');
  const row = /^\d{1,12}$/.test(lid) ? await getPrivateLeague(db, lid) : null;
  if (!row) return json({ success: false, error: 'Private league not found' }, 404);
  const nowIso = new Date().toISOString();
  const done = (extra = {}) => {
    console.log(JSON.stringify({ event: 'admin_mutation', action: `private_${action}`, actor, league_id: lid }));
    return json({ success: true, ...extra });
  };

  if (action === 'sync_now') {
    await db.prepare('UPDATE private_leagues SET auto_sync = 1 WHERE league_id = ?').bind(lid).run();
    const res = await startSyncJob(env, deps, row);
    return res.ok ? done() : json({ success: false, code: res.code, error: res.error }, res.code === 'already_dispatched' ? 409 : 502);
  }
  if (action === 'rotate_link') {
    const key = `k${randomHex(20)}`;
    const url = buildPrivateUrl(deps.resolvePublicSiteOrigin(env), key);
    const oldUrl = buildPrivateUrl(deps.resolvePublicSiteOrigin(env), row.access_key);
    await deps.ensureLeagueOrdersTable(db);
    await db.batch([
      db.prepare('UPDATE private_leagues SET access_key = ?, updated_at = ? WHERE league_id = ?').bind(key, nowIso, lid),
      db.prepare('UPDATE league_orders SET delivered_url = ? WHERE league_id = ? AND delivered_url = ?').bind(url, lid, oldUrl),
    ]);
    return done({ url });
  }
  if (action === 'restore_build') {
    // Automatic syncs stop, or the next one would put the page you just undid back. "Sync now" turns them on again.
    const upd = await db.prepare(`
      UPDATE private_leagues SET current_build = previous_build, previous_build = current_build, content_digest = '', auto_sync = 0, updated_at = ?
      WHERE league_id = ? AND previous_build != ''
    `).bind(nowIso, lid).run();
    return changesOf(upd) === 1 ? done() : json({ success: false, error: 'There is no earlier page to restore' }, 409);
  }
  if (action === 'delete') {
    // The link stops working now. Settings and files are erased by the daily cleanup after 30 days.
    await deps.ensureLeagueOrdersTable(db);
    await db.batch([
      db.prepare('UPDATE private_leagues SET deleted_at = ?, updated_at = ? WHERE league_id = ?').bind(nowIso, nowIso, lid),
      ...supersedeStmts(db, lid, nowIso),
    ]);
    return done();
  }
  return json({ success: false, error: 'Unknown action' }, 400);
}
