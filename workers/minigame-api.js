/**
 * Cloudflare Worker API Module for Self-Service League Mini-Game Management
 * Handles:
 *   - Public read overlay: GET /api/minigames/public?league={id}
 *   - Per-league multi-account auth & CRUD: /api/league-admin/*
 *   - Super-admin account & revision management: /api/admin/league-admins
 */
import {
  ALLOWED_GAME_TYPES,
  AUTO_SETTLE_MIN_GW,
  normalizeTeamCode,
  validateMinigameGwPayload,
} from './minigame-engine.js';

const PBKDF2_ITERATIONS = 100000;
const LEAGUE_SESSION_TTL_SECONDS = 12 * 3600; // 12 hours
const MAX_REVISIONS_PER_GAME = 50;
const MIN_ADMIN_PASSWORD_LEN = 8;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;

// The public page trusts a KV copy for at most this long, so a failed KV write can only show old results briefly.
const PUBLIC_SNAPSHOT_TTL_SECONDS = 600;

let _minigameTablesReady = false;
let _mgTeamsCache = { map: null, expiresAt: 0 };
const DUMMY_PBKDF2_HASH = 'pbkdf2_sha256$100000$000102030405060708090a0b0c0d0e0f$000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';

export async function ensureMinigameTables(db) {
  if (!db || _minigameTablesReady) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS league_minigame_admins (
        league_id TEXT NOT NULL,
        username TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        password_version INTEGER NOT NULL DEFAULT 1,
        last_login_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (league_id, username)
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_league_minigame_admins_league
        ON league_minigame_admins (league_id, enabled)
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS league_admin_sessions (
        session_id TEXT PRIMARY KEY,
        league_id TEXT NOT NULL,
        username TEXT NOT NULL,
        password_version INTEGER NOT NULL DEFAULT 1,
        display_name TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_league_admin_sessions_lookup
        ON league_admin_sessions (league_id, username, expires_at)
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_league_admin_sessions_exp
        ON league_admin_sessions (expires_at)
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS league_minigame_gws (
        league_id TEXT NOT NULL,
        game_type TEXT NOT NULL,
        gw_key TEXT NOT NULL,
        gw_num INTEGER NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT NOT NULL,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        updated_by_username TEXT NOT NULL DEFAULT '',
        updated_by_name TEXT NOT NULL DEFAULT '',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (league_id, game_type, gw_key)
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_league_minigame_gws_lookup
        ON league_minigame_gws (league_id, game_type, gw_num)
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS league_minigame_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        league_id TEXT NOT NULL,
        game_type TEXT NOT NULL,
        gw_key TEXT NOT NULL,
        gw_num INTEGER NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        actor_username TEXT NOT NULL DEFAULT '',
        actor_name TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_league_minigame_revisions_lookup
        ON league_minigame_revisions (league_id, game_type, created_at DESC)
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_league_minigame_revisions_gw
        ON league_minigame_revisions (league_id, game_type, gw_key, id DESC)
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS league_admin_login_lockouts (
        league_id TEXT NOT NULL,
        username TEXT NOT NULL,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (league_id, username)
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_league_admin_lockouts_until
        ON league_admin_login_lockouts (locked_until)
    `),
  ]);

  _minigameTablesReady = true;
}

// Wrong passwords are counted per account and network. Counting per account alone let anyone who knew a
// username keep the real admin locked out. The network part is a hash, and rows are cleared within a day.
async function loginLockKey(username, clientIp) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`league-login:${clientIp}`));
  return `${username}#${bytesToHex(new Uint8Array(digest)).slice(0, 24)}`;
}

// Usernames cannot contain "#", so this matches one account's rows on every network, and its old-style row
function clearLoginLocks(db, lid, username) {
  return db.prepare(`
    DELETE FROM league_admin_login_lockouts
    WHERE league_id = ?1 AND (username = ?2 OR substr(username, 1, length(?2) + 1) = ?2 || '#')
  `).bind(lid, username);
}

function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const clean = String(hex || '').trim();
  if (!/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str || '').length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function constantTimeBytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hashPasswordPbkdf2(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMat = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMat,
    256
  );
  const derived = new Uint8Array(bits);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(derived)}`;
}

export async function verifyPasswordPbkdf2(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > PBKDF2_ITERATIONS) return false;
  const salt = hexToBytes(parts[2]);
  const expected = hexToBytes(parts[3]);
  if (!salt || !expected || expected.length !== 32) return false;
  try {
    const keyMat = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(String(password || '')),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      keyMat,
      256
    );
    return constantTimeBytesEqual(new Uint8Array(bits), expected);
  } catch (_) {
    return false;
  }
}

async function getLeagueSessionSigningKey(env) {
  const rawSecret =
    (env && typeof env.LEAGUE_ADMIN_SESSION_SECRET === 'string' && env.LEAGUE_ADMIN_SESSION_SECRET.trim()) ||
    (env && typeof env.ADMIN_SESSION_SECRET === 'string' && env.ADMIN_SESSION_SECRET.trim()) ||
    (env && typeof env.ADMIN_SECRET_KEY === 'string' && env.ADMIN_SECRET_KEY.trim()) ||
    '';
  if (!rawSecret) return null;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`fpl-league-admin-session-v1:${rawSecret}`)
  );
  return crypto.subtle.importKey(
    'raw',
    digest,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

async function signLeagueSessionToken(env, payloadObj) {
  const key = await getLeagueSessionSigningKey(env);
  if (!key) return null;
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const payloadB64 = toBase64Url(payloadBytes);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  return `${payloadB64}.${toBase64Url(new Uint8Array(sig))}`;
}

async function verifyLeagueSessionToken(env, token) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  const key = await getLeagueSessionSigningKey(env);
  if (!key) return null;
  try {
    const sigBytes = fromBase64Url(sigB64);
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(payloadB64));
    if (!valid) return null;
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Number.isFinite(parsed.exp) || parsed.exp <= Date.now()) return null;
    if (!parsed.sid || !parsed.lid || !parsed.u) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

export function buildLeagueAdminCorsHeaders(request, env, helpers) {
  const { isOrderOriginAllowed, resolvePublicSiteOrigin, SHARED_SECURITY_HEADERS } = helpers;
  const reqOrigin = request && request.headers ? request.headers.get('origin') : null;
  const allowOrigin = (reqOrigin && isOrderOriginAllowed(reqOrigin, env))
    ? reqOrigin
    : resolvePublicSiteOrigin(env);
  return {
    ...SHARED_SECURITY_HEADERS,
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Cache-Control',
    'Vary': 'Origin',
    'Cross-Origin-Resource-Policy': 'same-site',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  };
}

function generateHexId(bytesLen = 16) {
  const b = new Uint8Array(bytesLen);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

export function resolveMinigameTypesForCfg(cfgItem, leagueId) {
  const lid = String(leagueId || '').trim();
  const feats = (cfgItem && cfgItem.features && typeof cfgItem.features === 'object') ? cfgItem.features : null;
  if (feats) {
    const types = [];
    if (feats.has_bramann_prediction || feats.prize_model === 'bramann_dual_prize') types.push('bramann_prediction');
    if (feats.has_bramann_challenge || feats.prize_model === 'bramann_dual_prize') types.push('bramann_challenge');
    if (feats.has_shi62_special) types.push('shi62_special');
    return types;
  }
  if (lid === '5349') return ['bramann_prediction', 'bramann_challenge'];
  if (lid === '187827') return ['shi62_special'];
  return [];
}

async function resolveAllowedGamesForLeague(env, leagueId, helpers) {
  const lid = String(leagueId || '').trim();
  const { fetchUpstreamWithTimeout, resolvePublicSiteOrigin } = helpers;
  const rawRepo = (env && typeof env.GITHUB_REPO === 'string' && env.GITHUB_REPO.trim()) ? env.GITHUB_REPO.trim() : 'asawamanasak/fpl-mini';
  const safeRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(rawRepo) ? rawRepo : 'asawamanasak/fpl-mini';
  const rawBranch = (env && typeof env.GITHUB_BRANCH === 'string' && env.GITHUB_BRANCH.trim()) ? env.GITHUB_BRANCH.trim() : 'main';
  const safeBranch = /^[A-Za-z0-9._\/-]+$/.test(rawBranch) ? rawBranch : 'main';
  const origin = resolvePublicSiteOrigin(env);
  const ghCfgUrl = `https://raw.githubusercontent.com/${safeRepo}/${safeBranch}/config/leagues_config.json`;
  const urls = (env && env.ENVIRONMENT === 'staging')
    ? [`${origin}/config/leagues_config.json`, ghCfgUrl]
    : [ghCfgUrl];

  for (const u of urls) {
    try {
      const resp = await fetchUpstreamWithTimeout(u, {
        headers: { 'User-Agent': 'FPLSaWaDiKa-Minigame/1.0' },
        cf: { cacheTtl: 300, cacheEverything: true },
      }, 4000);
      if (resp && resp.ok) {
        const cfg = await resp.json();
        if (cfg && typeof cfg === 'object' && cfg[lid]) {
          return resolveMinigameTypesForCfg(cfg[lid], lid);
        }
      } else if (resp && resp.body) {
        await resp.body.cancel().catch(() => {});
      }
    } catch (_) {}
  }
  return resolveMinigameTypesForCfg(null, lid);
}

function sanitizePublicSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const overridesIn = snapshot.overrides || {};
  const overridesOut = {
    bramann_prediction: [],
    bramann_challenge: [],
    shi62_special: [],
  };
  for (const gt of ALLOWED_GAME_TYPES) {
    const rows = Array.isArray(overridesIn[gt]) ? overridesIn[gt] : [];
    overridesOut[gt] = rows.map((r) => {
      if (!r || typeof r !== 'object') return null;
      const isDel = Number(r.is_deleted) === 1 ? 1 : 0;
      return {
        game_type: r.game_type,
        gw_key: r.gw_key,
        gw_num: Number(r.gw_num),
        sort_order: Number(r.sort_order),
        payload_json: isDel ? null : r.payload_json,
        is_deleted: isDel,
        version: Number(r.version) || 1,
        updated_by_name: r.updated_by_name || '',
        updated_at: r.updated_at || '',
      };
    }).filter(Boolean);
  }
  return {
    league_id: String(snapshot.league_id || ''),
    updated_at: snapshot.updated_at || null,
    overrides: overridesOut,
  };
}

async function readSnapshotFromD1(db, leagueId) {
  await ensureMinigameTables(db);
  const q = await db.prepare(`
    SELECT game_type, gw_key, gw_num, sort_order, payload_json, is_deleted, version, updated_by_name, updated_at
    FROM league_minigame_gws
    WHERE league_id = ?
    ORDER BY gw_num ASC, sort_order ASC
    LIMIT 500
  `).bind(String(leagueId)).all();
  const rows = (q && Array.isArray(q.results)) ? q.results : [];
  const overrides = {
    bramann_prediction: [],
    bramann_challenge: [],
    shi62_special: [],
  };
  let latestUpdated = '';
  for (const r of rows) {
    if (!ALLOWED_GAME_TYPES.includes(r.game_type)) continue;
    const isDel = Number(r.is_deleted) === 1 ? 1 : 0;
    overrides[r.game_type].push({
      game_type: r.game_type,
      gw_key: r.gw_key,
      gw_num: Number(r.gw_num),
      sort_order: Number(r.sort_order),
      payload_json: isDel ? null : r.payload_json,
      is_deleted: isDel,
      version: Number(r.version) || 1,
      updated_by_name: r.updated_by_name || '',
      updated_at: r.updated_at || '',
    });
    if (r.updated_at && r.updated_at > latestUpdated) latestUpdated = r.updated_at;
  }
  return {
    league_id: String(leagueId),
    updated_at: latestUpdated || new Date().toISOString(),
    overrides,
  };
}

async function writePublicSnapshotKv(env, leagueId, snapshot) {
  // cached_at also retires copies written before this TTL existed (they were stored for 7 days)
  await env.ANALYTICS_KV.put(
    `minigames:public:${leagueId}`,
    JSON.stringify({ ...snapshot, cached_at: Date.now() }),
    { expirationTtl: PUBLIC_SNAPSHOT_TTL_SECONDS }
  );
}

/**
 * Refresh the public copy after an admin change that is already stored in D1.
 * public_delayed = true means visitors may see the previous results for up to PUBLIC_SNAPSHOT_TTL_SECONDS.
 */
export async function rebuildLeagueMinigameKvSnapshot(env, leagueId, ctx, cacheOrigin) {
  if (!env || !env.DB) return { snapshot: null, public_delayed: false };
  const lid = String(leagueId).trim();
  const snapshot = await readSnapshotFromD1(env.DB, lid);
  let publicDelayed = false;
  if (env.ANALYTICS_KV && typeof env.ANALYTICS_KV.put === 'function') {
    try {
      await writePublicSnapshotKv(env, lid, snapshot);
    } catch (putErr) {
      // Without the old copy the public page reads D1 directly, which already has the new results
      try {
        await env.ANALYTICS_KV.delete(`minigames:public:${lid}`);
      } catch (_) {
        publicDelayed = true;
      }
      console.warn(JSON.stringify({
        event: 'minigame_kv_write_failed', league_id: lid, public_delayed: publicDelayed, error: String((putErr && putErr.message) || putErr),
      }));
    }
  }
  if (typeof caches !== 'undefined' && caches.default) {
    const origins = Array.from(new Set([cacheOrigin, 'https://api.fplsawadika.com'].filter(Boolean)));
    const delTasks = origins.map(orig =>
      caches.default.delete(new Request(`${orig}/api/minigames/public?league=${encodeURIComponent(lid)}`, { method: 'GET' })).catch(() => {})
    );
    await Promise.all(delTasks);
  }
  return { snapshot, public_delayed: publicDelayed };
}

async function fetchLiveFixturesForAutoGws(snapshot, helpers, env = null, ctx = null) {
  const { fetchUpstreamWithTimeout, FPL_HEADERS } = helpers;
  if (!snapshot || !snapshot.overrides) return {};
  const neededGws = new Set();
  for (const gt of ['bramann_prediction', 'shi62_special']) {
    for (const row of snapshot.overrides[gt] || []) {
      if (Number(row.is_deleted) === 1) continue;
      if (Number(row.gw_num) < AUTO_SETTLE_MIN_GW) continue;
      try {
        const p = JSON.parse(row.payload_json || '{}');
        const hasAuto = Array.isArray(p.matches) && p.matches.some(m => !m.result_mode || m.result_mode === 'auto');
        if (hasAuto) neededGws.add(Number(row.gw_num));
      } catch (_) {}
    }
  }
  if (neededGws.size === 0) return {};

  const targetGws = Array.from(neededGws).sort((a, b) => b - a).slice(0, 20);
  let teamsById = (_mgTeamsCache.map && _mgTeamsCache.expiresAt > Date.now()) ? _mgTeamsCache.map : null;
  if (!teamsById && env && env.ANALYTICS_KV && typeof env.ANALYTICS_KV.get === 'function') {
    try {
      const kvTeams = await env.ANALYTICS_KV.get('minigames:fpl_teams_map_v1', 'json');
      if (Array.isArray(kvTeams) && kvTeams.length > 0) {
        teamsById = new Map(kvTeams.map(([id, code]) => [Number(id), String(code)]));
        _mgTeamsCache = { map: teamsById, expiresAt: Date.now() + 3600000 };
      }
    } catch (_) {}
  }
  if (!teamsById) {
    try {
      const bootResp = await fetchUpstreamWithTimeout('https://fantasy.premierleague.com/api/bootstrap-static/', {
        headers: FPL_HEADERS,
        cf: { cacheTtl: 3600, cacheEverything: true },
      }, 2500);
      if (bootResp && bootResp.ok) {
        const bootJson = await bootResp.json();
        teamsById = new Map();
        for (const t of (bootJson && bootJson.teams) || []) {
          if (t && t.id && t.short_name) teamsById.set(Number(t.id), normalizeTeamCode(t.short_name));
        }
        if (teamsById.size > 0) {
          _mgTeamsCache = { map: teamsById, expiresAt: Date.now() + 3600000 };
          if (env && env.ANALYTICS_KV && typeof env.ANALYTICS_KV.put === 'function') {
            const serialized = JSON.stringify(Array.from(teamsById.entries()));
            const kvPut = env.ANALYTICS_KV.put('minigames:fpl_teams_map_v1', serialized, { expirationTtl: 86400 }).catch(() => {});
            if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(kvPut);
            else await kvPut;
          }
        }
      } else if (bootResp && bootResp.body) {
        await bootResp.body.cancel().catch(() => {});
      }
    } catch (_) {}
  }

  if (!teamsById || teamsById.size === 0) return {};

  const mapFixture = (f) => ({
    id: Number(f.id) || 0,
    home: teamsById.get(Number(f.team_h)) || '',
    away: teamsById.get(Number(f.team_a)) || '',
    home_score: Number.isInteger(f.team_h_score) ? f.team_h_score : null,
    away_score: Number.isInteger(f.team_a_score) ? f.team_a_score : null,
    started: Boolean(f.started),
    finished: Boolean(f.finished),
    finished_provisional: Boolean(f.finished_provisional),
    postponed: Boolean(f.postponed),
  });

  const out = {};
  if (targetGws.length > 2) {
    // Single bulk subrequest avoids fan-out when >2 auto-settled GWs are active
    try {
      const targetSet = new Set(targetGws);
      const fxResp = await fetchUpstreamWithTimeout('https://fantasy.premierleague.com/api/fixtures/', {
        headers: FPL_HEADERS,
        cf: { cacheTtl: 120, cacheEverything: true },
      }, 2500);
      if (fxResp && fxResp.ok) {
        const fxArr = await fxResp.json();
        if (Array.isArray(fxArr)) {
          for (const f of fxArr) {
            const ev = Number(f && f.event);
            if (!targetSet.has(ev)) continue;
            const mapped = mapFixture(f);
            if (!mapped.home || !mapped.away) continue;
            const key = String(ev);
            if (!out[key]) out[key] = [];
            out[key].push(mapped);
          }
          return out;
        }
      } else if (fxResp && fxResp.body) {
        await fxResp.body.cancel().catch(() => {});
      }
    } catch (_) {}
  }

  await Promise.all(targetGws.slice(0, 6).map(async (gwNum) => {
    try {
      const fxResp = await fetchUpstreamWithTimeout(`https://fantasy.premierleague.com/api/fixtures/?event=${gwNum}`, {
        headers: FPL_HEADERS,
        cf: { cacheTtl: 120, cacheEverything: true },
      }, 2000);
      if (!fxResp || !fxResp.ok) {
        if (fxResp && fxResp.body) await fxResp.body.cancel().catch(() => {});
        return;
      }
      const fxArr = await fxResp.json();
      if (!Array.isArray(fxArr)) return;
      out[String(gwNum)] = fxArr.map(mapFixture).filter(f => f.home && f.away);
    } catch (_) {}
  }));
  return out;
}

export async function handlePublicMinigamesGet(request, env, ctx, helpers) {
  const { CORS_HEADERS, allowIpRateLimit } = helpers;
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
      status: 405,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  const lid = (url.searchParams.get('league') || '').trim();
  if (!/^\d{1,12}$/.test(lid)) {
    return new Response(JSON.stringify({ success: false, error: 'Invalid numeric league id' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  if (typeof allowIpRateLimit === 'function') {
    if (!(await allowIpRateLimit(request, 'minigames_public', 120, ctx, false, env))) {
      return new Response(JSON.stringify({ success: false, error: 'Too many minigame requests' }), {
        status: 429,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60' },
      });
    }
  }
  const isFresh = url.searchParams.get('fresh') === '1';
  if (isFresh && typeof allowIpRateLimit === 'function') {
    if (!(await allowIpRateLimit(request, 'minigames_fresh', 15, ctx, false, env))) {
      return new Response(JSON.stringify({ success: false, error: 'Too many refresh requests' }), {
        status: 429,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '60' },
      });
    }
  }
  const cache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
  const cacheKey = new Request(`${url.origin}/api/minigames/public?league=${encodeURIComponent(lid)}`, { method: 'GET' });
  if (!isFresh && cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        hitHeaders.set('X-FPL-Edge-Cache', 'HIT');
        return new Response(request.method === 'HEAD' ? null : cached.body, { status: cached.status, headers: hitHeaders });
      }
    } catch (_) {}
  }

  let snapshot = null;
  if (!isFresh && env && env.ANALYTICS_KV && typeof env.ANALYTICS_KV.get === 'function') {
    try {
      const rawKv = await env.ANALYTICS_KV.get(`minigames:public:${lid}`, 'json');
      const ageMs = Date.now() - Number(rawKv && rawKv.cached_at);
      if (rawKv && typeof rawKv === 'object' && rawKv.overrides && ageMs < PUBLIC_SNAPSHOT_TTL_SECONDS * 1000) {
        snapshot = rawKv;
      }
    } catch (_) {}
  }
  if (!snapshot && env && env.DB) {
    snapshot = await readSnapshotFromD1(env.DB, lid);
    const hasOverrideRows = Boolean(
      snapshot &&
      snapshot.overrides &&
      ALLOWED_GAME_TYPES.some(gt => Array.isArray(snapshot.overrides[gt]) && snapshot.overrides[gt].length > 0)
    );
    // Anyone can ask for any league id, so only leagues with saved mini-game rows may use up KV writes
    if (!isFresh && hasOverrideRows && env.ANALYTICS_KV && typeof env.ANALYTICS_KV.put === 'function') {
      const putTask = writePublicSnapshotKv(env, lid, snapshot).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(putTask);
      else await putTask;
    }
  }
  if (!snapshot) {
    snapshot = {
      league_id: lid,
      updated_at: null,
      overrides: { bramann_prediction: [], bramann_challenge: [], shi62_special: [] },
    };
  }
  snapshot = sanitizePublicSnapshot(snapshot);

  const fixturesLive = await fetchLiveFixturesForAutoGws(snapshot, helpers, env, ctx);
  const bodyStr = JSON.stringify({
    success: true,
    league_id: lid,
    updated_at: snapshot.updated_at,
    overrides: snapshot.overrides,
    fixtures_live: fixturesLive,
  });

  const resp = new Response(request.method === 'HEAD' ? null : bodyStr, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': isFresh ? 'no-store' : 'public, max-age=0, s-maxage=20, must-revalidate',
      'X-FPL-Edge-Cache': 'MISS',
    },
  });
  if (request.method === 'GET' && !isFresh && cache && ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(cache.put(cacheKey, resp.clone()).catch(() => {}));
  }
  return resp;
}

async function authenticateLeagueAdmin(request, env, targetLeagueId) {
  const authHdr = request.headers.get('Authorization') || '';
  const m = authHdr.match(/^Bearer\s+(.+)$/i);
  if (!m || !m[1]) {
    return { ok: false, status: 401, error: 'กรุณาเข้าสู่ระบบแอดมินลีกก่อนใช้งาน' };
  }
  const tokenData = await verifyLeagueSessionToken(env, m[1].trim());
  if (!tokenData) {
    return { ok: false, status: 401, error: 'เซสชันหมดอายุหรือไม่ถูกต้อง กรุณาเข้าสู่ระบบใหม่' };
  }
  if (targetLeagueId && String(tokenData.lid) !== String(targetLeagueId)) {
    return { ok: false, status: 403, error: 'บัญชีนี้ไม่มีสิทธิ์จัดการลีกอื่น' };
  }
  if (!env || !env.DB) {
    return { ok: false, status: 503, error: 'Database unavailable' };
  }
  await ensureMinigameTables(env.DB);
  const sessRow = await env.DB.prepare(`
    SELECT session_id, league_id, username, password_version, display_name, expires_at, revoked_at
    FROM league_admin_sessions
    WHERE session_id = ?
  `).bind(tokenData.sid).first();
  if (!sessRow || sessRow.revoked_at || sessRow.expires_at <= new Date().toISOString()) {
    return { ok: false, status: 401, error: 'เซสชันถูกยกเลิกหรือหมดอายุแล้ว กรุณาเข้าสู่ระบบใหม่' };
  }
  if (String(sessRow.league_id) !== String(tokenData.lid) || String(sessRow.username) !== String(tokenData.u)) {
    return { ok: false, status: 401, error: 'เซสชันไม่ตรงกับบัญชีผู้ใช้' };
  }
  const adminRow = await env.DB.prepare(`
    SELECT league_id, username, display_name, enabled, password_version
    FROM league_minigame_admins
    WHERE league_id = ? AND username = ?
  `).bind(sessRow.league_id, sessRow.username).first();
  if (!adminRow) {
    return { ok: false, status: 401, error: 'ไม่พบบัญชีแอดมินลีกนี้ในระบบ' };
  }
  if (Number(adminRow.enabled) !== 1) {
    return { ok: false, status: 403, error: 'บัญชีแอดมินนี้ถูกพักการใช้งานชั่วคราว' };
  }
  if (Number(adminRow.password_version) !== Number(sessRow.password_version)) {
    return { ok: false, status: 401, error: 'รหัสผ่านถูกเปลี่ยนแล้ว กรุณาเข้าสู่ระบบด้วยรหัสใหม่' };
  }
  return {
    ok: true,
    session: {
      session_id: sessRow.session_id,
      league_id: String(adminRow.league_id),
      username: String(adminRow.username),
      display_name: String(adminRow.display_name || adminRow.username),
      password_version: Number(adminRow.password_version),
    },
  };
}

export async function handleLeagueAdminRequest(request, env, ctx, helpers) {
  const { isOrderOriginAllowed, allowIpRateLimit, getClientRateLimitIp, readBodyWithByteLimit } = helpers;
  const corsHeaders = buildLeagueAdminCorsHeaders(request, env, helpers);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');

  const reqOrigin = request.headers.get('origin');
  if (!isOrderOriginAllowed(reqOrigin, env) && !(env && env.ENVIRONMENT === 'staging' && !reqOrigin)) {
    return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
      status: 403,
      headers: corsHeaders,
    });
  }
  if (!env || !env.DB) {
    return new Response(JSON.stringify({ success: false, error: 'Database unavailable' }), {
      status: 503,
      headers: corsHeaders,
    });
  }
  await ensureMinigameTables(env.DB);

  // 1. POST /api/league-admin/login
  if (path === '/api/league-admin/login') {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
    }
    const bodyRes = await readBodyWithByteLimit(request, 2048);
    if (!bodyRes.ok) {
      return new Response(JSON.stringify({ success: false, error: bodyRes.error }), { status: bodyRes.status, headers: corsHeaders });
    }
    let body;
    try { body = JSON.parse(bodyRes.text); } catch (_) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid JSON' }), { status: 400, headers: corsHeaders });
    }
    const lid = String((body && body.league_id) || '').trim();
    const username = String((body && body.username) || '').trim().toLowerCase();
    const password = String((body && body.password) || '');
    if (!/^\d{1,12}$/.test(lid)) {
      return new Response(JSON.stringify({ success: false, error: 'รหัสลีกไม่ถูกต้อง' }), { status: 400, headers: corsHeaders });
    }
    if (!(await allowIpRateLimit(request, `league-admin-login:${lid}`, 6, ctx, true, env))) {
      return new Response(JSON.stringify({ success: false, error: 'ลองเข้าสู่ระบบบ่อยเกินไป กรุณารอ 1 นาทีแล้วลองใหม่' }), {
        status: 429,
        headers: { ...corsHeaders, 'Retry-After': '60' },
      });
    }
    if (!USERNAME_RE.test(username) || !password || password.length > 128) {
      return new Response(JSON.stringify({ success: false, error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }), { status: 401, headers: corsHeaders });
    }

    const lockKey = await loginLockKey(username, getClientRateLimitIp(request, env));
    const [adminRow, lockRow] = await Promise.all([
      env.DB.prepare(`
        SELECT league_id, username, display_name, password_hash, enabled, password_version
        FROM league_minigame_admins
        WHERE league_id = ? AND username = ?
      `).bind(lid, username).first(),
      env.DB.prepare(`
        SELECT failed_attempts, locked_until
        FROM league_admin_login_lockouts
        WHERE league_id = ? AND username = ?
      `).bind(lid, lockKey).first(),
    ]);

    if (lockRow && lockRow.locked_until) {
      const lockedMs = Date.parse(lockRow.locked_until);
      if (Number.isFinite(lockedMs) && lockedMs > Date.now()) {
        const retryAfterSec = Math.max(1, Math.ceil((lockedMs - Date.now()) / 1000));
        return new Response(JSON.stringify({
          success: false,
          error: 'บัญชีนี้ถูกล็อกชั่วคราวบนเครือข่ายนี้เพราะใส่รหัสผ่านผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่',
        }), {
          status: 429,
          headers: { ...corsHeaders, 'Retry-After': String(retryAfterSec) },
        });
      }
    }

    const recordFailedLoginAttempt = async () => {
      const nowIso = new Date().toISOString();
      const lockUntilIso = new Date(Date.now() + LOGIN_LOCKOUT_MS).toISOString();
      const row = await env.DB.prepare(`
        INSERT INTO league_admin_login_lockouts (league_id, username, failed_attempts, locked_until, updated_at)
        VALUES (?, ?, 1, NULL, CURRENT_TIMESTAMP)
        ON CONFLICT(league_id, username) DO UPDATE SET
          failed_attempts = CASE
            WHEN league_admin_login_lockouts.locked_until IS NOT NULL AND league_admin_login_lockouts.locked_until <= ? THEN 1
            ELSE league_admin_login_lockouts.failed_attempts + 1
          END,
          locked_until = CASE
            WHEN (CASE WHEN league_admin_login_lockouts.locked_until IS NOT NULL AND league_admin_login_lockouts.locked_until <= ? THEN 1 ELSE league_admin_login_lockouts.failed_attempts + 1 END) >= ? THEN ?
            ELSE NULL
          END,
          updated_at = CURRENT_TIMESTAMP
        RETURNING failed_attempts, locked_until
      `).bind(lid, lockKey, nowIso, nowIso, MAX_LOGIN_FAILURES, lockUntilIso).first().catch(() => null);
      return Boolean(row && row.locked_until);
    };

    if (!adminRow) {
      await verifyPasswordPbkdf2(password, DUMMY_PBKDF2_HASH).catch(() => false);
      // No lockout row for an account that does not exist, or anyone could fill the table with made-up names
      return new Response(JSON.stringify({ success: false, error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }), { status: 401, headers: corsHeaders });
    }
    const passOk = await verifyPasswordPbkdf2(password, adminRow.password_hash);
    if (!passOk) {
      const lockedNow = await recordFailedLoginAttempt();
      if (lockedNow) {
        return new Response(JSON.stringify({
          success: false,
          error: 'ใส่รหัสผ่านผิดเกินจำนวนที่กำหนด บัญชีถูกล็อกบนเครือข่ายนี้ 15 นาที',
        }), {
          status: 429,
          headers: { ...corsHeaders, 'Retry-After': String(Math.ceil(LOGIN_LOCKOUT_MS / 1000)) },
        });
      }
      return new Response(JSON.stringify({ success: false, error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }), { status: 401, headers: corsHeaders });
    }
    if (Number(adminRow.enabled) !== 1) {
      return new Response(JSON.stringify({ success: false, error: 'บัญชีนี้ถูกพักการใช้งานชั่วคราว กรุณาติดต่อผู้ดูแลระบบหลัก' }), { status: 403, headers: corsHeaders });
    }

    const allowedGames = await resolveAllowedGamesForLeague(env, lid, helpers);
    if (allowedGames.length === 0) {
      return new Response(JSON.stringify({ success: false, error: 'ลีกนี้ยังไม่ได้เปิดใช้งานมินิเกม' }), { status: 403, headers: corsHeaders });
    }

    const sessionId = generateHexId(16);
    const expMs = Date.now() + LEAGUE_SESSION_TTL_SECONDS * 1000;
    const expiresAt = new Date(expMs).toISOString();
    const token = await signLeagueSessionToken(env, {
      sid: sessionId,
      lid,
      u: username,
      pv: Number(adminRow.password_version) || 1,
      exp: expMs,
    });
    if (!token) {
      return new Response(JSON.stringify({ success: false, error: 'Server session signing not configured' }), { status: 503, headers: corsHeaders });
    }

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO league_admin_sessions (session_id, league_id, username, password_version, display_name, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(sessionId, lid, username, Number(adminRow.password_version) || 1, adminRow.display_name || username, expiresAt),
      env.DB.prepare(`
        UPDATE league_minigame_admins SET last_login_at = CURRENT_TIMESTAMP WHERE league_id = ? AND username = ?
      `).bind(lid, username),
      env.DB.prepare('DELETE FROM league_admin_login_lockouts WHERE league_id = ? AND username = ?').bind(lid, lockKey),
    ]);

    console.log(JSON.stringify({ event: 'league_admin_login', league_id: lid, username, ok: true }));
    return new Response(JSON.stringify({
      success: true,
      token,
      expires_at: expiresAt,
      league_id: lid,
      username,
      display_name: adminRow.display_name || username,
      allowed_games: allowedGames,
    }), { status: 200, headers: corsHeaders });
  }

  // 2. GET /api/league-admin/session?league={id}
  if (path === '/api/league-admin/session') {
    if (request.method !== 'GET') {
      return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
    }
    const targetLid = (url.searchParams.get('league') || '').trim();
    const auth = await authenticateLeagueAdmin(request, env, targetLid);
    if (!auth.ok) {
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: auth.status, headers: corsHeaders });
    }
    const allowedGames = await resolveAllowedGamesForLeague(env, auth.session.league_id, helpers);
    const snapshot = await readSnapshotFromD1(env.DB, auth.session.league_id);
    return new Response(JSON.stringify({
      success: true,
      authenticated: true,
      league_id: auth.session.league_id,
      username: auth.session.username,
      display_name: auth.session.display_name,
      allowed_games: allowedGames,
      snapshot,
    }), { status: 200, headers: corsHeaders });
  }

  // 3. POST /api/league-admin/logout
  if (path === '/api/league-admin/logout') {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
    }
    const authHdr = request.headers.get('Authorization') || '';
    const m = authHdr.match(/^Bearer\s+(.+)$/i);
    if (m && m[1]) {
      const tok = await verifyLeagueSessionToken(env, m[1].trim());
      if (tok && tok.sid) {
        await env.DB.prepare('UPDATE league_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE session_id = ?').bind(tok.sid).run().catch(() => {});
      }
    }
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: corsHeaders });
  }

  // 4. POST /api/league-admin/change-password
  if (path === '/api/league-admin/change-password') {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
    }
    if (!(await allowIpRateLimit(request, 'league_admin_pw', 5, ctx, true, env))) {
      return new Response(JSON.stringify({ success: false, error: 'มีการเปลี่ยนรหัสผ่านบ่อยเกินไป กรุณารอ 1 นาทีแล้วลองใหม่' }), {
        status: 429,
        headers: { ...corsHeaders, 'Retry-After': '60' },
      });
    }
    const bodyRes = await readBodyWithByteLimit(request, 2048);
    if (!bodyRes.ok) {
      return new Response(JSON.stringify({ success: false, error: bodyRes.error }), { status: bodyRes.status, headers: corsHeaders });
    }
    let body;
    try { body = JSON.parse(bodyRes.text); } catch (_) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid JSON' }), { status: 400, headers: corsHeaders });
    }
    const targetLid = String((body && body.league_id) || '').trim();
    const auth = await authenticateLeagueAdmin(request, env, targetLid);
    if (!auth.ok) {
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: auth.status, headers: corsHeaders });
    }
    const curPass = String((body && body.current_password) || '');
    const newPass = String((body && body.new_password) || '');
    if (newPass.length < MIN_ADMIN_PASSWORD_LEN || newPass.length > 128) {
      return new Response(JSON.stringify({ success: false, error: `รหัสผ่านใหม่ต้องมีความยาว ${MIN_ADMIN_PASSWORD_LEN}–128 ตัวอักษร` }), { status: 400, headers: corsHeaders });
    }
    const row = await env.DB.prepare(
      'SELECT password_hash, password_version, display_name FROM league_minigame_admins WHERE league_id = ? AND username = ?'
    ).bind(auth.session.league_id, auth.session.username).first();
    if (!row || !(await verifyPasswordPbkdf2(curPass, row.password_hash))) {
      // Not 401: the login is still good, and the page signs the admin out on a 401
      return new Response(JSON.stringify({ success: false, code: 'wrong_current_password', error: 'รหัสผ่านปัจจุบันไม่ถูกต้อง' }), { status: 422, headers: corsHeaders });
    }
    const newHash = await hashPasswordPbkdf2(newPass);
    const nextPv = (Number(row.password_version) || 1) + 1;
    const newSid = generateHexId(16);
    const expMs = Date.now() + LEAGUE_SESSION_TTL_SECONDS * 1000;
    const expiresAt = new Date(expMs).toISOString();
    const newToken = await signLeagueSessionToken(env, {
      sid: newSid,
      lid: auth.session.league_id,
      u: auth.session.username,
      pv: nextPv,
      exp: expMs,
    });
    if (!newToken) {
      return new Response(JSON.stringify({ success: false, error: 'Server session signing not configured' }), { status: 503, headers: corsHeaders });
    }
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE league_minigame_admins SET password_hash = ?, password_version = ?, updated_at = CURRENT_TIMESTAMP WHERE league_id = ? AND username = ?'
      ).bind(newHash, nextPv, auth.session.league_id, auth.session.username),
      env.DB.prepare(
        'UPDATE league_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE league_id = ? AND username = ? AND revoked_at IS NULL'
      ).bind(auth.session.league_id, auth.session.username),
      env.DB.prepare(
        'INSERT INTO league_admin_sessions (session_id, league_id, username, password_version, display_name, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(newSid, auth.session.league_id, auth.session.username, nextPv, row.display_name || auth.session.username, expiresAt),
    ]);
    return new Response(JSON.stringify({ success: true, token: newToken, expires_at: expiresAt }), { status: 200, headers: corsHeaders });
  }

  // 5. PUT or DELETE /api/league-admin/gw
  if (path === '/api/league-admin/gw') {
    if (request.method !== 'PUT' && request.method !== 'DELETE') {
      return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
    }
    if (!(await allowIpRateLimit(request, 'league-admin-mutate', 30, ctx, true, env))) {
      return new Response(JSON.stringify({ success: false, error: 'มีการบันทึกถี่เกินไป กรุณารอสักครู่' }), { status: 429, headers: corsHeaders });
    }
    const bodyRes = await readBodyWithByteLimit(request, 65536);
    if (!bodyRes.ok) {
      return new Response(JSON.stringify({ success: false, error: bodyRes.error }), { status: bodyRes.status, headers: corsHeaders });
    }
    let body;
    try { body = JSON.parse(bodyRes.text); } catch (_) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), { status: 400, headers: corsHeaders });
    }
    const targetLid = String((body && body.league_id) || '').trim();
    const auth = await authenticateLeagueAdmin(request, env, targetLid);
    if (!auth.ok) {
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: auth.status, headers: corsHeaders });
    }
    const gameType = String((body && body.game_type) || '').trim();
    const allowedGames = await resolveAllowedGamesForLeague(env, auth.session.league_id, helpers);
    if (!allowedGames.includes(gameType)) {
      return new Response(JSON.stringify({ success: false, error: 'ลีกนี้ไม่ได้เปิดใช้มินิเกมประเภทนี้' }), { status: 403, headers: corsHeaders });
    }

    const note = String((body && body.note) || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 140);

    if (request.method === 'PUT') {
      const valRes = validateMinigameGwPayload(gameType, body);
      if (!valRes.ok) {
        return new Response(JSON.stringify({ success: false, error: valRes.error_th || valRes.error }), { status: 400, headers: corsHeaders });
      }
      const norm = valRes.normalized;
      const existing = await env.DB.prepare(`
        SELECT version, is_deleted, payload_json, updated_by_name, updated_at
        FROM league_minigame_gws
        WHERE league_id = ? AND game_type = ? AND gw_key = ?
      `).bind(auth.session.league_id, gameType, norm.gw_key).first();

      const expectedVersion = (body.expected_version !== undefined && body.expected_version !== null && body.expected_version !== '')
        ? Number(body.expected_version)
        : null;
      const payloadStr = JSON.stringify(norm);
      const hasBaselineDraft = Boolean(
        !existing &&
        body.baseline_draft &&
        typeof body.baseline_draft === 'object' &&
        (() => {
          const baseCheck = validateMinigameGwPayload(gameType, body.baseline_draft);
          return baseCheck.ok && baseCheck.normalized.gw_key === norm.gw_key;
        })()
      );
      const batchStmts = [];
      let nextVer = 1;
      let isOptimisticGuarded = false;

      if (expectedVersion !== null && Number.isFinite(expectedVersion) && !body.force_overwrite) {
        isOptimisticGuarded = true;
        if (expectedVersion === 0) {
          if (existing && Number(existing.is_deleted) === 1) {
            nextVer = Number(existing.version) + 1;
            batchStmts.push(
              env.DB.prepare(`
                UPDATE league_minigame_gws
                SET gw_num = ?, sort_order = ?, payload_json = ?, is_deleted = 0, version = version + 1,
                    updated_by_username = ?, updated_by_name = ?, updated_at = CURRENT_TIMESTAMP
                WHERE league_id = ? AND game_type = ? AND gw_key = ? AND is_deleted = 1 AND version = ?
              `).bind(
                norm.gw_num,
                norm.sort_order,
                payloadStr,
                auth.session.username,
                auth.session.display_name,
                auth.session.league_id,
                gameType,
                norm.gw_key,
                Number(existing.version)
              )
            );
          } else {
            nextVer = 1;
            batchStmts.push(
              env.DB.prepare(`
                INSERT OR IGNORE INTO league_minigame_gws
                  (league_id, game_type, gw_key, gw_num, sort_order, payload_json, is_deleted, version, updated_by_username, updated_by_name, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, CURRENT_TIMESTAMP)
              `).bind(auth.session.league_id, gameType, norm.gw_key, norm.gw_num, norm.sort_order, payloadStr, auth.session.username, auth.session.display_name)
            );
          }
          if (hasBaselineDraft) {
            batchStmts.push(
              env.DB.prepare(`
                INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
                SELECT ?, ?, ?, ?, 'baseline', '__BASELINE__', 0, 0, 'system', 'ข้อมูลต้นฉบับ', 'สถานะก่อนแก้ไขครั้งแรก'
                WHERE changes() = 1
              `).bind(auth.session.league_id, gameType, norm.gw_key, norm.gw_num)
            );
          }
        } else {
          nextVer = expectedVersion + 1;
          batchStmts.push(
            env.DB.prepare(`
              UPDATE league_minigame_gws
              SET gw_num = ?, sort_order = ?, payload_json = ?, is_deleted = 0, version = version + 1,
                  updated_by_username = ?, updated_by_name = ?, updated_at = CURRENT_TIMESTAMP
              WHERE league_id = ? AND game_type = ? AND gw_key = ? AND version = ?
            `).bind(norm.gw_num, norm.sort_order, payloadStr, auth.session.username, auth.session.display_name, auth.session.league_id, gameType, norm.gw_key, expectedVersion)
          );
        }
        batchStmts.push(
          env.DB.prepare(`
            INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
            SELECT ?, ?, ?, ?, 'save', ?, 0, ?, ?, ?, ?
            WHERE changes() = 1
          `).bind(auth.session.league_id, gameType, norm.gw_key, norm.gw_num, payloadStr, nextVer, auth.session.username, auth.session.display_name, note)
        );
      } else {
        nextVer = existing ? (Number(existing.version) + 1) : 1;
        batchStmts.push(
          env.DB.prepare(`
            INSERT INTO league_minigame_gws (league_id, game_type, gw_key, gw_num, sort_order, payload_json, is_deleted, version, updated_by_username, updated_by_name, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(league_id, game_type, gw_key) DO UPDATE SET
              gw_num = excluded.gw_num,
              sort_order = excluded.sort_order,
              payload_json = excluded.payload_json,
              is_deleted = 0,
              version = league_minigame_gws.version + 1,
              updated_by_username = excluded.updated_by_username,
              updated_by_name = excluded.updated_by_name,
              updated_at = CURRENT_TIMESTAMP
          `).bind(auth.session.league_id, gameType, norm.gw_key, norm.gw_num, norm.sort_order, payloadStr, nextVer, auth.session.username, auth.session.display_name)
        );
        if (hasBaselineDraft) {
          batchStmts.push(
            env.DB.prepare(`
              INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
              VALUES (?, ?, ?, ?, 'baseline', '__BASELINE__', 0, 0, 'system', 'ข้อมูลต้นฉบับ', 'สถานะก่อนแก้ไขครั้งแรก')
            `).bind(auth.session.league_id, gameType, norm.gw_key, norm.gw_num)
          );
        }
        batchStmts.push(
          env.DB.prepare(`
            INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
            VALUES (?, ?, ?, ?, 'save', ?, 0, ?, ?, ?, ?)
          `).bind(auth.session.league_id, gameType, norm.gw_key, norm.gw_num, payloadStr, nextVer, auth.session.username, auth.session.display_name, note)
        );
      }

      batchStmts.push(
        env.DB.prepare(`
          DELETE FROM league_minigame_revisions
          WHERE league_id = ? AND game_type = ? AND gw_key = ? AND id NOT IN (
            SELECT id FROM league_minigame_revisions WHERE league_id = ? AND game_type = ? AND gw_key = ? ORDER BY id DESC LIMIT ?
          )
        `).bind(auth.session.league_id, gameType, norm.gw_key, auth.session.league_id, gameType, norm.gw_key, MAX_REVISIONS_PER_GAME)
      );
      const batchResults = await env.DB.batch(batchStmts);
      if (isOptimisticGuarded && Number(batchResults?.[0]?.meta?.changes || 0) !== 1) {
        const latest = await env.DB.prepare(`
          SELECT version, updated_by_name, updated_at
          FROM league_minigame_gws
          WHERE league_id = ? AND game_type = ? AND gw_key = ?
        `).bind(auth.session.league_id, gameType, norm.gw_key).first();
        return new Response(JSON.stringify({
          success: false,
          error: 'version_conflict',
          message: `ข้อมูลถูกแก้ไขโดย ${(latest && latest.updated_by_name) || 'แอดมินอื่น'} แล้ว (เวอร์ชัน ${(latest && latest.version) || 0})`,
          current_version: Number((latest && latest.version) || 0),
          updated_by_name: (latest && latest.updated_by_name) || '',
          updated_at: (latest && latest.updated_at) || '',
        }), { status: 409, headers: corsHeaders });
      }
      const published = await rebuildLeagueMinigameKvSnapshot(env, auth.session.league_id, ctx, url.origin);
      console.log(JSON.stringify({ event: 'minigame_save', league_id: auth.session.league_id, game_type: gameType, gw_key: norm.gw_key, version: nextVer, username: auth.session.username }));
      return new Response(JSON.stringify({
        success: true,
        gw_key: norm.gw_key,
        version: nextVer,
        ...published,
      }), { status: 200, headers: corsHeaders });
    }

    // DELETE (soft-delete)
    const gwKey = String((body && body.gw_key) || '').trim();
    const gwNum = Number(body && body.gw_num);
    const validDelGwKey = Number.isInteger(gwNum) && gwNum >= 1 && gwNum <= 38 && (
      gwKey === `GW${gwNum}` ||
      (gameType === 'shi62_special' && gwNum === 1 && gwKey === 'GW1 (Commu)')
    );
    if (!validDelGwKey) {
      return new Response(JSON.stringify({ success: false, error: 'ระบุสัปดาห์ที่ต้องการลบไม่ถูกต้อง' }), { status: 400, headers: corsHeaders });
    }
    const sortOrder = gwKey.includes('Commu') ? 0 : 1;
    const existing = await env.DB.prepare(`
      SELECT version, payload_json, is_deleted
      FROM league_minigame_gws
      WHERE league_id = ? AND game_type = ? AND gw_key = ?
    `).bind(auth.session.league_id, gameType, gwKey).first();

    const expectedDelVersion = (body && body.expected_version !== undefined && body.expected_version !== null && body.expected_version !== '')
      ? Number(body.expected_version)
      : null;
    const delPayloadSnapshot = (existing && existing.payload_json) || '{"matches":[]}';
    const stmts = [];
    let nextVer = existing ? (Number(existing.version) + 1) : 1;
    let isDelOptimisticGuarded = false;

    if (expectedDelVersion !== null && Number.isFinite(expectedDelVersion) && !body.force_overwrite) {
      isDelOptimisticGuarded = true;
      if (expectedDelVersion === 0) {
        nextVer = 1;
        stmts.push(
          env.DB.prepare(`
            INSERT OR IGNORE INTO league_minigame_gws
              (league_id, game_type, gw_key, gw_num, sort_order, payload_json, is_deleted, version, updated_by_username, updated_by_name, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, CURRENT_TIMESTAMP)
          `).bind(auth.session.league_id, gameType, gwKey, gwNum, sortOrder, delPayloadSnapshot, auth.session.username, auth.session.display_name)
        );
        if (!existing) {
          stmts.push(
            env.DB.prepare(`
              INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
              SELECT ?, ?, ?, ?, 'baseline', '__BASELINE__', 0, 0, 'system', 'ข้อมูลต้นฉบับ', 'สถานะก่อนลบ'
              WHERE changes() = 1
            `).bind(auth.session.league_id, gameType, gwKey, gwNum)
          );
        }
      } else {
        nextVer = expectedDelVersion + 1;
        stmts.push(
          env.DB.prepare(`
            UPDATE league_minigame_gws
            SET is_deleted = 1, version = version + 1,
                updated_by_username = ?, updated_by_name = ?, updated_at = CURRENT_TIMESTAMP
            WHERE league_id = ? AND game_type = ? AND gw_key = ? AND version = ?
          `).bind(auth.session.username, auth.session.display_name, auth.session.league_id, gameType, gwKey, expectedDelVersion)
        );
      }
      stmts.push(
        env.DB.prepare(`
          INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
          SELECT ?, ?, ?, ?, 'delete', ?, 1, ?, ?, ?, ?
          WHERE changes() = 1
        `).bind(auth.session.league_id, gameType, gwKey, gwNum, delPayloadSnapshot, nextVer, auth.session.username, auth.session.display_name, note || 'ลบสัปดาห์')
      );
    } else {
      stmts.push(
        env.DB.prepare(`
          INSERT INTO league_minigame_gws (league_id, game_type, gw_key, gw_num, sort_order, payload_json, is_deleted, version, updated_by_username, updated_by_name, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(league_id, game_type, gw_key) DO UPDATE SET
            is_deleted = 1,
            version = excluded.version,
            updated_by_username = excluded.updated_by_username,
            updated_by_name = excluded.updated_by_name,
            updated_at = CURRENT_TIMESTAMP
        `).bind(auth.session.league_id, gameType, gwKey, gwNum, sortOrder, delPayloadSnapshot, nextVer, auth.session.username, auth.session.display_name)
      );
      if (!existing) {
        stmts.push(
          env.DB.prepare(`
            INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
            VALUES (?, ?, ?, ?, 'baseline', '__BASELINE__', 0, 0, 'system', 'ข้อมูลต้นฉบับ', 'สถานะก่อนลบ')
          `).bind(auth.session.league_id, gameType, gwKey, gwNum)
        );
      }
      stmts.push(
        env.DB.prepare(`
          INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
          VALUES (?, ?, ?, ?, 'delete', ?, 1, ?, ?, ?, ?)
        `).bind(auth.session.league_id, gameType, gwKey, gwNum, delPayloadSnapshot, nextVer, auth.session.username, auth.session.display_name, note || 'ลบสัปดาห์')
      );
    }

    stmts.push(
      env.DB.prepare(`
        DELETE FROM league_minigame_revisions
        WHERE league_id = ? AND game_type = ? AND gw_key = ? AND id NOT IN (
          SELECT id FROM league_minigame_revisions WHERE league_id = ? AND game_type = ? AND gw_key = ? ORDER BY id DESC LIMIT ?
        )
      `).bind(auth.session.league_id, gameType, gwKey, auth.session.league_id, gameType, gwKey, MAX_REVISIONS_PER_GAME)
    );
    const delBatchRes = await env.DB.batch(stmts);
    if (isDelOptimisticGuarded && Number(delBatchRes?.[0]?.meta?.changes || 0) !== 1) {
      const latest = await env.DB.prepare(`
        SELECT version, updated_by_name, updated_at
        FROM league_minigame_gws
        WHERE league_id = ? AND game_type = ? AND gw_key = ?
      `).bind(auth.session.league_id, gameType, gwKey).first();
      return new Response(JSON.stringify({
        success: false,
        error: 'version_conflict',
        message: `ข้อมูลถูกแก้ไขโดย ${(latest && latest.updated_by_name) || 'แอดมินอื่น'} แล้ว (เวอร์ชัน ${(latest && latest.version) || 0})`,
        current_version: Number((latest && latest.version) || 0),
        updated_by_name: (latest && latest.updated_by_name) || '',
        updated_at: (latest && latest.updated_at) || '',
      }), { status: 409, headers: corsHeaders });
    }
    const published = await rebuildLeagueMinigameKvSnapshot(env, auth.session.league_id, ctx, url.origin);
    console.log(JSON.stringify({ event: 'minigame_delete', league_id: auth.session.league_id, game_type: gameType, gw_key: gwKey, version: nextVer, username: auth.session.username }));
    return new Response(JSON.stringify({ success: true, gw_key: gwKey, version: nextVer, ...published }), { status: 200, headers: corsHeaders });
  }

  // 6. GET /api/league-admin/revisions?league={id}&game_type={type}
  if (path === '/api/league-admin/revisions') {
    if (request.method !== 'GET') {
      return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
    }
    const targetLid = (url.searchParams.get('league') || '').trim();
    const gameType = (url.searchParams.get('game_type') || '').trim();
    const auth = await authenticateLeagueAdmin(request, env, targetLid);
    if (!auth.ok) {
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: auth.status, headers: corsHeaders });
    }
    const params = [auth.session.league_id];
    let sql = `
      SELECT id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note, created_at
      FROM league_minigame_revisions
      WHERE league_id = ?
    `;
    if (gameType && ALLOWED_GAME_TYPES.includes(gameType)) {
      sql += ' AND game_type = ?';
      params.push(gameType);
    }
    sql += ' ORDER BY id DESC LIMIT 30';
    const q = await env.DB.prepare(sql).bind(...params).all();
    const rows = (q && Array.isArray(q.results)) ? q.results : [];
    const includePayload = url.searchParams.get('include_payload') === '1';
    const revisions = rows.map(r => {
      let matchCount = 0;
      if (r.payload_json && r.payload_json !== '__BASELINE__') {
        try {
          const p = JSON.parse(r.payload_json);
          matchCount = Array.isArray(p.matches) ? p.matches.length : 0;
        } catch (_) {}
      }
      return {
        id: Number(r.id),
        game_type: r.game_type,
        gw_key: r.gw_key,
        gw_num: Number(r.gw_num),
        action: r.action,
        is_deleted: Number(r.is_deleted) || 0,
        version: Number(r.version) || 0,
        actor_username: r.actor_username || '',
        actor_name: r.actor_name || '',
        note: r.note || '',
        match_count: matchCount,
        is_baseline: r.payload_json === '__BASELINE__',
        created_at: r.created_at,
        ...(includePayload ? { payload_json: r.payload_json } : {}),
      };
    });
    return new Response(JSON.stringify({ success: true, revisions }), { status: 200, headers: corsHeaders });
  }

  // 7. POST /api/league-admin/restore
  if (path === '/api/league-admin/restore') {
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: corsHeaders });
    }
    if (!(await allowIpRateLimit(request, 'league_admin_restore', 10, ctx, true, env))) {
      return new Response(JSON.stringify({ success: false, error: 'คำขอกู้คืนเวอร์ชันบ่อยเกินไป กรุณารอ 1 นาทีแล้วลองใหม่' }), {
        status: 429,
        headers: { ...corsHeaders, 'Retry-After': '60' },
      });
    }
    const bodyRes = await readBodyWithByteLimit(request, 4096);
    if (!bodyRes.ok) {
      return new Response(JSON.stringify({ success: false, error: bodyRes.error }), { status: bodyRes.status, headers: corsHeaders });
    }
    let body;
    try { body = JSON.parse(bodyRes.text); } catch (_) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid JSON' }), { status: 400, headers: corsHeaders });
    }
    const targetLid = String((body && body.league_id) || '').trim();
    const auth = await authenticateLeagueAdmin(request, env, targetLid);
    if (!auth.ok) {
      return new Response(JSON.stringify({ success: false, error: auth.error }), { status: auth.status, headers: corsHeaders });
    }
    const revId = Number(body && body.revision_id);
    if (!Number.isInteger(revId) || revId <= 0) {
      return new Response(JSON.stringify({ success: false, error: 'revision_id ไม่ถูกต้อง' }), { status: 400, headers: corsHeaders });
    }
    const allowedGames = await resolveAllowedGamesForLeague(env, auth.session.league_id, helpers);
    const result = await restoreRevisionInternal(env, ctx, auth.session.league_id, revId, auth.session.username, auth.session.display_name, url.origin, allowedGames);
    if (!result.ok) {
      return new Response(JSON.stringify({ success: false, error: result.error }), { status: result.status || 404, headers: corsHeaders });
    }
    return new Response(JSON.stringify(result), { status: 200, headers: corsHeaders });
  }

  return new Response(JSON.stringify({ success: false, error: 'Unknown league-admin endpoint' }), { status: 404, headers: corsHeaders });
}

async function restoreRevisionInternal(env, ctx, leagueId, revId, actorUsername, actorName, cacheOrigin, allowedGames = null) {
  await ensureMinigameTables(env.DB);
  const rev = await env.DB.prepare(`
    SELECT id, league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version
    FROM league_minigame_revisions
    WHERE id = ? AND league_id = ?
  `).bind(revId, String(leagueId)).first();

  if (!rev) {
    return { ok: false, status: 404, error: 'ไม่พบประวัติเวอร์ชันที่ต้องการกู้คืน' };
  }
  if (Array.isArray(allowedGames) && !allowedGames.includes(rev.game_type)) {
    return { ok: false, status: 403, error: 'ลีกนี้ไม่ได้เปิดใช้มินิเกมประเภทนี้' };
  }

  const sortOrder = String(rev.gw_key || '').includes('Commu') ? 0 : 1;
  const existing = await env.DB.prepare(`
    SELECT version FROM league_minigame_gws WHERE league_id = ? AND game_type = ? AND gw_key = ?
  `).bind(String(leagueId), rev.game_type, rev.gw_key).first();
  const nextVer = existing ? (Number(existing.version) + 1) : 1;

  if (rev.payload_json === '__BASELINE__') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM league_minigame_gws WHERE league_id = ? AND game_type = ? AND gw_key = ?')
        .bind(String(leagueId), rev.game_type, rev.gw_key),
      env.DB.prepare(`
        INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
        VALUES (?, ?, ?, ?, 'restore', '__BASELINE__', 0, ?, ?, ?, ?)
      `).bind(String(leagueId), rev.game_type, rev.gw_key, Number(rev.gw_num), nextVer, actorUsername, actorName, `กู้คืนกลับเป็นต้นฉบับ (จาก #${revId})`),
      env.DB.prepare(`
        DELETE FROM league_minigame_revisions
        WHERE league_id = ? AND game_type = ? AND gw_key = ? AND id NOT IN (
          SELECT id FROM league_minigame_revisions WHERE league_id = ? AND game_type = ? AND gw_key = ? ORDER BY id DESC LIMIT ?
        )
      `).bind(String(leagueId), rev.game_type, rev.gw_key, String(leagueId), rev.game_type, rev.gw_key, MAX_REVISIONS_PER_GAME),
    ]);
  } else {
    const restoreDeleted = Number(rev.is_deleted) === 1 ? 1 : 0;
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO league_minigame_gws (league_id, game_type, gw_key, gw_num, sort_order, payload_json, is_deleted, version, updated_by_username, updated_by_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(league_id, game_type, gw_key) DO UPDATE SET
          gw_num = excluded.gw_num,
          sort_order = excluded.sort_order,
          payload_json = excluded.payload_json,
          is_deleted = excluded.is_deleted,
          version = league_minigame_gws.version + 1,
          updated_by_username = excluded.updated_by_username,
          updated_by_name = excluded.updated_by_name,
          updated_at = CURRENT_TIMESTAMP
      `).bind(String(leagueId), rev.game_type, rev.gw_key, Number(rev.gw_num), sortOrder, rev.payload_json, restoreDeleted, nextVer, actorUsername, actorName),
      env.DB.prepare(`
        INSERT INTO league_minigame_revisions (league_id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note)
        VALUES (?, ?, ?, ?, 'restore', ?, ?, ?, ?, ?, ?)
      `).bind(String(leagueId), rev.game_type, rev.gw_key, Number(rev.gw_num), rev.payload_json, restoreDeleted, nextVer, actorUsername, actorName, `กู้คืนจากเวอร์ชัน v${rev.version} (#${revId})`),
      env.DB.prepare(`
        DELETE FROM league_minigame_revisions
        WHERE league_id = ? AND game_type = ? AND gw_key = ? AND id NOT IN (
          SELECT id FROM league_minigame_revisions WHERE league_id = ? AND game_type = ? AND gw_key = ? ORDER BY id DESC LIMIT ?
        )
      `).bind(String(leagueId), rev.game_type, rev.gw_key, String(leagueId), rev.game_type, rev.gw_key, MAX_REVISIONS_PER_GAME),
    ]);
  }
  const published = await rebuildLeagueMinigameKvSnapshot(env, leagueId, ctx, cacheOrigin);
  return { ok: true, success: true, gw_key: rev.gw_key, game_type: rev.game_type, version: nextVer, ...published };
}

export async function handleSuperAdminLeagueAdmins(request, env, ctx, helpers) {
  const { ADMIN_JSON_HEADERS, readBodyWithByteLimit, actorEmail } = helpers;
  if (!env || !env.DB) {
    return new Response(JSON.stringify({ success: false, error: 'Database binding unavailable' }), {
      status: 503,
      headers: ADMIN_JSON_HEADERS,
    });
  }
  try {
  await ensureMinigameTables(env.DB);
  const url = new URL(request.url);

  if (request.method === 'GET') {
    const lid = (url.searchParams.get('league') || '').trim();
    if (!/^\d{1,12}$/.test(lid)) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid league id' }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    const nowIso = new Date().toISOString();
    const [acctQ, sessQ, revQ] = await Promise.all([
      env.DB.prepare(`
        SELECT league_id, username, display_name, enabled, password_version, last_login_at, created_at, updated_at
        FROM league_minigame_admins
        WHERE league_id = ?
        ORDER BY created_at ASC, username ASC
        LIMIT 500
      `).bind(lid).all(),
      env.DB.prepare(`
        SELECT username, COUNT(*) AS active_sessions
        FROM league_admin_sessions
        WHERE league_id = ? AND revoked_at IS NULL AND expires_at > ?
        GROUP BY username
      `).bind(lid, nowIso).all(),
      env.DB.prepare(`
        SELECT id, game_type, gw_key, gw_num, action, payload_json, is_deleted, version, actor_username, actor_name, note, created_at
        FROM league_minigame_revisions
        WHERE league_id = ?
        ORDER BY id DESC
        LIMIT 12
      `).bind(lid).all(),
    ]);
    const sessMap = new Map();
    for (const s of (sessQ && sessQ.results) || []) {
      sessMap.set(s.username, Number(s.active_sessions) || 0);
    }
    const accounts = ((acctQ && acctQ.results) || []).map(a => ({
      league_id: String(a.league_id),
      username: String(a.username),
      display_name: String(a.display_name || a.username),
      enabled: Number(a.enabled) === 1,
      password_version: Number(a.password_version) || 1,
      active_sessions: sessMap.get(a.username) || 0,
      last_login_at: a.last_login_at || null,
      created_at: a.created_at || null,
      updated_at: a.updated_at || null,
    }));
    const revisions = ((revQ && revQ.results) || []).map(r => {
      let matchCount = 0;
      if (r.payload_json && r.payload_json !== '__BASELINE__') {
        try {
          const p = JSON.parse(r.payload_json);
          matchCount = Array.isArray(p.matches) ? p.matches.length : 0;
        } catch (_) {}
      }
      return {
        id: Number(r.id),
        game_type: r.game_type,
        gw_key: r.gw_key,
        gw_num: Number(r.gw_num),
        action: r.action,
        is_deleted: Number(r.is_deleted) || 0,
        version: Number(r.version) || 0,
        actor_username: r.actor_username || '',
        actor_name: r.actor_name || '',
        note: r.note || '',
        match_count: matchCount,
        is_baseline: r.payload_json === '__BASELINE__',
        created_at: r.created_at,
      };
    });
    return new Response(JSON.stringify({ success: true, league_id: lid, accounts, revisions }), { status: 200, headers: ADMIN_JSON_HEADERS });
  }

  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: ADMIN_JSON_HEADERS });
  }
  const bodyRes = await readBodyWithByteLimit(request, 8192);
  if (!bodyRes.ok) {
    return new Response(JSON.stringify({ success: false, error: bodyRes.error }), { status: bodyRes.status, headers: ADMIN_JSON_HEADERS });
  }
  let body;
  try { body = JSON.parse(bodyRes.text); } catch (_) {
    return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), { status: 400, headers: ADMIN_JSON_HEADERS });
  }
  const lid = String((body && body.league_id) || '').trim();
  const action = String((body && body.action) || '').trim();
  if (!/^\d{1,12}$/.test(lid)) {
    return new Response(JSON.stringify({ success: false, error: 'Invalid league_id' }), { status: 400, headers: ADMIN_JSON_HEADERS });
  }

  const username = String((body && body.username) || '').trim().toLowerCase();
  const displayName = String((body && body.display_name) || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 60);

  if (action === 'create_account') {
    if (!USERNAME_RE.test(username)) {
      return new Response(JSON.stringify({ success: false, error: 'Username ต้องเป็น a-z, 0-9, ., _, - ความยาว 2–32 ตัวอักษร' }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    const password = String((body && body.password) || '');
    if (password.length < MIN_ADMIN_PASSWORD_LEN || password.length > 128) {
      return new Response(JSON.stringify({ success: false, error: `รหัสผ่านต้องมีความยาว ${MIN_ADMIN_PASSWORD_LEN}–128 ตัวอักษร` }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    const existing = await env.DB.prepare(
      'SELECT username FROM league_minigame_admins WHERE league_id = ? AND username = ?'
    ).bind(lid, username).first();
    if (existing) {
      return new Response(JSON.stringify({ success: false, error: `มีชื่อผู้ใช้ "${username}" ในลีก ${lid} อยู่แล้ว` }), { status: 409, headers: ADMIN_JSON_HEADERS });
    }
    const hash = await hashPasswordPbkdf2(password);
    await env.DB.prepare(`
      INSERT INTO league_minigame_admins (league_id, username, display_name, password_hash, enabled, password_version)
      VALUES (?, ?, ?, ?, 1, 1)
    `).bind(lid, username, displayName || username, hash).run();
    console.log(JSON.stringify({ event: 'admin_mutation', action: 'league_admin_create', actor: actorEmail || 'superadmin', league_id: lid, username }));
    return new Response(JSON.stringify({ success: true, league_id: lid, username, display_name: displayName || username }), { status: 200, headers: ADMIN_JSON_HEADERS });
  }

  if (action === 'reset_password') {
    if (!USERNAME_RE.test(username)) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid username' }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    const password = String((body && body.password) || '');
    if (password.length < MIN_ADMIN_PASSWORD_LEN || password.length > 128) {
      return new Response(JSON.stringify({ success: false, error: `รหัสผ่านต้องมีความยาว ${MIN_ADMIN_PASSWORD_LEN}–128 ตัวอักษร` }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    const existing = await env.DB.prepare(
      'SELECT password_version, display_name FROM league_minigame_admins WHERE league_id = ? AND username = ?'
    ).bind(lid, username).first();
    if (!existing) {
      return new Response(JSON.stringify({ success: false, error: 'Account not found' }), { status: 404, headers: ADMIN_JSON_HEADERS });
    }
    const hash = await hashPasswordPbkdf2(password);
    const nextPv = (Number(existing.password_version) || 1) + 1;
    await env.DB.batch([
      env.DB.prepare(`
        UPDATE league_minigame_admins
        SET password_hash = ?, password_version = ?, display_name = ?, updated_at = CURRENT_TIMESTAMP
        WHERE league_id = ? AND username = ?
      `).bind(hash, nextPv, displayName || existing.display_name || username, lid, username),
      env.DB.prepare(`
        UPDATE league_admin_sessions SET revoked_at = CURRENT_TIMESTAMP
        WHERE league_id = ? AND username = ? AND revoked_at IS NULL
      `).bind(lid, username),
      clearLoginLocks(env.DB, lid, username),
    ]);
    console.log(JSON.stringify({ event: 'admin_mutation', action: 'league_admin_reset_password', actor: actorEmail || 'superadmin', league_id: lid, username, password_version: nextPv }));
    return new Response(JSON.stringify({ success: true, league_id: lid, username, password_version: nextPv }), { status: 200, headers: ADMIN_JSON_HEADERS });
  }

  if (action === 'toggle_enabled') {
    if (!USERNAME_RE.test(username)) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid username' }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    const existing = await env.DB.prepare(
      'SELECT enabled FROM league_minigame_admins WHERE league_id = ? AND username = ?'
    ).bind(lid, username).first();
    if (!existing) {
      return new Response(JSON.stringify({ success: false, error: 'Account not found' }), { status: 404, headers: ADMIN_JSON_HEADERS });
    }
    const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : (Number(existing.enabled) === 1 ? 0 : 1);
    const stmts = [
      env.DB.prepare(
        'UPDATE league_minigame_admins SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE league_id = ? AND username = ?'
      ).bind(nextEnabled, lid, username),
    ];
    if (nextEnabled === 0) {
      stmts.push(
        env.DB.prepare(
          'UPDATE league_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE league_id = ? AND username = ? AND revoked_at IS NULL'
        ).bind(lid, username)
      );
    } else {
      stmts.push(clearLoginLocks(env.DB, lid, username));
    }
    await env.DB.batch(stmts);
    console.log(JSON.stringify({ event: 'admin_mutation', action: 'league_admin_toggle_enabled', actor: actorEmail || 'superadmin', league_id: lid, username, enabled: nextEnabled === 1 }));
    return new Response(JSON.stringify({ success: true, league_id: lid, username, enabled: nextEnabled === 1 }), { status: 200, headers: ADMIN_JSON_HEADERS });
  }

  if (action === 'revoke_sessions') {
    if (username) {
      await env.DB.prepare(
        'UPDATE league_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE league_id = ? AND username = ? AND revoked_at IS NULL'
      ).bind(lid, username).run();
    } else {
      await env.DB.prepare(
        'UPDATE league_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE league_id = ? AND revoked_at IS NULL'
      ).bind(lid).run();
    }
    console.log(JSON.stringify({ event: 'admin_mutation', action: 'league_admin_revoke_sessions', actor: actorEmail || 'superadmin', league_id: lid, username: username || 'ALL' }));
    return new Response(JSON.stringify({ success: true, league_id: lid, username: username || null }), { status: 200, headers: ADMIN_JSON_HEADERS });
  }

  if (action === 'delete_account') {
    if (!USERNAME_RE.test(username)) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid username' }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    await env.DB.batch([
      env.DB.prepare('UPDATE league_admin_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE league_id = ? AND username = ? AND revoked_at IS NULL').bind(lid, username),
      clearLoginLocks(env.DB, lid, username),
      env.DB.prepare('DELETE FROM league_minigame_admins WHERE league_id = ? AND username = ?').bind(lid, username),
    ]);
    console.log(JSON.stringify({ event: 'admin_mutation', action: 'league_admin_delete', actor: actorEmail || 'superadmin', league_id: lid, username }));
    return new Response(JSON.stringify({ success: true, league_id: lid, username }), { status: 200, headers: ADMIN_JSON_HEADERS });
  }

  if (action === 'restore_revision') {
    const revId = Number(body && body.revision_id);
    if (!Number.isInteger(revId) || revId <= 0) {
      return new Response(JSON.stringify({ success: false, error: 'Invalid revision_id' }), { status: 400, headers: ADMIN_JSON_HEADERS });
    }
    const res = await restoreRevisionInternal(env, ctx, lid, revId, actorEmail || 'superadmin', actorEmail || 'Super Admin', url.origin);
    if (!res.ok) {
      return new Response(JSON.stringify({ success: false, error: res.error }), { status: res.status || 404, headers: ADMIN_JSON_HEADERS });
    }
    console.log(JSON.stringify({ event: 'admin_mutation', action: 'league_admin_restore_revision', actor: actorEmail || 'superadmin', league_id: lid, revision_id: revId }));
    return new Response(JSON.stringify(res), { status: 200, headers: ADMIN_JSON_HEADERS });
  }

  return new Response(JSON.stringify({ success: false, error: 'Unsupported action' }), { status: 400, headers: ADMIN_JSON_HEADERS });
  } catch (err) {
    const msg = (err && err.message) ? String(err.message) : 'Mini-game admin operation failed';
    if (/UNIQUE constraint/i.test(msg)) {
      return new Response(JSON.stringify({ success: false, error: 'Account already exists' }), { status: 409, headers: ADMIN_JSON_HEADERS });
    }
    console.warn('handleSuperAdminLeagueAdmins error:', err);
    return new Response(JSON.stringify({ success: false, error: 'Mini-game admin operation failed' }), { status: 500, headers: ADMIN_JSON_HEADERS });
  }
}
