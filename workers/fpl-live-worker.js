/**
 * FPLSaWaDiKa — Real-Time Second-by-Second Live Score Cloudflare Worker
 * Endpoints:
 *   GET /?event={gw}              -> Full or Slim live elements + fixtures + provisional bonus
 *   GET /live?event={gw}&slim=1   -> Optimized lightweight live payload (~85% smaller)
 *   GET /fixtures?event={gw}      -> Live Premier League match scores, minutes & BPS leaders
 *   GET /picks?entry={id}&gw={gw} -> On-Demand team squad lineup & picks for Tier 2 leagues
 *   GET /standings?league={id}    -> Paginated classic league standings fallback for large Tier 2 leagues
 *   GET /health                   -> Edge health check & colocation status
 *
 * Executive Dashboard:
 *   admin.fplsawadika.com         -> Executive Summary Report & Command Terminal
 *
 * Features:
 *   - Parallel Edge Fetch: Fetches FPL /event/{gw}/live/ and /fixtures/?event={gw} simultaneously
 *   - Smart Edge Cache (caches.default): 15s TTL during live matches (paired with 20s/90s adaptive client polling)
 *   - Force Refresh Support (?force=1): 5s burst protection for manual user refreshes
 *   - Real-Time Provisional Bonus (BPS): Computes exact +3 / +2 / +1 bonus per fixture once >= 60 mins
 *   - Slim Mode (?slim=1): Strips unused FPL strings/floats, reducing payload from ~475KB to ~55KB
 *   - Executive Admin Terminal: Protected by Cloudflare Zero Trust & Session Key
 */

// Lazy-load admin modules (~516 KB dashboard + ~163 KB CSS) only on admin routes so public /live, /picks, and /telemetry hot paths stay lean
let _adminModulePromise = null;
function loadAdminModule() {
  if (!_adminModulePromise) {
    _adminModulePromise = import('./admin-dashboard.js');
  }
  return _adminModulePromise;
}

let _adminStylesPromise = null;
function loadAdminStyles() {
  if (!_adminStylesPromise) {
    _adminStylesPromise = import('./admin-styles.js');
  }
  return _adminStylesPromise;
}

let _minigameApiPromise = null;
function loadMinigameApi() {
  if (!_minigameApiPromise) {
    _minigameApiPromise = import('./minigame-api.js');
  }
  return _minigameApiPromise;
}

const SHARED_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=(), focus-without-user-activation=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

const ADMIN_JSON_HEADERS = {
  ...SHARED_SECURITY_HEADERS,
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, private',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function safeDecodeCookieComponent(val) {
  if (typeof val !== 'string' || !val) return '';
  try {
    return decodeURIComponent(val);
  } catch (_) {
    return '';
  }
}

function generateCspNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function buildAdminHtmlHeaders(cspNonce = '') {
  const cleanNonce = String(cspNonce || '').replace(/[^A-Za-z0-9+/=_-]/g, '');
  const scriptSrc = cleanNonce ? `script-src 'self' 'nonce-${cleanNonce}'` : "script-src 'self'";
  return {
    ...SHARED_SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, private',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'self'; ${scriptSrc}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
  };
}

const TELEMETRY_MAX_BODY_BYTES = 4096;
const TELEMETRY_ALLOWED_TYPES = new Set(['page_view', 'league_view', 'landing_view', 'dwell_time', 'team_view', 'client_error']);
const TELEMETRY_ERROR_CATEGORIES = new Set(['js_error', 'api_timeout', 'api_http', 'data_load']);
const TELEMETRY_RATE_LIMIT_PER_MIN = 30;
const LOGIN_RATE_LIMIT_PER_MIN = 8;

function getIctNowParts(now = new Date()) {
  const ict = new Date(now.getTime() + 7 * 3600000);
  return {
    date: ict.toISOString().split('T')[0],
    hour: ict.getUTCHours(),
  };
}

function computeLifecycleExpiry(expiresAtStr, ictTodayStr) {
  const raw = typeof expiresAtStr === 'string' ? expiresAtStr.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return { expires_at: null, days_remaining: null, expiry_alert: 'none' };
  }
  const [ey, em, ed] = raw.split('-').map(n => parseInt(n, 10));
  const expUtc = Date.UTC(ey, em - 1, ed);
  const expCheck = new Date(expUtc);
  if (expCheck.getUTCFullYear() !== ey || expCheck.getUTCMonth() !== (em - 1) || expCheck.getUTCDate() !== ed) {
    return { expires_at: null, days_remaining: null, expiry_alert: 'none' };
  }
  const [ty, tm, td] = String(ictTodayStr || getIctNowParts().date).split('-').map(n => parseInt(n, 10));
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const daysRemaining = Math.round((expUtc - todayUtc) / 86400000);
  return {
    expires_at: raw,
    days_remaining: daysRemaining,
    expiry_alert: daysRemaining < 0 ? 'expired' : (daysRemaining <= 14 ? 'expiring_soon' : 'ok'),
  };
}

let _adminNotesTableReady = false;

async function ensureAdminNotesTable(db) {
  if (!db || _adminNotesTableReady) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS league_admin_notes (
        league_id TEXT PRIMARY KEY,
        note TEXT NOT NULL DEFAULT '',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
    _adminNotesTableReady = true;
  } catch (err) {
    console.warn('ensureAdminNotesTable warning:', err);
  }
}

function getCurrentFplSeason(now = new Date()) {
  const ict = new Date(now.getTime() + 7 * 3600000);
  const y = ict.getUTCFullYear();
  const m = ict.getUTCMonth() + 1;
  const startYear = m >= 7 ? y : y - 1;
  return `${startYear}/${String(startYear + 1).slice(-2)}`;
}

let _leagueOrdersTableReady = false;
let _coreD1IndexesReady = false;

async function ensureCoreD1Indexes(db) {
  if (!db || _coreD1IndexesReady) return;
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_telemetry_counters_date ON telemetry_counters (date)').run().catch(() => {});
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_admin_sessions_exp ON admin_sessions (expires_at)').run().catch(() => {});
    _coreD1IndexesReady = true;
  } catch (_) {}
}

async function ensureLeagueOrdersTable(db) {
  if (!db || _leagueOrdersTableReady) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS league_orders (
        order_id TEXT PRIMARY KEY,
        access_token_hash TEXT NOT NULL,
        reupload_token_hash TEXT DEFAULT '',
        token_history_json TEXT DEFAULT '[]',
        league_id TEXT NOT NULL,
        league_name TEXT NOT NULL DEFAULT '',
        team_count INTEGER NOT NULL DEFAULT 0,
        plan TEXT NOT NULL DEFAULT 'standard',
        currency TEXT NOT NULL DEFAULT 'THB',
        lang TEXT NOT NULL DEFAULT 'th',
        season TEXT DEFAULT '',
        amount_satang INTEGER NOT NULL DEFAULT 50000,
        customer_email TEXT NOT NULL,
        customer_line TEXT NOT NULL DEFAULT '',
        rules_text TEXT NOT NULL DEFAULT '',
        rules_json TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'awaiting_payment',
        slip_data_url TEXT,
        slip_uploaded_at TEXT,
        slip_verify_provider TEXT DEFAULT '',
        slip_verify_ref TEXT DEFAULT '',
        verified_at TEXT,
        delivered_url TEXT DEFAULT '',
        admin_note TEXT DEFAULT '',
        last_email_status TEXT DEFAULT '',
        onboard_status TEXT DEFAULT '',
        onboard_run_url TEXT DEFAULT '',
        review_flags TEXT DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        expires_at TEXT NOT NULL
      )
    `).run();
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN lang TEXT NOT NULL DEFAULT 'th'").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN reupload_token_hash TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN season TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN token_history_json TEXT DEFAULT '[]'").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN last_email_status TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN rules_json TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN onboard_status TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN onboard_run_url TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN slip_verify_provider TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN slip_verify_ref TEXT DEFAULT ''").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE league_orders ADD COLUMN review_flags TEXT DEFAULT ''").run();
    } catch (_) {}
    await db.batch([
      db.prepare('CREATE INDEX IF NOT EXISTS idx_league_orders_status_exp ON league_orders (status, expires_at)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_league_orders_created ON league_orders (created_at)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_league_orders_email_status_exp ON league_orders (customer_email, status, expires_at)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_league_orders_league_email ON league_orders (league_id, customer_email, status, expires_at)'),
    ]);
    try {
      await db.prepare('DROP INDEX IF EXISTS idx_league_orders_slip_ref').run().catch(() => {});
      await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_league_orders_slip_ref_unique ON league_orders (slip_verify_ref) WHERE slip_verify_ref != ''").run();
    } catch (slipIdxErr) {
      console.warn('idx_league_orders_slip_ref_unique warning:', slipIdxErr);
    }
    await ensureCoreD1Indexes(db);
    try {
      // Only orders still waiting for a transfer need a unique amount at database level. The older index also
      // covered rejected/expired rows, so it is replaced under a new name: a database that already has it is upgraded.
      await db.prepare(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_league_orders_pending_satang
          ON league_orders (amount_satang)
          WHERE currency = 'THB' AND amount_satang >= 50001 AND status = 'awaiting_payment'
      `).run();
      await db.prepare('DROP INDEX IF EXISTS idx_league_orders_active_satang').run();
    } catch (idxErr) {
      console.warn('idx_league_orders_pending_satang warning:', idxErr);
    }
    _leagueOrdersTableReady = true;
  } catch (err) {
    console.warn('ensureLeagueOrdersTable warning:', err);
  }
}

let _appSettingsTableReady = false;

async function ensureAppSettingsTable(db) {
  if (!db || _appSettingsTableReady) return;
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT '',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
    _appSettingsTableReady = true;
  } catch (err) {
    console.warn('ensureAppSettingsTable warning:', err);
  }
}

async function loadPaymentSettings(db, env) {
  let qrDataUrl = '';
  let dbAccountName = '';
  let updatedAt = null;
  if (db) {
    try {
      await ensureAppSettingsTable(db);
      const qRes = await db.prepare(
        "SELECT key, value, updated_at FROM app_settings WHERE key IN ('payment_qr_data_url', 'payment_account_name')"
      ).all();
      const rows = (qRes && Array.isArray(qRes.results)) ? qRes.results : [];
      for (const r of rows) {
        const k = String((r && r.key) || '');
        const v = String((r && r.value) || '').trim();
        const ts = r && r.updated_at ? String(r.updated_at) : null;
        if (k === 'payment_qr_data_url' && /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(v)) {
          qrDataUrl = v;
        } else if (k === 'payment_account_name' && v) {
          dbAccountName = v.slice(0, 120);
        }
        if (ts && (!updatedAt || ts > updatedAt)) {
          updatedAt = ts;
        }
      }
    } catch (err) {
      console.warn('loadPaymentSettings warning:', err);
    }
  }
  const envPpId = (env && typeof env.PROMPTPAY_ID === 'string') ? env.PROMPTPAY_ID.trim() : '';
  const envAccountName = (env && typeof env.PROMPTPAY_ACCOUNT_NAME === 'string') ? env.PROMPTPAY_ACCOUNT_NAME.trim().slice(0, 120) : '';
  const accountName = dbAccountName || envAccountName || 'FPLSaWaDiKa';
  const mode = qrDataUrl ? 'static_qr' : (envPpId ? 'dynamic_qr' : 'unconfigured');
  return {
    qr_data_url: qrDataUrl,
    account_name: accountName,
    updated_at: updatedAt,
    has_static_qr: Boolean(qrDataUrl),
    has_dynamic_pp: Boolean(envPpId),
    mode,
    env_pp_id: envPpId,
  };
}

function escapeHtmlEmail(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function tlvTag(tag, val) {
  const s = String(val || '');
  return `${tag}${String(s.length).padStart(2, '0')}${s}`;
}

function crc16CcittFalse(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= (str.charCodeAt(i) & 0xFF) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xFFFF;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function buildPromptPayPayload(rawId, amountBahtStr) {
  const digits = String(rawId || '').replace(/\D/g, '');
  let subTag = '';
  let targetVal = '';
  if (digits.length === 10 && digits.startsWith('0')) {
    subTag = '01';
    targetVal = `0066${digits.slice(1)}`;
  } else if (digits.length === 11 && digits.startsWith('66')) {
    subTag = '01';
    targetVal = `00${digits}`;
  } else if (digits.length === 13 && digits.startsWith('0066')) {
    subTag = '01';
    targetVal = digits;
  } else if (digits.length === 13) {
    subTag = '02';
    targetVal = digits;
  } else if (digits.length === 15) {
    subTag = '03';
    targetVal = digits;
  } else {
    return '';
  }
  const merchantInfo = tlvTag('00', 'A000000677010111') + tlvTag(subTag, targetVal);
  const amtClean = String(amountBahtStr || '').trim();
  const body =
    tlvTag('00', '01') +
    tlvTag('01', amtClean ? '12' : '11') +
    tlvTag('29', merchantInfo) +
    tlvTag('53', '764') +
    (amtClean ? tlvTag('54', amtClean) : '') +
    tlvTag('58', 'TH') +
    '6304';
  return body + crc16CcittFalse(body);
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeStringEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  const maxLen = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < maxLen; i += 1) {
    const ca = i < sa.length ? sa.charCodeAt(i) : 0;
    const cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function generateOrderId() {
  const ict = new Date(Date.now() + 7 * 3600000);
  const yy = String(ict.getUTCFullYear()).slice(-2);
  const mm = String(ict.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ict.getUTCDate()).padStart(2, '0');
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('');
  return `FPL-${yy}${mm}${dd}-${suffix}`;
}

function generateAccessToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function parseTokenHistoryJson(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.map(x => String(x || '').trim()).filter(x => /^[a-f0-9]{16,128}$/i.test(x)).slice(-6);
  } catch (_) {
    return [];
  }
}

function appendTokenHashHistory(rawHistory, newHash) {
  const list = parseTokenHistoryJson(rawHistory);
  const clean = String(newHash || '').trim();
  if (/^[a-f0-9]{16,128}$/i.test(clean)) {
    const deduped = list.filter(h => !timingSafeStringEqual(h, clean));
    deduped.push(clean);
    return JSON.stringify(deduped.slice(-6));
  }
  return JSON.stringify(list);
}

function isCustomerOrderTokenMatch(row, tokenHash) {
  if (!row || !tokenHash) return false;
  if (timingSafeStringEqual(row.access_token_hash, tokenHash)) return true;
  if (row.reupload_token_hash && timingSafeStringEqual(row.reupload_token_hash, tokenHash)) return true;
  const hist = parseTokenHistoryJson(row.token_history_json);
  for (const h of hist) {
    if (timingSafeStringEqual(h, tokenHash)) return true;
  }
  return false;
}

function formatEmailAuditStatus(pairs) {
  const failures = [];
  let hadLiveAttempt = false;
  for (const [label, res] of pairs) {
    if (!res) continue;
    if (res.sent) {
      hadLiveAttempt = true;
    } else if (res.mode && res.mode !== 'staging_mock') {
      hadLiveAttempt = true;
      failures.push(`${label}:${res.mode}${res.status ? '_' + res.status : ''}`);
    }
  }
  if (failures.length > 0) return `warn:${failures.join(',')}`.slice(0, 180);
  return hadLiveAttempt ? 'ok' : '';
}

function sanitizeOrderRulesStructured(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const allowedModels = new Set(['weekly', 'monthly', 'penalties', 'standard', 'none', 'custom']);
  const prizeModel = allowedModels.has(String(raw.prize_model || '').trim().toLowerCase())
    ? String(raw.prize_model).trim().toLowerCase()
    : 'weekly';
  const toInt = (val, defVal, maxVal = 10000000) => {
    if (val === '' || val === null || val === undefined) return defVal;
    const n = parseInt(String(val).replace(/[^0-9]/g, ''), 10);
    return Number.isFinite(n) ? Math.min(maxVal, Math.max(0, n)) : defVal;
  };
  const cleanStr = (val, maxLen = 80) => String(val == null ? '' : val).replace(/[\r\n\x00-\x1f]/g, ' ').trim().slice(0, maxLen);
  const cleanPen = cleanStr(raw.penalty_tiers || '', 80).replace(/[^0-9,\s]/g, '').trim();
  const out = {
    prize_model: prizeModel,
    weekly_prize: toInt(raw.weekly_prize, prizeModel === 'weekly' || prizeModel === 'penalties' ? 300 : 0),
    monthly_champ: toInt(raw.monthly_champ, prizeModel === 'monthly' ? 600 : 0),
    monthly_runner: toInt(raw.monthly_runner, prizeModel === 'monthly' ? 400 : 0),
    penalty_tiers: cleanPen,
    entry_fee: cleanStr(raw.entry_fee || '', 40),
    total_pool: cleanStr(raw.total_pool || '', 40),
    season_prizes: cleanStr(raw.season_prizes || '', 120),
    has_cup: raw.has_cup !== false,
    cup_prize: raw.has_cup === false ? '' : cleanStr(raw.cup_prize || '', 40),
  };
  return out;
}

function parseOrderRulesJson(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s || s.length > 2000) return null;
  try {
    return sanitizeOrderRulesStructured(JSON.parse(s));
  } catch (_) {
    return null;
  }
}

function normalizeReceiverNameForMatch(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|miss|dr)\.?\s*/g, '')
    .replace(/^(นาย|นางสาว|นาง|น\.ส\.|ด\.ช\.|ด\.ญ\.)\s*/g, '')
    .replace(/[^a-z0-9\u0E00-\u0E7F\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isPlaceholderReceiverName(normName) {
  return !normName || normName === 'fplsawadika' || normName === 'fplsawadika local staging';
}

function doesReceiverNameMatch(expectedName, actualName) {
  const expNorm = normalizeReceiverNameForMatch(expectedName);
  const actNorm = normalizeReceiverNameForMatch(actualName);
  if (isPlaceholderReceiverName(expNorm) || !actNorm || actNorm.length < 3) {
    return false;
  }
  if (expNorm.length >= 4 && actNorm.includes(expNorm)) return true;
  const expTokens = expNorm.split(' ').filter(t => t.length >= 2);
  if (expTokens.length === 0) return false;
  const actTokens = new Set(actNorm.split(' ').filter(t => t.length >= 2));
  const matched = expTokens.filter(t => actTokens.has(t) || (t.length >= 4 && actNorm.includes(t)));
  return matched.length >= Math.min(2, expTokens.length);
}

function parseSlipTimestampMs(rawDate, rawTime = '') {
  const s = String(rawDate || '').trim();
  if (!s) return NaN;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return s.length === 10 ? n * 1000 : n;
  }
  // SlipOK format: transDate="YYYYMMDD", transTime="HH:mm:ss" (Thailand UTC+7)
  if (/^\d{8}$/.test(s)) {
    const y = s.slice(0, 4);
    const mo = s.slice(4, 6);
    const d = s.slice(6, 8);
    const tm = /^\d{2}:\d{2}(?::\d{2})?$/.test(String(rawTime || '').trim())
      ? (String(rawTime).trim().length === 5 ? `${String(rawTime).trim()}:00` : String(rawTime).trim())
      : '00:00:00';
    return Date.parse(`${y}-${mo}-${d}T${tm}+07:00`);
  }
  const iso = (s.includes(' ') && !s.includes('T')) ? s.replace(' ', 'T') : s;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso)) return Date.parse(iso);
  return Date.parse(`${iso}+07:00`);
}

function parseSlipOrderCreatedMs(rawCreated) {
  const s = String(rawCreated || '').trim();
  if (!s) return NaN;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) return Date.parse(s);
  return Date.parse(s.includes(' ') ? `${s.replace(' ', 'T')}Z` : `${s}Z`);
}

function parseSlipProviderResponse(provider, httpOk, payload, expectedBaht, expectedAccountName, orderCreatedAt = null) {
  if (!payload || typeof payload !== 'object') {
    return { outcome: 'fallback_manual', provider, reason: 'invalid_json' };
  }
  let valid = false;
  let amountVal = null;
  let transRef = '';
  let receiverName = '';
  let transMs = NaN;
  let definiteRejectCode = '';
  let unverifiedReason = '';
  const providerReasonCode = (name, code) => `${name}_${String(code || 'unknown').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40)}`;

  if (provider === 'slipok') {
    const d = payload.data && typeof payload.data === 'object' ? payload.data : null;
    if (httpOk && payload.success === true && d) {
      valid = true;
      amountVal = Number(d.amount);
      transRef = String(d.transRef || d.transRefId || '').trim();
      receiverName = String((d.receiver && (d.receiver.displayName || d.receiver.name)) || '').trim();
      transMs = parseSlipTimestampMs(d.transTimestamp || d.transDate, d.transTime);
    } else if ([1007, 1008, 1013].includes(Number(payload.code))) {
      // 1007 no QR, 1008 not a payment QR, 1013 wrong amount. Everything else (1009/1010 bank delay,
      // 1011 not found yet, 1012 already checked, 1014 receiver) can happen to a real transfer.
      definiteRejectCode = `slipok_${payload.code}`;
    } else {
      unverifiedReason = providerReasonCode('slipok', payload.code);
    }
  } else if (provider === 'easyslip') {
    const d = payload.data && typeof payload.data === 'object' ? payload.data : null;
    if (httpOk && Number(payload.status) === 200 && d) {
      valid = true;
      amountVal = Number((d.amount && d.amount.amount) ?? d.amount);
      transRef = String(d.transRef || '').trim();
      const recAcct = d.receiver && d.receiver.account && d.receiver.account.name;
      receiverName = String((recAcct && (recAcct.th || recAcct.en)) || '').trim();
      transMs = parseSlipTimestampMs(d.date || d.transDate, d.transTime);
    } else if (['invalid_image', 'qrcode_not_found'].includes(String(payload.message || '').toLowerCase())) {
      definiteRejectCode = String(payload.message).toLowerCase();
    } else {
      unverifiedReason = providerReasonCode('easyslip', payload.message);
    }
  } else if (provider === 'slip2go') {
    const d = payload.data && typeof payload.data === 'object' ? payload.data : null;
    const codeStr = String(payload.code || '');
    if (httpOk && (codeStr === '200000' || codeStr === '200200' || payload.success === true) && d) {
      valid = true;
      amountVal = Number(d.amount);
      transRef = String(d.referenceId || d.transRef || '').trim();
      receiverName = String((d.receiver && d.receiver.account && d.receiver.account.name) || (d.receiver && d.receiver.name) || '').trim();
      transMs = parseSlipTimestampMs(d.dateTime || d.transDate || d.date, d.transTime);
    } else if (codeStr === '200402' && d && Number.isFinite(Number(d.amount)) && Math.abs(Number(d.amount) - Number(expectedBaht)) > 0.005) {
      definiteRejectCode = `slip2go_${codeStr}`;
    } else {
      unverifiedReason = providerReasonCode('slip2go', codeStr);
    }
  }

  if (definiteRejectCode) {
    return {
      outcome: 'rejected_api',
      provider,
      code: definiteRejectCode,
      error_th: 'ไม่สามารถอ่านสลิปหรือตรวจพบสลิปไม่ถูกต้อง กรุณาใช้สลิปโอนเงินจริงที่เห็น QR และยอดเงินชัดเจน',
      error_en: 'Slip could not be verified. Please upload an original clear PromptPay transfer slip with readable QR code.',
    };
  }
  if (!valid || !Number.isFinite(amountVal)) {
    return { outcome: 'fallback_manual', provider, reason: unverifiedReason || 'upstream_unverified' };
  }
  if (Math.abs(amountVal - Number(expectedBaht)) > 0.005) {
    return {
      outcome: 'rejected_api',
      provider,
      code: 'amount_mismatch',
      detected_amount: amountVal,
      error_th: `ยอดเงินในสลิป (${amountVal.toFixed(2)} บาท) ไม่ตรงกับยอดคำสั่งซื้อ (${Number(expectedBaht).toFixed(2)} บาท)`,
      error_en: `Slip amount (${amountVal.toFixed(2)} THB) does not match your order total (${Number(expectedBaht).toFixed(2)} THB).`,
    };
  }
  const expNorm = normalizeReceiverNameForMatch(expectedAccountName);
  if (isPlaceholderReceiverName(expNorm) || !receiverName) {
    return { outcome: 'fallback_manual', provider, reason: 'missing_receiver_verification' };
  }
  if (!doesReceiverNameMatch(expectedAccountName, receiverName)) {
    // Banks return the name in Thai or English, shortened or masked, so a mismatch is for a person to judge
    return { outcome: 'fallback_manual', provider, reason: 'receiver_mismatch' };
  }
  if (orderCreatedAt) {
    const orderCreatedMs = parseSlipOrderCreatedMs(orderCreatedAt);
    if (!Number.isFinite(transMs)) {
      return { outcome: 'fallback_manual', provider, reason: 'missing_trans_timestamp' };
    }
    if (Number.isFinite(orderCreatedMs)) {
      const earliestMs = orderCreatedMs - 10 * 60 * 1000;
      const latestMs = Date.now() + 5 * 60 * 1000;
      if (transMs < earliestMs || transMs > latestMs) {
        return { outcome: 'fallback_manual', provider, reason: 'slip_timestamp_out_of_range' };
      }
    }
  }
  return {
    outcome: 'verified',
    provider,
    transRef: transRef.slice(0, 120),
    amountBaht: amountVal,
    receiverName,
  };
}

async function verifySlipWithProvider(env, db, { orderRow, slipDataUrl, accountName }) {
  const provider = (env && typeof env.SLIP_VERIFY_PROVIDER === 'string') ? env.SLIP_VERIFY_PROVIDER.trim().toLowerCase() : '';
  const apiKey = (env && typeof env.SLIP_VERIFY_API_KEY === 'string') ? env.SLIP_VERIFY_API_KEY.trim() : '';
  if (!provider || !apiKey || !['slipok', 'easyslip', 'slip2go'].includes(provider)) {
    return { enabled: false, outcome: 'manual' };
  }
  if (String(orderRow.currency || 'THB').toUpperCase() !== 'THB' || Number(orderRow.amount_satang) < 50000) {
    return { enabled: true, outcome: 'manual' };
  }
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(String(slipDataUrl || '').trim());
  if (!m) {
    return { enabled: true, outcome: 'fallback_manual' };
  }
  const mimeType = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const base64Body = m[2];
  const expectedBaht = Number(orderRow.amount_satang) / 100;
  const expectReceiver = ((env && typeof env.SLIP_EXPECT_RECEIVER === 'string' && env.SLIP_EXPECT_RECEIVER.trim()) || accountName || '').trim();
  const customEndpoint = (env && typeof env.SLIP_VERIFY_ENDPOINT === 'string') ? env.SLIP_VERIFY_ENDPOINT.trim() : '';
  const branchId = (env && typeof env.SLIP_VERIFY_BRANCH_ID === 'string') ? env.SLIP_VERIFY_BRANCH_ID.trim() : '';

  try {
    let targetUrl = customEndpoint;
    const fetchOpts = { method: 'POST', signal: AbortSignal.timeout(7000) };
    if (provider === 'slipok') {
      if (!targetUrl) {
        if (!branchId) return { enabled: true, outcome: 'fallback_manual', reason: 'missing_branch_id' };
        targetUrl = `https://api.slipok.com/api/line/apikey/${encodeURIComponent(branchId)}`;
      }
      const binStr = atob(base64Body);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i += 1) bytes[i] = binStr.charCodeAt(i);
      const form = new FormData();
      form.append('files', new Blob([bytes], { type: mimeType }), 'slip.jpg');
      form.append('amount', expectedBaht.toFixed(2));
      form.append('log', 'true');
      fetchOpts.headers = { 'x-authorization': apiKey };
      fetchOpts.body = form;
    } else if (provider === 'easyslip') {
      if (!targetUrl) targetUrl = 'https://developer.easyslip.com/api/v1/verify';
      fetchOpts.headers = { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
      fetchOpts.body = JSON.stringify({ image: base64Body, checkDuplicate: true });
    } else if (provider === 'slip2go') {
      if (!targetUrl) targetUrl = 'https://connect.slip2go.com/api/verify-slip/qr-base64/info';
      fetchOpts.headers = { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
      fetchOpts.body = JSON.stringify({
        payload: {
          imageBase64: slipDataUrl,
          checkDuplicate: true,
          checkAmount: { type: 'eq', amount: Number(expectedBaht.toFixed(2)) },
        },
      });
    }

    const resp = await fetch(targetUrl, fetchOpts);
    const json = await resp.json().catch(() => null);
    const parsed = parseSlipProviderResponse(provider, resp.ok, json, expectedBaht, expectReceiver, orderRow.created_at || null);
    if (parsed.outcome === 'verified' && parsed.transRef && db) {
      const dupRef = await db.prepare(
        'SELECT order_id FROM league_orders WHERE slip_verify_ref = ? AND order_id != ? LIMIT 1'
      ).bind(parsed.transRef, orderRow.order_id).first();
      if (dupRef) {
        return {
          enabled: true,
          outcome: 'duplicate_ref',
          provider,
          transRef: parsed.transRef,
          error_th: 'สลิปอ้างอิงนี้ถูกใช้งานไปแล้วกับออเดอร์อื่น กรุณาใช้สลิปการโอนเงินใหม่สำหรับออเดอร์นี้',
          error_en: 'This bank transfer slip reference was already used for another order.',
        };
      }
    }
    return { enabled: true, ...parsed };
  } catch (err) {
    console.warn('verifySlipWithProvider error:', err && err.message ? err.message : err);
    return { enabled: true, outcome: 'fallback_manual', provider, reason: 'provider_unreachable' };
  }
}

async function fetchLeaguesConfigJson(env, { isForce = false } = {}) {
  const tsSuffix = isForce ? `?t=${Date.now()}` : '';
  const ghCfg = resolveGitHubSyncConfig(env);
  const safeBranch = ghCfg.safeBranch;
  const publicOrigin = resolvePublicSiteOrigin(env);
  const preferLocalStaging = Boolean(env && env.ENVIRONMENT === 'staging' && isLocalOrigin(publicOrigin));
  const cfgCandidates = preferLocalStaging
    ? [`${publicOrigin}/config/leagues_config.json${tsSuffix}`, `https://raw.githubusercontent.com/${ghCfg.safeRepo}/${safeBranch}/config/leagues_config.json${tsSuffix}`]
    : [`https://raw.githubusercontent.com/${ghCfg.safeRepo}/${safeBranch}/config/leagues_config.json${tsSuffix}`];
  for (const cfgUrl of cfgCandidates) {
    try {
      const r = await fetchUpstreamWithTimeout(
        cfgUrl,
        {
          headers: { 'User-Agent': 'FPLSaWaDiKa-Worker-Config/1.0' },
          cf: isForce ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: 180, cacheEverything: true },
        },
        5000
      );
      if (r && r.ok) return await r.json();
      if (r && r.body) await r.body.cancel().catch(() => {});
    } catch (_) {}
  }
  return null;
}

// Public demo leagues: never sold or onboarded, even when leagues_config.json cannot be loaded
const SHOWCASE_LEAGUE_IDS = new Set(['40700', '675290', '38491', '1101958', '438691', '187827', '5349', '567387', '139836']);

function isShowcaseLeague(leagueId, cfgMap = null) {
  const lid = String(leagueId || '').trim();
  if (SHOWCASE_LEAGUE_IDS.has(lid)) return true;
  const entry = (cfgMap && typeof cfgMap === 'object') ? cfgMap[lid] : null;
  return Boolean(entry && typeof entry === 'object' && entry.visibility !== 'private');
}

const SATANG_SLOT_TOTAL = 99;
const SATANG_SLOT_ALERT_ABOVE = 70;
const ORDER_GRACE_MS = 24 * 3600000;
// A rejected order's expires_at is 24h after the rejection, so 29 more days keeps its evidence for 30 days
const REJECTED_RETENTION_MS = 29 * 86400000;

// Amounts a customer may still be asked to transfer, or that wait for a payment check
const HELD_SATANG_SQL = `currency = 'THB' AND amount_satang >= 50001
  AND (status = 'slip_submitted' OR (status IN ('awaiting_payment', 'rejected') AND expires_at > ?))`;

async function countHeldSatangSlots(db, nowIso = new Date().toISOString()) {
  const row = await db.prepare(`SELECT COUNT(DISTINCT amount_satang) AS cnt FROM league_orders WHERE ${HELD_SATANG_SQL}`).bind(nowIso).first();
  return Number(row && row.cnt) || 0;
}

// Returns { amount, held }. An order without a slip gives its amount back as soon as it expires. Such amounts
// (the customer may still upload a slip for 24h) are only reused once no untouched amount is left, oldest first.
async function allocateUniqueSatangAmount(db, baseBaht = 500, nowMs = Date.now()) {
  if (!db) throw new Error('Database unavailable for satang allocation');
  const baseSatang = Math.round(Number(baseBaht) * 100);
  const nowIso = new Date(nowMs).toISOString();
  // Takes expired rows out of idx_league_orders_pending_satang
  await db.prepare(
    "UPDATE league_orders SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE status = 'awaiting_payment' AND expires_at <= ?"
  ).bind(nowIso).run();
  const rows = await db.prepare(`
    SELECT amount_satang, status, expires_at FROM league_orders
    WHERE currency = 'THB'
      AND amount_satang > ? AND amount_satang <= ?
      AND status IN ('awaiting_payment', 'slip_submitted', 'rejected', 'expired')
  `).bind(baseSatang, baseSatang + SATANG_SLOT_TOTAL).all();
  const held = new Set();
  const resting = new Map();
  for (const r of (rows && Array.isArray(rows.results)) ? rows.results : []) {
    const amt = Number(r.amount_satang);
    const expMs = parseUtcTimestampMs(r.expires_at);
    if (r.status === 'slip_submitted' || r.status === 'awaiting_payment' || (r.status === 'rejected' && expMs > nowMs)) {
      held.add(amt);
    } else if (expMs + ORDER_GRACE_MS > nowMs) {
      resting.set(amt, Math.max(resting.get(amt) || 0, expMs));
    }
  }
  const untouched = [];
  for (let offset = 1; offset <= SATANG_SLOT_TOTAL; offset++) {
    const candidate = baseSatang + offset;
    if (!held.has(candidate) && !resting.has(candidate)) untouched.push(candidate);
  }
  if (untouched.length > 0) {
    const rand = new Uint32Array(1);
    crypto.getRandomValues(rand);
    return { amount: untouched[rand[0] % untouched.length], held: held.size };
  }
  const oldest = Array.from(resting.entries()).filter(([amt]) => !held.has(amt)).sort((x, y) => x[1] - y[1])[0];
  return { amount: oldest ? oldest[0] : null, held: held.size };
}

// Another order that could be confused with this one on the bank statement (same amount, overlapping life)
async function findSameAmountOrder(db, row, nowMs = Date.now()) {
  if (String(row.currency || '') !== 'THB' || Number(row.amount_satang) < 50001) return null;
  return await db.prepare(`
    SELECT order_id, status FROM league_orders
    WHERE currency = 'THB' AND amount_satang = ? AND order_id != ?
      AND (
        status IN ('awaiting_payment', 'slip_submitted', 'expired')
        OR (status = 'rejected' AND expires_at > ?)
        OR (status IN ('paid', 'live') AND created_at > ?)
      )
    LIMIT 1
  `).bind(row.amount_satang, row.order_id, new Date(nowMs - ORDER_GRACE_MS).toISOString(), String(row.created_at || '')).first();
}

// Another order for the same league that already has a slip or a confirmed payment
async function findPaidLeagueOrder(db, leagueId, excludeOrderId = '') {
  return await db.prepare(`
    SELECT order_id, status FROM league_orders
    WHERE league_id = ? AND order_id != ? AND status IN ('slip_submitted', 'paid', 'live')
    ORDER BY created_at DESC
    LIMIT 1
  `).bind(String(leagueId), String(excludeOrderId)).first();
}

function addReviewFlag(rawFlags, code) {
  const list = String(rawFlags || '').split(',').filter(Boolean);
  if (!list.includes(code)) list.push(code);
  return list.join(',').slice(0, 300);
}

const REVIEW_FLAG_TEXT = {
  duplicate_league: {
    th: 'ลีกนี้มีออเดอร์อื่นที่ส่งสลิปหรือจ่ายเงินแล้ว ตรวจก่อนว่าจ่ายซ้ำและต้องคืนเงินหรือไม่',
    en: 'Another order for this league already has a slip or payment. Check for a double payment before confirming.',
  },
  amount_reused: {
    th: 'มีออเดอร์อื่นใช้ยอดเงินเดียวกัน ให้เทียบเวลาโอนและชื่อผู้โอนก่อนยืนยัน',
    en: 'Another order has the same amount. Compare the transfer time and payer name before confirming.',
  },
  amount_reissued: {
    th: 'ออเดอร์นี้ได้ยอดใหม่หลังถูกปฏิเสธ ลูกค้าอาจโอนด้วยยอดเดิม',
    en: 'This order got a new amount after a rejection. The customer may have paid the old amount.',
  },
  deployed_unverified: {
    th: 'หน้าเว็บลีกขึ้นแล้ว แต่ยังไม่มีการยืนยันเงินของออเดอร์นี้',
    en: 'The league page is deployed but this order has no confirmed payment.',
  },
};

function describeReviewFlags(rawFlags, lang = 'th') {
  const key = lang === 'en' ? 'en' : 'th';
  return String(rawFlags || '').split(',').filter(Boolean).map((code) => {
    if (code.startsWith('verify:')) {
      return (key === 'en' ? 'Automatic slip check was inconclusive, check the bank account: ' : 'ระบบตรวจสลิปอัตโนมัติไม่แน่ใจ ให้เช็กยอดในบัญชี: ') + code.slice(7);
    }
    return REVIEW_FLAG_TEXT[code] ? REVIEW_FLAG_TEXT[code][key] : code;
  });
}

function formatSatangDisplay(satang, currency = 'THB', lang = 'th') {
  const cur = String(currency || 'THB').toUpperCase();
  const isEn = String(lang || 'th').toLowerCase() === 'en';
  if (cur === 'USD') {
    return satang > 0 ? `$${(Number(satang) / 100).toFixed(0)} USD` : 'Custom Quote';
  }
  return satang > 0 ? `${(Number(satang) / 100).toFixed(2)} THB` : (isEn ? 'Custom Quote' : 'ประเมินราคา');
}

function resolvePublicSiteOrigin(env) {
  const raw = env && typeof env.PUBLIC_SITE_ORIGIN === 'string' ? env.PUBLIC_SITE_ORIGIN.trim() : '';
  return /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, '') : 'https://www.fplsawadika.com';
}

function getOrderPayUrl(siteOrigin, orderId, rawToken, env = null) {
  const base = siteOrigin && /^https?:\/\//i.test(siteOrigin) ? siteOrigin.replace(/\/+$/, '') : 'https://www.fplsawadika.com';
  const apiSuffix = (env && env.ENVIRONMENT === 'staging') ? '&api=local' : '';
  return `${base}/pay/?order=${encodeURIComponent(orderId)}${apiSuffix}#token=${encodeURIComponent(rawToken)}`;
}

async function computeOrderAdminLinkToken(orderId, accessTokenHash, env = null) {
  const msg = `fpl_pay_link:${String(orderId || '')}:${String(accessTokenHash || '')}`;
  const secret =
    (env && typeof env.ADMIN_SESSION_SECRET === 'string' && env.ADMIN_SESSION_SECRET.trim()) ||
    (env && typeof env.ADMIN_SECRET_KEY === 'string' && env.ADMIN_SECRET_KEY.trim()) ||
    '';
  if (!secret) {
    return '';
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// metric: 'orders_expired_unpaid' or 'orders_rejected'
async function incrementLifetimeOrderStat(db, metric, delta = 1) {
  const n = Math.floor(Number(delta) || 0);
  if (!db || n <= 0) return 0;
  try {
    await db.prepare(`
      INSERT INTO telemetry_counters (metric, date, val, updated_at)
      VALUES (?, '9999-12-31', ?, CURRENT_TIMESTAMP)
      ON CONFLICT(metric) DO UPDATE SET val = telemetry_counters.val + excluded.val, updated_at = CURRENT_TIMESTAMP
    `).bind(`lifetime:${metric}`, n).run();
    return n;
  } catch (err) {
    console.warn('incrementLifetimeOrderStat warning:', err);
    return 0;
  }
}

function parseUtcTimestampMs(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    return Date.parse(s.replace(' ', 'T') + 'Z');
  }
  return Date.parse(s);
}

async function pruneExpiredOrdersToStats(db, nowIso = new Date().toISOString(), env = null, maxBatches = 10) {
  if (!db) return 0;
  let totalDeleted = 0;
  try {
    const parsedNow = Date.parse(nowIso);
    const safeNowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const graceCutoffIso = new Date(safeNowMs - ORDER_GRACE_MS).toISOString();
    const rejectedCutoffIso = new Date(safeNowMs - REJECTED_RETENTION_MS).toISOString();
    const batches = Math.max(1, Math.min(25, Number(maxBatches) || 10));
    for (let b = 0; b < batches; b += 1) {
      const expRowsRes = await db.prepare(`
        SELECT order_id, status, slip_data_url FROM league_orders
        WHERE (status IN ('awaiting_payment', 'expired') AND slip_uploaded_at IS NULL AND expires_at < ?)
           OR (status IN ('awaiting_payment', 'expired', 'rejected') AND expires_at < ?)
        LIMIT 50
      `).bind(graceCutoffIso, rejectedCutoffIso).all();
      const expRows = (expRowsRes && Array.isArray(expRowsRes.results)) ? expRowsRes.results : [];
      const orderIds = expRows.map(r => r && r.order_id).filter(Boolean);
      if (orderIds.length === 0) break;

      const r2SlipsToDelete = expRows
        .map(r => r && r.slip_data_url)
        .filter(s => s && String(s).startsWith('r2:'));

      const placeholders = orderIds.map(() => '?').join(',');
      const delRes = await db.prepare(
        `DELETE FROM league_orders WHERE order_id IN (${placeholders}) AND status IN ('awaiting_payment', 'expired', 'rejected')`
      ).bind(...orderIds).run();
      const deletedCnt = (delRes && delRes.meta && Number(delRes.meta.changes)) || 0;
      if (deletedCnt > 0) {
        totalDeleted += deletedCnt;
        const rejectedCnt = Math.min(deletedCnt, expRows.filter(r => r && r.status === 'rejected').length);
        await incrementLifetimeOrderStat(db, 'orders_rejected', rejectedCnt);
        await incrementLifetimeOrderStat(db, 'orders_expired_unpaid', deletedCnt - rejectedCnt);
      }
      if (r2SlipsToDelete.length > 0 && env && env.SLIPS_R2 && typeof env.SLIPS_R2.delete === 'function') {
        await Promise.all(r2SlipsToDelete.map(s => deleteOrderSlip(env, s)));
      }
      if (orderIds.length < 50) break;
    }
    return totalDeleted;
  } catch (err) {
    console.warn('pruneExpiredOrdersToStats warning:', err);
    return totalDeleted;
  }
}

async function sendOrderStatusEmail(env, row, targetStatus, opts = {}) {
  if (!row || !row.customer_email) return { sent: false, reason: 'missing_recipient' };
  const oid = String(row.order_id || '').trim();
  const orderLang = String(row.lang || 'th').toLowerCase() === 'en' ? 'en' : 'th';
  const siteBase = resolvePublicSiteOrigin(env);
  const amountDisplay = formatSatangDisplay(row.amount_satang, row.currency, orderLang);
  const safeOid = escapeHtmlEmail(oid);
  const safeLname = escapeHtmlEmail(row.league_name || `League ${row.league_id}`);
  const safeLid = escapeHtmlEmail(row.league_id);
  const safeAmt = escapeHtmlEmail(amountDisplay);

  if (targetStatus === 'paid') {
    let trackUrl = String(opts.trackUrl || '').trim();
    if (!trackUrl) {
      const admTok = row.access_token_hash ? await computeOrderAdminLinkToken(oid, row.access_token_hash, env) : '';
      trackUrl = admTok ? getOrderPayUrl(siteBase, oid, admTok, env) : `${siteBase}/pay/?order=${encodeURIComponent(oid)}`;
    }
    const safeTrackUrl = escapeHtmlEmail(trackUrl);
    const subj = orderLang === 'en'
      ? `[FPLSaWaDiKa] Payment Verified — Setting Up Your League (${oid})`
      : `[FPLSaWaDiKa] ยืนยันยอดชำระเงินเรียบร้อย — กำลังตั้งค่าลีกของคุณ (${oid})`;
    const text = orderLang === 'en'
      ? `Hello,\n\nWe have verified your payment (${amountDisplay}) for order ${oid} — ${row.league_name || row.league_id} (ID: ${row.league_id}).\nOur team is now importing Gameweeks and configuring your rules. Your private dashboard link will be delivered via email within 24 hours.\n\nTrack progress here:\n${trackUrl}`
      : `สวัสดีครับ\n\nยืนยันยอดชำระเงิน (${amountDisplay}) สำหรับคำสั่งซื้อ ${oid} — ${row.league_name || row.league_id} (ID: ${row.league_id}) เรียบร้อยแล้ว\nขณะนี้กำลังตั้งค่ากติกาและข้อมูลคะแนนสดให้คุณ โดยจะส่งลิงก์ใช้งานจริงให้ทางอีเมลนี้ภายใน 24 ชั่วโมงครับ\n\nติดตามสถานะได้ที่:\n${trackUrl}`;
    const html = orderLang === 'en'
      ? `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #059669; margin: 0 0 12px;">Payment Verified ✓</h2><p style="margin: 0 0 10px;">We confirmed your payment of <strong>${safeAmt}</strong> for <strong>${safeLname}</strong> (League ID: <code>${safeLid}</code>, Order: <code>${safeOid}</code>).</p><p style="margin: 0 0 14px;">Our team is now setting up your mini-league dashboard and prize rules. We will email your private link within <strong>24 hours</strong>.</p><p style="margin: 18px 0;"><a href="${safeTrackUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 11px 18px; border-radius: 10px;">Track Order Status →</a></p><p style="font-size: 12px; color: #64748b;">100% money-back guarantee if not launched within 24h • Support: support@fplsawadika.com</p></div>`
      : `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #059669; margin: 0 0 12px;">ยืนยันยอดชำระเงินเรียบร้อยแล้ว ✓</h2><p style="margin: 0 0 10px;">ยืนยันยอดชำระ <strong>${safeAmt}</strong> สำหรับลีก <strong>${safeLname}</strong> (League ID: <code>${safeLid}</code>, Order: <code>${safeOid}</code>) แล้วครับ</p><p style="margin: 0 0 14px;">ขณะนี้กำลังตั้งค่าระบบและกติกาเงินรางวัลให้คุณ คาดว่าจะพร้อมใช้งานและส่งลิงก์ให้ทางอีเมลนี้ภายใน <strong>24 ชั่วโมง</strong></p><p style="margin: 18px 0;"><a href="${safeTrackUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 11px 18px; border-radius: 10px;">ติดตามสถานะออเดอร์ →</a></p><p style="font-size: 12px; color: #64748b;">รับประกันคืนเงิน 100% หากไม่สามารถเปิดใช้งานได้ภายใน 24 ชม. • ติดต่อ: support@fplsawadika.com</p></div>`;
    return await sendTransactionalEmail(env, { to: row.customer_email, replyTo: 'support@fplsawadika.com', subject: subj, text, html });
  }

  if (targetStatus === 'live') {
    const deliveredUrl = String(opts.deliveredUrl || row.delivered_url || `${siteBase}/${row.league_id}/`).trim();
    const safeUrl = escapeHtmlEmail(deliveredUrl);
    const subj = orderLang === 'en'
      ? `[FPLSaWaDiKa] Your Mini-League Dashboard is Live! — ${row.league_name || row.league_id}`
      : `[FPLSaWaDiKa] ลีกของคุณพร้อมใช้งานแล้ว! — ${row.league_name || row.league_id}`;
    const text = orderLang === 'en'
      ? `Hello,\n\nYour FPLSaWaDiKa dashboard for ${row.league_name || row.league_id} (ID: ${row.league_id}) is now live (Order: ${oid}).\n\nOpen your private league link here:\n${deliveredUrl}\n\nShare this link directly in your group chat. For custom adjustments, email support@fplsawadika.com or reach us via LINE.\n\nThank you for choosing FPLSaWaDiKa!`
      : `สวัสดีครับ\n\nแดชบอร์ดมินิลีก ${row.league_name || row.league_id} (ID: ${row.league_id}) เปิดใช้งานเรียบร้อยแล้ว (Order: ${oid})\n\nเข้าใช้งานได้ทันทีที่:\n${deliveredUrl}\n\nสามารถส่งลิงก์นี้เข้ากลุ่ม LINE หรือแชทของเพื่อนในลีกได้เลยครับ\nหากต้องการปรับกติกาเพิ่มเติม ติดต่อได้ที่ support@fplsawadika.com หรือ LINE\n\nขอบคุณที่ไว้วางใจ FPLSaWaDiKa`;
    const html = orderLang === 'en'
      ? `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #059669; margin: 0 0 12px;">Your Mini-League Dashboard is Live!</h2><p style="margin: 0 0 12px;">Dashboard setup for <strong>${safeLname}</strong> (League ID: <code>${safeLid}</code>, Order: <code>${safeOid}</code>) is complete.</p><p style="margin: 20px 0;"><a href="${safeUrl}" style="display: inline-block; background: #10b981; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 20px; border-radius: 10px;">Open Your League Dashboard →</a></p><p style="font-size: 13px; color: #475569; margin: 0 0 8px;">Direct link: <a href="${safeUrl}">${safeUrl}</a></p><p style="font-size: 13px; color: #475569;">Need rule tweaks? Reply to <a href="mailto:support@fplsawadika.com">support@fplsawadika.com</a> anytime.</p></div>`
      : `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #059669; margin: 0 0 12px;">ลีกของคุณพร้อมใช้งานแล้ว!</h2><p style="margin: 0 0 12px;">แดชบอร์ดมินิลีก <strong>${safeLname}</strong> (League ID: <code>${safeLid}</code>) สำหรับคำสั่งซื้อ <code>${safeOid}</code> เปิดใช้งานครบถ้วนเรียบร้อยแล้วครับ</p><p style="margin: 20px 0;"><a href="${safeUrl}" style="display: inline-block; background: #10b981; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 20px; border-radius: 10px;">เปิดดูแดชบอร์ดลีกของคุณ →</a></p><p style="font-size: 13px; color: #475569; margin: 0 0 8px;">ลิงก์ตรง: <a href="${safeUrl}">${safeUrl}</a></p><p style="font-size: 13px; color: #475569;">หากต้องการปรับแก้ไขกติกาเพิ่มเติม สามารถตอบกลับอีเมลนี้มาที่ <a href="mailto:support@fplsawadika.com">support@fplsawadika.com</a> ได้ตลอดเวลาครับ</p></div>`;
    return await sendTransactionalEmail(env, { to: row.customer_email, replyTo: 'support@fplsawadika.com', subject: subj, text, html });
  }

  if (targetStatus === 'rejected') {
    const reason = String(opts.reason || row.admin_note || (orderLang === 'en'
      ? 'Transfer amount could not be confirmed or slip image is unclear. Please upload a new slip.'
      : 'ไม่พบยอดโอนหรือสลิปไม่ชัดเจน กรุณาอัปโหลดสลิปใหม่อีกครั้ง'));
    const payUrl = String(opts.payUrl || `${siteBase}/pay/?order=${encodeURIComponent(oid)}`);
    const amountNote = !opts.amountReissued ? '' : (orderLang === 'en'
      ? `If you have not transferred yet, the new amount is ${amountDisplay}. If you already transferred the earlier amount, do not pay again: just upload that slip.`
      : `ถ้ายังไม่ได้โอน ยอดใหม่คือ ${amountDisplay} ถ้าโอนยอดเดิมไปแล้ว ไม่ต้องโอนซ้ำ ให้แนบสลิปเดิมได้เลย`);
    const amountNoteHtml = amountNote ? `<p style="margin: 0 0 12px;"><strong>${escapeHtmlEmail(amountNote)}</strong></p>` : '';
    const safeReason = escapeHtmlEmail(reason);
    const safePayUrl = escapeHtmlEmail(payUrl);
    const subj = orderLang === 'en'
      ? `[FPLSaWaDiKa] Action Required: Please re-upload your transfer slip (${oid})`
      : `[FPLSaWaDiKa] กรุณาตรวจสอบ/ส่งสลิปใหม่ (${oid})`;
    const text = orderLang === 'en'
      ? `Hello,\n\nYour transfer slip for order ${oid} (${row.league_name || row.league_id}) could not be verified.\nReason: ${reason}\n${amountNote ? `${amountNote}\n` : ''}\nOpen the link below (valid for 24h) to upload a clearer slip directly:\n${payUrl}\n\nOr reply to support@fplsawadika.com with Order ${oid}.`
      : `สวัสดีครับ\n\nคำสั่งซื้อ ${oid} (${row.league_name || row.league_id}) ยังไม่สามารถยืนยันยอดโอนได้\nเหตุผลจากแอดมิน: ${reason}\n${amountNote ? `${amountNote}\n` : ''}\nกรุณาเปิดลิงก์ด้านล่างเพื่ออัปโหลดสลิปใหม่อีกครั้ง (ขยายเวลาให้อีก 24 ชม.):\n${payUrl}\n\nหรือติดต่อกลับมาที่ support@fplsawadika.com พร้อมแจ้งรหัส Order ${oid} ครับ`;
    const html = orderLang === 'en'
      ? `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #dc2626; margin: 0 0 12px;">Please Re-upload Your Payment Slip</h2><p style="margin: 0 0 10px;">We could not verify the slip for order <code>${safeOid}</code> (${safeLname}).</p><div style="background: #fef2f2; border: 1px solid #fecaca; padding: 12px; border-radius: 8px; margin: 12px 0; color: #991b1b;"><strong>Reason:</strong> ${safeReason}</div>${amountNoteHtml}<p style="font-size: 13px; color: #334155;">Click below (valid for 24h) to upload a clearer slip directly, or use your original confirmation email link.</p><p style="margin: 18px 0;"><a href="${safePayUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 18px; border-radius: 10px;">Upload New Transfer Slip →</a></p><p style="font-size: 13px; color: #475569;">Need help? Reply to <a href="mailto:support@fplsawadika.com">support@fplsawadika.com</a>.</p></div>`
      : `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #dc2626; margin: 0 0 12px;">กรุณาตรวจสอบและอัปโหลดสลิปใหม่</h2><p style="margin: 0 0 10px;">คำสั่งซื้อ <code>${safeOid}</code> (${safeLname}) ยังไม่สามารถยืนยันการโอนเงินได้ครับ</p><div style="background: #fef2f2; border: 1px solid #fecaca; padding: 12px; border-radius: 8px; margin: 12px 0; color: #991b1b;"><strong>รายละเอียด:</strong> ${safeReason}</div>${amountNoteHtml}<p style="font-size: 13px; color: #334155;">กดปุ่มด้านล่างเพื่ออัปโหลดสลิปใหม่อีกครั้งได้ทันที (ขยายเวลาให้อีก 24 ชม.)</p><p style="margin: 18px 0;"><a href="${safePayUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 18px; border-radius: 10px;">อัปโหลดสลิปใหม่ →</a></p><p style="font-size: 13px; color: #475569;">หากต้องการสอบถามเพิ่มเติม ตอบกลับอีเมลมาที่ <a href="mailto:support@fplsawadika.com">support@fplsawadika.com</a> ได้เลยครับ</p></div>`;
    return await sendTransactionalEmail(env, { to: row.customer_email, replyTo: 'support@fplsawadika.com', subject: subj, text, html });
  }

  let trackUrl = String(opts.payUrl || '').trim();
  if (!trackUrl) {
    const admTok = row.access_token_hash ? await computeOrderAdminLinkToken(oid, row.access_token_hash, env) : '';
    trackUrl = admTok ? getOrderPayUrl(siteBase, oid, admTok, env) : `${siteBase}/pay/?order=${encodeURIComponent(oid)}`;
  }
  const safePayUrl = escapeHtmlEmail(trackUrl);
  const subj = orderLang === 'en'
    ? `[FPLSaWaDiKa] Payment Slip Received — Verifying (${oid})`
    : `[FPLSaWaDiKa] ได้รับสลิปโอนเงินแล้ว — กำลังตรวจสอบ (${oid})`;
  const text = orderLang === 'en'
    ? `Hello,\n\nWe have received your payment slip for order ${oid} (${amountDisplay}, League ${row.league_id}).\nOur team will verify the transfer and launch your league within 24 hours (100% money-back guarantee).\n\nTrack order status here:\n${trackUrl}`
    : `สวัสดีครับ\n\nเราได้รับสลิปโอนเงินของออเดอร์ ${oid} (${amountDisplay}) สำหรับมินิลีก ${row.league_name || row.league_id} เรียบร้อยแล้ว\nแอดมินจะตรวจสอบและตั้งค่าเปิดใช้งานให้ภายใน 24 ชั่วโมง (รับประกันคืนเงิน 100% หากไม่สามารถเปิดใช้งานได้ภายใน 24 ชม.)\n\nติดตามสถานะได้ที่:\n${trackUrl}`;
  const html = orderLang === 'en'
    ? `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #059669; margin: 0 0 12px;">Payment Slip Received</h2><p style="margin: 0 0 10px;">We received your slip for order <code>${safeOid}</code> (${safeAmt}, League <code>${safeLid}</code>).</p><p style="margin: 0 0 12px;">Our team is verifying the transfer and will email your private league link within <strong>24 hours</strong>.</p><p style="margin: 18px 0;"><a href="${safePayUrl}" style="display: inline-block; background: #10b981; color: #ffffff; text-decoration: none; font-weight: bold; padding: 11px 18px; border-radius: 10px;">Track Order Status →</a></p><p style="font-size: 12px; color: #64748b;">100% money-back guarantee if not launched within 24h • Support: support@fplsawadika.com</p></div>`
    : `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="color: #059669; margin: 0 0 12px;">ได้รับสลิปโอนเงินเรียบร้อยแล้ว</h2><p style="margin: 0 0 10px;">ระบบได้รับสลิปของออเดอร์ <code>${safeOid}</code> (${safeAmt}) สำหรับ <strong>${safeLname}</strong> แล้วครับ</p><p style="margin: 0 0 12px;">แอดมินกำลังตรวจสอบยอดโอนและตั้งค่ากติกาให้คุณภายใน <strong>24 ชั่วโมง</strong> โดยจะส่งลิงก์เข้าลีกให้ทางอีเมลนี้ทันทีที่พร้อมใช้งานครับ</p><p style="margin: 18px 0;"><a href="${safePayUrl}" style="display: inline-block; background: #10b981; color: #ffffff; text-decoration: none; font-weight: bold; padding: 11px 18px; border-radius: 10px;">ติดตามสถานะออเดอร์ →</a></p><p style="font-size: 12px; color: #64748b;">รับประกันคืนเงิน 100% หากไม่สามารถเปิดใช้งานลีกได้ภายใน 24 ชั่วโมงหลังยืนยันยอดโอน • ติดต่อ: support@fplsawadika.com</p></div>`;
  return await sendTransactionalEmail(env, { to: row.customer_email, replyTo: 'support@fplsawadika.com', subject: subj, text, html });
}

async function sendTransactionalEmail(env, { to, subject, html, text, replyTo }) {
  const cleanTo = String(to || '').trim();
  if (!cleanTo) return { sent: false, reason: 'missing_recipient' };
  const fromAddr = (env && typeof env.EMAIL_FROM === 'string' && env.EMAIL_FROM.trim())
    ? env.EMAIL_FROM.trim()
    : 'FPLSaWaDiKa <noreply@fplsawadika.com>';
  const apiKey = (env && typeof env.RESEND_API_KEY === 'string') ? env.RESEND_API_KEY.trim() : '';
  if (!apiKey) {
    console.log(`[EMAIL_MOCK] to=${cleanTo} subject="${subject}"`);
    return { sent: false, mode: 'staging_mock' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const bodyObj = {
      from: fromAddr,
      to: [cleanTo],
      subject: String(subject || 'FPLSaWaDiKa Notification'),
      html: String(html || ''),
      text: String(text || ''),
    };
    if (replyTo) bodyObj.reply_to = String(replyTo);
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyObj),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      console.warn('Resend email failed:', resp.status, errTxt.slice(0, 200));
      return { sent: false, mode: 'resend_error', status: resp.status };
    }
    const resJson = await resp.json().catch(() => ({}));
    return { sent: true, mode: 'resend', id: resJson && resJson.id ? resJson.id : '' };
  } catch (err) {
    clearTimeout(timer);
    console.warn('Resend email exception:', err && err.message ? err.message : err);
    return { sent: false, mode: 'resend_exception' };
  }
}

async function recordTelemetryIncrements(env, increments) {
  if (!env || !Array.isArray(increments) || increments.length === 0) return;
  const today = getIctNowParts().date;
  if (env.DB) {
    await ensureCoreD1Indexes(env.DB);
    const stmt = env.DB.prepare(`
      INSERT INTO telemetry_counters (metric, date, val, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(metric) DO UPDATE SET val = val + excluded.val, updated_at = CURRENT_TIMESTAMP
    `);
    const batch = increments.map(item => stmt.bind(item.metric, item.date || today, item.amount));
    await env.DB.batch(batch);
  } else if (env.ANALYTICS_KV) {
    // Store compacted daily JSON blob per date (plus lifetime:total_views) so KV reads never exceed Workers 50-subrequest limit
    const byDate = new Map();
    let lifetimeDelta = 0;
    for (const item of increments) {
      if (item.metric === 'lifetime:total_views') {
        lifetimeDelta += Number(item.amount) || 0;
      } else {
        const dKey = item.date || today;
        if (!byDate.has(dKey)) byDate.set(dKey, []);
        byDate.get(dKey).push(item);
      }
    }
    const kvTasks = [];
    if (lifetimeDelta > 0) {
      kvTasks.push((async () => {
        const cur = parseInt(await env.ANALYTICS_KV.get('lifetime:total_views') || '0', 10);
        await env.ANALYTICS_KV.put('lifetime:total_views', String(cur + lifetimeDelta));
      })());
    }
    for (const [dKey, items] of byDate.entries()) {
      kvTasks.push((async () => {
        const blobKey = `telem_day:${dKey}`;
        let dayObj = {};
        try {
          const existing = await env.ANALYTICS_KV.get(blobKey, 'json');
          if (existing && typeof existing === 'object') dayObj = existing;
        } catch (_) {}
        for (const it of items) {
          dayObj[it.metric] = (Number(dayObj[it.metric]) || 0) + (Number(it.amount) || 0);
        }
        await env.ANALYTICS_KV.put(blobKey, JSON.stringify(dayObj), { expirationTtl: 86400 * 30 });
      })());
    }
    await Promise.all(kvTasks);
  }
}

function scheduleWorkerHealthMetric(env, ctx, isError, category = 'upstream_5xx') {
  if (!env || (!env.DB && !env.ANALYTICS_KV) || !ctx || !ctx.waitUntil) return;
  const { date: today, hour } = getIctNowParts();
  const pfx = `telem:${today}`;
  const cleanCat = String(category || 'upstream_5xx').replace(/[^a-z0-9_]/g, '').slice(0, 24) || 'upstream_5xx';
  const increments = isError
    ? [
        { metric: `${pfx}:err:upstream`, date: today, amount: 1 },
        { metric: `${pfx}:err:upstream:h:${hour}`, date: today, amount: 1 },
        { metric: `${pfx}:err:cat:${cleanCat}`, date: today, amount: 1 },
      ]
    : [
        { metric: `${pfx}:api:ok`, date: today, amount: 1 },
        { metric: `${pfx}:api:ok:h:${hour}`, date: today, amount: 1 },
      ];
  ctx.waitUntil(
    recordTelemetryIncrements(env, increments).catch((err) => {
      console.warn('Worker health metric warning:', err);
    })
  );
}

const CACHE_METRIC_FLUSH_MS = 15000;
const CACHE_METRIC_FLUSH_THRESHOLD = 25;
const pendingCacheMetrics = new Map();
let pendingCacheEventsCount = 0;
let lastCacheMetricFlushMs = 0;
let cacheMetricFlushInFlight = false;

function scheduleWorkerCacheMetric(env, ctx, isHit, includeApiOk = false) {
  if (!env || (!env.DB && !env.ANALYTICS_KV) || !ctx || !ctx.waitUntil) return;
  if (isHit && Math.random() >= 0.1) return; // 10% sampling on Edge Cache HIT to protect D1 free write quota
  const { date: today, hour } = getIctNowParts();
  const pfx = `telem:${today}`;
  const increments = isHit
    ? [
        { metric: `${pfx}:edge:hit`, date: today, amount: 10 },
        { metric: `${pfx}:api:ok`, date: today, amount: 10 },
        { metric: `${pfx}:api:ok:h:${hour}`, date: today, amount: 10 },
      ]
    : [
        { metric: `${pfx}:edge:miss`, date: today, amount: 1 },
        ...(includeApiOk
          ? [
              { metric: `${pfx}:api:ok`, date: today, amount: 1 },
              { metric: `${pfx}:api:ok:h:${hour}`, date: today, amount: 1 },
            ]
          : []),
      ];
  for (let i = 0; i < increments.length; i += 1) {
    const item = increments[i];
    const prev = pendingCacheMetrics.get(item.metric);
    if (prev) {
      prev.amount += item.amount;
    } else {
      pendingCacheMetrics.set(item.metric, { metric: item.metric, date: item.date, amount: item.amount });
    }
  }
  pendingCacheEventsCount += 1;

  const nowMs = Date.now();
  if (!lastCacheMetricFlushMs) lastCacheMetricFlushMs = nowMs;
  if (
    !cacheMetricFlushInFlight &&
    pendingCacheMetrics.size > 0 &&
    (pendingCacheEventsCount >= CACHE_METRIC_FLUSH_THRESHOLD || (nowMs - lastCacheMetricFlushMs) >= CACHE_METRIC_FLUSH_MS)
  ) {
    const batchToFlush = Array.from(pendingCacheMetrics.values());
    pendingCacheMetrics.clear();
    pendingCacheEventsCount = 0;
    lastCacheMetricFlushMs = nowMs;
    cacheMetricFlushInFlight = true;
    ctx.waitUntil(
      recordTelemetryIncrements(env, batchToFlush)
        .catch((err) => {
          console.warn('Worker cache metric warning:', err);
          for (let i = 0; i < batchToFlush.length; i += 1) {
            const item = batchToFlush[i];
            if (!item || !item.metric) continue;
            const cur = pendingCacheMetrics.get(item.metric);
            if (cur) {
              cur.amount += item.amount;
            } else if (pendingCacheMetrics.size < 500) {
              pendingCacheMetrics.set(item.metric, { metric: item.metric, date: item.date, amount: item.amount });
            }
          }
          pendingCacheEventsCount += batchToFlush.length;
        })
        .finally(() => {
          cacheMetricFlushInFlight = false;
        })
    );
  }
}

function buildLeagueModulesSummary(cfgItem, teamsCount) {
  const tier = (cfgItem && cfgItem.tier) ? Number(cfgItem.tier) : 1;
  const tCountFmt = Number(teamsCount || 0).toLocaleString();
  if (tier === 2) {
    return {
      modules_th: `Tier 2 Auto-Picks Live (กัปตัน/Hits/ผังสด) · ค้นหา ${tCountFmt} ทีมทันที`,
      modules_en: `Tier 2 Auto-Picks Live (Cap/Hits/Pitch) · ${tCountFmt}-Team Search`,
    };
  }
  const feats = (cfgItem && cfgItem.features && typeof cfgItem.features === 'object') ? cfgItem.features : {};
  const cur = String((cfgItem && cfgItem.currency) || feats.currency || 'THB').toUpperCase();
  const curSym = cur === 'USD' ? '$' : '฿';
  const thParts = [];
  const enParts = [];

  if (feats.prize_model === 'bramann_dual_prize') {
    thParts.push('เงินรางวัลคู่ (GW18/GW38)');
    enParts.push('Dual Milestone Prizes (GW18/GW38)');
  } else if (feats.prize_model === 'annual_zero_sum') {
    thParts.push('Zero-Sum ขั้นบันไดทั้งปี');
    enParts.push('Zero-Sum Annual Tiers');
  } else if (feats.has_monthly_prizes || feats.prize_model === 'monthly') {
    thParts.push('รางวัลรายเดือน');
    enParts.push('Monthly Prizes');
  } else if (
    feats.prize_model === 'weekly' ||
    feats.prize_model === 'penalties' ||
    feats.has_weekly_prizes ||
    (feats.weekly_prizes && typeof feats.weekly_prizes === 'object') ||
    Number(feats.weekly_prize_amount) > 0
  ) {
    if (feats.weekly_prizes && typeof feats.weekly_prizes === 'object') {
      thParts.push('รางวัลรายสัปดาห์หลายขั้น');
      enParts.push('Weekly Tier Prizes');
    } else if (Number(feats.weekly_prize_amount) > 0) {
      const amtFmt = Number(feats.weekly_prize_amount).toLocaleString();
      thParts.push(`รางวัลรายสัปดาห์ ${curSym}${amtFmt}`);
      enParts.push(`Weekly ${curSym}${amtFmt}`);
    } else {
      thParts.push('รางวัลรายสัปดาห์');
      enParts.push('Weekly Prizes');
    }
  } else {
    thParts.push('คอมมูนิตี้ · ตารางคะแนนสด');
    enParts.push('Community · Live Standings');
  }

  if (feats.has_weekly_penalties) {
    const tierLen = feats.weekly_penalty_tiers ? Object.keys(feats.weekly_penalty_tiers).length : 0;
    thParts.push(tierLen > 0 ? `ค่าปรับบ๊วย ${tierLen} อันดับ` : 'ค่าปรับบ๊วย');
    enParts.push(tierLen > 0 ? `Bottom-${tierLen} Penalty` : 'Bottom Penalty');
  }
  if (feats.has_settlement_phases) {
    thParts.push('เคลียร์เงินรายงวด');
    enParts.push('Settlement Phases');
  }
  if (feats.has_cup) {
    thParts.push('บอลถ้วย');
    enParts.push('Cup');
  }
  if (feats.charity_donation) {
    thParts.push('การกุศล');
    enParts.push('Charity');
  }
  if (feats.has_shi62_special) {
    thParts.push("Shi'62 Special");
    enParts.push("Shi'62 Special");
  }
  if (feats.has_bramann_prediction || feats.has_bramann_challenge) {
    thParts.push('ทายผล & ท้าชน');
    enParts.push('Prediction & Challenge');
  }

  return {
    modules_th: thParts.join(' · '),
    modules_en: enParts.join(' · '),
  };
}

function computeSyncHealth(lastSyncIso, now = new Date(), smartCommitActive = true) {
  const raw = typeof lastSyncIso === 'string' ? lastSyncIso.trim() : '';
  const isSmart = smartCommitActive !== false;
  const heartbeatIntervalMin = isSmart ? 360 : 0;
  if (!raw) {
    return {
      last_sync_iso: null,
      age_minutes: null,
      expected_interval_min: null,
      heartbeat_interval_min: heartbeatIntervalMin,
      smart_commit_active: isSmart,
      stale_threshold_min: null,
      incident_threshold_min: null,
      is_matchday_cadence: null,
      status: 'unknown',
    };
  }
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(/\s+/, 'T')}+07:00`
    : raw;
  const parsedMs = Date.parse(normalized);
  if (Number.isNaN(parsedMs)) {
    return {
      last_sync_iso: raw,
      age_minutes: null,
      expected_interval_min: null,
      heartbeat_interval_min: heartbeatIntervalMin,
      smart_commit_active: isSmart,
      stale_threshold_min: null,
      incident_threshold_min: null,
      is_matchday_cadence: null,
      status: 'unknown',
    };
  }
  const ageMinutes = Math.max(0, Math.round((now.getTime() - parsedMs) / 60000));
  const isMatchdayCadence = true;
  const expectedIntervalMin = 60;
  const staleThresholdMin = isSmart ? 420 : 150;
  const incidentThresholdMin = isSmart ? 540 : 240;
  const status = ageMinutes >= incidentThresholdMin
    ? 'incident'
    : (ageMinutes >= staleThresholdMin ? 'stale' : 'healthy');
  return {
    last_sync_iso: raw,
    age_minutes: ageMinutes,
    expected_interval_min: expectedIntervalMin,
    heartbeat_interval_min: heartbeatIntervalMin,
    smart_commit_active: isSmart,
    stale_threshold_min: staleThresholdMin,
    incident_threshold_min: incidentThresholdMin,
    is_matchday_cadence: isMatchdayCadence,
    status,
  };
}

const SYNC_WAKEUP_KV_KEY = 'sync:wakeup:state';
const SYNC_WAKEUP_MANUAL_LOCK_KEY = 'sync:wakeup:manual_lock';

function parseSyncIsoMs(rawIso) {
  const raw = typeof rawIso === 'string' ? rawIso.trim() : '';
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(/\s+/, 'T')}+07:00`
    : raw;
  const parsedMs = Date.parse(normalized);
  return Number.isNaN(parsedMs) ? null : parsedMs;
}

function evaluateSyncWakeupNeed(summary, fixtures = null, nowMs = Date.now(), lastDispatchMs = 0) {
  const safeNowMs = Number(nowMs) || Date.now();
  const safeLastDispatchMs = Number(lastDispatchMs) > 0 ? Number(lastDispatchMs) : 0;
  const sinceDispatchMin = safeLastDispatchMs > 0
    ? Math.max(0, Math.round((safeNowMs - safeLastDispatchMs) / 60000))
    : Infinity;

  if (!summary || typeof summary !== 'object') {
    const inCooldown = sinceDispatchMin < 60;
    return {
      should_dispatch: !inCooldown,
      reason: inCooldown ? 'cooldown_summary_unavailable' : 'summary_unavailable',
      force_rebuild: false,
      cooldown_min: 60,
      next_gw: null,
      max_gw: null,
      age_minutes: null,
    };
  }

  const curMaxGw = Number(summary.max_gw) || 0;
  if (summary.season_finished === true) {
    return {
      should_dispatch: false,
      reason: 'off_season',
      force_rebuild: false,
      cooldown_min: 0,
      next_gw: null,
      max_gw: curMaxGw || null,
      age_minutes: null,
    };
  }

  const nextDl = (summary.next_deadline && typeof summary.next_deadline === 'object') ? summary.next_deadline : null;
  const nextGwId = Number(nextDl && nextDl.id) || 0;
  const dlEpochMs = (nextDl && Number(nextDl.deadline_epoch) > 0) ? Number(nextDl.deadline_epoch) * 1000 : 0;
  const lastSyncMs = parseSyncIsoMs(summary.last_sync_iso);
  const ageMin = lastSyncMs !== null ? Math.max(0, Math.round((safeNowMs - lastSyncMs) / 60000)) : null;

  // Priority 1: Next GW deadline passed >= 3 min ago and max_gw has not rolled forward
  if (nextGwId > curMaxGw && dlEpochMs > 0 && safeNowMs >= (dlEpochMs + 3 * 60000)) {
    const inCooldown = sinceDispatchMin < 20;
    return {
      should_dispatch: !inCooldown,
      reason: inCooldown ? 'cooldown_deadline_rollover' : 'deadline_rollover',
      force_rebuild: false,
      cooldown_min: 20,
      next_gw: nextGwId,
      max_gw: curMaxGw || null,
      age_minutes: ageMin,
    };
  }

  if (ageMin === null) {
    const inCooldown = sinceDispatchMin < 60;
    return {
      should_dispatch: !inCooldown,
      reason: inCooldown ? 'cooldown_summary_unavailable' : 'summary_unavailable',
      force_rebuild: false,
      cooldown_min: 60,
      next_gw: nextGwId || null,
      max_gw: curMaxGw || null,
      age_minutes: null,
    };
  }

  // Priority 2: Active matchday window or unfinished settlement within 3h of kickoff (bounded to 4h post-kickoff)
  if (ageMin >= 50 && Array.isArray(fixtures) && fixtures.length > 0) {
    const hasInPlay = fixtures.some((f) => f && Boolean(f.started) && !Boolean(f.finished));
    const hasRecentKickoff = fixtures.some((f) => {
      const kMs = Date.parse(f && f.kickoff_time);
      return !Number.isNaN(kMs) && kMs <= safeNowMs && safeNowMs <= (kMs + 240 * 60000) && (kMs + 180 * 60000) > lastSyncMs;
    });
    if (hasInPlay || hasRecentKickoff) {
      const baseReason = hasInPlay ? 'live_match_sync' : 'post_match_settle';
      const inCooldown = sinceDispatchMin < 45;
      return {
        should_dispatch: !inCooldown,
        reason: inCooldown ? `cooldown_${baseReason}` : baseReason,
        force_rebuild: false,
        cooldown_min: 45,
        next_gw: nextGwId || null,
        max_gw: curMaxGw || null,
        age_minutes: ageMin,
      };
    }
  }

  // Priority 3: Quiet-day Smart Commit Heartbeat (>= 6h without commit)
  if (ageMin >= 360) {
    const inCooldown = sinceDispatchMin < 360;
    return {
      should_dispatch: !inCooldown,
      reason: inCooldown ? 'cooldown_stale_heartbeat' : 'stale_heartbeat',
      force_rebuild: false,
      cooldown_min: 360,
      next_gw: nextGwId || null,
      max_gw: curMaxGw || null,
      age_minutes: ageMin,
    };
  }

  return {
    should_dispatch: false,
    reason: 'fresh',
    force_rebuild: false,
    cooldown_min: 0,
    next_gw: nextGwId || null,
    max_gw: curMaxGw || null,
    age_minutes: ageMin,
  };
}

function resolveGitHubSyncConfig(env, workflowOverride = '') {
  const rawRepo = (env && typeof env.GITHUB_REPO === 'string' && env.GITHUB_REPO.trim()) ? env.GITHUB_REPO.trim() : 'asawamanasak/fpl-mini';
  const safeRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(rawRepo) ? rawRepo : 'asawamanasak/fpl-mini';
  const rawWf = workflowOverride || ((env && typeof env.GITHUB_SYNC_WORKFLOW === 'string' && env.GITHUB_SYNC_WORKFLOW.trim()) ? env.GITHUB_SYNC_WORKFLOW.trim() : 'fpl_auto_sync.yml');
  const safeWorkflow = /^[A-Za-z0-9_.-]+\.ya?ml$/.test(rawWf) ? rawWf : 'fpl_auto_sync.yml';
  const rawBranch = (env && typeof env.GITHUB_BRANCH === 'string' && env.GITHUB_BRANCH.trim()) ? env.GITHUB_BRANCH.trim() : 'main';
  const safeBranch = /^[A-Za-z0-9._\/-]+$/.test(rawBranch) ? rawBranch : 'main';
  const token = (env && typeof env.GITHUB_DISPATCH_TOKEN === 'string') ? env.GITHUB_DISPATCH_TOKEN.trim() : '';
  return {
    safeRepo,
    safeWorkflow,
    safeBranch,
    token,
    workflowUrl: `https://github.com/${safeRepo}/actions/workflows/${safeWorkflow}`,
  };
}

function resolveGitHubOnboardConfig(env) {
  const wf = (env && typeof env.GITHUB_ONBOARD_WORKFLOW === 'string' && env.GITHUB_ONBOARD_WORKFLOW.trim())
    ? env.GITHUB_ONBOARD_WORKFLOW.trim()
    : 'onboard_league.yml';
  return resolveGitHubSyncConfig(env, wf);
}

function sanitizeCloudOnboardParams(raw, fallbackLid = '') {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const lid = String(src.league_id || fallbackLid || '').trim();
  if (!/^\d{1,12}$/.test(lid)) return null;
  const rules = sanitizeOrderRulesStructured({
    prize_model: src.prize_model,
    weekly_prize: src.weekly_prize,
    monthly_champ: src.monthly_champ,
    monthly_runner: src.monthly_runner,
    penalty_tiers: src.penalty_tiers,
    entry_fee: src.entry_fee,
    total_pool: src.total_pool,
    season_prizes: src.season_prizes,
    has_cup: src.no_cup !== true && src.has_cup !== false,
    cup_prize: src.cup_prize,
  });
  const allowedPlans = new Set(['standard', 'tier2_quote', 'tier2_beta', 'custom']);
  const allowedVis = new Set(['private', 'showcase']);
  const allowedStatus = new Set(['active', 'trial', 'paused', 'archived']);
  const rawTenant = String(src.tenant_group || `private_${lid}`).trim();
  const safeTenant = /^[A-Za-z0-9_-]{1,64}$/.test(rawTenant) ? rawTenant : `private_${lid}`;
  const rawExp = String(src.expires_at || '').trim();
  const safeExp = /^\d{4}-\d{2}-\d{2}$/.test(rawExp) ? rawExp : '';
  const nonPrize = Array.isArray(src.non_prize_teams)
    ? Array.from(new Set(src.non_prize_teams.map(x => parseInt(String(x), 10)).filter(n => Number.isInteger(n) && n > 0))).slice(0, 100)
    : [];
  const cleanShort = String(src.short_name || '').replace(/[\r\n\x00-\x1f]/g, ' ').trim().slice(0, 24);
  return {
    league_id: lid,
    tier: Number(src.tier) === 2 ? 2 : 1,
    plan: allowedPlans.has(String(src.plan || '')) ? String(src.plan) : (Number(src.tier) === 2 ? 'tier2_quote' : 'standard'),
    currency: String(src.currency || 'THB').toUpperCase() === 'USD' ? 'USD' : 'THB',
    prize_model: rules ? rules.prize_model : 'weekly',
    weekly_prize: rules ? rules.weekly_prize : 300,
    monthly_champ: rules ? rules.monthly_champ : 600,
    monthly_runner: rules ? rules.monthly_runner : 400,
    penalty_tiers: rules ? rules.penalty_tiers : '',
    entry_fee: rules ? rules.entry_fee : '',
    total_pool: rules ? rules.total_pool : '',
    season_prizes: rules ? rules.season_prizes : '',
    no_cup: rules ? !rules.has_cup : false,
    cup_prize: rules ? rules.cup_prize : '',
    non_prize_teams: nonPrize,
    tenant_group: safeTenant,
    visibility: allowedVis.has(String(src.visibility || '')) ? String(src.visibility) : 'private',
    status: allowedStatus.has(String(src.status || '')) ? String(src.status) : 'active',
    short_name: cleanShort,
    expires_at: safeExp,
  };
}

async function readBoundedText(resp, maxChars = 512) {
  if (!resp || !resp.body || typeof resp.body.getReader !== 'function') return '';
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  try {
    while (out.length < maxChars) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } catch (_) {} finally {
    try { await reader.cancel(); } catch (_) {}
  }
  return out.slice(0, maxChars);
}

async function loadSyncWakeupState(env) {
  if (!env || !env.ANALYTICS_KV || typeof env.ANALYTICS_KV.get !== 'function') return null;
  try {
    const raw = await env.ANALYTICS_KV.get(SYNC_WAKEUP_KV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch (_) {
    return null;
  }
}

async function saveSyncWakeupState(env, stateObj) {
  if (!env || !env.ANALYTICS_KV || typeof env.ANALYTICS_KV.put !== 'function') return;
  try {
    await env.ANALYTICS_KV.put(SYNC_WAKEUP_KV_KEY, JSON.stringify(stateObj), { expirationTtl: 7 * 86400 });
  } catch (_) {}
}

async function runSyncWakeupCheck(env, ctx, opts = {}) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const forceManual = Boolean(opts && opts.forceManual);
  const cfg = resolveGitHubSyncConfig(env);
  const prevState = await loadSyncWakeupState(env);
  const lastDispatchMs = Number(prevState && prevState.last_dispatch_ms) || 0;

  let decision = {
    should_dispatch: forceManual,
    reason: forceManual ? 'admin_manual' : 'fresh',
    force_rebuild: forceManual ? (opts.forceRebuild !== false) : false,
    cooldown_min: 0,
    next_gw: null,
    max_gw: null,
    age_minutes: null,
  };

  if (!forceManual) {
    const siteOrigin = resolvePublicSiteOrigin(env);
    const isStagingLocal = Boolean(env && env.ENVIRONMENT === 'staging' && isLocalOrigin(siteOrigin));
    const summaryUrls = isStagingLocal
      ? [`${siteOrigin}/data/admin_summary.json?t=${nowMs}`, `https://raw.githubusercontent.com/${cfg.safeRepo}/${cfg.safeBranch}/data/admin_summary.json?t=${nowMs}`]
      : [`https://raw.githubusercontent.com/${cfg.safeRepo}/${cfg.safeBranch}/data/admin_summary.json?t=${nowMs}`];
    let adminSummary = null;
    for (const sUrl of summaryUrls) {
      try {
        const sResp = await fetchUpstreamWithTimeout(sUrl, {
          headers: { 'User-Agent': 'FPLSaWaDiKa-Worker-Wakeup/1.0', 'Accept': 'application/json' },
          cf: { cacheTtl: 0, cacheEverything: false },
        }, 5000);
        if (sResp && sResp.ok) {
          const parsed = await sResp.json();
          if (parsed && typeof parsed === 'object') {
            adminSummary = parsed;
            break;
          }
        } else if (sResp && sResp.body) {
          await sResp.body.cancel().catch(() => {});
        }
      } catch (_) {}
    }

    decision = evaluateSyncWakeupNeed(adminSummary, null, nowMs, lastDispatchMs);
    const shouldInspectFixtures =
      adminSummary &&
      adminSummary.season_finished !== true &&
      !decision.should_dispatch &&
      decision.reason !== 'cooldown_deadline_rollover' &&
      decision.age_minutes !== null &&
      decision.age_minutes >= 50 &&
      Number(adminSummary.max_gw) >= 1;

    if (shouldInspectFixtures) {
      try {
        const fixUrl = `https://fantasy.premierleague.com/api/fixtures/?event=${Number(adminSummary.max_gw)}`;
        const fixResp = await fetchUpstreamWithTimeout(fixUrl, { headers: FPL_HEADERS, cf: { cacheTtl: 30 } }, 4000);
        if (fixResp && fixResp.ok) {
          const fixturesJson = await fixResp.json();
          if (Array.isArray(fixturesJson)) {
            decision = evaluateSyncWakeupNeed(adminSummary, fixturesJson, nowMs, lastDispatchMs);
          }
        } else if (fixResp && fixResp.body) {
          await fixResp.body.cancel().catch(() => {});
        }
      } catch (_) {}
    }
  }

  const baseState = {
    last_check_ms: nowMs,
    last_check_iso: nowIso,
    last_reason: decision.reason,
    last_status: prevState && prevState.last_status ? prevState.last_status : 'idle',
    last_dispatch_ms: lastDispatchMs || null,
    last_dispatch_iso: (prevState && prevState.last_dispatch_iso) || null,
    last_dispatch_reason: (prevState && prevState.last_dispatch_reason) || null,
    last_active_run_url: (prevState && prevState.last_active_run_url) || null,
    last_error: null,
    age_minutes: decision.age_minutes,
    max_gw: decision.max_gw,
    next_gw: decision.next_gw,
    configured: Boolean(cfg.token),
    workflow_url: cfg.workflowUrl,
  };

  if (!decision.should_dispatch) {
    baseState.last_status = 'skipped';
    const prevCheckMs = Number(prevState && prevState.last_check_ms) || 0;
    const reasonChanged = !prevState || prevState.last_reason !== decision.reason || prevState.last_status !== 'skipped';
    if (reasonChanged || (nowMs - prevCheckMs) >= 60 * 60000) {
      await saveSyncWakeupState(env, baseState);
    }
    console.log(JSON.stringify({ event: 'sync_wakeup', status: 'skipped', reason: decision.reason, age_minutes: decision.age_minutes, max_gw: decision.max_gw }));
    return {
      ok: true,
      dispatched: false,
      reason: decision.reason,
      configured: Boolean(cfg.token),
      workflow_url: cfg.workflowUrl,
      age_minutes: decision.age_minutes,
      max_gw: decision.max_gw,
      next_gw: decision.next_gw,
    };
  }

  if (!cfg.token) {
    if (!(prevState && prevState.last_status === 'missing_token')) {
      baseState.last_status = 'missing_token';
      baseState.last_error = 'GITHUB_DISPATCH_TOKEN secret not configured';
      await saveSyncWakeupState(env, baseState);
    }
    console.warn(JSON.stringify({ event: 'sync_wakeup', status: 'missing_token', reason: decision.reason }));
    return {
      ok: false,
      dispatched: false,
      reason: 'missing_token',
      configured: false,
      workflow_url: cfg.workflowUrl,
      error: 'GITHUB_DISPATCH_TOKEN secret is not configured on Cloudflare Worker.',
    };
  }

  const ghHeaders = {
    'Authorization': `Bearer ${cfg.token}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'FPLSaWaDiKa-Worker-Wakeup/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  // Avoid duplicate dispatches if workflow is already queued or running
  try {
    const runsUrl = `https://api.github.com/repos/${cfg.safeRepo}/actions/workflows/${cfg.safeWorkflow}/runs?per_page=1`;
    const runsResp = await fetchUpstreamWithTimeout(runsUrl, { headers: ghHeaders, cf: { cacheTtl: 0, cacheEverything: false } }, 4000);
    if (runsResp && runsResp.ok) {
      const runsData = await runsResp.json();
      const latestRun = runsData && Array.isArray(runsData.workflow_runs) ? runsData.workflow_runs[0] : null;
      const activeRunStatuses = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
      if (latestRun && activeRunStatuses.has(latestRun.status)) {
        baseState.last_status = 'already_running';
        baseState.last_active_run_url = latestRun.html_url || cfg.workflowUrl;
        await saveSyncWakeupState(env, baseState);
        console.log(JSON.stringify({ event: 'sync_wakeup', status: 'already_running', reason: decision.reason, run_id: latestRun.id }));
        return {
          ok: true,
          dispatched: false,
          reason: 'already_running',
          configured: true,
          workflow_url: cfg.workflowUrl,
          active_run_id: latestRun.id,
          active_run_url: latestRun.html_url || cfg.workflowUrl,
        };
      }
    } else if (runsResp && runsResp.body) {
      await runsResp.body.cancel().catch(() => {});
    }
  } catch (_) {}

  try {
    const dispatchUrl = `https://api.github.com/repos/${cfg.safeRepo}/actions/workflows/${cfg.safeWorkflow}/dispatches`;
    const dispResp = await fetchUpstreamWithTimeout(dispatchUrl, {
      method: 'POST',
      headers: { ...ghHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ref: cfg.safeBranch,
        inputs: {
          reason: String(decision.reason || 'cron'),
          force_rebuild: decision.force_rebuild ? 'true' : 'false',
        },
      }),
    }, 5000);

    if (dispResp && (dispResp.status === 204 || dispResp.ok)) {
      if (dispResp.body) await dispResp.body.cancel().catch(() => {});
      baseState.last_status = 'dispatched';
      baseState.last_dispatch_ms = nowMs;
      baseState.last_dispatch_iso = nowIso;
      baseState.last_dispatch_reason = decision.reason;
      baseState.last_active_run_url = cfg.workflowUrl;
      await saveSyncWakeupState(env, baseState);
      console.log(JSON.stringify({ event: 'sync_wakeup', status: 'dispatched', reason: decision.reason, force_rebuild: Boolean(decision.force_rebuild) }));
      return {
        ok: true,
        dispatched: true,
        reason: decision.reason,
        configured: true,
        workflow_url: cfg.workflowUrl,
        dispatched_at: nowIso,
      };
    }

    const errText = await readBoundedText(dispResp, 320);
    const stCode = dispResp ? dispResp.status : 502;
    baseState.last_status = 'error';
    baseState.last_error = `GitHub HTTP ${stCode}${errText ? `: ${errText}` : ''}`;
    await saveSyncWakeupState(env, baseState);
    console.error(JSON.stringify({ event: 'sync_wakeup', status: 'error', http_status: stCode, reason: decision.reason }));
    return {
      ok: false,
      dispatched: false,
      reason: 'github_error',
      configured: true,
      workflow_url: cfg.workflowUrl,
      http_status: stCode,
      error: baseState.last_error,
    };
  } catch (err) {
    baseState.last_status = 'error';
    baseState.last_error = (err && err.message) ? String(err.message).slice(0, 200) : 'dispatch network error';
    await saveSyncWakeupState(env, baseState);
    console.error(JSON.stringify({ event: 'sync_wakeup', status: 'error', reason: decision.reason, error: baseState.last_error }));
    return {
      ok: false,
      dispatched: false,
      reason: 'github_error',
      configured: true,
      workflow_url: cfg.workflowUrl,
      error: baseState.last_error,
    };
  }
}

function isLocalOrigin(originHeader) {
  if (!originHeader || originHeader === 'null') return false;
  try {
    const h = new URL(originHeader).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  } catch (_) {
    return false;
  }
}

function isTelemetryOriginAllowed(originHeader, env) {
  if (!originHeader || originHeader === 'null') return false;
  try {
    const o = new URL(originHeader);
    const h = o.hostname.toLowerCase();
    if (env && env.ENVIRONMENT === 'staging' && (h === 'localhost' || h === '127.0.0.1' || h === '[::1]')) {
      return true;
    }
    if (o.protocol !== 'https:') return false;
    return h === 'fplsawadika.com' || h.endsWith('.fplsawadika.com');
  } catch (_) {
    return false;
  }
}

function isOrderOriginAllowed(originHeader, env) {
  if (!originHeader || originHeader === 'null') return false;
  try {
    const o = new URL(originHeader);
    const h = o.hostname.toLowerCase();
    if (env && env.ENVIRONMENT === 'staging' && (h === 'localhost' || h === '127.0.0.1' || h === '[::1]')) {
      return true;
    }
    if (o.protocol !== 'https:') return false;
    return h === 'fplsawadika.com' || h.endsWith('.fplsawadika.com');
  } catch (_) {
    return false;
  }
}

function buildOrderCorsHeaders(request, env, extra = {}) {
  const reqOrigin = request && request.headers ? request.headers.get('origin') : null;
  const allowOrigin = (reqOrigin && isOrderOriginAllowed(reqOrigin, env))
    ? reqOrigin
    : resolvePublicSiteOrigin(env);
  return {
    ...SHARED_SECURITY_HEADERS,
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Cache-Control, X-Order-Token',
    'Vary': 'Origin',
    'Cross-Origin-Resource-Policy': 'same-site',
    ...extra,
  };
}

function isAdminMutationOriginAllowed(request, env, reqUrl) {
  const rawOrigin = request.headers.get('origin');
  const rawReferer = request.headers.get('referer');
  if (!rawOrigin && !rawReferer) {
    return Boolean(env && env.ENVIRONMENT === 'staging');
  }
  const checkCandidate = (cand) => {
    if (!cand || cand === 'null') return false;
    try {
      const parsed = new URL(cand);
      const h = parsed.hostname.toLowerCase();
      if (parsed.origin === reqUrl.origin) return true;
      if (env && env.ENVIRONMENT === 'staging' && (h === 'localhost' || h === '127.0.0.1' || h === '[::1]')) {
        return true;
      }
      return parsed.protocol === 'https:' && h === 'admin.fplsawadika.com';
    } catch (_) {
      return false;
    }
  };
  return rawOrigin ? checkCandidate(rawOrigin) : checkCandidate(rawReferer);
}

async function readBodyWithByteLimit(request, maxBytes) {
  const clHeader = Number(request.headers.get('content-length') || '0');
  if (clHeader > maxBytes) {
    return { ok: false, status: 413, error: 'Payload too large' };
  }
  if (!request.body) {
    const text = await request.text();
    if (!text) return { ok: false, status: 400, error: 'Empty request body' };
    if (text.length > maxBytes) return { ok: false, status: 413, error: 'Payload too large' };
    return { ok: true, text };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        return { ok: false, status: 413, error: 'Payload too large' };
      }
      chunks.push(value);
    }
  } catch (_) {
    return { ok: false, status: 400, error: 'Invalid request body stream' };
  }
  if (totalBytes === 0) {
    return { ok: false, status: 400, error: 'Empty request body' };
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.byteLength;
  }
  const text = new TextDecoder().decode(merged);
  if (text.length > maxBytes) {
    return { ok: false, status: 413, error: 'Payload too large' };
  }
  return { ok: true, text };
}

let lastAutoPruneMs = 0;

async function fetchFplLeaguePreview(lid, cacheOrigin, colo, ctx, timeoutMs = 5000) {
  const cleanLid = String(lid || '').trim();
  const cache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
  const cacheKey = cacheOrigin ? new Request(`${cacheOrigin}/api/public/league-preview?id=${cleanLid}`, { method: 'GET' }) : null;
  if (cache && cacheKey) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedJson = await cached.clone().json().catch(() => null);
        return {
          ok: Boolean(cachedJson && cachedJson.success),
          status: cached.status,
          not_found: Boolean(cachedJson && cachedJson.not_found),
          name: cachedJson && cachedJson.name ? String(cachedJson.name) : '',
          team_count: Number(cachedJson && cachedJson.team_count) || 0,
          has_more: Boolean(cachedJson && cachedJson.has_more),
          tier_suggested: (cachedJson && cachedJson.tier_suggested === 'tier2') ? 'tier2' : 'tier1',
          cachedResponse: cached,
        };
      }
    } catch (_) {}
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const upstream = await fetch(
      `https://fantasy.premierleague.com/api/leagues-classic/${cleanLid}/standings/?page_standings=1&page_new_entries=1`,
      {
        headers: FPL_HEADERS,
        signal: ctrl.signal,
        cf: { cacheTtl: 30, cacheEverything: true },
      }
    );
    clearTimeout(timer);
    if (upstream.status === 404) {
      const nfPayload = JSON.stringify({ success: false, not_found: true, league_id: cleanLid });
      if (cache && cacheKey && ctx && ctx.waitUntil) {
        const nfResp = new Response(nfPayload, {
          status: 404,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
            'X-FPL-Edge-Cache': 'MISS',
            'X-FPL-Edge-Colo': colo || 'EDGE',
          },
        });
        ctx.waitUntil(cache.put(cacheKey, nfResp.clone()).catch(() => {}));
      }
      return { ok: false, status: 404, not_found: true, payload: nfPayload };
    }
    if (!upstream.ok) {
      return { ok: false, status: 502, upstream_status: upstream.status };
    }
    const data = await upstream.json();
    const leagueMeta = (data && data.league) || {};
    const uniqueEntries = new Set();
    for (const list of [data && data.standings && data.standings.results, data && data.new_entries && data.new_entries.results]) {
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        const eid = Number(row && row.entry);
        if (eid > 0) uniqueEntries.add(eid);
      }
    }
    const teamCount = uniqueEntries.size;
    const hasMore = Boolean(
      (data && data.standings && data.standings.has_next) ||
      (data && data.new_entries && data.new_entries.has_next)
    );
    const tierSuggested = (hasMore || teamCount > 30) ? 'tier2' : 'tier1';
    const name = String(leagueMeta.name || `League ${cleanLid}`).trim();
    const payload = JSON.stringify({
      success: true,
      league_id: cleanLid,
      name,
      team_count: teamCount,
      has_more: hasMore,
      tier_suggested: tierSuggested,
    });
    if (cache && cacheKey && ctx && ctx.waitUntil) {
      const putResp = new Response(payload, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
          'X-FPL-Edge-Cache': 'MISS',
          'X-FPL-Edge-Colo': colo || 'EDGE',
        },
      });
      ctx.waitUntil(cache.put(cacheKey, putResp.clone()).catch(() => {}));
    }
    return {
      ok: true,
      status: 200,
      name,
      team_count: teamCount,
      has_more: hasMore,
      tier_suggested: tierSuggested,
      payload,
    };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, status: 502, error: err && err.name === 'AbortError' ? 'timeout' : 'upstream_error' };
  }
}

function isAutomatedTelemetryUa(userAgent) {
  return /bot|crawl|spider|slurp|curl|wget|python-requests|go-http-client|headless|puppeteer|playwright|lighthouse/i.test(userAgent || '');
}

const RATE_LIMIT_MEM = new Map();
let _rateLimitTableReady = false;

// One home or mobile line usually owns a whole IPv6 /64, so every address in it counts as one visitor
function normalizeRateLimitIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!ip.includes(':')) return ip;
  const mapped = /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  const halves = ip.split('::');
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return ip;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  return `${groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function getClientRateLimitIp(request, env = null) {
  const cfIp = request.headers.get('cf-connecting-ip');
  const xffIp = (env && env.ENVIRONMENT === 'staging')
    ? (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    : '';
  return normalizeRateLimitIp(cfIp || xffIp) || 'anon-unknown';
}

async function ensureRateLimitTable(db) {
  if (!db || _rateLimitTableReady) return;
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS rate_limit_buckets (
      bucket_key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `).run();
  await db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_exp
      ON rate_limit_buckets (expires_at)
  `).run();
  _rateLimitTableReady = true;
}

// Fixed-window counter: true while fewer than maxPerWindow uses were taken for this key
async function takeD1Quota(db, baseKey, maxPerWindow, windowMs = 86400000) {
  await ensureRateLimitTable(db);
  const bucket = Math.floor(Date.now() / windowMs);
  const res = await db.prepare(`
    INSERT INTO rate_limit_buckets (bucket_key, count, expires_at, updated_at)
    VALUES (?, 1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(bucket_key) DO UPDATE SET
      count = rate_limit_buckets.count + 1,
      updated_at = CURRENT_TIMESTAMP
    WHERE rate_limit_buckets.count < ?
  `).bind(`${baseKey}:${bucket}`, new Date((bucket + 1) * windowMs).toISOString(), maxPerWindow).run();
  return Number((res && res.meta && res.meta.changes) || 0) === 1;
}

async function refundD1Quota(db, baseKey, windowMs = 86400000) {
  await db.prepare('UPDATE rate_limit_buckets SET count = count - 1 WHERE bucket_key = ? AND count > 0')
    .bind(`${baseKey}:${Math.floor(Date.now() / windowMs)}`).run().catch(() => {});
}

// True once, then false until cooldownMs has passed
async function takeD1Cooldown(db, key, cooldownMs) {
  await ensureRateLimitTable(db);
  const nowMs = Date.now();
  const res = await db.prepare(`
    INSERT INTO rate_limit_buckets (bucket_key, count, expires_at, updated_at)
    VALUES (?, 1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(bucket_key) DO UPDATE SET expires_at = excluded.expires_at, updated_at = CURRENT_TIMESTAMP
    WHERE rate_limit_buckets.expires_at <= ?
  `).bind(key, new Date(nowMs + cooldownMs).toISOString(), new Date(nowMs).toISOString()).run();
  return Number((res && res.meta && res.meta.changes) || 0) === 1;
}

async function clearD1Cooldown(db, key) {
  await db.prepare('DELETE FROM rate_limit_buckets WHERE bucket_key = ?').bind(key).run().catch(() => {});
}

async function d1IpQuotaKey(request, namespace, windowMs, env) {
  const ipHash = (await sha256Hex(`rl:${getClientRateLimitIp(request, env)}`)).slice(0, 32);
  return `${namespace}:${windowMs}:${ipHash}`;
}

async function allowD1RateLimit(request, db, namespace, maxPerWindow, windowMs = 86400000, failClosed = true, env = null) {
  if (!db) return !failClosed;
  try {
    return await takeD1Quota(db, await d1IpQuotaKey(request, namespace, windowMs, env), maxPerWindow, windowMs);
  } catch (err) {
    _rateLimitTableReady = false;
    console.warn('D1 rate limit error:', err);
    return !failClosed;
  }
}

const RESEND_LINK_MAX_PER_DAY = 3;
const RESEND_LINK_COOLDOWN_MS = 2 * 60000;

// Same inbox, same key: ignores +tags, and dots on Gmail
function normalizeInboxKey(email) {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  let local = clean.slice(0, at).split('+')[0];
  let domain = clean.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

async function alertSatangSlotsLow(env, held) {
  if (!env || !env.DB || !env.ADMIN_NOTIFY_EMAIL || held <= SATANG_SLOT_ALERT_ABOVE) return;
  const key = 'alert:satang_slots';
  try {
    if (!(await takeD1Cooldown(env.DB, key, 6 * 3600000))) return;
    const res = await sendTransactionalEmail(env, {
      to: env.ADMIN_NOTIFY_EMAIL,
      subject: `[ORDER ALERT] ช่องยอดโอนใช้ไป ${held}/${SATANG_SLOT_TOTAL}`,
      text: `ช่องยอดโอน PromptPay ใช้ไปแล้ว ${held} จาก ${SATANG_SLOT_TOTAL} ช่อง ถ้าเต็ม ลูกค้าใหม่จะสั่งซื้อไม่ได้\nเปิดหน้าแอดมินดูว่ามีออเดอร์ปลอมหรือไม่: https://admin.fplsawadika.com/#sec-orders`,
      html: `<p><strong>ช่องยอดโอน PromptPay ใช้ไปแล้ว ${held} จาก ${SATANG_SLOT_TOTAL} ช่อง</strong></p><p>ถ้าเต็ม ลูกค้าใหม่จะสั่งซื้อไม่ได้ เปิดหน้าแอดมินดูว่ามีออเดอร์ปลอมหรือไม่</p><p><a href="https://admin.fplsawadika.com/#sec-orders">เปิดหน้า Admin →</a></p>`,
    });
    if (res && String(res.mode || '').startsWith('resend_')) await clearD1Cooldown(env.DB, key);
  } catch (err) {
    console.warn('alertSatangSlotsLow warning:', err);
  }
}

async function verifyOrderTurnstile(request, env, tsTokenRaw, allowedActions, failMsgLang, orderJsonHeaders) {
  const turnstileSecret = (env && typeof env.TURNSTILE_SECRET_KEY === 'string') ? env.TURNSTILE_SECRET_KEY.trim() : '';
  const requireTurnstile = String((env && env.REQUIRE_TURNSTILE) || '').trim().toLowerCase() === 'true';
  if (!turnstileSecret) {
    if (requireTurnstile) {
      return new Response(
        JSON.stringify({
          success: false,
          error: failMsgLang === 'en'
            ? 'Security verification is temporarily unavailable. Please contact support.'
            : 'ระบบตรวจสอบความปลอดภัยยังไม่พร้อมใช้งาน กรุณาติดต่อแอดมิน',
        }),
        { status: 503, headers: orderJsonHeaders }
      );
    }
    return null;
  }
  const tsToken = String(tsTokenRaw || '').trim();
  if (!tsToken || tsToken.length > 2048) {
    return new Response(
      JSON.stringify({
        success: false,
        error: failMsgLang === 'en' ? 'Please complete the security check and try again.' : 'กรุณายืนยันความปลอดภัยก่อนทำรายการ',
      }),
      { status: 403, headers: orderJsonHeaders }
    );
  }
  const tsForm = new URLSearchParams();
  tsForm.set('secret', turnstileSecret);
  tsForm.set('response', tsToken);
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) tsForm.set('remoteip', cfIp);
  try {
    const tsRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(8000),
      body: tsForm,
    });
    const tsData = await tsRes.json().catch(() => null);
    const isProdEnv = String((env && env.ENVIRONMENT) || 'production').toLowerCase() === 'production';
    const allowedHosts = isProdEnv
      ? new Set(['www.fplsawadika.com', 'fplsawadika.com'])
      : new Set(['www.fplsawadika.com', 'fplsawadika.com', '127.0.0.1', 'localhost']);
    const hostOk = Boolean(tsData && typeof tsData.hostname === 'string' && allowedHosts.has(tsData.hostname.toLowerCase()));
    const actionOk = Boolean(tsData && typeof tsData.action === 'string' && allowedActions.includes(tsData.action));
    if (!tsRes.ok || !tsData || !tsData.success || !hostOk || !actionOk) {
      return new Response(
        JSON.stringify({
          success: false,
          error: failMsgLang === 'en' ? 'Security verification failed. Please retry.' : 'การยืนยันความปลอดภัยไม่ผ่าน กรุณาลองใหม่',
        }),
        { status: 403, headers: orderJsonHeaders }
      );
    }
    return null;
  } catch (_) {
    return new Response(
      JSON.stringify({
        success: false,
        error: failMsgLang === 'en' ? 'Security verification unavailable. Please try again.' : 'ไม่สามารถตรวจสอบความปลอดภัยได้ชั่วคราว กรุณาลองใหม่',
      }),
      { status: 503, headers: orderJsonHeaders }
    );
  }
}

async function allowIpRateLimit(request, namespace, maxPerWindow, ctx = null, failClosed = false, env = null, windowMs = 60000) {
  try {
    const rawIp = getClientRateLimitIp(request, env);
    const nowMs = Date.now();
    const bucket = Math.floor(nowMs / windowMs);
    const expiresAt = (bucket + 1) * windowMs;
    const memKey = `${namespace}:${windowMs}:${rawIp}:${bucket}`;
    if (RATE_LIMIT_MEM.size > 4000) {
      for (const [k, entry] of RATE_LIMIT_MEM.entries()) {
        if (!entry || entry.exp <= nowMs) {
          RATE_LIMIT_MEM.delete(k);
        }
      }
      if (RATE_LIMIT_MEM.size > 4000) {
        for (const k of RATE_LIMIT_MEM.keys()) {
          RATE_LIMIT_MEM.delete(k);
          if (RATE_LIMIT_MEM.size <= 3500) break;
        }
      }
    }
    const memEntry = RATE_LIMIT_MEM.get(memKey);
    const memCount = (memEntry && memEntry.exp > nowMs) ? memEntry.count : 0;
    if (memCount >= maxPerWindow) return false;
    RATE_LIMIT_MEM.set(memKey, { count: memCount + 1, exp: expiresAt });

    if (typeof caches === 'undefined' || !caches.default) return true;
    let rlOrigin = 'https://api.fplsawadika.com';
    try { rlOrigin = new URL(request.url).origin; } catch (_) {}
    const keyReq = new Request(`${rlOrigin}/__internal_rl/${namespace}/${windowMs}/${encodeURIComponent(rawIp)}/${bucket}`);
    const existing = await caches.default.match(keyReq);
    let count = memCount;
    if (existing) {
      const parsed = await existing.json().catch(() => ({ count: 0 }));
      count = Math.max(count, Number(parsed && parsed.count) || 0);
    }
    if (count >= maxPerWindow) return false;
    const nextCount = count + 1;
    const latestEntry = RATE_LIMIT_MEM.get(memKey);
    const latestCount = (latestEntry && latestEntry.exp > nowMs) ? latestEntry.count : 0;
    const mergedCount = Math.max(latestCount, nextCount);
    RATE_LIMIT_MEM.set(memKey, { count: mergedCount, exp: expiresAt });
    const ttlSec = Math.max(65, Math.ceil(windowMs / 1000) + 5);
    const putPromise = caches.default.put(
      keyReq,
      new Response(JSON.stringify({ count: mergedCount }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttlSec}` },
      })
    ).catch(() => {});
    if (ctx && ctx.waitUntil) {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
    return true;
  } catch (_) {
    return !failClosed;
  }
}

const CORS_HEADERS = {
  ...SHARED_SECURITY_HEADERS,
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Cache-Control',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

const FPL_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/json',
};

const UPSTREAM_FETCH_TIMEOUT_MS = 8000;

async function fetchUpstreamWithTimeout(url, options = {}, timeoutMs = UPSTREAM_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compute Official FPL Provisional Bonus (+3, +2, +1) from BPS per fixture.
 * Only applies to fixtures where:
 *   1. Official bonus has NOT been awarded yet (all players in fixture have bonus === 0)
 *   2. At least one player in the fixture has played >= 60 minutes
 */
function computeProvisionalBonusByFixture(elements, fixturesRaw = null) {
  const playerProvBonus = new Map(); // elementId -> total provisional bonus across fixtures
  const fixtureBonusSummary = {};    // fixtureId -> Array<{ id, bps, bonus }>

  const assignFixtureBonus = (fixId, players) => {
    if (!Array.isArray(players) || players.length === 0) return;
    players.sort((a, b) => b.bps - a.bps);
    const bpsGroups = [];
    for (const p of players) {
      if (bpsGroups.length === 0 || bpsGroups[bpsGroups.length - 1].bps !== p.bps) {
        bpsGroups.push({ bps: p.bps, ids: [p.id] });
      } else {
        bpsGroups[bpsGroups.length - 1].ids.push(p.id);
      }
    }
    // Safety guard against abnormal mass ties
    if (bpsGroups.length === 0 || bpsGroups[0].ids.length > 4) return;

    const awarded = [];
    const rank1 = bpsGroups[0];
    for (const id of rank1.ids) {
      playerProvBonus.set(id, (playerProvBonus.get(id) || 0) + 3);
      awarded.push({ id, bps: rank1.bps, bonus: 3 });
    }

    if (rank1.ids.length === 1 && bpsGroups.length > 1) {
      const rank2 = bpsGroups[1];
      for (const id of rank2.ids) {
        playerProvBonus.set(id, (playerProvBonus.get(id) || 0) + 2);
        awarded.push({ id, bps: rank2.bps, bonus: 2 });
      }
      if (rank2.ids.length === 1 && bpsGroups.length > 2) {
        const rank3 = bpsGroups[2];
        if (rank3.ids.length <= 4) {
          for (const id of rank3.ids) {
            playerProvBonus.set(id, (playerProvBonus.get(id) || 0) + 1);
            awarded.push({ id, bps: rank3.bps, bonus: 1 });
          }
        }
      }
    } else if (rank1.ids.length === 2 && bpsGroups.length > 1) {
      const rank3 = bpsGroups[1];
      if (rank3.ids.length <= 4) {
        for (const id of rank3.ids) {
          playerProvBonus.set(id, (playerProvBonus.get(id) || 0) + 1);
          awarded.push({ id, bps: rank3.bps, bonus: 1 });
        }
      }
    }

    fixtureBonusSummary[fixId] = awarded;
  };

  // Primary path: read per-fixture BPS and official bonus strictly from each fixture's stats (DGW-safe)
  // Also cross-check raw live elements' explain[] to guard against /fixtures/ vs /event/live/ cache skew double-counting bonus
  if (Array.isArray(fixturesRaw) && fixturesRaw.length > 0) {
    const liveOfficialBonusFixtures = new Set();
    for (const el of elements) {
      const explainList = Array.isArray(el && el.explain) ? el.explain : [];
      for (const ex of explainList) {
        if (!ex || ex.fixture === undefined || ex.fixture === null) continue;
        const stArr = Array.isArray(ex.stats) ? ex.stats : [];
        if (stArr.some(s => s && s.identifier === 'bonus' && (Number(s.value) > 0 || Number(s.points) > 0))) {
          liveOfficialBonusFixtures.add(Number(ex.fixture));
        }
      }
    }
    for (const f of fixturesRaw) {
      if (!f || f.postponed || !f.started || Number(f.minutes || 0) < 60) continue;
      if (liveOfficialBonusFixtures.has(Number(f.id))) continue;
      const fStats = Array.isArray(f.stats) ? f.stats : [];
      const bonusEntry = fStats.find(s => s && s.identifier === 'bonus');
      const bonusRows = bonusEntry ? (bonusEntry.h || []).concat(bonusEntry.a || []) : [];
      if (bonusRows.some(x => x && Number(x.value) > 0)) continue;

      const bpsEntry = fStats.find(s => s && s.identifier === 'bps');
      const bpsRows = bpsEntry ? (bpsEntry.h || []).concat(bpsEntry.a || []) : [];
      const players = [];
      for (const row of bpsRows) {
        const bpsVal = Number(row && row.value) || 0;
        const pid = Number(row && row.element) || 0;
        if (pid > 0 && bpsVal > 0) {
          players.push({ id: pid, bps: bpsVal });
        }
      }
      assignFixtureBonus(f.id, players);
    }
    return { playerProvBonus, fixtureBonusSummary };
  }

  // Fallback path (only when fixtures upstream failed): avoid using cumulative DGW el.stats across fixtures
  const fixturePlayers = new Map();
  const fixtureMaxMins = new Map();
  const fixtureHasOfficialBonus = new Map();

  for (const el of elements) {
    if (!el || !el.stats) continue;
    const bps = Number(el.stats.bps) || 0;
    const explainList = Array.isArray(el.explain) ? el.explain : [];
    const isSingleFixture = explainList.length === 1;

    for (const ex of explainList) {
      const fixId = ex && ex.fixture;
      if (fixId === undefined || fixId === null) continue;

      const exStats = Array.isArray(ex.stats) ? ex.stats : [];
      const minStat = exStats.find(s => s && s.identifier === 'minutes');
      const mins = minStat ? (Number(minStat.value) || 0) : (isSingleFixture ? (Number(el.stats.minutes) || 0) : 0);
      if (mins > (fixtureMaxMins.get(fixId) || 0)) {
        fixtureMaxMins.set(fixId, mins);
      }

      const hasExBonus = exStats.some(s => s && s.identifier === 'bonus' && Number(s.points) > 0);
      if (hasExBonus) {
        fixtureHasOfficialBonus.set(fixId, true);
      }

      const bpsStat = exStats.find(s => s && s.identifier === 'bps');
      const fixBps = bpsStat ? (Number(bpsStat.value) || 0) : (isSingleFixture ? bps : 0);
      if (mins > 0 && fixBps > 0) {
        if (!fixturePlayers.has(fixId)) {
          fixturePlayers.set(fixId, []);
        }
        fixturePlayers.get(fixId).push({
          id: el.id,
          bps: fixBps,
          minutes: mins,
        });
      }
    }
  }

  for (const [fixId, players] of fixturePlayers.entries()) {
    if (fixtureHasOfficialBonus.get(fixId)) continue;
    if ((fixtureMaxMins.get(fixId) || 0) < 60) continue;
    assignFixtureBonus(fixId, players);
  }

  return { playerProvBonus, fixtureBonusSummary };
}

const EMPTY_ARR = Object.freeze([]);

/**
 * Slim down an element object to keep only fields needed by FPLSaWaDiKa frontend,
 * cutting payload size by ~85% while maintaining 100% compatibility.
 */
function formatElement(el, provBonus, isSlim, mutateInPlace = false) {
  const s = el.stats || {};
  const basePoints = (s.base_points !== undefined) ? (Number(s.base_points) || 0) : (Number(s.total_points) || 0);
  const pBonus = Number(provBonus) || 0;
  const totalWithProv = basePoints + pBonus;

  if (!isSlim) {
    if (mutateInPlace && el && typeof el === 'object') {
      if (!el.stats || typeof el.stats !== 'object') {
        el.stats = {};
      }
      el.stats.total_points = totalWithProv;
      el.stats.base_points = basePoints;
      el.stats.provisional_bonus = pBonus;
      return el;
    }
    return {
      ...el,
      stats: {
        ...s,
        total_points: totalWithProv,
        base_points: basePoints,
        provisional_bonus: pBonus,
      },
    };
  }

  let formattedExplain = EMPTY_ARR;
  const rawExplain = el.explain;
  if (Array.isArray(rawExplain) && rawExplain.length > 0) {
    const exLen = rawExplain.length;
    formattedExplain = new Array(exLen);
    for (let i = 0; i < exLen; i += 1) {
      const ex = rawExplain[i];
      const rawStats = ex && ex.stats;
      let formattedStats = EMPTY_ARR;
      if (Array.isArray(rawStats) && rawStats.length > 0) {
        const stLen = rawStats.length;
        formattedStats = new Array(stLen);
        for (let j = 0; j < stLen; j += 1) {
          const st = rawStats[j];
          formattedStats[j] = {
            identifier: st.identifier,
            points: st.points,
            value: st.value,
          };
        }
      }
      formattedExplain[i] = {
        fixture: ex.fixture,
        stats: formattedStats,
      };
    }
  }

  return {
    id: el.id,
    stats: {
      minutes: Number(s.minutes) || 0,
      goals_scored: Number(s.goals_scored) || 0,
      assists: Number(s.assists) || 0,
      clean_sheets: Number(s.clean_sheets) || 0,
      goals_conceded: Number(s.goals_conceded) || 0,
      own_goals: Number(s.own_goals) || 0,
      penalties_saved: Number(s.penalties_saved) || 0,
      penalties_missed: Number(s.penalties_missed) || 0,
      yellow_cards: Number(s.yellow_cards) || 0,
      red_cards: Number(s.red_cards) || 0,
      saves: Number(s.saves) || 0,
      bonus: Number(s.bonus) || 0,
      bps: Number(s.bps) || 0,
      defensive_contribution: Number(s.defensive_contribution) || 0,
      starts: Number(s.starts) || 0,
      played: Boolean(s.played),
      total_points: totalWithProv,
      base_points: basePoints,
      provisional_bonus: pBonus,
    },
    explain: formattedExplain,
  };
}

/**
 * Format an FPL live element into a compact tuple for `?slim=2`.
 * Inactive zero-stat players collapse to `[id, fixtureIds]`.
 */
function formatElementSlim2(el, provBonus) {
  const s = el.stats || {};
  const basePoints = (s.base_points !== undefined) ? (Number(s.base_points) || 0) : (Number(s.total_points) || 0);
  const pBonus = Number(provBonus) || 0;
  const totalWithProv = basePoints + pBonus;

  const fids = [];
  const rawExplain = el.explain;
  if (Array.isArray(rawExplain) && rawExplain.length > 0) {
    for (let i = 0; i < rawExplain.length; i += 1) {
      const ex = rawExplain[i];
      if (ex && ex.fixture !== undefined && ex.fixture !== null && !fids.includes(ex.fixture)) {
        fids.push(ex.fixture);
      }
    }
  }

  const minutes = Number(s.minutes) || 0;
  const goalsScored = Number(s.goals_scored) || 0;
  const assists = Number(s.assists) || 0;
  const cleanSheets = Number(s.clean_sheets) || 0;
  const goalsConceded = Number(s.goals_conceded) || 0;
  const ownGoals = Number(s.own_goals) || 0;
  const penaltiesSaved = Number(s.penalties_saved) || 0;
  const penaltiesMissed = Number(s.penalties_missed) || 0;
  const yellowCards = Number(s.yellow_cards) || 0;
  const redCards = Number(s.red_cards) || 0;
  const saves = Number(s.saves) || 0;
  const bps = Number(s.bps) || 0;
  const starts = Number(s.starts) || 0;
  const played = (Boolean(s.played) || minutes > 0) ? 1 : 0;

  if (
    !played && !minutes && !starts && !totalWithProv && !pBonus && !bps &&
    !goalsScored && !assists && !cleanSheets && !goalsConceded && !ownGoals &&
    !penaltiesSaved && !penaltiesMissed && !yellowCards && !redCards && !saves
  ) {
    return [el.id, fids];
  }

  return [
    el.id,
    totalWithProv,
    pBonus,
    bps,
    minutes,
    goalsScored,
    assists,
    cleanSheets,
    goalsConceded,
    ownGoals,
    penaltiesSaved,
    penaltiesMissed,
    yellowCards,
    redCards,
    saves,
    played,
    fids,
  ];
}

const SLIP_DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const staleKvWriteTsMap = new Map();
const gwDataCheckedCache = new Map();
let currentGwCache = { gw: 0, expiresAt: 0 };

// Cloudflare Workers forbids sharing in-flight fetch() promises across requests;
// rely on Edge Cache + cf.cacheTtl for request coalescing.
async function runSingleflight(_key, fn) {
  return await fn();
}

async function extractEventsArrayFromBootstrapStream(resp) {
  if (!resp || !resp.body || typeof resp.body.getReader !== 'function') {
    const j = await resp.json().catch(() => null);
    return (j && Array.isArray(j.events)) ? j.events : [];
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let arrStart = -1;
  let scanPos = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let cancelledEarly = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buf += decoder.decode(value, { stream: !done });
      } else if (done) {
        buf += decoder.decode();
      }

      if (arrStart === -1) {
        const m = /"events"\s*:\s*\[/.exec(buf);
        if (m) {
          arrStart = m.index + m[0].length - 1;
          scanPos = arrStart;
        }
      }

      if (arrStart !== -1) {
        while (scanPos < buf.length) {
          const ch = buf.charCodeAt(scanPos);
          if (inString) {
            if (escaped) {
              escaped = false;
            } else if (ch === 92) { // '\\'
              escaped = true;
            } else if (ch === 34) { // '"'
              inString = false;
            }
          } else if (ch === 34) { // '"'
            inString = true;
          } else if (ch === 91) { // '['
            depth += 1;
          } else if (ch === 93) { // ']'
            depth -= 1;
            if (depth === 0) {
              const eventsSlice = buf.slice(arrStart, scanPos + 1);
              cancelledEarly = true;
              reader.cancel().catch(() => {});
              return JSON.parse(eventsSlice);
            }
          }
          scanPos += 1;
        }
      }

      if (done) break;
    }
  } finally {
    if (!cancelledEarly) {
      reader.cancel().catch(() => {});
    }
  }

  const parsed = JSON.parse(buf);
  return (parsed && Array.isArray(parsed.events)) ? parsed.events : [];
}

async function resolveGwDataChecked(gw, requestUrl, cache, ctx) {
  const nowMs = Date.now();
  const memCached = gwDataCheckedCache.get(gw);
  if (memCached && (memCached.checked === true || nowMs < memCached.expiresAt)) {
    return memCached.checked;
  }

  let edgeCacheKey = null;
  if (cache && requestUrl) {
    try {
      const edgeUrl = new URL(`/__internal/gw-data-checked?gw=${gw}`, requestUrl);
      edgeCacheKey = new Request(edgeUrl.toString(), { method: 'GET' });
      const edgeHit = await cache.match(edgeCacheKey);
      if (edgeHit) {
        const parsedHit = await edgeHit.json().catch(() => null);
        if (parsedHit && typeof parsedHit.checked === 'boolean') {
          const isChecked = Boolean(parsedHit.checked);
          gwDataCheckedCache.set(gw, {
            checked: isChecked,
            expiresAt: isChecked ? Infinity : (nowMs + 120000),
          });
          return isChecked;
        }
      }
    } catch (_) {}
  }

  return await runSingleflight(`bootstrap_data_checked:${gw}`, async () => {
    const innerCached = gwDataCheckedCache.get(gw);
    if (innerCached && (innerCached.checked === true || Date.now() < innerCached.expiresAt)) {
      return innerCached.checked;
    }
    const bsResp = await fetchUpstreamWithTimeout(
      'https://fantasy.premierleague.com/api/bootstrap-static/',
      { headers: FPL_HEADERS, cf: { cacheTtl: 120, cacheEverything: true } },
      3500
    );
    if (!bsResp || !bsResp.ok) return false;
    const events = await extractEventsArrayFromBootstrapStream(bsResp).catch(() => []);
    const arr = Array.isArray(events) ? events : [];
    const curMs = Date.now();
    let targetChecked = false;
    for (let i = 0; i < arr.length; i += 1) {
      const ev = arr[i];
      if (!ev || !ev.id) continue;
      const eid = Number(ev.id);
      const isEvChecked = Boolean(ev.data_checked);
      if (isEvChecked) {
        gwDataCheckedCache.set(eid, { checked: true, expiresAt: Infinity });
      }
      if (eid === gw) {
        targetChecked = isEvChecked;
      }
    }
    if (!targetChecked) {
      gwDataCheckedCache.set(gw, { checked: false, expiresAt: curMs + 120000 });
    }
    if (cache && edgeCacheKey) {
      const edgeTtl = targetChecked ? 86400 : 120;
      const cacheResp = new Response(JSON.stringify({ checked: targetChecked }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${edgeTtl}, s-maxage=${edgeTtl}`,
        },
      });
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(cache.put(edgeCacheKey, cacheResp).catch(() => {}));
      } else {
        await cache.put(edgeCacheKey, cacheResp).catch(() => {});
      }
    }
    return targetChecked;
  });
}

async function resolveCurrentFplGw(requestUrl, cache, ctx) {
  const nowMs = Date.now();
  if (Number.isInteger(currentGwCache.gw) && currentGwCache.gw >= 1 && currentGwCache.gw <= 38 && nowMs < currentGwCache.expiresAt) {
    return currentGwCache.gw;
  }

  let edgeCacheKey = null;
  if (cache && requestUrl) {
    try {
      const edgeUrl = new URL('/__internal/current-fpl-gw', requestUrl);
      edgeCacheKey = new Request(edgeUrl.toString(), { method: 'GET' });
      const edgeHit = await cache.match(edgeCacheKey);
      if (edgeHit) {
        const parsedHit = await edgeHit.json().catch(() => null);
        const edgeGw = Number(parsedHit && parsedHit.gw);
        if (Number.isInteger(edgeGw) && edgeGw >= 1 && edgeGw <= 38) {
          currentGwCache = { gw: edgeGw, expiresAt: nowMs + 300000 };
          return edgeGw;
        }
      }
    } catch (_) {}
  }

  return await runSingleflight('bootstrap_current_gw', async () => {
    const innerNow = Date.now();
    if (Number.isInteger(currentGwCache.gw) && currentGwCache.gw >= 1 && currentGwCache.gw <= 38 && innerNow < currentGwCache.expiresAt) {
      return currentGwCache.gw;
    }

    const bsResp = await fetchUpstreamWithTimeout(
      'https://fantasy.premierleague.com/api/bootstrap-static/',
      { headers: FPL_HEADERS, cf: { cacheTtl: 300, cacheEverything: true } },
      3500
    ).catch(() => null);

    if (bsResp && bsResp.ok) {
      const events = await extractEventsArrayFromBootstrapStream(bsResp).catch(() => []);
      const arr = Array.isArray(events) ? events : [];
      let currentId = 0;
      let highestFinishedId = 0;
      let lowestNextId = 0;
      for (let i = 0; i < arr.length; i += 1) {
        const ev = arr[i];
        if (!ev) continue;
        const eid = Number(ev.id);
        if (!Number.isInteger(eid) || eid < 1 || eid > 38) continue;
        if (ev.is_current === true) {
          currentId = eid;
          break;
        }
        if (ev.finished === true && eid > highestFinishedId) {
          highestFinishedId = eid;
        }
        if (ev.is_next === true && (lowestNextId === 0 || eid < lowestNextId)) {
          lowestNextId = eid;
        }
      }
      const resolvedGw = currentId || highestFinishedId || lowestNextId;
      if (Number.isInteger(resolvedGw) && resolvedGw >= 1 && resolvedGw <= 38) {
        currentGwCache = { gw: resolvedGw, expiresAt: Date.now() + 300000 };
        if (cache && edgeCacheKey) {
          const cacheResp = new Response(JSON.stringify({ gw: resolvedGw }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=300, s-maxage=300',
            },
          });
          if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(cache.put(edgeCacheKey, cacheResp).catch(() => {}));
          } else {
            await cache.put(edgeCacheKey, cacheResp).catch(() => {});
          }
        }
        return resolvedGw;
      }
    }

    if (Number.isInteger(currentGwCache.gw) && currentGwCache.gw >= 1 && currentGwCache.gw <= 38) {
      return currentGwCache.gw;
    }
    return 1;
  });
}

function writeStaleKvSnapshot(env, ctx, kvKey, payloadStr, minIntervalMs = 600000) {
  if (!env || !env.ANALYTICS_KV || !kvKey || typeof payloadStr !== 'string') return;
  const nowMs = Date.now();
  const prevTs = staleKvWriteTsMap.get(kvKey) || 0;
  if ((nowMs - prevTs) < minIntervalMs) return;
  staleKvWriteTsMap.set(kvKey, nowMs);
  if (staleKvWriteTsMap.size > 400) {
    const oldestKey = staleKvWriteTsMap.keys().next().value;
    if (oldestKey) staleKvWriteTsMap.delete(oldestKey);
  }
  const putPromise = env.ANALYTICS_KV.put(kvKey, payloadStr, { expirationTtl: 86400 }).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(putPromise);
  }
}

async function readStaleKvSnapshot(env, kvKey) {
  if (!env || !env.ANALYTICS_KV || !kvKey) return null;
  try {
    return await env.ANALYTICS_KV.get(kvKey);
  } catch (_) {
    return null;
  }
}

async function storeOrderSlip(env, orderId, slipDataUrl) {
  const cleanSlip = String(slipDataUrl || '').trim();
  if (!SLIP_DATA_URL_RE.test(cleanSlip)) return '';
  if (env && env.SLIPS_R2 && typeof env.SLIPS_R2.put === 'function') {
    const r2Key = `slips/${orderId}/${crypto.randomUUID()}`;
    await env.SLIPS_R2.put(r2Key, cleanSlip, {
      httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    });
    return `r2:${r2Key}`;
  }
  return cleanSlip;
}

async function loadOrderSlip(env, rawStoredVal) {
  const s = String(rawStoredVal || '').trim();
  if (!s) return null;
  if (s.startsWith('r2:')) {
    if (!env || !env.SLIPS_R2 || typeof env.SLIPS_R2.get !== 'function') return null;
    try {
      const obj = await env.SLIPS_R2.get(s.slice(3));
      if (!obj) return null;
      const txt = (await obj.text()).trim();
      return SLIP_DATA_URL_RE.test(txt) ? txt : null;
    } catch (_) {
      return null;
    }
  }
  return SLIP_DATA_URL_RE.test(s) ? s : null;
}

async function deleteOrderSlip(env, rawStoredVal) {
  const s = String(rawStoredVal || '').trim();
  if (s.startsWith('r2:') && env && env.SLIPS_R2 && typeof env.SLIPS_R2.delete === 'function') {
    await env.SLIPS_R2.delete(s.slice(3)).catch(() => {});
  }
}

async function runScheduledMaintenance(env, ctx) {
  const summary = {
    telemetry_pruned: 0,
    sessions_pruned: 0,
    orders_expired_pruned: 0,
    slips_cleared: 0,
    sync_health_status: 'unknown',
    sync_alert_sent: false,
  };
  const now = new Date();
  const nowIso = now.toISOString();
  if (env && env.DB) {
    try {
      const cutoff30d = getIctNowParts(new Date(now.getTime() - 30 * 86400000)).date;
      const tRes = await env.DB.prepare(`
        DELETE FROM telemetry_counters WHERE date < ? AND date != '9999-12-31' AND metric NOT LIKE 'lifetime:%'
      `).bind(cutoff30d).run();
      summary.telemetry_pruned = (tRes && tRes.meta && Number(tRes.meta.changes)) || 0;
    } catch (e) {
      console.warn('Scheduled telemetry prune error:', e);
    }
    try {
      const sRes1 = await env.DB.prepare('DELETE FROM admin_sessions WHERE revoked_at IS NOT NULL').run();
      const sRes2 = await env.DB.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').bind(nowIso).run();
      summary.sessions_pruned =
        ((sRes1 && sRes1.meta && Number(sRes1.meta.changes)) || 0) +
        ((sRes2 && sRes2.meta && Number(sRes2.meta.changes)) || 0);
    } catch (_) {}
    try {
      const mgApi = await loadMinigameApi();
      await mgApi.ensureMinigameTables(env.DB);
      await env.DB.prepare('DELETE FROM league_admin_sessions WHERE revoked_at IS NOT NULL').run();
      await env.DB.prepare('DELETE FROM league_admin_sessions WHERE expires_at < ?').bind(nowIso).run();
      const staleLockoutCutoff = new Date(now.getTime() - 24 * 3600000).toISOString().replace('T', ' ').slice(0, 19);
      await env.DB.prepare('DELETE FROM league_admin_login_lockouts WHERE locked_until IS NOT NULL AND locked_until < ?').bind(nowIso).run();
      await env.DB.prepare('DELETE FROM league_admin_login_lockouts WHERE locked_until IS NULL AND updated_at < ?').bind(staleLockoutCutoff).run();
    } catch (_) {}
    try {
      await ensureLeagueOrdersTable(env.DB);
      summary.orders_expired_pruned = await pruneExpiredOrdersToStats(env.DB, nowIso, env);
    } catch (_) {}
    try {
      await ensureRateLimitTable(env.DB);
      await env.DB.prepare('DELETE FROM rate_limit_buckets WHERE expires_at < ?').bind(nowIso).run();
    } catch (_) {}
    try {
      if (env.SLIPS_R2 && typeof env.SLIPS_R2.delete === 'function') {
        const oldR2 = await env.DB.prepare(`
          SELECT order_id, slip_data_url FROM league_orders
          WHERE slip_data_url LIKE 'r2:%'
            AND status IN ('live', 'rejected', 'expired')
            AND datetime(COALESCE(verified_at, updated_at, created_at)) < datetime('now', '-30 days')
          LIMIT 15
        `).all().catch(() => null);
        if (oldR2 && Array.isArray(oldR2.results) && oldR2.results.length > 0) {
          await Promise.all(oldR2.results.map(r => (r && r.slip_data_url ? deleteOrderSlip(env, r.slip_data_url) : Promise.resolve())));
          const updStmts = oldR2.results
            .filter(r => r && r.order_id)
            .map(r => env.DB.prepare('UPDATE league_orders SET slip_data_url = NULL, slip_uploaded_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?').bind(r.order_id));
          if (updStmts.length > 0) {
            await env.DB.batch(updStmts).catch(() => {});
            summary.slips_cleared += updStmts.length;
          }
        }
      }
      const slRes = await env.DB.prepare(`
        UPDATE league_orders
        SET slip_data_url = NULL, slip_uploaded_at = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE slip_data_url IS NOT NULL AND slip_data_url != '' AND slip_data_url NOT LIKE 'r2:%'
          AND status IN ('live', 'rejected', 'expired')
          AND datetime(COALESCE(verified_at, updated_at, created_at)) < datetime('now', '-30 days')
      `).run();
      summary.slips_cleared += (slRes && slRes.meta && Number(slRes.meta.changes)) || 0;
    } catch (_) {}
  }

  try {
    const ghCfg = resolveGitHubSyncConfig(env);
    const siteOrigin = resolvePublicSiteOrigin(env);
    const isStagingLocal = Boolean(env && env.ENVIRONMENT === 'staging' && isLocalOrigin(siteOrigin));
    const summaryUrls = isStagingLocal
      ? [`${siteOrigin}/data/admin_summary.json?t=${Date.now()}`, `https://raw.githubusercontent.com/${ghCfg.safeRepo}/${ghCfg.safeBranch}/data/admin_summary.json?t=${Date.now()}`]
      : [`https://raw.githubusercontent.com/${ghCfg.safeRepo}/${ghCfg.safeBranch}/data/admin_summary.json?t=${Date.now()}`];
    let adminSummaryJson = null;
    for (const sUrl of summaryUrls) {
      try {
        const sResp = await fetchUpstreamWithTimeout(sUrl, {
          headers: { 'User-Agent': 'FPLSaWaDiKa-Cron/1.0' },
          cf: { cacheTtl: 0, cacheEverything: false },
        }, 5000);
        if (sResp && sResp.ok) {
          adminSummaryJson = await sResp.json();
          if (adminSummaryJson && adminSummaryJson.last_sync_iso) break;
        } else if (sResp && sResp.body) {
          await sResp.body.cancel().catch(() => {});
        }
      } catch (_) {}
    }
    if (adminSummaryJson && adminSummaryJson.season_finished === true) {
      summary.sync_health_status = 'off_season';
    } else if (adminSummaryJson && adminSummaryJson.last_sync_iso) {
      const health = computeSyncHealth(adminSummaryJson.last_sync_iso, now, true);
      summary.sync_health_status = health.status;
      if ((health.status === 'stale' || health.status === 'incident') && env && env.ADMIN_NOTIFY_EMAIL) {
        let shouldSendAlert = true;
        const alertKey = 'alert:sync_health:last_sent';
        if (env.ANALYTICS_KV) {
          try {
            const lastAlertRaw = await env.ANALYTICS_KV.get(alertKey);
            const lastAlertTs = Number(lastAlertRaw || 0);
            if (lastAlertTs > 0 && (Date.now() - lastAlertTs) < 6 * 3600000) {
              shouldSendAlert = false;
            }
          } catch (_) {}
        }
        if (shouldSendAlert) {
          const safeStatus = escapeHtmlEmail(String(health.status).toUpperCase());
          const safeLastIso = escapeHtmlEmail(String(adminSummaryJson.last_sync_iso));
          const ageTxt = `${health.age_minutes}m`;
          const emailRes = await sendTransactionalEmail(env, {
            to: env.ADMIN_NOTIFY_EMAIL,
            subject: `[SYNC ALERT] FPLSaWaDiKa Sync ${String(health.status).toUpperCase()} (${ageTxt} ago)`,
            text: `FPLSaWaDiKa scheduled health check detected ${health.status.toUpperCase()} sync status.\nLast Sync ISO: ${adminSummaryJson.last_sync_iso}\nAge: ${ageTxt}\nCheck https://admin.fplsawadika.com/#sec-monitor or GitHub Actions.`,
            html: `<p><strong>FPLSaWaDiKa Sync Health Alert:</strong> <code>${safeStatus}</code></p><p>Last Sync: <code>${safeLastIso}</code> (${escapeHtmlEmail(ageTxt)} ago)</p><p><a href="https://admin.fplsawadika.com/#sec-monitor">Open Admin Monitor →</a></p>`,
          });
          if (emailRes && emailRes.sent) {
            if (env.ANALYTICS_KV) {
              await env.ANALYTICS_KV.put(alertKey, String(Date.now()), { expirationTtl: 6 * 3600 }).catch(() => {});
            }
            summary.sync_alert_sent = true;
          }
        }
      }
    }
  } catch (e) {
    console.warn('Scheduled sync health check error:', e);
  }
  console.log(JSON.stringify({ event: 'scheduled_maintenance', ...summary }));
  return summary;
}

export default {
  async scheduled(controller, env, ctx) {
    const cronExpr = (controller && typeof controller.cron === 'string') ? controller.cron.trim() : '';
    const isMaintenanceCron = cronExpr === '7 20 * * *' || cronExpr === '0 20 * * *';
    const task = isMaintenanceCron
      ? runScheduledMaintenance(env, ctx)
      : runSyncWakeupCheck(env, ctx, { trigger: 'cron', cron: cronExpr || '*/15 * * * *' });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },

  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      const optUrl = new URL(request.url);
      const optPath = optUrl.pathname.replace(/\/+$/, '') || '/';
      if (optPath.startsWith('/api/league-admin/')) {
        const mgApi = await loadMinigameApi();
        const headers = mgApi.buildLeagueAdminCorsHeaders(request, env, {
          isOrderOriginAllowed,
          resolvePublicSiteOrigin,
          SHARED_SECURITY_HEADERS,
        });
        return new Response(null, { status: 204, headers });
      }
      const headers = optPath.startsWith('/api/public/orders')
        ? buildOrderCorsHeaders(request, env)
        : CORS_HEADERS;
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const colo = (request.cf && request.cf.colo) ? request.cf.colo : 'EDGE';
    const WORKERS_DEV_READ_ONLY_PATHS = new Set(['/', '/live', '/picks', '/api/picks', '/standings', '/fixtures', '/health', '/api/health']);
    if ((!env || env.ENVIRONMENT !== 'staging') && url.hostname.endsWith('.workers.dev') && !WORKERS_DEV_READ_ONLY_PATHS.has(path)) {
      return new Response(JSON.stringify({ error: 'Forbidden on workers.dev host' }), {
        status: 403,
        headers: {
          ...SHARED_SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
    const isAdminPath =
      path === '/admin' ||
      path.startsWith('/admin/') ||
      path === '/api/admin' ||
      path.startsWith('/api/admin/') ||
      path === '/login' ||
      path === '/logout';
    const isProdNonAdminHost =
      (!env || env.ENVIRONMENT !== 'staging') &&
      url.hostname !== 'admin.fplsawadika.com';
    if (isProdNonAdminHost && isAdminPath) {
      return new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: {
          ...SHARED_SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
    const isAdminDomain =
      url.hostname === 'admin.fplsawadika.com' ||
      (Boolean(env && env.ENVIRONMENT === 'staging') && isAdminPath);

    // ==========================================
    // Telemetry Beacon Handler (Validated + Rate-Guarded)
    // ==========================================
    if (path === '/api/telemetry/event' || path === '/telemetry/event') {
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      const reqOrigin = request.headers.get('origin');
      if (isLocalOrigin(reqOrigin) && (!env || env.ENVIRONMENT !== 'staging')) {
        return new Response(JSON.stringify({ ok: true, ignored: 'local' }), {
          status: 202,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      if (!isTelemetryOriginAllowed(reqOrigin, env)) {
        return new Response(JSON.stringify({ ok: false, error: 'Origin not allowed' }), {
          status: 403,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      const userAgent = request.headers.get('user-agent') || '';
      if (isAutomatedTelemetryUa(userAgent)) {
        return new Response(JSON.stringify({ ok: true, ignored: 'bot' }), {
          status: 202,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }

      try {
        const bodyRes = await readBodyWithByteLimit(request, TELEMETRY_MAX_BODY_BYTES);
        if (!bodyRes.ok) {
          return new Response(JSON.stringify({ ok: false, error: bodyRes.status === 413 ? 'Payload too large' : 'Invalid payload size' }), {
            status: bodyRes.status,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
          });
        }
        const rawText = bodyRes.text;

        let eventData = null;
        try {
          eventData = JSON.parse(rawText);
        } catch (_) {
          return new Response(JSON.stringify({ ok: false, error: 'Malformed JSON' }), {
            status: 400,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
          });
        }

        if (!eventData || typeof eventData !== 'object' || !TELEMETRY_ALLOWED_TYPES.has(eventData.type)) {
          return new Response(JSON.stringify({ ok: false, error: 'Unsupported event type' }), {
            status: 400,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
          });
        }

        if (!(await allowIpRateLimit(request, 'telemetry', TELEMETRY_RATE_LIMIT_PER_MIN, ctx))) {
          return new Response(JSON.stringify({ ok: true, throttled: true }), {
            status: 202,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
          });
        }

        const isLine = /Line\//i.test(userAgent);
        const isFb = /FB_IAB|FBAV/i.test(userAgent);
        const isSafari = /safari/i.test(userAgent) && !/chrome|crios|crmo/i.test(userAgent);
        const isChrome = /chrome|crios|crmo/i.test(userAgent);
        const browser = isLine ? 'line' : (isFb ? 'fb' : (isSafari ? 'safari' : (isChrome ? 'chrome' : 'other')));

        const isTabletUa = /ipad|tablet/i.test(userAgent);
        const isMobileUa = !isTabletUa && /mobile|iphone|ipod|android/i.test(userAgent);
        const rawDeviceHint = typeof eventData.device_hint === 'string' ? eventData.device_hint.trim().toLowerCase() : '';
        const device = (rawDeviceHint === 'mobile' || rawDeviceHint === 'tablet' || rawDeviceHint === 'desktop')
          ? rawDeviceHint
          : (isTabletUa ? 'tablet' : (isMobileUa ? 'mobile' : 'desktop'));
        const rawLang = typeof eventData.lang === 'string' ? eventData.lang.trim().toLowerCase() : '';
        const trackedLang = (rawLang === 'th' || rawLang === 'en') ? rawLang : '';

        const rawCity = (request.cf && request.cf.city) ? String(request.cf.city) : 'Bangkok';
        const city = rawCity.replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 40) || 'Bangkok';

        if (env && (env.DB || env.ANALYTICS_KV) && ctx && ctx.waitUntil) {
          ctx.waitUntil((async () => {
            try {
              const { date: today, hour } = getIctNowParts();
              const pfx = `telem:${today}`;
              const isViewEvent = eventData.type === 'page_view' || eventData.type === 'league_view' || eventData.type === 'landing_view';

              const increments = [];
              if (eventData.type === 'page_view') {
                // Lifetime cumulative site views + 30-min deduplicated session counters (exempt lifetime from 30-day pruning)
                increments.push(
                  { metric: 'lifetime:total_views', date: '9999-12-31', amount: 1 },
                  { metric: `${pfx}:uniq_visits`, date: today, amount: 1 },
                  { metric: `${pfx}:uniq:h:${hour}`, date: today, amount: 1 },
                  { metric: `${pfx}:uniq:dev:${device}`, date: today, amount: 1 }
                );
              }
              if (isViewEvent) {
                increments.push(
                  { metric: `${pfx}:total_visits`, date: today, amount: 1 },
                  { metric: `${pfx}:src:${browser}`, date: today, amount: 1 },
                  { metric: `${pfx}:dev:${device}`, date: today, amount: 1 },
                  { metric: `${pfx}:city:${city}`, date: today, amount: 1 }
                );
              }
              if (isViewEvent && trackedLang) {
                increments.push({ metric: `${pfx}:lang:${trackedLang}`, date: today, amount: 1 });
              }

              // League Views & Dwell Time Counter (numeric league IDs only; track landing page separately)
              const rawLeagueId = eventData.league_id !== undefined && eventData.league_id !== null
                ? String(eventData.league_id).trim()
                : '';
              const isLandingPage = rawLeagueId === 'landing'
                || eventData.type === 'landing_view'
                || eventData.path === '/'
                || eventData.path === '/index.html';
              const isNonLeaguePage = isLandingPage || rawLeagueId === '404' || eventData.path === '/404.html';
              if (isLandingPage && isViewEvent) {
                increments.push({ metric: `${pfx}:l:landing:views`, date: today, amount: 1 });
                increments.push({ metric: `${pfx}:l:landing:h:${hour}`, date: today, amount: 1 });
              }
              let targetLeague = '';
              if (!isNonLeaguePage && /^\d{1,12}$/.test(rawLeagueId)) {
                targetLeague = rawLeagueId;
              }
              if (!isNonLeaguePage && !targetLeague && typeof eventData.path === 'string') {
                const lm = eventData.path.match(/\/(\d{1,12})\/?/);
                if (lm) targetLeague = lm[1];
              }

              if (targetLeague) {
                if (eventData.type === 'page_view' || eventData.type === 'league_view') {
                  increments.push({ metric: `${pfx}:l:${targetLeague}:views`, date: today, amount: 1 });
                  increments.push({ metric: `${pfx}:l:${targetLeague}:h:${hour}`, date: today, amount: 1 });
                }

                if (eventData.type === 'dwell_time') {
                  const dur = parseInt(eventData.duration, 10);
                  if (dur >= 2 && dur <= 3600) {
                    increments.push({ metric: `${pfx}:l:${targetLeague}:dwell_sec`, date: today, amount: dur });
                    increments.push({ metric: `${pfx}:l:${targetLeague}:dwell_sess`, date: today, amount: 1 });
                  }
                  if (eventData.tabs && typeof eventData.tabs === 'object' && !Array.isArray(eventData.tabs)) {
                    const ALLOWED_TABS = new Set([
                      'gameweek-view', 'highlights-view', 'global-radar-view', 'competition-view',
                      'transfers-view', 'transfer-advisor-view', 'prizes-view', 'hall-of-fame-view',
                      'cup-view', 'rules-view', 'shi62-special-view', 'bramann-prediction-view',
                      'bramann-challenge-view', 'about-view',
                      'gameweek', 'highlights', 'global-radar', 'competition',
                      'transfers', 'transfer-advisor', 'prizes', 'hall-of-fame',
                      'cup', 'rules', 'shi62-special', 'bramann-prediction', 'bramann-challenge', 'about',
                    ]);
                    for (const [tabId, count] of Object.entries(eventData.tabs).slice(0, 15)) {
                      const cleanTab = String(tabId).trim();
                      if (!ALLOWED_TABS.has(cleanTab)) continue;
                      const tCount = Math.min(Math.max(parseInt(count, 10) || 1, 1), 50);
                      increments.push({ metric: `${pfx}:feat:tab:${cleanTab}`, date: today, amount: tCount });
                    }
                  }
                  if (eventData.pitch_opens) {
                    const pOpens = Math.min(Math.max(parseInt(eventData.pitch_opens, 10) || 1, 1), 100);
                    increments.push({ metric: `${pfx}:feat:pitch_opens`, date: today, amount: pOpens });
                  }
                }
              }

              // Team view counter (numeric entry IDs only)
              if (eventData.type === 'team_view' && eventData.target !== undefined && eventData.target !== null) {
                const cleanTarget = String(eventData.target).trim();
                if (/^\d{1,12}$/.test(cleanTarget)) {
                  increments.push({ metric: `${pfx}:team:${cleanTarget}`, date: today, amount: 1 });
                }
              }

              // Client-side error & API failure beacon (categorized allowlist only)
              if (eventData.type === 'client_error') {
                const rawCat = typeof eventData.category === 'string' ? eventData.category.trim().toLowerCase() : 'js_error';
                const errCat = TELEMETRY_ERROR_CATEGORIES.has(rawCat) ? rawCat : 'js_error';
                increments.push(
                  { metric: `${pfx}:err:client`, date: today, amount: 1 },
                  { metric: `${pfx}:err:client:h:${hour}`, date: today, amount: 1 },
                  { metric: `${pfx}:err:cat:${errCat}`, date: today, amount: 1 }
                );
              }

              if (increments.length === 0) {
                return;
              }

              await recordTelemetryIncrements(env, increments);
            } catch (err) {
              console.warn('Telemetry enrichment warning:', err);
            }
          })());
        }

        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'Telemetry processing error' }), {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
    }

    // ==========================================
    // Executive Admin Terminal Routing
    // ==========================================
    if (isAdminDomain) {
      if ((request.method === 'GET' || request.method === 'HEAD') && path === '/favicon.ico') {
        return new Response(null, {
          status: 204,
          headers: { ...SHARED_SECURITY_HEADERS, 'Cache-Control': 'public, max-age=86400' },
        });
      }
      if ((request.method === 'GET' || request.method === 'HEAD') && path === '/admin/styles.css') {
        const cssBody = request.method === 'HEAD' ? null : (await loadAdminStyles()).ADMIN_CSS;
        return new Response(cssBody, {
          status: 200,
          headers: {
            ...SHARED_SECURITY_HEADERS,
            'Content-Type': 'text/css; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
            'Cross-Origin-Resource-Policy': 'same-origin',
          },
        });
      }
      const {
        isRequestAuthenticated,
        renderDashboardHtml,
        renderLoginHtml,
        getSessionSigningSecret,
        getAllowedAdminEmail,
        createAdminSessionRecord,
        revokeAdminSessionRecord,
        verifyAdminPasskey,
        signAdminSession,
      } = await loadAdminModule();
      const isHttps = url.protocol === 'https:';
      const secureFlag = isHttps ? '; Secure' : '';
      const adminRedirectTarget = url.hostname === 'admin.fplsawadika.com' ? '/' : '/admin';

      // 1. Logout Handler (POST-only + Origin CSRF Check + Server-Side Session Revocation)
      if (path === '/logout' || path === '/admin/logout') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: { ...ADMIN_JSON_HEADERS, 'Allow': 'POST' },
          });
        }
        if (!isAdminMutationOriginAllowed(request, env, url)) {
          return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
            status: 403,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const cookieHdr = request.headers.get('Cookie') || '';
        const tokMatch = cookieHdr.match(/(?:^|;\s*)fpl_admin_auth=([^;]+)/);
        if (tokMatch && tokMatch[1] && env && env.DB) {
          const decodedTok = safeDecodeCookieComponent(tokMatch[1]);
          if (decodedTok) await revokeAdminSessionRecord(env.DB, decodedTok);
        }
        const hasAccessJwt = Boolean(request.headers.get('cf-access-jwt-assertion'));
        const logoutTarget = (isHttps && hasAccessJwt) ? '/cdn-cgi/access/logout' : adminRedirectTarget;
        return new Response(null, {
          status: 302,
          headers: {
            ...SHARED_SECURITY_HEADERS,
            'Cache-Control': 'no-store, private',
            'Location': logoutTarget,
            'Set-Cookie': `fpl_admin_auth=; Path=/; Max-Age=0; HttpOnly${secureFlag}; SameSite=Strict`,
            'Clear-Site-Data': '"cookies", "storage", "cache"',
          },
        });
      }

      // 2. Login Form Submission Handler (Origin Check + Fail-Closed Rate Limit + D1 Session)
      if (request.method === 'POST' && (path === '/login' || path === '/admin/login')) {
        if (!isAdminMutationOriginAllowed(request, env, url)) {
          return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
            status: 403,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (!(await allowIpRateLimit(request, 'admin-login', LOGIN_RATE_LIMIT_PER_MIN, ctx, true, env))) {
          const n = generateCspNonce();
          return new Response(
            renderLoginHtml('พยายามเข้าสู่ระบบบ่อยเกินไป กรุณารอ 1 นาทีแล้วลองใหม่อีกครั้ง', n),
            {
              status: 429,
              headers: { ...buildAdminHtmlHeaders(n), 'Retry-After': '60' },
            }
          );
        }

        const signingSecret = await getSessionSigningSecret(env);
        if (!signingSecret) {
          const n = generateCspNonce();
          return new Response(
            renderLoginHtml('ระบบยังไม่พร้อมใช้งาน: กรุณาตั้งค่า ADMIN_SECRET_KEY บน Cloudflare Worker Secrets', n),
            { status: 503, headers: buildAdminHtmlHeaders(n) }
          );
        }

        let passkey = '';
        try {
          const loginBody = await readBodyWithByteLimit(request, 4096);
          if (loginBody.ok) {
            const contentType = request.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
              const body = JSON.parse(loginBody.text);
              const raw = body && (body.passkey ?? body.token);
              passkey = typeof raw === 'string' ? raw.trim() : '';
            } else {
              const params = new URLSearchParams(loginBody.text);
              const raw = params.get('passkey') ?? params.get('token');
              passkey = typeof raw === 'string' ? raw.trim() : '';
            }
          } else if (loginBody.status === 413) {
            const n = generateCspNonce();
            return new Response(renderLoginHtml('ขนาดคำขอใหญ่เกินกำหนด', n), {
              status: 413,
              headers: buildAdminHtmlHeaders(n),
            });
          }
        } catch (_) {}

        if (await verifyAdminPasskey(passkey, env)) {
          try {
            const adminIdentity = getAllowedAdminEmail(env);
            const { sessionId } = await createAdminSessionRecord(env && env.DB, adminIdentity, 86400);
            const sessionToken = await signAdminSession(signingSecret, 86400, sessionId);
            return new Response(null, {
              status: 302,
              headers: {
                ...SHARED_SECURITY_HEADERS,
                'Cache-Control': 'no-store, private',
                'Location': adminRedirectTarget,
                'Set-Cookie': `fpl_admin_auth=${encodeURIComponent(sessionToken)}; Path=/; Max-Age=86400; HttpOnly${secureFlag}; SameSite=Strict`,
              },
            });
          } catch (loginErr) {
            console.warn('Admin login session creation error:', loginErr);
            const errNonce = generateCspNonce();
            return new Response(renderLoginHtml('ไม่สามารถสร้างเซสชันชั่วคราวได้ กรุณาลองใหม่อีกครั้ง', errNonce), {
              status: 503,
              headers: buildAdminHtmlHeaders(errNonce),
            });
          }
        }

        const failNonce = generateCspNonce();
        return new Response(renderLoginHtml('รหัสผ่านไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง', failNonce), {
          status: 401,
          headers: buildAdminHtmlHeaders(failNonce),
        });
      }

      // 3. Authenticate Session (Verified Zero Trust JWT or Signed Cookie)
      const auth = await isRequestAuthenticated(request, env);
      if (!auth.authenticated) {
        if (path === '/api/admin' || path.startsWith('/api/admin/')) {
          return new Response(
            JSON.stringify({ success: false, error: 'Unauthorized', code: 'session_expired' }),
            { status: 401, headers: ADMIN_JSON_HEADERS }
          );
        }
        const unauthNonce = generateCspNonce();
        return new Response(renderLoginHtml('', unauthNonce), {
          status: 401,
          headers: buildAdminHtmlHeaders(unauthNonce),
        });
      }

      if (request.method !== 'GET' && request.method !== 'HEAD' && !isAdminMutationOriginAllowed(request, env, url)) {
        return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
          status: 403,
          headers: ADMIN_JSON_HEADERS,
        });
      }

      // 4. Authenticated API Actions
      if (path === '/api/admin/flush-cache') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const flushBodyRes = await readBodyWithByteLimit(request, 8192);
        if (flushBodyRes.status === 413) {
          return new Response(JSON.stringify({ success: false, error: 'Payload too large' }), {
            status: 413,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        let bodyPayload = {};
        if (flushBodyRes.ok) {
          try { bodyPayload = JSON.parse(flushBodyRes.text); } catch (_) { bodyPayload = {}; }
        }
        let targetGw = Number(bodyPayload && bodyPayload.gw);
        let tier2Leagues = Array.isArray(bodyPayload && bodyPayload.leagues)
          ? bodyPayload.leagues.map((id) => String(id).trim()).filter((id) => /^[0-9]{1,12}$/.test(id))
          : [];

        const isLocalReq = isLocalOrigin(url.origin);
        if (!Number.isInteger(targetGw) || targetGw < 1 || targetGw > 38 || tier2Leagues.length === 0) {
          const siteOrigin = resolvePublicSiteOrigin(env);
          const ghCfg = resolveGitHubSyncConfig(env);
          const sumCandidates = (env && env.ENVIRONMENT === 'staging' && isLocalOrigin(siteOrigin))
            ? [`${siteOrigin}/data/admin_summary.json`, `https://raw.githubusercontent.com/${ghCfg.safeRepo}/${ghCfg.safeBranch}/data/admin_summary.json`]
            : [`https://raw.githubusercontent.com/${ghCfg.safeRepo}/${ghCfg.safeBranch}/data/admin_summary.json`];
          for (const sumUrl of sumCandidates) {
            try {
              const sumResp = await fetchUpstreamWithTimeout(
                sumUrl,
                { headers: { Accept: 'application/json', 'User-Agent': 'FPLSaWaDiKa-Admin-Relay/2.0' } },
                4000
              );
              if (sumResp && sumResp.ok) {
                const sumJson = await sumResp.json();
                if (!Number.isInteger(targetGw) || targetGw < 1 || targetGw > 38) {
                  const parsedGw = Number(sumJson && sumJson.max_gw);
                  if (Number.isInteger(parsedGw) && parsedGw >= 1 && parsedGw <= 38) {
                    targetGw = parsedGw;
                  }
                }
                if (tier2Leagues.length === 0 && sumJson && sumJson.leagues && typeof sumJson.leagues === 'object') {
                  tier2Leagues = Object.entries(sumJson.leagues)
                    .filter(([, meta]) => Number(meta && meta.tier) === 2)
                    .map(([lid]) => String(lid).trim())
                    .filter((lid) => /^[0-9]{1,12}$/.test(lid));
                }
                break;
              } else if (sumResp && sumResp.body) {
                await sumResp.body.cancel().catch(() => {});
              }
            } catch (_) {}
          }
        }
        if (!Number.isInteger(targetGw) || targetGw < 1 || targetGw > 38) {
          try {
            const liveGw = await resolveCurrentFplGw(request.url, caches.default, ctx);
            if (Number.isInteger(liveGw) && liveGw >= 1 && liveGw <= 38) targetGw = liveGw;
          } catch (_) {}
        }
        if (!Number.isInteger(targetGw) || targetGw < 1 || targetGw > 38) {
          targetGw = 1;
        }
        if (tier2Leagues.length === 0) {
          try {
            const cfgFallback = await fetchLeaguesConfigJson(env);
            if (cfgFallback && typeof cfgFallback === 'object') {
              tier2Leagues = Object.entries(cfgFallback)
                .filter(([, meta]) => meta && Number(meta.tier) === 2)
                .map(([lid]) => String(lid).trim())
                .filter((lid) => /^[0-9]{1,12}$/.test(lid));
            }
          } catch (_) {}
        }

        const primaryOrigins = isLocalReq
          ? [url.origin]
          : ['https://api.fplsawadika.com'];
        const targetGws = Array.from(new Set([
          targetGw,
          Math.max(1, targetGw - 1),
        ]));
        const standingsBatches = [
          [1, 12], [13, 24], [25, 36], [37, 48], [49, 60],
          [61, 72], [73, 84], [85, 96], [97, 108],
        ];

        const rawUrls = [];
        for (const orig of primaryOrigins) {
          rawUrls.push(`${orig}/visitors`, `${orig}/api/visitors`, `${orig}/__internal/current-fpl-gw`);
          for (const gw of targetGws) {
            rawUrls.push(
              `${orig}/live?path=/live&gw=${gw}&slim=2`,
              `${orig}/live?path=/live&gw=${gw}&slim=1`,
              `${orig}/live?path=/live&gw=${gw}&slim=0`,
              `${orig}/?path=/&gw=${gw}&slim=2`,
              `${orig}/?path=/&gw=${gw}&slim=1`,
              `${orig}/?path=/&gw=${gw}&slim=0`,
              `${orig}/fixtures?path=/fixtures&gw=${gw}&slim=0`,
              `${orig}/api/fixtures?path=/api/fixtures&gw=${gw}&slim=0`,
              `${orig}/__internal/gw-data-checked?gw=${gw}`
            );
          }
          for (const t2Lid of tier2Leagues) {
            for (const [f, t] of standingsBatches) {
              rawUrls.push(`${orig}/standings?path=/standings&league=${t2Lid}&from=${f}&to=${t}`);
            }
          }
        }
        gwDataCheckedCache.clear();

        // Hard-cap Cache API deletes <= 44 so total subrequests stay safely below Workers Free 50-call limit
        const uniqueUrls = Array.from(new Set(rawUrls));
        const truncatedKeys = Math.max(0, uniqueUrls.length - 44);
        const keysToDelete = uniqueUrls.slice(0, 44);
        const cache = caches.default;
        const settled = await Promise.allSettled(
          keysToDelete.map((cacheUrl) => cache.delete(new Request(cacheUrl)))
        );
        let deletedCount = 0;
        let failedCount = 0;
        for (const res of settled) {
          if (res.status === 'fulfilled') {
            if (res.value) deletedCount += 1;
          } else {
            failedCount += 1;
          }
        }
        const ok = failedCount === 0;
        console.log(JSON.stringify({ event: 'admin_mutation', action: 'flush-cache', actor: auth.identity, deleted_keys: deletedCount, attempted_keys: keysToDelete.length, target_gws: targetGws }));
        return new Response(
          JSON.stringify({
            success: ok,
            deleted_keys: deletedCount,
            attempted_keys: keysToDelete.length,
            truncated_keys: truncatedKeys,
            failed_keys: failedCount,
            target_gws: targetGws,
            tier2_leagues: tier2Leagues,
            colo,
            scope: 'current_pop',
            flushed_scopes: ['/live', '/fixtures', '/standings', '/visitors'],
            picks_ttl_sec: 1800,
            message: ok
              ? `Edge cache flushed on ${colo} PoP (${deletedCount}/${keysToDelete.length} keys across GW ${targetGws.join(',')})`
              : `Edge cache partially failed on ${colo} PoP (${failedCount} delete errors out of ${keysToDelete.length})`,
          }),
          { status: ok ? 200 : 207, headers: ADMIN_JSON_HEADERS }
        );
      }

      // Manual GitHub Actions Auto-Sync Wakeup Trigger
      if (path === '/api/admin/trigger-sync') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const trgBodyRes = await readBodyWithByteLimit(request, 2048);
        if (trgBodyRes.status === 413) {
          return new Response(JSON.stringify({ success: false, error: 'Payload too large' }), {
            status: 413,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        let trgPayload = {};
        if (trgBodyRes.ok) {
          try { trgPayload = JSON.parse(trgBodyRes.text); } catch (_) { trgPayload = {}; }
        }
        if (env && env.ANALYTICS_KV && typeof env.ANALYTICS_KV.get === 'function') {
          try {
            const lockRaw = await env.ANALYTICS_KV.get(SYNC_WAKEUP_MANUAL_LOCK_KEY);
            if (lockRaw) {
              return new Response(JSON.stringify({
                success: false,
                dispatched: false,
                reason: 'rate_limited',
                error: 'Manual sync trigger is rate-limited to once per 60 seconds. Please wait a moment.',
              }), { status: 429, headers: ADMIN_JSON_HEADERS });
            }
          } catch (_) {}
        }
        const forceRebuild = !trgPayload || trgPayload.force_rebuild !== false;
        const result = await runSyncWakeupCheck(env, ctx, {
          trigger: 'admin_manual',
          forceManual: true,
          forceRebuild,
        });
        if (result.dispatched && env && env.ANALYTICS_KV && typeof env.ANALYTICS_KV.put === 'function') {
          await env.ANALYTICS_KV.put(SYNC_WAKEUP_MANUAL_LOCK_KEY, String(Date.now()), { expirationTtl: 60 }).catch(() => {});
        }
        console.log(JSON.stringify({ event: 'admin_mutation', action: 'trigger-sync', actor: auth.identity, ok: result.ok, dispatched: Boolean(result.dispatched), reason: result.reason || null }));
        const httpStatus = result.ok ? 200 : (result.reason === 'missing_token' ? 503 : 502);
        return new Response(JSON.stringify({ success: result.ok, ...result }), {
          status: httpStatus,
          headers: ADMIN_JSON_HEADERS,
        });
      }

      // One-Click Cloud League Onboarding via GitHub Actions (onboard_league.yml)
      if (path === '/api/admin/auto-onboard') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (!env || !env.DB) {
          return new Response(JSON.stringify({ success: false, error: 'Cloudflare D1 database binding (DB) is not available' }), {
            status: 503,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const onbBodyRes = await readBodyWithByteLimit(request, 12288);
        if (!onbBodyRes.ok) {
          return new Response(JSON.stringify({ success: false, error: onbBodyRes.error }), {
            status: onbBodyRes.status,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        let body = null;
        try { body = JSON.parse(onbBodyRes.text); } catch (_) { body = null; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const ghOnbCfg = resolveGitHubOnboardConfig(env);
        const oid = String(body.order_id || '').trim();
        const forceRedispatch = Boolean(body.force_redispatch === true);
        await ensureLeagueOrdersTable(env.DB);
        let orderRow = null;
        if (oid) {
          if (!/^FPL-[A-Z0-9-]{4,24}$/.test(oid)) {
            return new Response(JSON.stringify({ success: false, error: 'Invalid order_id' }), {
              status: 400,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          orderRow = await env.DB.prepare(
            'SELECT order_id, league_id, status, onboard_status FROM league_orders WHERE order_id = ?'
          ).bind(oid).first();
          if (!orderRow) {
            return new Response(JSON.stringify({ success: false, error: 'Order not found' }), {
              status: 404,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          if (!['paid', 'slip_submitted', 'quote_requested', 'live'].includes(String(orderRow.status || ''))) {
            return new Response(JSON.stringify({ success: false, error: `Cannot auto-onboard from order status "${orderRow.status}"` }), {
              status: 409,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          if (orderRow.status === 'slip_submitted' && body.confirm_unverified !== true) {
            return new Response(JSON.stringify({
              success: false,
              code: 'payment_not_verified',
              error: `Payment for ${oid} is not confirmed yet. Confirm the payment first, or send confirm_unverified to launch before the payment check.`,
            }), { status: 409, headers: ADMIN_JSON_HEADERS });
          }
          if (String(orderRow.onboard_status || '').startsWith('dispatched:') && !forceRedispatch) {
            return new Response(JSON.stringify({
              success: false,
              code: 'already_dispatched',
              workflow_url: ghOnbCfg.workflowUrl,
              error: `Cloud onboarding is already in progress for ${oid}. Wait for GitHub Actions to finish or retry with force_redispatch.`,
            }), { status: 409, headers: ADMIN_JSON_HEADERS });
          }
        }
        const cleanParams = sanitizeCloudOnboardParams(body.params || body, orderRow ? orderRow.league_id : '');
        if (!cleanParams) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid numeric league_id in params' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const liveCfgMap = await fetchLeaguesConfigJson(env);
        if (isShowcaseLeague(cleanParams.league_id, liveCfgMap)) {
          return new Response(JSON.stringify({
            success: false,
            dispatched: false,
            code: 'showcase_protected',
            error: `League ${cleanParams.league_id} is a protected Showcase Demo league and cannot be overwritten via Cloud Auto-Onboard. Manage Showcase leagues via CLI (--allow-showcase-write / --remove-league) or Season Rollover.`,
          }), { status: 403, headers: ADMIN_JSON_HEADERS });
        }
        if (!ghOnbCfg.token) {
          return new Response(JSON.stringify({
            success: false,
            dispatched: false,
            reason: 'missing_token',
            workflow_url: ghOnbCfg.workflowUrl,
            error: 'GITHUB_DISPATCH_TOKEN secret is not configured on Cloudflare Worker.',
          }), { status: 503, headers: ADMIN_JSON_HEADERS });
        }
        const nonce = generateAccessToken().slice(0, 24);
        const dispatchUrl = `https://api.github.com/repos/${ghOnbCfg.safeRepo}/actions/workflows/${ghOnbCfg.safeWorkflow}/dispatches`;
        const ghHeaders = {
          'Authorization': `Bearer ${ghOnbCfg.token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'FPLSaWaDiKa-Worker-AutoOnboard/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        };
        try {
          const dispResp = await fetchUpstreamWithTimeout(dispatchUrl, {
            method: 'POST',
            headers: ghHeaders,
            body: JSON.stringify({
              ref: ghOnbCfg.safeBranch,
              inputs: {
                order_id: oid,
                league_id: cleanParams.league_id,
                nonce: oid ? nonce : '',
                params_json: JSON.stringify(cleanParams),
              },
            }),
          }, 6000);
          if (!dispResp || (dispResp.status !== 204 && !dispResp.ok)) {
            const errTxt = await readBoundedText(dispResp, 320);
            const stCode = dispResp ? dispResp.status : 502;
            return new Response(JSON.stringify({
              success: false,
              dispatched: false,
              reason: 'github_error',
              workflow_url: ghOnbCfg.workflowUrl,
              error: `GitHub HTTP ${stCode}${errTxt ? `: ${errTxt}` : ''}`,
            }), { status: 502, headers: ADMIN_JSON_HEADERS });
          }
          if (dispResp.body) await dispResp.body.cancel().catch(() => {});
          const nextOnbStatus = oid ? `dispatched:${nonce}` : 'dispatched';
          if (oid) {
            await env.DB.prepare(
              'UPDATE league_orders SET onboard_status = ?, onboard_run_url = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?'
            ).bind(nextOnbStatus, ghOnbCfg.workflowUrl, oid).run().catch(() => {});
          }
          console.log(JSON.stringify({ event: 'admin_mutation', action: 'auto_onboard', actor: auth.identity, order_id: oid || null, league_id: cleanParams.league_id }));
          return new Response(JSON.stringify({
            success: true,
            dispatched: true,
            order_id: oid || null,
            league_id: cleanParams.league_id,
            onboard_status: nextOnbStatus,
            workflow_url: ghOnbCfg.workflowUrl,
          }), { status: 200, headers: ADMIN_JSON_HEADERS });
        } catch (err) {
          return new Response(JSON.stringify({
            success: false,
            dispatched: false,
            reason: 'github_error',
            workflow_url: ghOnbCfg.workflowUrl,
            error: (err && err.message) ? String(err.message).slice(0, 200) : 'GitHub dispatch network error',
          }), { status: 502, headers: ADMIN_JSON_HEADERS });
        }
      }

      // Telemetry Retention Management Endpoint (Prune rows older than 30 days)
      if (path === '/api/admin/prune-telemetry') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        let pruned = 0;
        let prunedSlips = 0;
        if (env && env.DB) {
          try {
            const cutoff30d = getIctNowParts(new Date(Date.now() - 30 * 86400000)).date;
            const res = await env.DB.prepare(`
              DELETE FROM telemetry_counters WHERE date < ? AND date != '9999-12-31' AND metric NOT LIKE 'lifetime:%'
            `).bind(cutoff30d).run();
            pruned = (res && res.meta && typeof res.meta.changes === 'number') ? res.meta.changes : 0;
            try {
              await ensureLeagueOrdersTable(env.DB);
              if (env.SLIPS_R2 && typeof env.SLIPS_R2.delete === 'function') {
                const oldR2 = await env.DB.prepare(`
                  SELECT order_id, slip_data_url FROM league_orders
                  WHERE slip_data_url LIKE 'r2:%'
                    AND status IN ('live', 'rejected', 'expired')
                    AND datetime(COALESCE(verified_at, updated_at, created_at)) < datetime('now', '-30 days')
                  LIMIT 30
                `).all().catch(() => null);
                if (oldR2 && Array.isArray(oldR2.results) && oldR2.results.length > 0) {
                  await Promise.all(oldR2.results.map(r => (r && r.slip_data_url ? deleteOrderSlip(env, r.slip_data_url) : Promise.resolve())));
                  const oldIds = oldR2.results.map(r => r && r.order_id).filter(Boolean);
                  if (oldIds.length > 0) {
                    const ph = oldIds.map(() => '?').join(',');
                    const clrRes = await env.DB.prepare(
                      `UPDATE league_orders SET slip_data_url = NULL, slip_uploaded_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE order_id IN (${ph})`
                    ).bind(...oldIds).run().catch(() => null);
                    prunedSlips += (clrRes && clrRes.meta && typeof clrRes.meta.changes === 'number') ? clrRes.meta.changes : oldIds.length;
                  }
                }
              }
              const slipRes = await env.DB.prepare(`
                UPDATE league_orders
                SET slip_data_url = NULL, slip_uploaded_at = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE slip_data_url IS NOT NULL AND slip_data_url != '' AND slip_data_url NOT LIKE 'r2:%'
                  AND status IN ('live', 'rejected', 'expired')
                  AND datetime(COALESCE(verified_at, updated_at, created_at)) < datetime('now', '-30 days')
              `).run();
              prunedSlips += (slipRes && slipRes.meta && typeof slipRes.meta.changes === 'number') ? slipRes.meta.changes : 0;
            } catch (_) {}
          } catch (e) {
            return new Response(
              JSON.stringify({ success: false, error: 'Failed to prune telemetry' }),
              { status: 500, headers: ADMIN_JSON_HEADERS }
            );
          }
        }
        console.log(JSON.stringify({ event: 'admin_mutation', action: 'prune-telemetry', actor: auth.identity, pruned_rows: pruned, pruned_slips: prunedSlips }));
        return new Response(
          JSON.stringify({ success: true, pruned_rows: pruned, pruned_slips: prunedSlips, message: `เคลียร์สถิติ D1 เก่ากว่า 30 วันสำเร็จ (${pruned} แถว, สลิป ${prunedSlips} รายการ)` }),
          { status: 200, headers: ADMIN_JSON_HEADERS }
        );
      }

      // Live Upstream FPL API Latency Diagnostic Endpoint
      if (path === '/api/admin/ping-upstream') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const tStart = Date.now();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        try {
          const upstreamResp = await fetch('https://fantasy.premierleague.com/api/event-status/', {
            headers: FPL_HEADERS,
            signal: ctrl.signal,
            cf: { cacheTtl: 0, cacheEverything: false },
          });
          clearTimeout(timer);
          if (upstreamResp && upstreamResp.body) {
            await upstreamResp.body.cancel().catch(() => {});
          }
          const latencyMs = Math.max(1, Date.now() - tStart);
          return new Response(
            JSON.stringify({
              success: upstreamResp.ok,
              upstream_status: upstreamResp.status,
              upstream_latency_ms: latencyMs,
              message: upstreamResp.ok
                ? `FPL Upstream API ตอบกลับปกติใน ${latencyMs} ms (HTTP ${upstreamResp.status})`
                : `FPL Upstream API ตอบกลับสถานะ HTTP ${upstreamResp.status} (${latencyMs} ms)`,
            }),
            { status: 200, headers: ADMIN_JSON_HEADERS }
          );
        } catch (err) {
          clearTimeout(timer);
          const latencyMs = Math.max(1, Date.now() - tStart);
          return new Response(
            JSON.stringify({
              success: false,
              upstream_status: 502,
              upstream_latency_ms: latencyMs,
              message: `ไม่สามารถติดต่อ FPL Upstream API ได้: ${err.message}`,
            }),
            { status: 502, headers: ADMIN_JSON_HEADERS }
          );
        }
      }

      // Live Customer League Inspector for Concierge Onboarding Wizard
      if (path === '/api/admin/inspect-league') {
        if (request.method !== 'GET') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const lid = (url.searchParams.get('id') || '').trim();
        if (!/^\d{1,12}$/.test(lid)) {
          return new Response(
            JSON.stringify({ success: false, error: 'Invalid FPL League ID. Expected digits only.' }),
            { status: 400, headers: ADMIN_JSON_HEADERS }
          );
        }
        const ctrl = new AbortController();
        const inspectStartMs = Date.now();
        const timer = setTimeout(() => ctrl.abort(), 9000);
        try {
          const baseApi = `https://fantasy.premierleague.com/api/leagues-classic/${lid}/standings/?page_standings=1&page_new_entries=1`;
          const resp1 = await fetch(baseApi, {
            headers: FPL_HEADERS,
            signal: ctrl.signal,
            cf: { cacheTtl: 0, cacheEverything: false },
          });
          if (!resp1.ok) {
            clearTimeout(timer);
            if (resp1.body) await resp1.body.cancel().catch(() => {});
            return new Response(
              JSON.stringify({
                success: false,
                upstream_status: resp1.status,
                error: resp1.status === 404
                  ? `FPL League ${lid} not found`
                  : `FPL Upstream returned HTTP ${resp1.status}`,
              }),
              { status: resp1.status === 404 ? 404 : 502, headers: ADMIN_JSON_HEADERS }
            );
          }
          const page1 = await resp1.json();
          const leagueMeta = page1 && page1.league ? page1.league : {};
          const teamMap = new Map();
          const addRows = (rows) => {
            if (!Array.isArray(rows)) return;
            for (const row of rows) {
              const entryId = Number(row && row.entry);
              if (!entryId || teamMap.has(entryId)) continue;
              teamMap.set(entryId, {
                entry: entryId,
                entry_name: String(row.entry_name || ''),
                player_name: String(row.player_name || ''),
                rank: Number(row.rank || 0),
                total: Number(row.total || 0),
              });
            }
          };
          addRows(page1 && page1.standings && page1.standings.results);
          addRows(page1 && page1.new_entries && page1.new_entries.results);

          let hasMorePages = Boolean(
            (page1 && page1.standings && page1.standings.has_next) ||
            (page1 && page1.new_entries && page1.new_entries.has_next)
          );
          let pageWarning = false;
          let pagesFetched = 1;
          const MAX_INSPECT_PAGES = 15;
          for (let pageNum = 2; hasMorePages && pageNum <= MAX_INSPECT_PAGES && (Date.now() - inspectStartMs) < 6500; pageNum += 1) {
            const respNext = await fetch(
              `https://fantasy.premierleague.com/api/leagues-classic/${lid}/standings/?page_standings=${pageNum}&page_new_entries=${pageNum}`,
              {
                headers: FPL_HEADERS,
                signal: ctrl.signal,
                cf: { cacheTtl: 0, cacheEverything: false },
              }
            );
            if (!respNext.ok) {
              pageWarning = true;
              if (respNext.body) await respNext.body.cancel().catch(() => {});
              break;
            }
            const pageJson = await respNext.json();
            addRows(pageJson && pageJson.standings && pageJson.standings.results);
            addRows(pageJson && pageJson.new_entries && pageJson.new_entries.results);
            pagesFetched = pageNum;
            hasMorePages = Boolean(
              (pageJson && pageJson.standings && pageJson.standings.has_next) ||
              (pageJson && pageJson.new_entries && pageJson.new_entries.has_next)
            );
          }
          clearTimeout(timer);
          const teams = Array.from(teamMap.values());
          const teamCount = teams.length;
          return new Response(
            JSON.stringify({
              success: true,
              league: {
                id: lid,
                name: String(leagueMeta.name || `League ${lid}`),
                created: leagueMeta.created || null,
                admin_entry: leagueMeta.admin_entry || null,
              },
              team_count: teamCount,
              pages_fetched: pagesFetched,
              has_more_pages: hasMorePages,
              has_more_than_100: teamCount > 100 || hasMorePages,
              page2_warning: pageWarning,
              recommended_tier: teamCount > 30 ? 'custom_quote_or_tier2' : 'tier1_standard_or_custom',
              teams,
            }),
            { status: 200, headers: ADMIN_JSON_HEADERS }
          );
        } catch (err) {
          clearTimeout(timer);
          return new Response(
            JSON.stringify({ success: false, error: `Failed to inspect FPL League ${lid}: ${err.message}` }),
            { status: 502, headers: ADMIN_JSON_HEADERS }
          );
        }
      }

      // Private Customer Note Storage in Cloudflare D1 (never written to Git)
      if (path === '/api/admin/league-note') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (!env || !env.DB) {
          return new Response(JSON.stringify({ success: false, error: 'Cloudflare D1 database binding (DB) is not available' }), {
            status: 503,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const noteBodyRes = await readBodyWithByteLimit(request, 4096);
        if (!noteBodyRes.ok) {
          return new Response(JSON.stringify({ success: false, error: noteBodyRes.error }), {
            status: noteBodyRes.status,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        let body = null;
        try {
          body = JSON.parse(noteBodyRes.text);
        } catch (_) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const lid = String((body && body.league_id) || '').trim();
        if (!/^\d{1,12}$/.test(lid)) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid league_id (expected numeric digits)' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const rawNote = body && typeof body.note === 'string' ? body.note.trim() : '';
        if (rawNote.length > 500) {
          return new Response(JSON.stringify({ success: false, error: 'Note exceeds 500 character limit' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        try {
          await ensureAdminNotesTable(env.DB);
          if (!rawNote) {
            await env.DB.prepare('DELETE FROM league_admin_notes WHERE league_id = ?').bind(lid).run();
          } else {
            await env.DB.prepare(`
              INSERT INTO league_admin_notes (league_id, note, updated_at)
              VALUES (?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(league_id) DO UPDATE SET note = excluded.note, updated_at = CURRENT_TIMESTAMP
            `).bind(lid, rawNote).run();
          }
          console.log(JSON.stringify({ event: 'admin_mutation', action: 'league-note', actor: auth.identity, league_id: lid, cleared: !rawNote }));
          return new Response(
            JSON.stringify({
              success: true,
              league_id: lid,
              note: rawNote,
              source: 'd1',
              updated_at: new Date().toISOString(),
            }),
            { status: 200, headers: ADMIN_JSON_HEADERS }
          );
        } catch (err) {
          return new Response(
            JSON.stringify({ success: false, error: 'Failed to save D1 note' }),
            { status: 500, headers: ADMIN_JSON_HEADERS }
          );
        }
      }

      // Per-League Mini-Game Multi-Account Admin & Revision Management (/api/admin/league-admins)
      if (path === '/api/admin/league-admins') {
        const mgApi = await loadMinigameApi();
        return mgApi.handleSuperAdminLeagueAdmins(request, env, ctx, {
          ADMIN_JSON_HEADERS,
          readBodyWithByteLimit,
          actorEmail: (auth && auth.identity) || 'superadmin',
        });
      }

      // Admin Payment QR Settings API (private static QR + display account name in D1)
      if (path === '/api/admin/payment-settings') {
        if (!env || !env.DB) {
          return new Response(JSON.stringify({ success: false, error: 'Cloudflare D1 database binding (DB) is not available' }), {
            status: 503,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (request.method === 'GET') {
          try {
            await ensureAppSettingsTable(env.DB);
            const cfg = await loadPaymentSettings(env.DB, env);
            return new Response(
              JSON.stringify({
                success: true,
                mode: cfg.mode,
                has_static_qr: cfg.has_static_qr,
                has_dynamic_pp: cfg.has_dynamic_pp,
                account_name: cfg.account_name,
                qr_data_url: cfg.qr_data_url,
                updated_at: cfg.updated_at,
              }),
              { status: 200, headers: ADMIN_JSON_HEADERS }
            );
          } catch (err) {
            return new Response(JSON.stringify({ success: false, error: err.message || 'Failed to load payment settings' }), {
              status: 500,
              headers: ADMIN_JSON_HEADERS,
            });
          }
        }
        if (request.method === 'POST') {
          const qrBodyRes = await readBodyWithByteLimit(request, 450000);
          if (!qrBodyRes.ok) {
            return new Response(
              JSON.stringify({ success: false, error: qrBodyRes.status === 413 ? 'QR payload exceeds maximum allowed size' : 'Empty request body' }),
              { status: qrBodyRes.status, headers: ADMIN_JSON_HEADERS }
            );
          }
          const rawText = qrBodyRes.text;
          let body = null;
          try {
            body = JSON.parse(rawText);
          } catch (_) {
            return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
              status: 400,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return new Response(JSON.stringify({ success: false, error: 'Invalid JSON payload' }), {
              status: 400,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          try {
            await ensureAppSettingsTable(env.DB);
            if (body.clear_qr === true) {
              await env.DB.prepare("DELETE FROM app_settings WHERE key = 'payment_qr_data_url'").run();
            } else if (typeof body.qr_data_url === 'string' && body.qr_data_url.trim() !== '') {
              const trimmedQr = body.qr_data_url.trim();
              if (trimmedQr.length > 390000) {
                return new Response(JSON.stringify({ success: false, error: 'QR image exceeds maximum allowed size' }), {
                  status: 413,
                  headers: ADMIN_JSON_HEADERS,
                });
              }
              if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmedQr)) {
                return new Response(JSON.stringify({ success: false, error: 'Invalid QR image data URI (expected base64 PNG, JPG, or WebP)' }), {
                  status: 400,
                  headers: ADMIN_JSON_HEADERS,
                });
              }
              await env.DB.prepare(`
                INSERT INTO app_settings (key, value, updated_at)
                VALUES ('payment_qr_data_url', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
              `).bind(trimmedQr).run();
            }

            if (typeof body.account_name === 'string') {
              const trimmedName = body.account_name.trim().slice(0, 120);
              if (!trimmedName) {
                await env.DB.prepare("DELETE FROM app_settings WHERE key = 'payment_account_name'").run();
              } else {
                await env.DB.prepare(`
                  INSERT INTO app_settings (key, value, updated_at)
                  VALUES ('payment_account_name', ?, CURRENT_TIMESTAMP)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
                `).bind(trimmedName).run();
              }
            }

            const updated = await loadPaymentSettings(env.DB, env);
            console.log(JSON.stringify({ event: 'admin_mutation', action: 'payment-settings', actor: auth.identity, mode: updated.mode, clear_qr: body.clear_qr === true }));
            if (env.ADMIN_NOTIFY_EMAIL) {
              const actorId = escapeHtmlEmail((auth && auth.identity) || 'admin');
              const actionDesc = body.clear_qr === true ? 'QR cleared' : (typeof body.qr_data_url === 'string' && body.qr_data_url.trim() ? 'QR image updated' : 'Account settings updated');
              const auditEmail = sendTransactionalEmail(env, {
                to: env.ADMIN_NOTIFY_EMAIL,
                subject: `[SECURITY AUDIT] Payment settings changed (${actionDesc})`,
                text: `Payment settings modified by ${(auth && auth.identity) || 'admin'}\nAction: ${actionDesc}\nAccount Name: ${updated.account_name}\nTimestamp: ${new Date().toISOString()}`,
                html: `<p><strong>Payment Settings Security Audit</strong></p><p>Actor: <code>${actorId}</code><br>Action: ${escapeHtmlEmail(actionDesc)}<br>Account Name: ${escapeHtmlEmail(updated.account_name)}<br>Timestamp: <code>${new Date().toISOString()}</code></p>`,
              });
              if (ctx && ctx.waitUntil) ctx.waitUntil(auditEmail);
              else await auditEmail;
            }
            return new Response(
              JSON.stringify({
                success: true,
                mode: updated.mode,
                has_static_qr: updated.has_static_qr,
                has_dynamic_pp: updated.has_dynamic_pp,
                account_name: updated.account_name,
                qr_data_url: updated.qr_data_url,
                updated_at: updated.updated_at,
              }),
              { status: 200, headers: ADMIN_JSON_HEADERS }
            );
          } catch (err) {
            return new Response(JSON.stringify({ success: false, error: err.message || 'Failed to save payment settings' }), {
              status: 500,
              headers: ADMIN_JSON_HEADERS,
            });
          }
        }
        return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
          status: 405,
          headers: ADMIN_JSON_HEADERS,
        });
      }

      // Admin Customer Order & Slip Inbox APIs
      if (path === '/api/admin/orders') {
        if (request.method !== 'GET') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (!env || !env.DB) {
          return new Response(JSON.stringify({ success: false, error: 'Cloudflare D1 database binding (DB) is not available' }), {
            status: 503,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        try {
          await ensureLeagueOrdersTable(env.DB);
          const nowIso = new Date().toISOString();
          await pruneExpiredOrdersToStats(env.DB, nowIso, env);

          const statusFilter = (url.searchParams.get('status') || '').trim();
          const allowedFilters = new Set(['awaiting_payment', 'slip_submitted', 'paid', 'live', 'quote_requested', 'rejected', 'expired']);
          const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10);
          const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 50;
          const rawOffset = parseInt(url.searchParams.get('offset') || '0', 10);
          const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;
          const rawQ = String(url.searchParams.get('q') || '').trim().slice(0, 80);

          const whereParts = [];
          const whereBinds = [];
          if (statusFilter && allowedFilters.has(statusFilter)) {
            whereParts.push('status = ?');
            whereBinds.push(statusFilter);
          }
          if (rawQ) {
            const escQ = rawQ.replace(/[\\%_]/g, (m) => '\\' + m);
            const likeVal = `%${escQ}%`;
            whereParts.push("(order_id LIKE ? ESCAPE '\\' OR league_id LIKE ? ESCAPE '\\' OR league_name LIKE ? ESCAPE '\\' OR customer_email LIKE ? ESCAPE '\\' OR customer_line LIKE ? ESCAPE '\\')");
            whereBinds.push(likeVal, likeVal, likeVal, likeVal, likeVal);
          }
          const whereSql = whereParts.length ? (`WHERE ${whereParts.join(' AND ')}`) : '';
          const orderBySql = (statusFilter && allowedFilters.has(statusFilter))
            ? 'ORDER BY created_at DESC'
            : `ORDER BY CASE status
                WHEN 'slip_submitted' THEN 0
                WHEN 'quote_requested' THEN 1
                WHEN 'paid' THEN 2
                WHEN 'awaiting_payment' THEN 3
                ELSE 4
              END, created_at DESC`;

          const totalRow = await env.DB.prepare(
            `SELECT COUNT(*) AS cnt FROM league_orders ${whereSql}`
          ).bind(...whereBinds).first();
          const filteredTotal = Number(totalRow && totalRow.cnt) || 0;

          const qRows = await env.DB.prepare(`
            SELECT order_id, access_token_hash, league_id, league_name, team_count, plan, currency, lang, amount_satang,
                   customer_email, customer_line, rules_text, rules_json, status,
                   (CASE WHEN slip_data_url IS NOT NULL AND slip_data_url != '' THEN 1 ELSE 0 END) AS has_slip,
                   slip_uploaded_at, slip_verify_provider, slip_verify_ref, verified_at,
                   delivered_url, admin_note, last_email_status, onboard_status, onboard_run_url, review_flags, created_at, updated_at, expires_at
            FROM league_orders
            ${whereSql}
            ${orderBySql}
            LIMIT ? OFFSET ?
          `).bind(...whereBinds, limit, offset).all();
          const countRows = await env.DB.prepare(
            'SELECT status, COUNT(*) AS cnt FROM league_orders GROUP BY status'
          ).all();
          const counts = {
            all: 0,
            awaiting_payment: 0,
            slip_submitted: 0,
            paid: 0,
            live: 0,
            quote_requested: 0,
            rejected: 0,
            expired: 0,
          };
          if (countRows && Array.isArray(countRows.results)) {
            for (const c of countRows.results) {
              const st = String(c.status || '');
              const val = Number(c.cnt) || 0;
              if (Object.prototype.hasOwnProperty.call(counts, st)) {
                counts[st] = val;
              }
              counts.all += val;
            }
          }
          let prunedExpiredUnpaid = 0;
          let prunedRejected = 0;
          try {
            const statRows = await env.DB.prepare(
              "SELECT metric, val FROM telemetry_counters WHERE metric IN ('lifetime:orders_expired_unpaid', 'lifetime:orders_rejected')"
            ).all();
            for (const r of (statRows && Array.isArray(statRows.results)) ? statRows.results : []) {
              if (r.metric === 'lifetime:orders_rejected') prunedRejected = Number(r.val) || 0;
              else prunedExpiredUnpaid = Number(r.val) || 0;
            }
          } catch (_) {}
          // A rejected order is still active while its customer can send a new slip, then it only stays as evidence
          const closedRejRow = await env.DB.prepare(
            "SELECT COUNT(*) AS cnt FROM league_orders WHERE status = 'rejected' AND expires_at < ?"
          ).bind(new Date(Date.parse(nowIso) - ORDER_GRACE_MS).toISOString()).first();
          const closedRejected = Number(closedRejRow && closedRejRow.cnt) || 0;

          const graceExpiredCount = counts.expired || 0;
          const expiredUnpaidTotal = prunedExpiredUnpaid + graceExpiredCount;
          const rejectedTotal = prunedRejected + closedRejected;
          const paidOrLive = (counts.paid || 0) + (counts.live || 0);
          const activePending = (counts.awaiting_payment || 0) + (counts.slip_submitted || 0) + (counts.quote_requested || 0) + Math.max(0, (counts.rejected || 0) - closedRejected);
          const totalRecorded = (counts.all || 0) + prunedExpiredUnpaid + prunedRejected;
          const conversionPct = totalRecorded > 0
            ? Math.round((paidOrLive / totalRecorded) * 100)
            : 0;
          const stats = {
            total_recorded: totalRecorded,
            paid_or_live: paidOrLive,
            active_pending: activePending,
            expired_in_grace: graceExpiredCount,
            expired_unpaid_total: expiredUnpaidTotal,
            rejected_total: rejectedTotal,
            satang_slots_held: await countHeldSatangSlots(env.DB, nowIso),
            satang_slots_total: SATANG_SLOT_TOTAL,
            conversion_pct: conversionPct,
          };
          const resendKey = (env && typeof env.RESEND_API_KEY === 'string') ? env.RESEND_API_KEY.trim() : '';
          const paymentCfg = await loadPaymentSettings(env.DB, env);
          const ghSyncCfg = resolveGitHubSyncConfig(env);
          const launchReadiness = {
            session_secret_dedicated: Boolean(env && typeof env.ADMIN_SESSION_SECRET === 'string' && env.ADMIN_SESSION_SECRET.trim()),
            email_resend_ready: Boolean(resendKey),
            admin_notify_email_set: Boolean(env && typeof env.ADMIN_NOTIFY_EMAIL === 'string' && env.ADMIN_NOTIFY_EMAIL.trim()),
            payment_mode: paymentCfg ? paymentCfg.mode : 'unconfigured',
            r2_slips_bound: Boolean(env && env.SLIPS_R2 && typeof env.SLIPS_R2.put === 'function'),
            slip_verify_ready: Boolean(
              env &&
              typeof env.SLIP_VERIFY_PROVIDER === 'string' && env.SLIP_VERIFY_PROVIDER.trim() &&
              typeof env.SLIP_VERIFY_API_KEY === 'string' && env.SLIP_VERIFY_API_KEY.trim()
            ),
            turnstile_backend_ready: Boolean(env && typeof env.TURNSTILE_SECRET_KEY === 'string' && env.TURNSTILE_SECRET_KEY.trim()),
            github_dispatch_ready: Boolean(ghSyncCfg.token),
          };
          const emailStatus = {
            ready: Boolean(resendKey),
            mode: resendKey ? 'resend_live' : 'staging_mock',
            from: (env && typeof env.EMAIL_FROM === 'string' && env.EMAIL_FROM.trim())
              ? env.EMAIL_FROM.trim()
              : 'FPLSaWaDiKa <noreply@fplsawadika.com>',
          };

          const payOrigin = resolvePublicSiteOrigin(env);
          const orders = (qRows && Array.isArray(qRows.results))
            ? await Promise.all(qRows.results.map(async (r) => {
                const { access_token_hash: tokenHashVal, ...pubRow } = r;
                const adminLinkTok = tokenHashVal
                  ? await computeOrderAdminLinkToken(r.order_id, tokenHashVal, env)
                  : '';
                return {
                  ...pubRow,
                  rules_structured: parseOrderRulesJson(r.rules_json),
                  has_slip: Boolean(r.has_slip),
                  review_notes: {
                    th: describeReviewFlags(r.review_flags, 'th'),
                    en: describeReviewFlags(r.review_flags, 'en'),
                  },
                  amount_display: formatSatangDisplay(r.amount_satang, r.currency, r.lang),
                  customer_pay_url: adminLinkTok ? getOrderPayUrl(payOrigin, r.order_id, adminLinkTok, env) : '',
                };
              }))
            : [];
          const pagination = {
            limit,
            offset,
            total: filteredTotal,
            has_more: (offset + orders.length) < filteredTotal,
            q: rawQ,
          };
          return new Response(JSON.stringify({ success: true, counts, stats, email_status: emailStatus, launch_readiness: launchReadiness, pagination, orders }), {
            status: 200,
            headers: ADMIN_JSON_HEADERS,
          });
        } catch (err) {
          console.warn('Admin fetch orders failed:', err);
          return new Response(JSON.stringify({ success: false, error: 'Failed to fetch orders' }), {
            status: 500,
            headers: ADMIN_JSON_HEADERS,
          });
        }
      }

      if (path === '/api/admin/orders/slip') {
        if (request.method !== 'GET') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (!env || !env.DB) {
          return new Response(JSON.stringify({ success: false, error: 'D1 not available' }), {
            status: 503,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const oid = String(url.searchParams.get('order') || '').trim();
        if (!/^FPL-[A-Z0-9-]{4,24}$/.test(oid)) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid order id' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        try {
          await ensureLeagueOrdersTable(env.DB);
          const row = await env.DB.prepare(
            'SELECT order_id, slip_data_url, slip_uploaded_at FROM league_orders WHERE order_id = ?'
          ).bind(oid).first();
          if (!row) {
            return new Response(JSON.stringify({ success: false, error: 'Order not found' }), {
              status: 404,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          const resolvedSlip = await loadOrderSlip(env, row.slip_data_url);
          return new Response(
            JSON.stringify({
              success: true,
              order_id: row.order_id,
              slip_data_url: resolvedSlip,
              slip_uploaded_at: row.slip_uploaded_at || null,
            }),
            { status: 200, headers: ADMIN_JSON_HEADERS }
          );
        } catch (err) {
          return new Response(JSON.stringify({ success: false, error: err.message }), {
            status: 500,
            headers: ADMIN_JSON_HEADERS,
          });
        }
      }

      if (path === '/api/admin/orders/action') {
        if (request.method !== 'POST') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (!env || !env.DB) {
          return new Response(JSON.stringify({ success: false, error: 'D1 not available' }), {
            status: 503,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const actBodyRes = await readBodyWithByteLimit(request, 8192);
        if (!actBodyRes.ok) {
          return new Response(JSON.stringify({ success: false, error: actBodyRes.error }), {
            status: actBodyRes.status,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        let body = null;
        try {
          body = JSON.parse(actBodyRes.text);
        } catch (_) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const oid = String((body && body.order_id) || '').trim();
        const action = String((body && body.action) || '').trim();
        const adminNote = String((body && body.admin_note) || '').trim().slice(0, 500);
        if (!/^FPL-[A-Z0-9-]{4,24}$/.test(oid)) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid order_id' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        if (!new Set(['verify_payment', 'mark_live_and_notify', 'reject', 'resend_status_email', 'delete_slip', 'delete_unpaid', 'delete_test']).has(action)) {
          return new Response(JSON.stringify({ success: false, error: 'Invalid action' }), {
            status: 400,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        try {
          await ensureLeagueOrdersTable(env.DB);
          const row = await env.DB.prepare(`
            SELECT order_id, access_token_hash, reupload_token_hash, token_history_json, league_id, league_name, team_count, plan, currency, lang, amount_satang,
                   customer_email, customer_line, rules_text, status, slip_data_url,
                   (CASE WHEN slip_data_url IS NOT NULL AND slip_data_url != '' THEN 1 ELSE 0 END) AS has_slip,
                   slip_uploaded_at, verified_at, delivered_url, admin_note, last_email_status, review_flags, created_at, expires_at
            FROM league_orders WHERE order_id = ?
          `).bind(oid).first();
          if (!row) {
            return new Response(JSON.stringify({ success: false, error: 'Order not found' }), {
              status: 404,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          const nowIso = new Date().toISOString();
          const orderLang = String(row.lang || 'th').toLowerCase() === 'en' ? 'en' : 'th';
          let emailRes = null;

          const confirmsMoney = action === 'verify_payment' || (action === 'mark_live_and_notify' && row.status !== 'paid');
          if (confirmsMoney && !(body && body.confirm_duplicate === true)) {
            const dupOrder = await findPaidLeagueOrder(env.DB, row.league_id, oid);
            if (dupOrder) {
              return new Response(JSON.stringify({
                success: false,
                code: 'duplicate_league_order',
                duplicate_order_id: dupOrder.order_id,
                duplicate_status: dupOrder.status,
                error: `League ${row.league_id} already has order ${dupOrder.order_id} (${dupOrder.status}). Check for a double payment, then confirm again if this is intended.`,
              }), { status: 409, headers: ADMIN_JSON_HEADERS });
            }
          }

          if (action === 'verify_payment' && row.status === 'live' && !row.verified_at) {
            // League was launched before the payment check: record the check without moving the order back
            await env.DB.prepare(`
              UPDATE league_orders
              SET verified_at = ?, review_flags = '', updated_at = CURRENT_TIMESTAMP
              WHERE order_id = ? AND status = 'live' AND verified_at IS NULL
            `).bind(nowIso, oid).run();
            console.log(JSON.stringify({ event: 'admin_mutation', action: 'order_verify_payment_after_live', actor: auth.identity, order_id: oid }));
            return new Response(JSON.stringify({ success: true, order_id: oid, status: 'live', verified_at: nowIso, email: null, last_email_status: row.last_email_status || '' }), {
              status: 200,
              headers: ADMIN_JSON_HEADERS,
            });
          }

          if (action === 'verify_payment') {
            const upd = await env.DB.prepare(`
              UPDATE league_orders
              SET status = 'paid',
                  verified_at = COALESCE(verified_at, ?),
                  review_flags = '',
                  admin_note = CASE WHEN ? != '' THEN ? ELSE admin_note END,
                  updated_at = CURRENT_TIMESTAMP
              WHERE order_id = ? AND status IN ('slip_submitted', 'awaiting_payment', 'rejected', 'expired', 'quote_requested')
            `).bind(nowIso, adminNote, adminNote, oid).run();
            if (!upd || !upd.meta || upd.meta.changes !== 1) {
              return new Response(JSON.stringify({ success: false, error: `Cannot verify payment from status "${row.status}"` }), {
                status: 409,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            emailRes = await sendOrderStatusEmail(env, row, 'paid');
            const auditSt = formatEmailAuditStatus([['customer_paid', emailRes]]);
            if (auditSt) {
              await env.DB.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(auditSt, oid).run().catch(() => {});
            }
            console.log(JSON.stringify({ event: 'admin_mutation', action: 'order_verify_payment', actor: auth.identity, order_id: oid, email_sent: Boolean(emailRes && emailRes.sent) }));
            return new Response(JSON.stringify({ success: true, order_id: oid, status: 'paid', email: emailRes, last_email_status: auditSt }), {
              status: 200,
              headers: ADMIN_JSON_HEADERS,
            });
          }

          if (action === 'mark_live_and_notify') {
            const siteBase = resolvePublicSiteOrigin(env);
            const forceLive = Boolean(body && body.force_live === true);
            let deliveredUrl = String((body && body.delivered_url) || '').trim();
            if (!deliveredUrl) {
              deliveredUrl = `${siteBase}/${row.league_id}/`;
            }
            const isStagingLocalUrl = env && env.ENVIRONMENT === 'staging' && /^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]{1,5})?\/[A-Za-z0-9_.\/-]*(\?[A-Za-z0-9_=&%-]{1,120})?$/.test(deliveredUrl);
            const isProdUrl = /^https:\/\/(www\.)?fplsawadika\.com\/[A-Za-z0-9_.\/-]*(\?[A-Za-z0-9_=&%-]{1,120})?$/.test(deliveredUrl);
            if (!isProdUrl && !isStagingLocalUrl) {
              return new Response(JSON.stringify({ success: false, error: `delivered_url must point to ${siteBase}/...` }), {
                status: 400,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            if (!new Set(['paid', 'slip_submitted', 'quote_requested']).has(row.status)) {
              return new Response(JSON.stringify({ success: false, error: `Cannot mark live from status "${row.status}"` }), {
                status: 409,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            if (row.status === 'slip_submitted' && !(body && body.confirm_unverified === true)) {
              return new Response(JSON.stringify({
                success: false,
                code: 'payment_not_verified',
                error: `Payment for ${oid} is not confirmed yet. Confirm the payment first, or send confirm_unverified to launch before the payment check.`,
              }), { status: 409, headers: ADMIN_JSON_HEADERS });
            }
            if (!forceLive) {
              let probeStatus = 0;
              let probeFinalOk = false;
              try {
                const probeResp = await fetchUpstreamWithTimeout(
                  deliveredUrl,
                  {
                    method: 'GET',
                    redirect: 'follow',
                    headers: { 'User-Agent': 'FPLSaWaDiKa-MarkLiveCheck/1.0' },
                    cf: { cacheTtl: 0, cacheEverything: false },
                  },
                  5000
                );
                probeStatus = probeResp ? probeResp.status : 0;
                const reqPath = new URL(deliveredUrl).pathname.replace(/\/+$/, '');
                const finPath = (probeResp && probeResp.url) ? new URL(probeResp.url).pathname.replace(/\/+$/, '') : reqPath;
                if (probeResp && probeResp.body) {
                  await probeResp.body.cancel().catch(() => {});
                }
                probeFinalOk = Boolean(probeResp && probeResp.status === 200 && (!reqPath || finPath.includes(reqPath)));
              } catch (_) {
                probeStatus = 0;
                probeFinalOk = false;
              }
              if (!probeFinalOk) {
                return new Response(
                  JSON.stringify({
                    success: false,
                    code: 'live_url_not_ready',
                    upstream_status: probeStatus,
                    error: orderLang === 'en'
                      ? `Live URL check failed (HTTP ${probeStatus || 'unreachable'}) for ${deliveredUrl}. Finish onboarding/deploy first or check Force Override.`
                      : `ตรวจสอบหน้าเว็บลีกปลายทางยังไม่พร้อมใช้งาน (HTTP ${probeStatus || 'เชื่อมต่อไม่ได้'}) ที่ ${deliveredUrl} — กรุณารัน onboard_league.py และรอ Deploy เสร็จก่อน หรือติ๊ก Force Override หากจำเป็น`,
                  }),
                  { status: 409, headers: ADMIN_JSON_HEADERS }
                );
              }
            }
            const upd = await env.DB.prepare(`
              UPDATE league_orders
              SET status = 'live',
                  delivered_url = ?,
                  review_flags = ?,
                  admin_note = CASE WHEN ? != '' THEN ? ELSE admin_note END,
                  updated_at = CURRENT_TIMESTAMP
              WHERE order_id = ? AND status = ?
            `).bind(
              deliveredUrl,
              row.status === 'slip_submitted' ? addReviewFlag(row.review_flags, 'deployed_unverified') : String(row.review_flags || ''),
              adminNote, adminNote, oid, row.status
            ).run();
            if (!upd || !upd.meta || upd.meta.changes !== 1) {
              return new Response(JSON.stringify({ success: false, error: `Cannot mark live from status "${row.status}"` }), {
                status: 409,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            emailRes = await sendOrderStatusEmail(env, row, 'live', { deliveredUrl });
            const auditSt = formatEmailAuditStatus([['customer_live', emailRes]]);
            if (auditSt) {
              await env.DB.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(auditSt, oid).run().catch(() => {});
            }
            console.log(JSON.stringify({ event: 'admin_mutation', action: 'order_mark_live', actor: auth.identity, order_id: oid, force_live: forceLive, email_sent: Boolean(emailRes && emailRes.sent) }));
            return new Response(
              JSON.stringify({ success: true, order_id: oid, status: 'live', delivered_url: deliveredUrl, force_live: forceLive, email: emailRes, last_email_status: auditSt }),
              { status: 200, headers: ADMIN_JSON_HEADERS }
            );
          }

          if (action === 'reject') {
            const reason = adminNote || (orderLang === 'en'
              ? 'Transfer amount could not be confirmed or slip image is unclear. Please upload a new slip.'
              : 'ไม่พบยอดโอนหรือสลิปไม่ชัดเจน กรุณาอัปโหลดสลิปใหม่อีกครั้ง');
            const newExpIso = new Date(Date.now() + 24 * 3600000).toISOString();
            const reuploadToken = generateAccessToken();
            const reuploadHash = await sha256Hex(reuploadToken);
            const nextTokenHistory = appendTokenHashHistory(row.token_history_json, row.reupload_token_hash);
            // The order asks for a transfer again, so it must not share its amount with another open order
            let nextAmount = Number(row.amount_satang);
            if (await findSameAmountOrder(env.DB, row)) {
              const fresh = await allocateUniqueSatangAmount(env.DB, 500);
              if (fresh.amount !== null) nextAmount = fresh.amount;
            }
            const amountReissued = nextAmount !== Number(row.amount_satang);
            const upd = await env.DB.prepare(`
              UPDATE league_orders
              SET status = 'rejected',
                  amount_satang = ?,
                  review_flags = ?,
                  admin_note = ?,
                  expires_at = ?,
                  reupload_token_hash = ?,
                  token_history_json = ?,
                  updated_at = CURRENT_TIMESTAMP
              WHERE order_id = ? AND status = 'slip_submitted'
            `).bind(nextAmount, amountReissued ? 'amount_reissued' : String(row.review_flags || ''), reason, newExpIso, reuploadHash, nextTokenHistory, oid).run();
            if (!upd || !upd.meta || upd.meta.changes !== 1) {
              return new Response(JSON.stringify({ success: false, error: `Cannot reject slip from status "${row.status}"` }), {
                status: 409,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            const payUrl = getOrderPayUrl(resolvePublicSiteOrigin(env), oid, reuploadToken, env);
            emailRes = await sendOrderStatusEmail(env, { ...row, amount_satang: nextAmount }, 'rejected', { reason, payUrl, amountReissued });
            const rejectEmailAudit = formatEmailAuditStatus([['customer_reject', emailRes]]);
            if (rejectEmailAudit) {
              await env.DB.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(rejectEmailAudit, oid).run().catch(() => {});
            }
            console.log(JSON.stringify({ event: 'admin_mutation', action: 'order_reject', actor: auth.identity, order_id: oid, email_sent: Boolean(emailRes && emailRes.sent) }));
            return new Response(
              JSON.stringify({ success: true, order_id: oid, status: 'rejected', admin_note: reason, amount_satang: nextAmount, amount_reissued: amountReissued, expires_at: newExpIso, email: emailRes, last_email_status: rejectEmailAudit }),
              { status: 200, headers: ADMIN_JSON_HEADERS }
            );
          }

          if (action === 'resend_status_email') {
            const st = String(row.status || '');
            if (!new Set(['paid', 'live', 'rejected', 'slip_submitted']).has(st)) {
              return new Response(JSON.stringify({ success: false, error: `No status email template available for "${st}"` }), {
                status: 409,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            const emailOpts = {};
            if (st === 'rejected') {
              const freshReupTok = generateAccessToken();
              const freshReupHash = await sha256Hex(freshReupTok);
              const nextHist = appendTokenHashHistory(row.token_history_json, row.reupload_token_hash);
              await env.DB.prepare(
                'UPDATE league_orders SET reupload_token_hash = ?, token_history_json = ?, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?'
              ).bind(freshReupHash, nextHist, oid).run();
              emailOpts.payUrl = getOrderPayUrl(resolvePublicSiteOrigin(env), oid, freshReupTok, env);
              emailOpts.amountReissued = String(row.review_flags || '').split(',').includes('amount_reissued');
            }
            emailRes = await sendOrderStatusEmail(env, row, st, emailOpts);
            const resendAudit = formatEmailAuditStatus([[`resend_${st}`, emailRes]]);
            if (resendAudit) {
              await env.DB.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(resendAudit, oid).run().catch(() => {});
            }
            console.log(JSON.stringify({ event: 'admin_mutation', action: 'order_resend_status_email', actor: auth.identity, order_id: oid, status: st, email_sent: Boolean(emailRes && emailRes.sent) }));
            return new Response(
              JSON.stringify({ success: true, order_id: oid, status: st, email: emailRes, last_email_status: resendAudit }),
              { status: 200, headers: ADMIN_JSON_HEADERS }
            );
          }

          if (action === 'delete_slip') {
            const upd = await env.DB.prepare(`
              UPDATE league_orders
              SET slip_data_url = NULL, slip_uploaded_at = NULL, updated_at = CURRENT_TIMESTAMP
              WHERE order_id = ? AND status IN ('live', 'rejected', 'expired', 'paid')
            `).bind(oid).run();
            if (!upd || !upd.meta || upd.meta.changes !== 1) {
              return new Response(JSON.stringify({ success: false, error: `Cannot delete slip while status is "${row.status}" (reject or complete the order first)` }), {
                status: 409,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            if (row.slip_data_url) await deleteOrderSlip(env, row.slip_data_url);
            console.log(JSON.stringify({ event: 'admin_mutation', action: 'order_delete_slip', actor: auth.identity, order_id: oid }));
            return new Response(JSON.stringify({ success: true, order_id: oid, status: row.status, slip_deleted: true }), {
              status: 200,
              headers: ADMIN_JSON_HEADERS,
            });
          }

          if (action === 'delete_unpaid' || action === 'delete_test') {
            const delSql = action === 'delete_unpaid'
              ? "DELETE FROM league_orders WHERE order_id = ? AND status IN ('awaiting_payment', 'rejected', 'expired', 'quote_requested')"
              : "DELETE FROM league_orders WHERE order_id = ? AND status != 'live'";
            const del = await env.DB.prepare(delSql).bind(oid).run();
            if (!del || !del.meta || del.meta.changes !== 1) {
              return new Response(JSON.stringify({ success: false, error: `Cannot perform ${action} on status "${row.status}"` }), {
                status: 409,
                headers: ADMIN_JSON_HEADERS,
              });
            }
            if (row.slip_data_url) await deleteOrderSlip(env, row.slip_data_url);
            if (action === 'delete_unpaid') {
              await incrementLifetimeOrderStat(env.DB, row.status === 'rejected' ? 'orders_rejected' : 'orders_expired_unpaid', 1);
            }
            console.log(JSON.stringify({ event: 'admin_mutation', action: `order_${action}`, actor: auth.identity, order_id: oid }));
            return new Response(
              JSON.stringify({ success: true, order_id: oid, deleted: true, counted_unpaid: action === 'delete_unpaid' }),
              { status: 200, headers: ADMIN_JSON_HEADERS }
            );
          }
        } catch (err) {
          console.warn('Admin order action error:', err);
          return new Response(JSON.stringify({ success: false, error: 'Order action failed' }), {
            status: 500,
            headers: ADMIN_JSON_HEADERS,
          });
        }
      }

      // Live Telemetry & FPL Sync Data Endpoint
      if (path === '/api/admin/data' || path === '/api/admin/telemetry' || path === '/api/admin/metrics') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
            status: 405,
            headers: ADMIN_JSON_HEADERS,
          });
        }
        const isForce = url.searchParams.get('force') === '1';
        try {
          // Automated background retention prune (throttled to once every 6 hours per isolate)
          const nowPruneMs = Date.now();
          if (env && env.DB && ctx && ctx.waitUntil && (nowPruneMs - lastAutoPruneMs) >= 6 * 3600000) {
            lastAutoPruneMs = nowPruneMs;
            const cutoff30dPrune = getIctNowParts(new Date(nowPruneMs - 30 * 86400000)).date;
            ctx.waitUntil((async () => {
              try {
                await env.DB.prepare(`
                  DELETE FROM telemetry_counters WHERE date < ? AND date != '9999-12-31' AND metric NOT LIKE 'lifetime:%'
                `).bind(cutoff30dPrune).run();
              } catch (_) {}
              try {
                await ensureLeagueOrdersTable(env.DB);
                if (env.SLIPS_R2 && typeof env.SLIPS_R2.delete === 'function') {
                  const oldR2 = await env.DB.prepare(`
                    SELECT order_id, slip_data_url FROM league_orders
                    WHERE slip_data_url LIKE 'r2:%'
                      AND status IN ('live', 'rejected', 'expired')
                      AND datetime(COALESCE(verified_at, updated_at, created_at)) < datetime('now', '-30 days')
                    LIMIT 15
                  `).all().catch(() => null);
                  if (oldR2 && Array.isArray(oldR2.results) && oldR2.results.length > 0) {
                    await Promise.all(oldR2.results.map(r => (r && r.slip_data_url ? deleteOrderSlip(env, r.slip_data_url) : Promise.resolve())));
                    const updStmts = oldR2.results
                      .filter(r => r && r.order_id)
                      .map(r => env.DB.prepare('UPDATE league_orders SET slip_data_url = NULL, slip_uploaded_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?').bind(r.order_id));
                    if (updStmts.length > 0) {
                      await env.DB.batch(updStmts).catch(() => {});
                    }
                  }
                }
                await env.DB.prepare(`
                  UPDATE league_orders
                  SET slip_data_url = NULL, slip_uploaded_at = NULL, updated_at = CURRENT_TIMESTAMP
                  WHERE slip_data_url IS NOT NULL AND slip_data_url != '' AND slip_data_url NOT LIKE 'r2:%'
                    AND status IN ('live', 'rejected', 'expired')
                    AND datetime(COALESCE(verified_at, updated_at, created_at)) < datetime('now', '-30 days')
                `).run();
              } catch (_) {}
            })());
          }

          const tsSuffix = isForce ? `?t=${Date.now()}` : '';
          const ghCfg = resolveGitHubSyncConfig(env);
          const safeBranch = ghCfg.safeBranch;
          const publicOrigin = resolvePublicSiteOrigin(env);
          const preferLocalStaging = Boolean(env && env.ENVIRONMENT === 'staging' && isLocalOrigin(publicOrigin));
          const candidateUrls = [
            ...(preferLocalStaging ? [`${publicOrigin}/data/admin_summary.json${tsSuffix}`, `${publicOrigin}/multi_fpl_data.json${tsSuffix}`] : []),
            `https://raw.githubusercontent.com/${ghCfg.safeRepo}/${safeBranch}/data/admin_summary.json${tsSuffix}`,
            `https://raw.githubusercontent.com/${ghCfg.safeRepo}/${safeBranch}/multi_fpl_data.json${tsSuffix}`,
          ];
          const cfgPromise = fetchLeaguesConfigJson(env, { isForce });

          const d1NotesPromise = (async () => {
            const notesMap = new Map();
            if (!env || !env.DB) return notesMap;
            try {
              await ensureAdminNotesTable(env.DB);
              const q = await env.DB.prepare('SELECT league_id, note FROM league_admin_notes LIMIT 500').all();
              if (q && Array.isArray(q.results)) {
                for (const r of q.results) {
                  if (r && r.league_id && typeof r.note === 'string' && r.note.trim()) {
                    notesMap.set(String(r.league_id).trim(), r.note.trim());
                  }
                }
              }
            } catch (_) {}
            return notesMap;
          })();

          const d1MinigameAdminsPromise = (async () => {
            const countsMap = new Map();
            if (!env || !env.DB) return countsMap;
            try {
              const mgApi = await loadMinigameApi();
              await mgApi.ensureMinigameTables(env.DB);
              const q = await env.DB.prepare(
                'SELECT league_id, COUNT(*) AS total_cnt, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled_cnt FROM league_minigame_admins GROUP BY league_id'
              ).all();
              if (q && Array.isArray(q.results)) {
                for (const r of q.results) {
                  if (r && r.league_id) {
                    countsMap.set(String(r.league_id).trim(), {
                      total: Number(r.total_cnt) || 0,
                      enabled: Number(r.enabled_cnt) || 0,
                    });
                  }
                }
              }
            } catch (_) {}
            return countsMap;
          })();

          let resp = null;
          for (const candidateUrl of candidateUrls) {
            try {
              const r = await fetchUpstreamWithTimeout(
                candidateUrl,
                {
                  headers: { 'User-Agent': 'FPLSaWaDiKa-Admin-Relay/2.0' },
                  cf: isForce ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: 15, cacheEverything: true },
                },
                6000
              );
              if (r && r.ok) {
                resp = r;
                break;
              } else if (r && r.body) {
                await r.body.cancel().catch(() => {});
              }
            } catch (_) {}
          }
          const [leaguesConfigJson, d1NotesMap, d1MinigameAdminsMap] = await Promise.all([cfgPromise, d1NotesPromise, d1MinigameAdminsPromise]);
          const ictToday = getIctNowParts().date;
          let dynamicPoolGmv = 0;
          let dynamicPoolGmvUsd = 0;
          let customRulesCount = 0;
          const configMetaByLeague = {};
          if (leaguesConfigJson && typeof leaguesConfigJson === 'object') {
            for (const [cfgId, cfgItem] of Object.entries(leaguesConfigJson)) {
              if (!cfgItem || typeof cfgItem !== 'object') continue;
              const cfgStatus = (typeof cfgItem.status === 'string' && cfgItem.status.trim()) ? cfgItem.status.trim().toLowerCase() : 'active';
              const isInactiveCfg = cfgStatus === 'paused' || cfgStatus === 'archived';
              const poolStr = typeof cfgItem.total_pool === 'string' ? cfgItem.total_pool : '';
              const mThb = poolStr.match(/^([\d,]+)\s*THB/i);
              const mUsd = poolStr.match(/^([\d,]+)\s*USD/i) || poolStr.match(/^\$\s*([\d,]+)/);
              // total_pool is display text and may list several pools; total_pool_thb is the full-season total when set.
              const poolThb = (Number.isFinite(cfgItem.total_pool_thb) && cfgItem.total_pool_thb >= 0)
                ? cfgItem.total_pool_thb
                : (mThb ? (parseInt(mThb[1].replace(/,/g, ''), 10) || 0) : 0);
              const poolUsd = mUsd ? (parseInt(mUsd[1].replace(/,/g, ''), 10) || 0) : 0;
              if (!isInactiveCfg) {
                dynamicPoolGmv += poolThb;
                dynamicPoolGmvUsd += poolUsd;
              }
              const feats = (cfgItem.features && typeof cfgItem.features === 'object') ? cfgItem.features : {};
              const currency = String(cfgItem.currency || feats.currency || (poolUsd > 0 ? 'USD' : 'THB')).trim().toUpperCase() === 'USD' ? 'USD' : 'THB';
              const isPrizeLeague = Boolean(
                poolThb > 0 ||
                poolUsd > 0 ||
                feats.prize_model === 'bramann_dual_prize' ||
                feats.has_weekly_prizes ||
                feats.has_monthly_prizes ||
                feats.has_settlement_phases ||
                feats.has_weekly_penalties ||
                Number(feats.weekly_prize_amount || 0) > 0 ||
                Number(feats.monthly_prize_amount || 0) > 0 ||
                Number(feats.monthly_champion_prize || 0) > 0
              );
              const hasCustomRules = Boolean(
                (feats.prize_model && feats.prize_model !== 'standard' && feats.prize_model !== 'none') ||
                feats.has_cup ||
                feats.has_monthly_prizes ||
                feats.has_settlement_phases ||
                feats.has_weekly_penalties ||
                feats.has_shi62_special ||
                feats.has_bramann_prediction ||
                feats.has_bramann_challenge
              );
              if (hasCustomRules && !isInactiveCfg) customRulesCount += 1;
              const vis = cfgItem.visibility === 'private' ? 'private' : 'showcase';
              const tGroup = (typeof cfgItem.tenant_group === 'string' && cfgItem.tenant_group.trim())
                ? cfgItem.tenant_group.trim()
                : (vis === 'showcase' ? 'showcase' : `private_${cfgId}`);
              const expInfo = isInactiveCfg
                ? { expires_at: cfgItem.expires_at || null, days_remaining: null, expiry_alert: 'none' }
                : computeLifecycleExpiry(cfgItem.expires_at, ictToday);
              configMetaByLeague[cfgId] = {
                name: (typeof cfgItem.name === 'string' && cfgItem.name.trim()) ? cfgItem.name.trim() : cfgId,
                plan: (typeof cfgItem.plan === 'string' && cfgItem.plan.trim()) ? cfgItem.plan.trim() : 'standard',
                status: cfgStatus,
                visibility: vis,
                tenant_group: tGroup,
                created_at: (typeof cfgItem.created_at === 'string' && cfgItem.created_at.trim()) ? cfgItem.created_at.trim() : null,
                billing_note: typeof cfgItem.billing_note === 'string' ? cfgItem.billing_note.trim() : '',
                ...expInfo,
                pool: poolThb,
                pool_usd: poolUsd,
                currency,
                is_prize_league: isPrizeLeague,
                pool_label: poolStr || '-',
                pool_label_en: typeof cfgItem.total_pool_en === 'string' ? cfgItem.total_pool_en : (poolStr || '-'),
                has_custom_rules: hasCustomRules,
                tier: cfgItem.tier ? Number(cfgItem.tier) : 1,
                raw_cfg: cfgItem,
              };
            }
          }
          if (resp && resp.ok) {
            const data = await resp.json();
            data.config_fetch_warning = !leaguesConfigJson;

            const rawLeagues = (data && data.leagues && typeof data.leagues === 'object') ? data.leagues : {};
            let liveTier1Managers = 0;
            let liveAllManagers = 0;
            let totalDepartedTeams = 0;
            let leaguesWithDeparted = 0;
            const liveLeagueSummaries = {};
            const allLeagueIds = new Set([...Object.keys(rawLeagues), ...Object.keys(configMetaByLeague)]);
            for (const lid of allLeagueIds) {
              const lObj = (rawLeagues[lid] && typeof rawLeagues[lid] === 'object') ? rawLeagues[lid] : null;
              const teamsCount = (lObj && typeof lObj.teams_count === 'number')
                ? lObj.teams_count
                : ((lObj && Array.isArray(lObj.teams)) ? lObj.teams.length : 0);
              const depObj = (lObj && lObj.departed_teams && typeof lObj.departed_teams === 'object') ? lObj.departed_teams : null;
              const departedCount = (lObj && typeof lObj.departed_count === 'number')
                ? lObj.departed_count
                : (depObj ? Object.keys(depObj).length : 0);
              const departedNonPrizeCount = (lObj && typeof lObj.departed_non_prize_count === 'number')
                ? lObj.departed_non_prize_count
                : (depObj ? Object.values(depObj).filter(v => v && v.is_non_prize).length : 0);
              const departedPrizeCount = (lObj && typeof lObj.departed_prize_count === 'number')
                ? lObj.departed_prize_count
                : Math.max(0, departedCount - departedNonPrizeCount);
              const cfgMeta = configMetaByLeague[lid] || {};
              const tier = (lObj && lObj.tier) ? Number(lObj.tier) : (cfgMeta.tier || 1);
              const effStatus = String(cfgMeta.status || (lObj && lObj.status) || 'active').toLowerCase();
              const isInactiveLeague = effStatus === 'paused' || effStatus === 'archived';
              const d1Note = d1NotesMap && d1NotesMap.has(String(lid)) ? d1NotesMap.get(String(lid)) : '';
              const effectiveNote = d1Note || cfgMeta.billing_note || '';
              const noteSource = d1Note ? 'd1' : (cfgMeta.billing_note ? 'config' : 'none');
              const modsSummary = buildLeagueModulesSummary(cfgMeta.raw_cfg || { tier }, teamsCount);
              const mgTypes = [];
              const mgRawFeats = (cfgMeta.raw_cfg && cfgMeta.raw_cfg.features) || null;
              if (mgRawFeats) {
                if (mgRawFeats.has_bramann_prediction || mgRawFeats.prize_model === 'bramann_dual_prize') mgTypes.push('bramann_prediction');
                if (mgRawFeats.has_bramann_challenge || mgRawFeats.prize_model === 'bramann_dual_prize') mgTypes.push('bramann_challenge');
                if (mgRawFeats.has_shi62_special) mgTypes.push('shi62_special');
              } else if (String(lid) === '5349') {
                mgTypes.push('bramann_prediction', 'bramann_challenge');
              } else if (String(lid) === '187827') {
                mgTypes.push('shi62_special');
              }
              const mgAcctCounts = (d1MinigameAdminsMap && d1MinigameAdminsMap.get(String(lid))) || { total: 0, enabled: 0 };
              if (!isInactiveLeague) {
                totalDepartedTeams += departedCount;
                if (departedCount > 0) leaguesWithDeparted += 1;
                liveAllManagers += teamsCount;
                if (tier !== 2) liveTier1Managers += teamsCount;
              }
              liveLeagueSummaries[lid] = {
                id: lid,
                name: (lObj && lObj.name) ? String(lObj.name) : (cfgMeta.name || lid),
                teams: teamsCount,
                departed_teams: departedCount,
                departed_prize: departedPrizeCount,
                departed_non_prize: departedNonPrizeCount,
                tier,
                pool: typeof cfgMeta.pool === 'number' ? cfgMeta.pool : 0,
                pool_usd: typeof cfgMeta.pool_usd === 'number' ? cfgMeta.pool_usd : 0,
                currency: cfgMeta.currency || 'THB',
                is_prize_league: Boolean(cfgMeta.is_prize_league),
                pool_label: cfgMeta.pool_label || '-',
                pool_label_en: cfgMeta.pool_label_en || '-',
                modules_th: modsSummary.modules_th,
                modules_en: modsSummary.modules_en,
                has_custom_rules: Boolean(cfgMeta.has_custom_rules),
                plan: cfgMeta.plan || 'standard',
                status: effStatus,
                visibility: cfgMeta.visibility || 'showcase',
                is_default: Boolean(cfgMeta.raw_cfg && cfgMeta.raw_cfg.is_default),
                tenant_group: cfgMeta.tenant_group || (cfgMeta.visibility === 'private' ? `private_${lid}` : 'showcase'),
                created_at: cfgMeta.created_at || null,
                expires_at: cfgMeta.expires_at || null,
                days_remaining: typeof cfgMeta.days_remaining === 'number' ? cfgMeta.days_remaining : null,
                expiry_alert: isInactiveLeague ? 'none' : (cfgMeta.expiry_alert || 'none'),
                billing_note: effectiveNote,
                billing_note_source: noteSource,
                minigame_types: mgTypes,
                minigame_accounts_count: mgAcctCounts.total,
                minigame_enabled_accounts_count: mgAcctCounts.enabled,
              };
            }

            const lifecycleSummary = {
              total: 0,
              showcase: 0,
              private_customers: 0,
              active: 0,
              trial: 0,
              paused: 0,
              archived: 0,
              expiring_soon: 0,
              expired: 0,
            };
            for (const item of Object.values(liveLeagueSummaries)) {
              lifecycleSummary.total += 1;
              if (item.visibility === 'private') lifecycleSummary.private_customers += 1;
              else lifecycleSummary.showcase += 1;
              if (item.status === 'trial') lifecycleSummary.trial += 1;
              else if (item.status === 'paused') lifecycleSummary.paused += 1;
              else if (item.status === 'archived') lifecycleSummary.archived += 1;
              else lifecycleSummary.active += 1;
              if (item.status !== 'paused' && item.status !== 'archived') {
                if (item.expiry_alert === 'expiring_soon') lifecycleSummary.expiring_soon += 1;
                else if (item.expiry_alert === 'expired') lifecycleSummary.expired += 1;
              }
            }

            const totalLeaguesCount = Object.keys(liveLeagueSummaries).length;
            const activeLeaguesList = Object.values(liveLeagueSummaries).filter(x => x.status !== 'paused' && x.status !== 'archived');
            const activeLeaguesCount = activeLeaguesList.length;
            const tier1LeaguesCount = activeLeaguesList.filter(x => x.tier !== 2).length;
            const effectiveCustomCount = customRulesCount;
            data.portfolio = {
              total_managers: liveTier1Managers,
              total_managers_tier1: liveTier1Managers,
              total_managers_all: liveAllManagers,
              total_departed_teams: totalDepartedTeams,
              leagues_with_departed: leaguesWithDeparted,
              total_pool_gmv: dynamicPoolGmv,
              total_pool_usd: dynamicPoolGmvUsd,
              tier1_leagues_count: tier1LeaguesCount,
              active_leagues_count: activeLeaguesCount,
              total_leagues_count: totalLeaguesCount,
              custom_rules_count: effectiveCustomCount,
              custom_rules_pct: activeLeaguesCount > 0 ? Math.round((effectiveCustomCount / activeLeaguesCount) * 100) : 0,
              lifecycle_summary: lifecycleSummary,
              leagues: liveLeagueSummaries,
            };

            if (data.next_deadline && typeof data.next_deadline === 'object') {
              const isoFallback = data.next_deadline.deadline_epoch
                ? new Date(Number(data.next_deadline.deadline_epoch) * 1000).toISOString()
                : null;
              data.fpl_upstream = {
                next_deadline_time: data.next_deadline.deadline_iso || data.next_deadline.deadline_time || isoFallback,
                next_gw_name: data.next_deadline.name || null,
              };
            }

            // Enrich with edge telemetry (Cloudflare D1 primary, KV fallback)
            try {
              if (env && (env.DB || env.ANALYTICS_KV)) {
                const now = new Date();
                const dates = [];
                for (let i = 0; i < 7; i++) {
                  dates.push(getIctNowParts(new Date(now.getTime() - i * 86400000)).date);
                }

                const metricMap = new Map();
                let dev30d = { mobile: 0, desktop: 0, tablet: 0, hasData: false };

                if (env.DB) {
                  // Single fast SQL query fetching rolling 7 days metrics + lifetime cumulative views
                  const placeholders = dates.map(() => '?').join(',');
                  const query = `SELECT metric, val FROM telemetry_counters WHERE (date IN (${placeholders}) AND metric NOT LIKE '%:team:%') OR metric = 'lifetime:total_views'`;
                  const cutoff30d = getIctNowParts(new Date(now.getTime() - 29 * 86400000)).date;
                  const devQuery = `SELECT CASE WHEN metric LIKE '%:dev:mobile' THEN 'mobile' WHEN metric LIKE '%:dev:desktop' THEN 'desktop' WHEN metric LIKE '%:dev:tablet' THEN 'tablet' END AS dev_type, SUM(val) AS total FROM telemetry_counters WHERE date >= ? AND date != '9999-12-31' AND metric NOT LIKE '%:uniq:dev:%' AND (metric LIKE '%:dev:mobile' OR metric LIKE '%:dev:desktop' OR metric LIKE '%:dev:tablet') GROUP BY dev_type`;
                  const [result, devRes] = await Promise.all([
                    env.DB.prepare(query).bind(...dates).all(),
                    env.DB.prepare(devQuery).bind(cutoff30d).all().catch(() => null),
                  ]);
                  if (result && Array.isArray(result.results)) {
                    for (const row of result.results) {
                      metricMap.set(row.metric, Number(row.val) || 0);
                    }
                  }
                  if (devRes && Array.isArray(devRes.results)) {
                    for (const dr of devRes.results) {
                      if (dr && dr.dev_type && typeof dev30d[dr.dev_type] === 'number') {
                        dev30d[dr.dev_type] = Number(dr.total) || 0;
                        dev30d.hasData = true;
                      }
                    }
                  }
                } else if (env.ANALYTICS_KV) {
                  // Fallback to KV using compacted daily blobs (8 KV gets total, well under the 50-subrequest limit)
                  const dayPromises = dates.map(d => env.ANALYTICS_KV.get(`telem_day:${d}`, 'json').catch(() => null));
                  dayPromises.push(env.ANALYTICS_KV.get('lifetime:total_views').catch(() => '0'));
                  const results = await Promise.all(dayPromises);
                  for (let i = 0; i < dates.length; i++) {
                    const dayBlob = results[i];
                    if (dayBlob && typeof dayBlob === 'object') {
                      for (const [k, v] of Object.entries(dayBlob)) {
                        metricMap.set(k, parseInt(String(v || '0'), 10) || 0);
                      }
                    }
                  }
                  metricMap.set('lifetime:total_views', parseInt(String(results[dates.length] || '0'), 10) || 0);
                }

                let totalVisitsKV = 0;
                let lineCount = 0;
                let safariCount = 0;
                let chromeCount = 0;
                let otherSrcCount = 0;
                let fbCount = 0;
                let mobileCount = 0;
                let desktopCount = 0;
                let tabletCount = 0;
                let langThCount = 0;
                let langEnCount = 0;
                let hit7d = 0;
                let miss7d = 0;

                for (let i = 0; i < dates.length; i++) {
                  const d = dates[i];
                  const pfx = `telem:${d}`;
                  totalVisitsKV += metricMap.get(`${pfx}:total_visits`) || 0;
                  lineCount += metricMap.get(`${pfx}:src:line`) || 0;
                  safariCount += metricMap.get(`${pfx}:src:safari`) || 0;
                  chromeCount += metricMap.get(`${pfx}:src:chrome`) || 0;
                  otherSrcCount += (metricMap.get(`${pfx}:src:other`) || 0) + (metricMap.get(`${pfx}:src:web`) || 0);
                  fbCount += metricMap.get(`${pfx}:src:fb`) || 0;
                  mobileCount += metricMap.get(`${pfx}:dev:mobile`) || 0;
                  desktopCount += metricMap.get(`${pfx}:dev:desktop`) || 0;
                  tabletCount += metricMap.get(`${pfx}:dev:tablet`) || 0;
                  langThCount += metricMap.get(`${pfx}:lang:th`) || 0;
                  langEnCount += metricMap.get(`${pfx}:lang:en`) || 0;
                  hit7d += metricMap.get(`${pfx}:edge:hit`) || 0;
                  miss7d += metricMap.get(`${pfx}:edge:miss`) || 0;
                }

                const totalKvVisits = totalVisitsKV > 0 ? totalVisitsKV : (lineCount + safariCount + chromeCount + fbCount + otherSrcCount);
                const dynamicVisits = totalKvVisits;
                const dailyAvgReach = Math.round(dynamicVisits / 7);

                // Honest 7-day browser & in-app breakdown (0% synthetic split)
                const activeSrcTotal = lineCount + safariCount + chromeCount + fbCount + otherSrcCount;
                const srcDenom = Math.max(1, activeSrcTotal);
                const linePct = activeSrcTotal > 0 ? ((lineCount / srcDenom) * 100).toFixed(1) : '0.0';
                const safariPct = activeSrcTotal > 0 ? ((safariCount / srcDenom) * 100).toFixed(1) : '0.0';
                const chromePct = activeSrcTotal > 0 ? ((chromeCount / srcDenom) * 100).toFixed(1) : '0.0';
                const fbPct = activeSrcTotal > 0 ? ((fbCount / srcDenom) * 100).toFixed(1) : '0.0';
                const otherPct = activeSrcTotal > 0
                  ? Math.max(0, 100.0 - parseFloat(linePct) - parseFloat(safariPct) - parseFloat(chromePct) - parseFloat(fbPct)).toFixed(1)
                  : '0.0';

                // Honest TH / EN locale breakdown (0% synthetic)
                const localeTotal = langThCount + langEnCount;
                const langThPct = localeTotal > 0 ? ((langThCount / localeTotal) * 100).toFixed(1) : '0.0';
                const langEnPct = localeTotal > 0 ? Math.max(0, 100.0 - parseFloat(langThPct)).toFixed(1) : '0.0';

                const todayPfx = dates[0] ? `telem:${dates[0]}` : '';
                const todayMob = todayPfx ? (metricMap.get(`${todayPfx}:dev:mobile`) || 0) : 0;
                const todayDesk = todayPfx ? (metricMap.get(`${todayPfx}:dev:desktop`) || 0) : 0;
                const todayTab = todayPfx ? (metricMap.get(`${todayPfx}:dev:tablet`) || 0) : 0;
                const todayUniqMob = todayPfx ? (metricMap.get(`${todayPfx}:uniq:dev:mobile`) || 0) : 0;
                const todayUniqDesk = todayPfx ? (metricMap.get(`${todayPfx}:uniq:dev:desktop`) || 0) : 0;
                const todayUniqTab = todayPfx ? (metricMap.get(`${todayPfx}:uniq:dev:tablet`) || 0) : 0;
                let uniqMob7d = 0;
                let uniqDesk7d = 0;
                let uniqTab7d = 0;
                for (let i = 0; i < dates.length; i++) {
                  const pfxU = `telem:${dates[i]}`;
                  uniqMob7d += metricMap.get(`${pfxU}:uniq:dev:mobile`) || 0;
                  uniqDesk7d += metricMap.get(`${pfxU}:uniq:dev:desktop`) || 0;
                  uniqTab7d += metricMap.get(`${pfxU}:uniq:dev:tablet`) || 0;
                }

                // Device distribution (compute 1d, 7d, and 30d rolling real D1 windows, 0% synthetic)
                const buildDeviceWindow = (mob, desk, tab, winDays, uMob = null, uDesk = null, uTab = null) => {
                  const tot = mob + desk + tab;
                  const denom = Math.max(1, tot);
                  const mPct = tot > 0 ? ((mob / denom) * 100).toFixed(1) : '0.0';
                  const dPct = tot > 0 ? ((desk / denom) * 100).toFixed(1) : '0.0';
                  const tPct = tot > 0 ? Math.max(0, 100.0 - parseFloat(mPct) - parseFloat(dPct)).toFixed(1) : '0.0';
                  const uniqTot = (uMob !== null && uDesk !== null && uTab !== null) ? (uMob + uDesk + uTab) : null;
                  return {
                    window_days: winDays,
                    total: tot,
                    ...(uniqTot !== null ? { unique_total: uniqTot } : {}),
                    mobile: { count: mob, pct: mPct, ...(uMob !== null ? { unique_count: uMob } : {}) },
                    desktop: { count: desk, pct: dPct, ...(uDesk !== null ? { unique_count: uDesk } : {}) },
                    tablet: { count: tab, pct: tPct, ...(uTab !== null ? { unique_count: uTab } : {}) },
                  };
                };

                const hasDev30d = dev30d.hasData && (dev30d.mobile + dev30d.desktop + dev30d.tablet) > 0;
                const devices1dObj = buildDeviceWindow(todayMob, todayDesk, todayTab, 1, todayUniqMob, todayUniqDesk, todayUniqTab);
                const devices7dObj = buildDeviceWindow(mobileCount, desktopCount, tabletCount, 7, uniqMob7d, uniqDesk7d, uniqTab7d);
                const devices30dObj = hasDev30d
                  ? buildDeviceWindow(dev30d.mobile, dev30d.desktop, dev30d.tablet, 30)
                  : { ...devices7dObj, window_days: 7 };
                const activeDevicesDefault = hasDev30d ? devices30dObj : devices7dObj;

                const extraQueryLeagues = (url.searchParams.get('extra_leagues') || '')
                  .split(',')
                  .map(s => s.trim())
                  .filter(s => /^\d{1,10}$/.test(s));
                const leagueIds = Array.from(new Set([...Object.keys(liveLeagueSummaries), ...extraQueryLeagues]));

                const leagueStats = {};
                leagueIds.forEach(lid => {
                  leagueStats[lid] = { kvViews: 0, kvDwellSec: 0, kvDwellSess: 0 };
                  dates.forEach(d => {
                    const pfx = `telem:${d}`;
                    leagueStats[lid].kvViews += metricMap.get(`${pfx}:l:${lid}:views`) || 0;
                    leagueStats[lid].kvDwellSec += metricMap.get(`${pfx}:l:${lid}:dwell_sec`) || 0;
                    leagueStats[lid].kvDwellSess += metricMap.get(`${pfx}:l:${lid}:dwell_sess`) || 0;
                  });
                });

                let totalLeaguesVisits = 0;
                let landingViews7d = 0;
                const landingViewsToday = metricMap.get(`telem:${dates[0]}:l:landing:views`) || 0;
                dates.forEach(d => {
                  landingViews7d += metricMap.get(`telem:${d}:l:landing:views`) || 0;
                });
                let globalDwellSec = 0;
                let globalDwellSess = 0;
                const leaguesOutput = {};

                leagueIds.forEach(lid => {
                  const st = leagueStats[lid];
                  const actViews = st.kvViews;
                  const metaRow = liveLeagueSummaries[lid];
                  const tCount = metaRow && Number(metaRow.teams) > 0 ? Number(metaRow.teams) : 0;
                  totalLeaguesVisits += actViews;

                  globalDwellSec += st.kvDwellSec;
                  globalDwellSess += st.kvDwellSess;
                  const avgDwellSec = st.kvDwellSess > 0
                    ? Math.round(st.kvDwellSec / st.kvDwellSess)
                    : null;
                  const avgMins = avgDwellSec !== null ? (avgDwellSec / 60).toFixed(1) : null;
                  const vpt7d = tCount > 0 ? Number((actViews / tCount).toFixed(1)) : 0;

                  leaguesOutput[lid] = {
                    views: actViews,
                    raw_live_views: st.kvViews,
                    visits_per_team_7d: vpt7d,
                    avg_screen_time_sec: avgDwellSec,
                    avg_screen_time: avgMins !== null ? (avgMins + ' นาที / ครั้ง') : '—',
                    avg_screen_time_en: avgMins !== null ? (avgMins + ' min / visit') : '—',
                    avg_screen_time_mins: avgMins !== null ? parseFloat(avgMins) : 0,
                  };
                });

                leagueIds.forEach(lid => {
                  const share = totalLeaguesVisits > 0
                    ? ((leaguesOutput[lid].views / totalLeaguesVisits) * 100).toFixed(1)
                    : '0.0';
                  leaguesOutput[lid].share_pct = share;
                });

                // Feature Adoption, City Geo & Hourly Traffic Aggregation (7 Days, 100% real D1)
                let featTabLive = 0;
                let featTabHighlight = 0;
                let featTabComp = 0;
                let featTabGlobalRadar = 0;
                let featTabPrizes = 0;
                let featTabSpecial = 0;
                let featTabTransferAdvisor = 0;
                let featTabTransfers = 0;
                let featTabCup = 0;
                let featTabHof = 0;
                let featTabRules = 0;
                let featTabAbout = 0;
                let featPitchOpens = 0;

                const BKK_METRO_CITIES = new Set(['bangkok', 'nonthaburi', 'pathum thani', 'samut prakan', 'samut sakhon', 'nakhon pathom', 'pak kret', 'bang kruai', 'bang yai', 'rangsit', 'bang phli', 'bang bo', 'thanyaburi', 'khlong luang', 'lam luk ka']);
                const TH_REGIONAL_CITIES = new Set([
                  'chiang mai', 'chonburi', 'pattaya', 'khon kaen', 'phuket', 'hat yai', 'songkhla', 'nakhon ratchasima',
                  'udon thani', 'rayong', 'surat thani', 'chiang rai', 'phitsanulok', 'ubon ratchathani', 'hua hin',
                  'saraburi', 'ayutthaya', 'krabi', 'lampang', 'nakhon si thammarat', 'surin', 'pak chong', 'buriram',
                  'buri ram', 'si sa ket', 'sisaket', 'roi et', 'maha sarakham', 'kalasin', 'sakon nakhon', 'nakhon phanom',
                  'loei', 'nong khai', 'chaiyaphum', 'phetchabun', 'nan', 'phrae', 'phayao', 'lamphun', 'mae hong son',
                  'uttaradit', 'sukhothai', 'kamphaeng phet', 'tak', 'nakhon sawan', 'uthai thani', 'chai nat', 'sing buri',
                  'lop buri', 'lopburi', 'ang thong', 'suphan buri', 'kanchanaburi', 'ratchaburi', 'phetchaburi',
                  'prachuap khiri khan', 'chachoengsao', 'prachin buri', 'prachinburi', 'sa kaeo', 'chanthaburi', 'trat',
                  'chumphon', 'ranong', 'phang nga', 'trang', 'phatthalung', 'satun', 'pattani', 'yala', 'narathiwat',
                  'yasothon', 'amnat charoen', 'mukdahan', 'bueng kan', 'nong bua lam phu', 'nakhon nayok',
                  'samut songkhram', 'si racha', 'sriracha', 'laem chabang', 'mae sot', 'koh samui'
                ]);
                let cityBkkCount = 0;
                let cityRegionalCount = 0;
                let cityIntlCount = 0;

                // Hourly traffic aggregation (0..23 ICT) directly from real D1 visits
                const realHourlySeries = new Array(24).fill(0);
                let totalRealHourlyHits = 0;

                for (const [mKey, mVal] of metricMap.entries()) {
                  if (mKey.includes(':feat:tab:transfer-advisor')) featTabTransferAdvisor += mVal;
                  else if (mKey.includes(':feat:tab:transfers-view') || mKey.includes(':feat:tab:transfers')) featTabTransfers += mVal;
                  else if (mKey.includes(':feat:tab:gameweek') || mKey.includes(':feat:tab:live')) featTabLive += mVal;
                  else if (mKey.includes(':feat:tab:highlight')) featTabHighlight += mVal;
                  else if (mKey.includes(':feat:tab:competition')) featTabComp += mVal;
                  else if (mKey.includes(':feat:tab:global-radar')) featTabGlobalRadar += mVal;
                  else if (mKey.includes(':feat:tab:prizes')) featTabPrizes += mVal;
                  else if (mKey.includes(':feat:tab:shi62') || mKey.includes(':feat:tab:bramann')) featTabSpecial += mVal;
                  else if (mKey.includes(':feat:tab:cup')) featTabCup += mVal;
                  else if (mKey.includes(':feat:tab:hall-of-fame')) featTabHof += mVal;
                  else if (mKey.includes(':feat:tab:rules')) featTabRules += mVal;
                  else if (mKey.includes(':feat:tab:about')) featTabAbout += mVal;
                  else if (mKey.includes(':feat:pitch_opens')) featPitchOpens += mVal;
                  else {
                    const cMatch = mKey.match(/:city:(.+)$/);
                    if (cMatch) {
                      const cName = cMatch[1].trim().toLowerCase();
                      if (BKK_METRO_CITIES.has(cName)) cityBkkCount += mVal;
                      else if (TH_REGIONAL_CITIES.has(cName)) cityRegionalCount += mVal;
                      else cityIntlCount += mVal;
                    }
                  }
                  const hMatch = mKey.match(/:l:(?:\d+|landing):h:(\d{1,2})$/);
                  if (hMatch) {
                    const hr = parseInt(hMatch[1], 10);
                    if (hr >= 0 && hr < 24) {
                      realHourlySeries[hr] += mVal;
                      totalRealHourlyHits += mVal;
                    }
                  }
                }
                const hourlySeries = realHourlySeries;
                let peakHour = 0;
                let peakHourVisits = 0;
                for (let hr = 0; hr < 24; hr++) {
                  if (hourlySeries[hr] > peakHourVisits) {
                    peakHourVisits = hourlySeries[hr];
                    peakHour = hr;
                  }
                }

                // Real 3 time-of-day windows from 7-day hourly distribution (ICT)
                let winEveningHits = 0; // 18:00 - 02:59 (Live matches & pre-deadline)
                let winDaytimeHits = 0; // 11:00 - 17:59 (Daytime planning & checks)
                let winMorningHits = 0; // 03:00 - 10:59 (Late-night / morning settlement)
                for (let hr = 0; hr < 24; hr++) {
                  const hVal = hourlySeries[hr] || 0;
                  if (hr >= 18 || hr <= 2) winEveningHits += hVal;
                  else if (hr >= 11 && hr <= 17) winDaytimeHits += hVal;
                  else winMorningHits += hVal;
                }
                const winTotal = winEveningHits + winDaytimeHits + winMorningHits;
                const winEveningPct = winTotal > 0 ? ((winEveningHits / winTotal) * 100).toFixed(1) : '0.0';
                const winDaytimePct = winTotal > 0 ? ((winDaytimeHits / winTotal) * 100).toFixed(1) : '0.0';
                const winMorningPct = winTotal > 0
                  ? Math.max(0, 100.0 - parseFloat(winEveningPct) - parseFloat(winDaytimePct)).toFixed(1)
                  : '0.0';

                // Geographic split (100% pure real D1 city hits)
                const activeGeoTotal = cityBkkCount + cityRegionalCount + cityIntlCount;
                const hasRealGeo = activeGeoTotal > 0;
                const geoDenom = Math.max(1, activeGeoTotal);
                const geoBkkPct = hasRealGeo ? ((cityBkkCount / geoDenom) * 100).toFixed(1) : '0.0';
                const geoRegPct = hasRealGeo ? ((cityRegionalCount / geoDenom) * 100).toFixed(1) : '0.0';
                const geoIntlPct = hasRealGeo ? Math.max(0, 100.0 - parseFloat(geoBkkPct) - parseFloat(geoRegPct)).toFixed(1) : '0.0';
                const geoThTotalPct = hasRealGeo ? (parseFloat(geoBkkPct) + parseFloat(geoRegPct)).toFixed(1) : '0.0';

                // 7-Day Rolling Daily Visits Series (oldest to newest ICT date, 100% real D1)
                const dailySeries = dates.slice().reverse().map((d) => ({
                  date: d,
                  visits: metricMap.get(`telem:${d}:total_visits`) || 0,
                  unique_visits: metricMap.get(`telem:${d}:uniq_visits`) || 0,
                }));

                // Real 7d Peak Day, Off-Peak Tue-Thu Avg, and Matchday (Fri-Mon) vs Weekday (Tue-Thu) Share
                let overallMaxVisits = 0;
                let peakDayDate = '';
                let offPeakSum = 0;
                let offPeakDays = 0;
                let matchdaySum = 0;
                dailySeries.forEach((item) => {
                  if (item.visits >= overallMaxVisits && (item.visits > 0 || !peakDayDate)) {
                    overallMaxVisits = item.visits;
                    peakDayDate = item.date;
                  }
                  const dt = new Date(item.date + 'T12:00:00Z');
                  const dow = Number.isNaN(dt.getTime()) ? 0 : dt.getUTCDay();
                  if (dow >= 2 && dow <= 4) {
                    offPeakSum += item.visits;
                    offPeakDays += 1;
                  } else {
                    matchdaySum += item.visits;
                  }
                });
                const matchdayActiveUsers = overallMaxVisits;
                const offPeakDau = offPeakDays > 0 ? Math.round(offPeakSum / offPeakDays) : 0;
                const splitTotal = matchdaySum + offPeakSum;
                const matchdaySharePct = splitTotal > 0 ? Math.round((matchdaySum / splitTotal) * 100) : 0;
                const offpeakSharePct = splitTotal > 0 ? (100 - matchdaySharePct) : 0;
                const avgSessionSec = globalDwellSess > 0
                  ? Math.round(globalDwellSec / globalDwellSess)
                  : null;

                // Real 7-Day Feature Adoption (Every active tab + Pitch Modal, sorted desc)
                const rawFeatureDefs = [
                  { key: 'gameweek-view', count: featTabLive, label_th: 'คะแนนสด & โบนัส (Live Standings & BPS)', label_en: 'Live Standings & BPS' },
                  { key: 'pitch_opens', count: featPitchOpens, label_th: 'ส่องผัง 11 ตัวจริงคู่แข่ง (Squad Pitch Modal)', label_en: 'Squad Pitch Modal' },
                  { key: 'prizes-view', count: featTabPrizes, label_th: 'เงินรางวัล & บัญชีรับจ่าย (Prizes & Ledger)', label_en: 'Prizes & Ledger' },
                  { key: 'transfer-advisor-view', count: featTabTransferAdvisor, is_new: true, label_th: 'แนะนำการย้ายตัว (Transfer Advisor)', label_en: 'Transfer Advisor' },
                  { key: 'transfers-view', count: featTabTransfers, label_th: 'วิเคราะห์การย้ายตัว (Transfers Analytics)', label_en: 'Transfers Analytics' },
                  { key: 'highlights-view', count: featTabHighlight, label_th: 'ไฮไลท์ & พากย์กูรู (Highlights & Pundit)', label_en: 'Highlights & Pundit' },
                  { key: 'competition-view', count: featTabComp, label_th: 'สถานะชิปทั้งลีก (Chips Matrix)', label_en: 'Chips Matrix' },
                  { key: 'global-radar-view', count: featTabGlobalRadar, label_th: 'เรดาร์ฟอร์มรวม (Global Radar)', label_en: 'Global Radar' },
                  { key: 'cup-view', count: featTabCup, label_th: 'บอลถ้วยน็อคเอาท์ (Knockout Cup)', label_en: 'Knockout Cup' },
                  { key: 'hall-of-fame-view', count: featTabHof, label_th: 'ทำเนียบแชมป์ & สถิติ (Hall of Fame)', label_en: 'Hall of Fame' },
                  { key: 'special_minigames', count: featTabSpecial, label_th: "มินิเกมพิเศษ (Shi'62 / Bramann)", label_en: "Special Mini-Games (Shi'62 / Bramann)" },
                  { key: 'rules-view', count: featTabRules, label_th: 'กติกามินิลีก (League Rules)', label_en: 'League Rules' },
                  { key: 'about-view', count: featTabAbout, label_th: 'Dev Corner & สถาปัตยกรรม', label_en: 'Dev Corner & Architecture' },
                ];
                const totalFeatHits = rawFeatureDefs.reduce((acc, it) => acc + it.count, 0);
                const featureItemsSorted = rawFeatureDefs
                  .map((it) => ({
                    ...it,
                    pct: totalFeatHits > 0 ? ((it.count / totalFeatHits) * 100).toFixed(1) : '0.0',
                  }))
                  .sort((a, b) => (b.count - a.count));

                // Real Paid/Prize vs Community/Tier-2 Segment Comparison (7d D1 views)
                let prizeTeamsSum = 0;
                let prizeViewsSum = 0;
                let prizeLeaguesCnt = 0;
                let commAllTeamsSum = 0;
                let commAllViewsSum = 0;
                let commAllLeaguesCnt = 0;
                let commT1TeamsSum = 0;
                let commT1ViewsSum = 0;
                let commT1LeaguesCnt = 0;
                let allT1TeamsSum = 0;
                let allT1ViewsSum = 0;
                let allT1LeaguesCnt = 0;
                let topPrizeLeague = null;

                for (const lMeta of Object.values(liveLeagueSummaries)) {
                  if (lMeta.status === 'paused' || lMeta.status === 'archived') continue;
                  const lid = String(lMeta.id);
                  const views7d = (leaguesOutput[lid] && Number(leaguesOutput[lid].views)) || 0;
                  const tCnt = Number(lMeta.teams || 0);
                  const poolVal = Number(lMeta.pool || 0);
                  const isTier2 = Number(lMeta.tier) === 2;
                  if (!isTier2) {
                    allT1LeaguesCnt += 1;
                    allT1TeamsSum += tCnt;
                    allT1ViewsSum += views7d;
                  }
                  if (lMeta.is_prize_league || poolVal > 0 || Number(lMeta.pool_usd || 0) > 0) {
                    prizeLeaguesCnt += 1;
                    prizeTeamsSum += tCnt;
                    prizeViewsSum += views7d;
                    const vpt = tCnt > 0 ? Number((views7d / tCnt).toFixed(1)) : 0;
                    if (!topPrizeLeague || vpt > topPrizeLeague.visits_per_team_7d) {
                      topPrizeLeague = { id: lid, name: lMeta.name, teams: tCnt, views_7d: views7d, pool: poolVal, visits_per_team_7d: vpt };
                    }
                  } else {
                    commAllLeaguesCnt += 1;
                    commAllTeamsSum += tCnt;
                    commAllViewsSum += views7d;
                    if (!isTier2) {
                      commT1LeaguesCnt += 1;
                      commT1TeamsSum += tCnt;
                      commT1ViewsSum += views7d;
                    }
                  }
                }
                const prizeVpt = prizeTeamsSum > 0 ? Number((prizeViewsSum / prizeTeamsSum).toFixed(1)) : 0;
                const commAllVpt = commAllTeamsSum > 0 ? Number((commAllViewsSum / commAllTeamsSum).toFixed(1)) : 0;
                const commT1Vpt = commT1TeamsSum > 0 ? Number((commT1ViewsSum / commT1TeamsSum).toFixed(1)) : 0;
                const allT1Vpt = allT1TeamsSum > 0 ? Number((allT1ViewsSum / allT1TeamsSum).toFixed(1)) : 0;
                const segMultiplier = (prizeVpt > 0 && commAllVpt > 0) ? Number((prizeVpt / commAllVpt).toFixed(1)) : null;

                const featuresSummary = {
                  total_interactions: totalFeatHits,
                  items: featureItemsSorted,
                  pitch_opens: featPitchOpens,
                  segment_comparison: {
                    prize_leagues: {
                      leagues_count: prizeLeaguesCnt,
                      total_teams: prizeTeamsSum,
                      total_views_7d: prizeViewsSum,
                      visits_per_team_7d: prizeVpt,
                    },
                    community_leagues: {
                      leagues_count: commAllLeaguesCnt,
                      total_teams: commAllTeamsSum,
                      total_views_7d: commAllViewsSum,
                      visits_per_team_7d: commAllVpt,
                    },
                    community_tier1_only: {
                      leagues_count: commT1LeaguesCnt,
                      total_teams: commT1TeamsSum,
                      total_views_7d: commT1ViewsSum,
                      visits_per_team_7d: commT1Vpt,
                    },
                    all_tier1: {
                      leagues_count: allT1LeaguesCnt,
                      total_teams: allT1TeamsSum,
                      total_views_7d: allT1ViewsSum,
                      visits_per_team_7d: allT1Vpt,
                    },
                    top_prize_league: topPrizeLeague,
                    multiplier: segMultiplier,
                  },
                };

                // Cloudflare D1 & Storage Telemetry (All 9 tables in schema.sql)
                let d1RowCount = 0;
                const d1Tables = {
                  telemetry_counters: 0,
                  league_orders: 0,
                  league_admin_notes: 0,
                  app_settings: 0,
                  admin_sessions: 0,
                  league_minigame_admins: 0,
                  league_admin_sessions: 0,
                  league_minigame_gws: 0,
                  league_minigame_revisions: 0,
                };
                if (env.DB) {
                  try {
                    const [tc, lo, lan, aps, asess, lma, las, lmg, lmr] = await Promise.all([
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM telemetry_counters').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM league_orders').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM league_admin_notes').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM app_settings').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM admin_sessions').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM league_minigame_admins').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM league_admin_sessions').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM league_minigame_gws').first().catch(() => null),
                      env.DB.prepare('SELECT COUNT(*) as cnt FROM league_minigame_revisions').first().catch(() => null),
                    ]);
                    d1Tables.telemetry_counters = Number(tc && tc.cnt) || 0;
                    d1Tables.league_orders = Number(lo && lo.cnt) || 0;
                    d1Tables.league_admin_notes = Number(lan && lan.cnt) || 0;
                    d1Tables.app_settings = Number(aps && aps.cnt) || 0;
                    d1Tables.admin_sessions = Number(asess && asess.cnt) || 0;
                    d1Tables.league_minigame_admins = Number(lma && lma.cnt) || 0;
                    d1Tables.league_admin_sessions = Number(las && las.cnt) || 0;
                    d1Tables.league_minigame_gws = Number(lmg && lmg.cnt) || 0;
                    d1Tables.league_minigame_revisions = Number(lmr && lmr.cnt) || 0;
                    d1RowCount = Object.values(d1Tables).reduce((acc, v) => acc + v, 0);
                  } catch (_) {}
                }

                // FPL Sync Engine Telemetry (from data/admin_summary.json only)
                const syncTelem = data.sync_telemetry || {
                  sync_duration_sec: null,
                  api_calls_count: null,
                  api_retry_count: null,
                  api_rate_limit_count: null,
                  master_payload_bytes: null,
                  tier1_teams_count: data.portfolio.total_managers_tier1,
                  total_teams_count: data.portfolio.total_managers_all,
                  tier1_leagues_count: data.portfolio.tier1_leagues_count,
                  total_leagues_count: data.portfolio.total_leagues_count,
                  smart_commit_active: true,
                  last_sync: data.last_sync || null,
                  last_sync_iso: data.last_sync_iso || null,
                };
                const syncHealth = computeSyncHealth(
                  data.last_sync_iso || syncTelem.last_sync_iso,
                  now,
                  syncTelem.smart_commit_active !== false
                );

                const lifetimeTotalViews = metricMap.get('lifetime:total_views') || 0;

                // Real 24-hour & 7-day Health & Error Monitor (Zero synthetic inflation)
                const hourlyVisitsByUtcHour = new Map();
                for (const [mKey, mVal] of metricMap.entries()) {
                  const lhMatch = mKey.match(/^telem:(\d{4}-\d{2}-\d{2}):l:(?:\d+|landing):h:(\d{1,2})$/);
                  if (lhMatch) {
                    const key24 = `${lhMatch[1]}:${Number(lhMatch[2])}`;
                    hourlyVisitsByUtcHour.set(key24, (hourlyVisitsByUtcHour.get(key24) || 0) + mVal);
                  }
                }

                const monitorSeries24h = [];
                const last24hSeries = [];
                let m24Visits = 0;
                let m24UniqueVisits = 0;
                let m24ApiOk = 0;
                let m24ClientErr = 0;
                let m24UpstreamErr = 0;
                const anomalyWindows24h = [];

                for (let ago = 23; ago >= 0; ago--) {
                  const t = new Date(now.getTime() - ago * 3600000);
                  const { date: iDate, hour: iHour } = getIctNowParts(t);
                  const uDate = t.toISOString().split('T')[0];
                  const pfx = `telem:${iDate}`;
                  const legacyPfx = (iHour < 7 && uDate <= '2026-11-16' && uDate !== iDate) ? `telem:${uDate}` : null;
                  const label = `${String(iHour).padStart(2, '0')}:00`;
                  const visits = (hourlyVisitsByUtcHour.get(`${iDate}:${iHour}`) || 0) +
                    (legacyPfx ? (hourlyVisitsByUtcHour.get(`${uDate}:${iHour}`) || 0) : 0);
                  const uniqueVisits = metricMap.get(`${pfx}:uniq:h:${iHour}`) || 0;
                  const apiOk = (metricMap.get(`${pfx}:api:ok:h:${iHour}`) || 0) +
                    (legacyPfx ? (metricMap.get(`${legacyPfx}:api:ok:h:${iHour}`) || 0) : 0);
                  const cErr = (metricMap.get(`${pfx}:err:client:h:${iHour}`) || 0) +
                    (legacyPfx ? (metricMap.get(`${legacyPfx}:err:client:h:${iHour}`) || 0) : 0);
                  const uErr = (metricMap.get(`${pfx}:err:upstream:h:${iHour}`) || 0) +
                    (legacyPfx ? (metricMap.get(`${legacyPfx}:err:upstream:h:${iHour}`) || 0) : 0);
                  const totalErr = cErr + uErr;
                  const activity = visits + apiOk;
                  const totalEvents = activity + totalErr;
                  const bucketStatus = totalErr === 0
                    ? 'healthy'
                    : (uErr > 0 || totalErr >= 5 || (cErr >= 3 && totalEvents > 0 && (totalErr / totalEvents) >= 0.05) ? 'incident' : 'warning');

                  m24Visits += visits;
                  m24UniqueVisits += uniqueVisits;
                  m24ApiOk += apiOk;
                  m24ClientErr += cErr;
                  m24UpstreamErr += uErr;

                  last24hSeries.push({
                    label,
                    date: iDate,
                    hour: iHour,
                    visits,
                    unique_visits: uniqueVisits,
                  });

                  const item = {
                    label,
                    ict_date: iDate,
                    utc_date: uDate,
                    ict_hour: iHour,
                    visits,
                    unique_visits: uniqueVisits,
                    api_ok: apiOk,
                    activity,
                    client_errors: cErr,
                    upstream_errors: uErr,
                    total_errors: totalErr,
                    status: bucketStatus,
                  };
                  monitorSeries24h.push(item);
                  if (totalErr > 0) anomalyWindows24h.push(item);
                }

                const m24TotalErr = m24ClientErr + m24UpstreamErr;
                const m24Activity = m24Visits + m24ApiOk;
                const m24Denom = Math.max(1, m24Activity + m24TotalErr);
                const m24ErrPct = m24TotalErr === 0 ? '0.00' : ((m24TotalErr / m24Denom) * 100).toFixed(2);
                const m24UptimePct = m24TotalErr === 0 ? '100.00' : Math.max(0, 100 - (m24TotalErr / m24Denom) * 100).toFixed(2);
                const m24Status = m24TotalErr === 0
                  ? 'healthy'
                  : (m24UpstreamErr > 0 || m24TotalErr >= 10 || (m24ClientErr >= 3 && parseFloat(m24ErrPct) >= 2.0) ? 'incident' : 'warning');

                let m7Visits = 0;
                let m7ApiOk = 0;
                let m7ClientErr = 0;
                let m7UpstreamErr = 0;
                const anomalyWindows7d = [];
                const monitorSeries7d = dates.slice().reverse().map((d) => {
                  const pfx = `telem:${d}`;
                  const visits = metricMap.get(`${pfx}:total_visits`) || 0;
                  const apiOk = metricMap.get(`${pfx}:api:ok`) || 0;
                  const cErr = metricMap.get(`${pfx}:err:client`) || 0;
                  const uErr = metricMap.get(`${pfx}:err:upstream`) || 0;
                  const totalErr = cErr + uErr;
                  const activity = visits + apiOk;
                  const totalEvents = activity + totalErr;
                  const dayStatus = totalErr === 0
                    ? 'healthy'
                    : (uErr >= 3 || totalErr >= 10 || (cErr >= 3 && totalEvents > 0 && (totalErr / totalEvents) >= 0.05) ? 'incident' : 'warning');

                  m7Visits += visits;
                  m7ApiOk += apiOk;
                  m7ClientErr += cErr;
                  m7UpstreamErr += uErr;

                  const dayObj = {
                    date: d,
                    visits,
                    api_ok: apiOk,
                    activity,
                    client_errors: cErr,
                    upstream_errors: uErr,
                    total_errors: totalErr,
                    status: dayStatus,
                  };
                  if (totalErr > 0) anomalyWindows7d.push(dayObj);
                  return dayObj;
                });

                const m7TotalErr = m7ClientErr + m7UpstreamErr;
                const m7Activity = m7Visits + m7ApiOk;
                const m7Denom = Math.max(1, m7Activity + m7TotalErr);
                const m7ErrPct = m7TotalErr === 0 ? '0.00' : ((m7TotalErr / m7Denom) * 100).toFixed(2);
                const m7UptimePct = m7TotalErr === 0 ? '100.00' : Math.max(0, 100 - (m7TotalErr / m7Denom) * 100).toFixed(2);
                const m7Status = m7TotalErr === 0
                  ? 'healthy'
                  : (m7UpstreamErr >= 3 || m7TotalErr >= 20 || (m7ClientErr >= 5 && parseFloat(m7ErrPct) >= 2.0) ? 'incident' : 'warning');

                const errCats7d = {
                  js_error: 0,
                  api_timeout: 0,
                  api_http: 0,
                  data_load: 0,
                  upstream_5xx: 0,
                  upstream_fixtures: 0,
                };
                for (const d of dates) {
                  const pfx = `telem:${d}`;
                  errCats7d.js_error += metricMap.get(`${pfx}:err:cat:js_error`) || 0;
                  errCats7d.api_timeout += metricMap.get(`${pfx}:err:cat:api_timeout`) || 0;
                  errCats7d.api_http += metricMap.get(`${pfx}:err:cat:api_http`) || 0;
                  errCats7d.data_load += metricMap.get(`${pfx}:err:cat:data_load`) || 0;
                  errCats7d.upstream_5xx += (metricMap.get(`${pfx}:err:cat:upstream_5xx`) || 0) + (metricMap.get(`${pfx}:err:cat:upstream_picks`) || 0);
                  errCats7d.upstream_fixtures += metricMap.get(`${pfx}:err:cat:upstream_fixtures`) || 0;
                }

                const todayIctPfx = `telem:${dates[0]}`;
                const todayVisitsD1 = metricMap.get(`${todayIctPfx}:total_visits`) || 0;
                const todayApiOkD1 = metricMap.get(`${todayIctPfx}:api:ok`) || 0;
                const todayErrD1 = (metricMap.get(`${todayIctPfx}:err:client`) || 0) + (metricMap.get(`${todayIctPfx}:err:upstream`) || 0);
                const todayEdgeHit = metricMap.get(`${todayIctPfx}:edge:hit`) || 0;
                const todayEdgeMiss = metricMap.get(`${todayIctPfx}:edge:miss`) || 0;
                const workerReqsToday = todayEdgeHit + todayEdgeMiss + todayVisitsD1;
                const cacheSampleTotal7d = hit7d + miss7d;
                const edgeCacheHitPct = cacheSampleTotal7d > 0
                  ? Number(((hit7d / cacheSampleTotal7d) * 100).toFixed(1))
                  : null;
                const estD1WritesToday = Math.min(
                  (todayVisitsD1 * 5) + (Math.round(todayEdgeHit / 10) * 3) + (todayEdgeMiss * 3) + (todayApiOkD1 > 0 && todayEdgeHit === 0 && todayEdgeMiss === 0 ? todayApiOkD1 * 2 : 0) + (todayErrD1 * 3),
                  100000
                );

                data.edge_telemetry = {
                  is_live: true,
                  telemetry_model: 'real_d1_live_100',
                  raw_live_visits_7d: totalKvVisits,
                  lifetime_total_views: lifetimeTotalViews,
                  weekly_visits: dynamicVisits,
                  daily_reach: dailyAvgReach,
                  matchday_active_users: matchdayActiveUsers,
                  peak_day_visits_7d: matchdayActiveUsers,
                  peak_day_date: peakDayDate || null,
                  off_peak_dau: offPeakDau,
                  matchday_vs_offpeak: {
                    matchday_visits: matchdaySum,
                    offpeak_visits: offPeakSum,
                    matchday_pct: matchdaySharePct,
                    offpeak_pct: offpeakSharePct,
                  },
                  avg_session_sec: avgSessionSec,
                  total_pool_gmv: data.portfolio.total_pool_gmv,
                  daily_series: dailySeries,
                  hourly_series: hourlySeries,
                  last24h_series: last24hSeries,
                  has_hourly_data: totalRealHourlyHits > 0,
                  peak_hour: totalRealHourlyHits > 0 ? peakHour : null,
                  peak_hour_visits: peakHourVisits,
                  peak_windows: {
                    total_hits: winTotal,
                    evening_matchday: { hits: winEveningHits, pct: winEveningPct },
                    daytime_planning: { hits: winDaytimeHits, pct: winDaytimePct },
                    morning_settlement: { hits: winMorningHits, pct: winMorningPct },
                  },
                  browsers: {
                    total: activeSrcTotal,
                    line: { count: lineCount, pct: linePct },
                    safari: { count: safariCount, pct: safariPct },
                    chrome: { count: chromeCount, pct: chromePct },
                    fb: { count: fbCount, pct: fbPct },
                    other: { count: otherSrcCount, pct: otherPct },
                  },
                  sources: {
                    line: { count: lineCount, pct: linePct },
                    safari: { count: safariCount, pct: safariPct },
                    chrome: { count: chromeCount, pct: chromePct },
                    fb: { count: fbCount, pct: fbPct },
                    other: { count: otherSrcCount, pct: otherPct },
                  },
                  locale: {
                    total: localeTotal,
                    th: { count: langThCount, pct: langThPct },
                    en: { count: langEnCount, pct: langEnPct },
                  },
                  geo: {
                    total: activeGeoTotal,
                    has_data: hasRealGeo,
                    colo,
                    th_total_pct: geoThTotalPct,
                    bkk_metro: { count: cityBkkCount, pct: geoBkkPct },
                    regional: { count: cityRegionalCount, pct: geoRegPct },
                    intl: { count: cityIntlCount, pct: geoIntlPct },
                  },
                  devices: {
                    window_days: activeDevicesDefault.window_days,
                    mobile: activeDevicesDefault.mobile,
                    desktop: activeDevicesDefault.desktop,
                    tablet: activeDevicesDefault.tablet,
                    w1: devices1dObj,
                    w7: devices7dObj,
                    w30: devices30dObj,
                  },
                  leagues: leaguesOutput,
                  landing_page: {
                    views_7d: landingViews7d,
                    views_today: landingViewsToday,
                    league_views_7d: totalLeaguesVisits,
                  },
                  features: featuresSummary,
                  system_performance: {
                    d1_row_count: d1RowCount,
                    d1_tables: d1Tables,
                    d1_daily_writes_used: estD1WritesToday,
                    d1_daily_writes_limit: 100000,
                    worker_reqs_today: workerReqsToday,
                    worker_reqs_today_hit: todayEdgeHit,
                    worker_reqs_today_miss: todayEdgeMiss,
                    edge_cache_hit_pct: edgeCacheHitPct,
                    edge_cache_sample_total_7d: cacheSampleTotal7d,
                    edge_cache_hit_7d: hit7d,
                    edge_cache_miss_7d: miss7d,
                    sync: syncTelem,
                    scaling: {
                      tier1_used_teams: data.portfolio.total_managers_tier1,
                      tier1_safe_capacity_leagues: 30,
                      tier1_safe_capacity_teams: 500,
                      tier1_headroom_teams: Math.max(0, 500 - data.portfolio.total_managers_tier1),
                      tier1_headroom_leagues: Math.max(0, 30 - data.portfolio.tier1_leagues_count),
                      tier2_autopicks_max_teams: 3000,
                      tier2_capacity: 'Auto-Picks Live ≤ 3,000 teams (Decoupled JSON)',
                      peak_concurrent_capacity: '3,000 - 5,000 users',
                    }
                  },
                  monitor: {
                    sync_health: syncHealth,
                    summary_24h: {
                      activity_count: m24Activity,
                      visits_count: m24Visits,
                      unique_visits_count: m24UniqueVisits,
                      api_ok_count: m24ApiOk,
                      client_errors: m24ClientErr,
                      upstream_errors: m24UpstreamErr,
                      total_errors: m24TotalErr,
                      error_rate_pct: m24ErrPct,
                      uptime_pct: m24UptimePct,
                      status: m24Status,
                    },
                    summary_7d: {
                      activity_count: m7Activity,
                      visits_count: m7Visits,
                      api_ok_count: m7ApiOk,
                      client_errors: m7ClientErr,
                      upstream_errors: m7UpstreamErr,
                      total_errors: m7TotalErr,
                      error_rate_pct: m7ErrPct,
                      uptime_pct: m7UptimePct,
                      status: m7Status,
                    },
                    error_categories_7d: errCats7d,
                    anomaly_windows_24h: anomalyWindows24h,
                    anomaly_windows_7d: anomalyWindows7d,
                    series_24h: monitorSeries24h,
                    series_7d: monitorSeries7d,
                  },
                  live_hits_recorded: totalKvVisits,
                };
              }
            } catch (err) {
              console.warn('Telemetry enrichment warning:', err);
            }

            data.edge_metadata = {
              colo,
              environment: (env && env.ENVIRONMENT) ? String(env.ENVIRONMENT) : 'production',
              github_branch: safeBranch,
              edge_timestamp: new Date().toISOString(),
              forced_refresh: isForce,
              data_source: (env && env.DB) ? 'Cloudflare D1 SQL' : ((env && env.ANALYTICS_KV) ? 'Cloudflare KV' : 'Static Multi-League JSON')
            };

            const rawMaxGw = Number(data && data.max_gw);
            const ghSyncCfg = resolveGitHubSyncConfig(env);
            const wakeupSaved = await loadSyncWakeupState(env);
            const syncWakeupSummary = {
              configured: Boolean(ghSyncCfg.token),
              cron: '*/15 * * * *',
              workflow_url: ghSyncCfg.workflowUrl,
              last_status: (wakeupSaved && wakeupSaved.last_status) || 'idle',
              last_check_iso: (wakeupSaved && wakeupSaved.last_check_iso) || null,
              last_reason: (wakeupSaved && wakeupSaved.last_reason) || null,
              last_dispatch_iso: (wakeupSaved && wakeupSaved.last_dispatch_iso) || null,
              last_dispatch_reason: (wakeupSaved && wakeupSaved.last_dispatch_reason) || null,
              last_active_run_url: (wakeupSaved && wakeupSaved.last_active_run_url) || null,
              last_error: (wakeupSaved && wakeupSaved.last_error) || null,
            };
            const compactAdminPayload = {
              ok: true,
              season: (typeof data.season === 'string' && data.season.trim()) ? data.season.trim() : getCurrentFplSeason(),
              last_sync: data.last_sync || null,
              last_sync_iso: data.last_sync_iso || null,
              max_gw: (Number.isInteger(rawMaxGw) && rawMaxGw >= 1 && rawMaxGw <= 38) ? rawMaxGw : null,
              portfolio: data.portfolio,
              fpl_upstream: data.fpl_upstream || null,
              edge_telemetry: data.edge_telemetry || null,
              edge_metadata: data.edge_metadata,
              sync_wakeup: syncWakeupSummary,
              config_fetch_warning: Boolean(data.config_fetch_warning),
            };

            return new Response(JSON.stringify(compactAdminPayload), {
              status: 200,
              headers: ADMIN_JSON_HEADERS,
            });
          }
          throw new Error(`Upstream returned ${resp ? resp.status : 'network_error'}`);
        } catch (err) {
          return new Response(
            JSON.stringify({ error: err.message, status: 'fallback_needed' }),
            { status: 500, headers: ADMIN_JSON_HEADERS }
          );
        }
      }

      // 5. Render Executive Summary Dashboard (reject unknown /api/admin/* paths cleanly, redirect /login if authenticated)
      if (path === '/api/admin' || path.startsWith('/api/admin/')) {
        return new Response(JSON.stringify({ success: false, error: 'Admin API endpoint not found' }), {
          status: 404,
          headers: ADMIN_JSON_HEADERS,
        });
      }
      if (path === '/login' || path === '/admin/login') {
        return new Response(null, {
          status: 302,
          headers: {
            ...SHARED_SECURITY_HEADERS,
            'Cache-Control': 'no-store, private',
            'Location': adminRedirectTarget,
          },
        });
      }
      const dashNonce = generateCspNonce();
      return new Response(renderDashboardHtml(colo, auth.provider, auth.identity, resolvePublicSiteOrigin(env), dashNonce), {
        status: 200,
        headers: buildAdminHtmlHeaders(dashNonce),
      });
    }

    // 1. Health Check Endpoint
    if (path === '/health') {
      const workerEnv = (env && env.ENVIRONMENT) ? String(env.ENVIRONMENT) : 'production';
      const rawGhBranch = (env && typeof env.GITHUB_BRANCH === 'string' && env.GITHUB_BRANCH.trim()) ? env.GITHUB_BRANCH.trim() : 'main';
      return new Response(
        JSON.stringify({
          status: 'ok',
          worker: 'fplsawadika-live-engine',
          environment: workerEnv,
          github_branch: rawGhBranch,
          has_db: Boolean(env && env.DB),
          has_kv: Boolean(env && env.ANALYTICS_KV),
          has_github_dispatch: Boolean(env && typeof env.GITHUB_DISPATCH_TOKEN === 'string' && env.GITHUB_DISPATCH_TOKEN.trim()),
          colo,
          timestamp: new Date().toISOString(),
        }),
        {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        }
      );
    }

    // 1.5 Public Lifetime Site Views Counter (Edge Cached 30s)
    if (path === '/visitors' || path === '/api/visitors') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      const cache = caches.default;
      const visitorsCacheUrl = new URL(request.url);
      visitorsCacheUrl.search = '';
      const visitorsCacheKey = new Request(visitorsCacheUrl.toString(), { method: 'GET' });
      const cachedVisitors = await cache.match(visitorsCacheKey);
      if (cachedVisitors) {
        scheduleWorkerCacheMetric(env, ctx, true);
        const hitHeaders = new Headers(cachedVisitors.headers);
        hitHeaders.set('X-FPL-Edge-Cache', 'HIT');
        hitHeaders.set('X-FPL-Edge-Colo', colo);
        return new Response(request.method === 'HEAD' ? null : cachedVisitors.body, {
          status: cachedVisitors.status,
          headers: hitHeaders,
        });
      }

      let views = 0;
      let source = 'unavailable';
      try {
        if (env && env.DB) {
          const row = await env.DB.prepare(
            "SELECT val FROM telemetry_counters WHERE metric = 'lifetime:total_views' LIMIT 1"
          ).first();
          if (row && row.val !== undefined && row.val !== null) {
            views = Number(row.val) || 0;
            source = 'edge-d1';
          } else {
            const sumRow = await env.DB.prepare(
              "SELECT COALESCE(SUM(val), 0) AS total FROM telemetry_counters WHERE metric LIKE '%:views'"
            ).first();
            views = Number(sumRow && sumRow.total) || 0;
            source = 'edge-d1-sum';
          }
        } else if (env && env.ANALYTICS_KV) {
          const raw = await env.ANALYTICS_KV.get('lifetime:total_views');
          views = parseInt(raw || '0', 10) || 0;
          source = 'edge-kv';
        }
      } catch (err) {
        console.warn('Public visitors read warning:', err);
      }

      const payload = JSON.stringify({
        views,
        since: '2026-11-03',
        source,
      });
      const resp = new Response(request.method === 'HEAD' ? null : payload, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=30, s-maxage=30, stale-while-revalidate=120',
          'X-FPL-Edge-Cache': 'MISS',
          'X-FPL-Edge-Colo': colo,
        },
      });
      if (request.method === 'GET' && source !== 'unavailable' && ctx && ctx.waitUntil) {
        ctx.waitUntil(cache.put(visitorsCacheKey, resp.clone()).catch(() => {}));
        scheduleWorkerCacheMetric(env, ctx, false, true);
      }
      return resp;
    }

    // 1.6 Public Read-Only FPL League Lookup for Landing Page Order Slip (/api/public/league-preview?id=...)
    if (path === '/api/public/league-preview') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      if (!(await allowIpRateLimit(request, 'public_league_preview', 20, ctx, false, env))) {
        return new Response(JSON.stringify({ success: false, error: 'Too many lookups. Please wait a minute.' }), {
          status: 429,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      const lid = (url.searchParams.get('id') || '').trim();
      if (!/^\d{1,12}$/.test(lid)) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid numeric League ID' }), {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      const preview = await fetchFplLeaguePreview(lid, url.origin, colo, ctx, 6000);
      if (preview.cachedResponse) {
        const hitHeaders = new Headers(preview.cachedResponse.headers);
        hitHeaders.set('X-FPL-Edge-Cache', 'HIT');
        hitHeaders.set('X-FPL-Edge-Colo', colo);
        return new Response(request.method === 'HEAD' ? null : preview.cachedResponse.body, {
          status: preview.cachedResponse.status,
          headers: hitHeaders,
        });
      }
      if (preview.not_found) {
        return new Response(request.method === 'HEAD' ? null : preview.payload, {
          status: 404,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
            'X-FPL-Edge-Cache': 'MISS',
            'X-FPL-Edge-Colo': colo,
          },
        });
      }
      if (!preview.ok) {
        return new Response(
          JSON.stringify({
            success: false,
            league_id: lid,
            ...(preview.upstream_status ? { upstream_status: preview.upstream_status } : { error: preview.error || 'upstream_error' }),
          }),
          {
            status: 502,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
          }
        );
      }
      return new Response(request.method === 'HEAD' ? null : preview.payload, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120',
          'X-FPL-Edge-Cache': 'MISS',
          'X-FPL-Edge-Colo': colo,
        },
      });
    }

    // 1.65 Self-Service Mini-Game Public Overlay & League-Admin Endpoints
    if (path === '/api/minigames/public') {
      const mgApi = await loadMinigameApi();
      return mgApi.handlePublicMinigamesGet(request, env, ctx, {
        CORS_HEADERS,
        FPL_HEADERS,
        fetchUpstreamWithTimeout,
        resolvePublicSiteOrigin,
        allowIpRateLimit,
      });
    }
    if (path.startsWith('/api/league-admin/')) {
      const mgApi = await loadMinigameApi();
      return mgApi.handleLeagueAdminRequest(request, env, ctx, {
        SHARED_SECURITY_HEADERS,
        isOrderOriginAllowed,
        resolvePublicSiteOrigin,
        allowIpRateLimit,
        readBodyWithByteLimit,
        fetchUpstreamWithTimeout,
        FPL_HEADERS,
      });
    }

    // 1.7 Public Customer Order Creation, Status Tracking & Slip Upload (/api/public/orders*)
    if (path === '/api/public/orders') {
      const orderCors = buildOrderCorsHeaders(request, env);
      const orderJsonHeaders = { ...orderCors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
          status: 405,
          headers: orderJsonHeaders,
        });
      }
      const reqOrigin = request.headers.get('origin');
      if (!isOrderOriginAllowed(reqOrigin, env) && !(env && env.ENVIRONMENT === 'staging' && !reqOrigin)) {
        return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
          status: 403,
          headers: orderJsonHeaders,
        });
      }
      if (!(await allowIpRateLimit(request, 'public_orders', 4, ctx, true, env))) {
        return new Response(JSON.stringify({ success: false, error: 'Too many requests. Please wait a minute.' }), {
          status: 429,
          headers: orderJsonHeaders,
        });
      }
      if (!env || !env.DB) {
        return new Response(JSON.stringify({ success: false, error: 'Order database temporarily unavailable' }), {
          status: 503,
          headers: orderJsonHeaders,
        });
      }
      const orderBodyRes = await readBodyWithByteLimit(request, 8192);
      if (!orderBodyRes.ok) {
        return new Response(JSON.stringify({ success: false, error: orderBodyRes.status === 413 ? 'Payload too large' : 'Empty body' }), {
          status: orderBodyRes.status,
          headers: orderJsonHeaders,
        });
      }
      const rawText = orderBodyRes.text;
      let body = null;
      try {
        body = JSON.parse(rawText);
      } catch (_) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid JSON payload' }), {
          status: 400,
          headers: orderJsonHeaders,
        });
      }

      const leagueId = String((body && body.league_id) || '').trim();
      const customerEmail = String((body && body.email) || '').trim().toLowerCase();
      const customerLine = String((body && body.line_id) || '').trim().slice(0, 80);
      const rulesText = String((body && body.rules_text) || '').trim().slice(0, 1500);
      const structuredObj = sanitizeOrderRulesStructured(
        (body && body.rules_structured) ||
        (body && typeof body.rules_json === 'string' ? (() => { try { return JSON.parse(body.rules_json); } catch (_) { return null; } })() : body && body.rules_json)
      );
      const rulesJson = structuredObj ? JSON.stringify(structuredObj).slice(0, 1500) : '';
      let leagueName = String((body && body.league_name) || '').trim().slice(0, 120);
      const teamCountRaw = Number(body && body.team_count);
      let teamCount = (Number.isFinite(teamCountRaw) && teamCountRaw >= 0 && teamCountRaw <= 5000) ? Math.floor(teamCountRaw) : 0;
      const currency = String((body && body.currency) || 'THB').toUpperCase() === 'USD' ? 'USD' : 'THB';
      const teamTier = String((body && body.team_tier) || 'tier1') === 'tier2' ? 'tier2' : 'tier1';
      const lang = String((body && body.lang) || 'th') === 'en' ? 'en' : 'th';

      if (!/^\d{1,12}$/.test(leagueId)) {
        return new Response(JSON.stringify({ success: false, error: lang === 'en' ? 'Please enter your numeric FPL League ID.' : 'กรุณาระบุรหัส League ID เป็นตัวเลข' }), {
          status: 400,
          headers: orderJsonHeaders,
        });
      }
      if (!customerEmail || customerEmail.length > 160 || !/^[^\s@<>()\[\]\\,;:\"]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(customerEmail)) {
        return new Response(JSON.stringify({ success: false, error: lang === 'en' ? 'Please enter a valid email address.' : 'กรุณากรอกอีเมลให้ถูกต้อง' }), {
          status: 400,
          headers: orderJsonHeaders,
        });
      }

      const showcaseResponse = () => new Response(
        JSON.stringify({
          success: false,
          code: 'showcase_league',
          error: lang === 'en'
            ? `League ${leagueId} is one of our public demo leagues, so it cannot be ordered here. If this is your league, please contact us via LINE or Email.`
            : `ลีก ${leagueId} เป็นลีกตัวอย่างของเว็บไซต์ จึงสั่งซื้อผ่านหน้านี้ไม่ได้ ถ้าเป็นลีกของคุณ กรุณาติดต่อแอดมินทาง LINE หรือ Email`,
        }),
        { status: 409, headers: orderJsonHeaders }
      );
      if (isShowcaseLeague(leagueId)) return showcaseResponse();

      const tsErrResp = await verifyOrderTurnstile(request, env, body && body.turnstile_token, ['order_create'], lang, orderJsonHeaders);
      if (tsErrResp) return tsErrResp;

      let effectiveTier = teamTier;
      if (teamTier === 'tier1' || !leagueName || teamCount === 0) {
        const preview = await fetchFplLeaguePreview(leagueId, url.origin, colo, ctx, 5000);
        if (preview && preview.not_found) {
          return new Response(
            JSON.stringify({
              success: false,
              error: lang === 'en'
                ? 'FPL Classic League ID not found. Please verify your numeric League ID.'
                : 'ไม่พบรหัส Classic League ID นี้ในระบบ FPL กรุณาตรวจสอบตัวเลขใหม่อีกครั้ง',
            }),
            { status: 400, headers: orderJsonHeaders }
          );
        }
        if (!preview || !preview.ok) {
          if (teamTier === 'tier1') {
            return new Response(
              JSON.stringify({
                success: false,
                code: 'preview_unavailable',
                error: lang === 'en'
                  ? 'Unable to verify FPL league size right now due to FPL server timeout. Please retry in a moment (or select 31+ teams if it is a large league).'
                  : 'ไม่สามารถตรวจสอบขนาดลีกจากเซิร์ฟเวอร์ FPL ได้ชั่วคราว กรุณารอสักครู่แล้วกดลองใหม่อีกครั้ง (หรือเลือกขนาด 31+ ทีมหากเป็นลีกใหญ่)',
              }),
              { status: 503, headers: orderJsonHeaders }
            );
          }
        } else {
          if (preview.name) leagueName = preview.name.slice(0, 120);
          teamCount = preview.team_count;
          if (preview.has_more || preview.team_count > 30) {
            effectiveTier = 'tier2';
          }
        }
      }

      const isTier2 = (effectiveTier === 'tier2' || teamCount > 30);
      const isPromptPayStandard = (currency === 'THB' && !isTier2);
      const plan = isTier2 ? 'tier2_quote' : 'standard';

      // Counted only here: a typo or an FPL outage must not use up the customer's daily orders
      if (!(await allowD1RateLimit(request, env.DB, 'public_orders_daily', 8, 86400000, true, env))) {
        return new Response(JSON.stringify({
          success: false,
          error: lang === 'en'
            ? 'This network has reached its daily order limit. To open more leagues, please contact us via LINE or Email.'
            : 'คำสั่งเปิดลีกจากเครือข่ายนี้ครบโควตาประจำวันแล้ว หากต้องการเปิดเพิ่มกรุณาติดต่อทีมงานผ่าน LINE หรือ Email',
        }), {
          status: 429,
          headers: orderJsonHeaders,
        });
      }
      const takenQuotas = ['public_orders_daily'];
      // Gives the daily uses back when the order failed because of our side
      const refundOrderQuotas = async () => {
        for (const ns of takenQuotas.splice(0)) {
          await refundD1Quota(env.DB, await d1IpQuotaKey(request, ns, 86400000, env));
        }
      };

      try {
        await ensureLeagueOrdersTable(env.DB);
        await ensureAppSettingsTable(env.DB);
        const payCfg = await loadPaymentSettings(env.DB, env);
        const accountName = payCfg.account_name;
        if (isPromptPayStandard && payCfg.mode === 'unconfigured') {
          await refundOrderQuotas();
          return new Response(JSON.stringify({
            success: false,
            error: lang === 'en'
              ? 'QR payment is not available right now. Please contact us via LINE or Email.'
              : 'ระบบชำระเงินด้วย QR ยังไม่พร้อมใช้งาน กรุณาติดต่อแอดมินผ่าน LINE หรือ Email',
          }), {
            status: 503,
            headers: orderJsonHeaders,
          });
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        await pruneExpiredOrdersToStats(env.DB, nowIso, env);

        const activePaidRow = await findPaidLeagueOrder(env.DB, leagueId);
        if (activePaidRow) {
          return new Response(
            JSON.stringify({
              success: false,
              code: 'league_order_in_progress',
              error: lang === 'en'
                ? `An order for League ${leagueId} is already ${activePaidRow.status === 'live' ? 'live' : 'submitted/paid'}. Check your email confirmation or contact support to avoid duplicate payment.`
                : `พบคำสั่งซื้อสำหรับลีก ${leagueId} ที่${activePaidRow.status === 'live' ? 'เปิดใช้งานแล้ว' : 'แนบสลิป/ชำระเงินแล้ว'}อยู่ในระบบ กรุณาตรวจสอบอีเมลหรือติดต่อแอดมินเพื่อป้องกันการโอนซ้ำ`,
            }),
            { status: 409, headers: orderJsonHeaders }
          );
        }

        const liveCfgMap = await fetchLeaguesConfigJson(env);
        const existingCfgLeague = (liveCfgMap && typeof liveCfgMap === 'object' && liveCfgMap[leagueId] && typeof liveCfgMap[leagueId] === 'object')
          ? liveCfgMap[leagueId]
          : null;
        if (isShowcaseLeague(leagueId, liveCfgMap)) return showcaseResponse();
        if (existingCfgLeague) {
          const cfgSt = String(existingCfgLeague.status || 'active').toLowerCase();
          if (cfgSt === 'active' || cfgSt === 'trial') {
            return new Response(
              JSON.stringify({
                success: false,
                code: 'league_already_live',
                error: lang === 'en'
                  ? `League ${leagueId} is already active on FPLSaWaDiKa. Contact support via LINE or Email for renewals or rule updates.`
                  : `ลีก ${leagueId} เปิดใช้งานอยู่บนระบบ FPLSaWaDiKa เรียบร้อยแล้ว หากต้องการต่ออายุหรือปรับกติกา กรุณาติดต่อทีมงานทาง LINE หรือ Email`,
              }),
              { status: 409, headers: orderJsonHeaders }
            );
          }
        }

        const existingToken = String((body && body.existing_token) || '').trim();
        const existingOpen = await env.DB.prepare(`
          SELECT order_id, access_token_hash, league_id, league_name, team_count, plan, currency, amount_satang, status, expires_at
          FROM league_orders
          WHERE league_id = ? AND customer_email = ? AND currency = ? AND plan = ?
            AND status IN ('awaiting_payment', 'quote_requested') AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1
        `).bind(leagueId, customerEmail, currency, plan, nowIso).first();

        if (existingOpen) {
          let ownsExisting = false;
          if (/^[a-f0-9]{16,128}$/i.test(existingToken)) {
            const existingHash = await sha256Hex(existingToken);
            ownsExisting = timingSafeStringEqual(existingOpen.access_token_hash, existingHash);
          }
          if (!ownsExisting) {
            return new Response(
              JSON.stringify({
                success: false,
                code: 'existing_order_exists',
                error: lang === 'en'
                  ? 'An unpaid checkout order for this league and email is already open. Use your checkout link from email or request a new link below.'
                  : 'พบคำสั่งซื้อรอชำระเงินสำหรับลีกและอีเมลนี้เปิดอยู่แล้ว กรุณาเปิดจากลิงก์ในอีเมล หรือกดส่งลิงก์ใหม่ด้านล่าง',
              }),
              { status: 409, headers: orderJsonHeaders }
            );
          }
          await env.DB.prepare(`
            UPDATE league_orders
            SET league_name = CASE WHEN ? != '' THEN ? ELSE league_name END,
                team_count = CASE WHEN ? > 0 THEN ? ELSE team_count END,
                customer_line = ?,
                rules_text = ?,
                rules_json = CASE WHEN ? != '' THEN ? ELSE rules_json END,
                lang = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE order_id = ? AND status = ?
          `).bind(leagueName, leagueName, teamCount, teamCount, customerLine, rulesText, rulesJson, rulesJson, lang, existingOpen.order_id, existingOpen.status).run();
          const reusedPayload = (isPromptPayStandard && payCfg.mode === 'dynamic_qr')
            ? buildPromptPayPayload(payCfg.env_pp_id, (Number(existingOpen.amount_satang) / 100).toFixed(2))
            : '';
          return new Response(
            JSON.stringify({
              success: true,
              reused: true,
              order_id: existingOpen.order_id,
              token: existingToken,
              status: existingOpen.status,
              league_id: existingOpen.league_id,
              league_name: leagueName || existingOpen.league_name,
              team_count: teamCount > 0 ? teamCount : existingOpen.team_count,
              plan: existingOpen.plan,
              currency: existingOpen.currency,
              amount_satang: Number(existingOpen.amount_satang),
              amount_display: formatSatangDisplay(existingOpen.amount_satang, existingOpen.currency, lang),
              expires_at: existingOpen.expires_at,
              payment_mode: isPromptPayStandard ? payCfg.mode : 'quote',
              qr_image_url: '',
              promptpay_payload: reusedPayload,
              account_name: accountName,
              lang,
            }),
            { status: 200, headers: orderJsonHeaders }
          );
        }

        const openEmailCountRow = await env.DB.prepare(`
          SELECT COUNT(*) AS cnt FROM league_orders
          WHERE customer_email = ? AND status IN ('awaiting_payment', 'quote_requested') AND expires_at > ?
        `).bind(customerEmail, nowIso).first();
        if (Number(openEmailCountRow && openEmailCountRow.cnt) >= 3) {
          return new Response(
            JSON.stringify({
              success: false,
              error: lang === 'en'
                ? 'Too many pending orders for this email. Please complete or wait for an existing order before creating another.'
                : 'อีเมลนี้มีรายการสั่งซื้อที่รอดำเนินการครบจำนวนจำกัดแล้ว กรุณาดำเนินการรายการเดิมให้เสร็จก่อนสั่งใหม่',
            }),
            { status: 429, headers: orderJsonHeaders }
          );
        }

        if (!(await allowD1RateLimit(request, env.DB, 'public_orders_created_daily', 4, 86400000, true, env))) {
          return new Response(
            JSON.stringify({
              success: false,
              error: lang === 'en'
                ? 'Daily order creation limit reached for this network. Please complete an existing order or contact us via LINE / Email.'
                : 'เครือข่ายนี้สร้างคำสั่งซื้อใหม่ครบโควตาประจำวันแล้ว กรุณาดำเนินการรายการเดิมหรือติดต่อแอดมินทาง LINE / Email',
            }),
            { status: 429, headers: orderJsonHeaders }
          );
        }

        takenQuotas.push('public_orders_created_daily');

        const rawToken = generateAccessToken();
        const tokenHash = await sha256Hex(rawToken);
        let heldSlots = 0;
        let status = isPromptPayStandard ? 'awaiting_payment' : 'quote_requested';
        let expiresAt = new Date(nowMs + (isPromptPayStandard ? 24 * 3600000 : 7 * 86400000)).toISOString();
        let amountSatang = isPromptPayStandard ? 0 : ((currency === 'USD' && !isTier2) ? 1900 : 0);
        let promptpayPayload = '';
        let orderId = '';
        let inserted = false;

        for (let attempt = 0; attempt < 3; attempt++) {
          orderId = generateOrderId();
          if (isPromptPayStandard) {
            const slot = await allocateUniqueSatangAmount(env.DB, 500);
            amountSatang = slot.amount;
            heldSlots = slot.held + (amountSatang === null ? 0 : 1);
            if (amountSatang === null) {
              await refundOrderQuotas();
              await alertSatangSlotsLow(env, heldSlots);
              return new Response(
                JSON.stringify({
                  success: false,
                  error: lang === 'en'
                    ? 'PromptPay checkout slots are temporarily full. Please wait a moment or contact us via Email / LINE.'
                    : 'ระบบ PromptPay มีรายการรอชำระเต็มชั่วคราว กรุณารอสักครู่หรือติดต่อแอดมินทาง Email / LINE',
                }),
                { status: 503, headers: orderJsonHeaders }
              );
            }
            if (payCfg.mode === 'dynamic_qr') {
              promptpayPayload = buildPromptPayPayload(payCfg.env_pp_id, (amountSatang / 100).toFixed(2));
              if (!promptpayPayload) {
                await refundOrderQuotas();
                return new Response(JSON.stringify({ success: false, error: 'PromptPay ID configuration invalid' }), {
                  status: 503,
                  headers: orderJsonHeaders,
                });
              }
            }
          }
          try {
            const orderSeason = getCurrentFplSeason();
            await env.DB.prepare(`
              INSERT INTO league_orders (
                order_id, access_token_hash, league_id, league_name, team_count,
                plan, currency, lang, season, amount_satang, customer_email, customer_line, rules_text, rules_json,
                status, expires_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              orderId, tokenHash, leagueId, leagueName, teamCount,
              plan, currency, lang, orderSeason, amountSatang, customerEmail, customerLine, rulesText, rulesJson,
              status, expiresAt
            ).run();
            inserted = true;
            break;
          } catch (insErr) {
            const msg = String((insErr && insErr.message) || insErr || '');
            if (/UNIQUE constraint/i.test(msg) && attempt < 2) {
              continue;
            }
            throw insErr;
          }
        }
        if (!inserted) {
          throw new Error('Failed to insert unique order');
        }
        takenQuotas.length = 0;
        if (heldSlots > SATANG_SLOT_ALERT_ABOVE) {
          const slotAlert = alertSatangSlotsLow(env, heldSlots);
          if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(slotAlert);
          else await slotAlert;
        }

        const payOrigin = resolvePublicSiteOrigin(env);
        const payUrl = getOrderPayUrl(payOrigin, orderId, rawToken, env);
        const adminPortalUrl = (env && env.ENVIRONMENT === 'staging') ? 'http://127.0.0.1:8787/admin' : 'https://admin.fplsawadika.com';
        const amountDisplay = formatSatangDisplay(amountSatang, currency, lang);
        const safeOid = escapeHtmlEmail(orderId);
        const safeLid = escapeHtmlEmail(leagueId);
        const safeAmt = escapeHtmlEmail(amountDisplay);
        const safePayUrl = escapeHtmlEmail(payUrl);
        const safeRules = escapeHtmlEmail(rulesText || '-');
        const safeLname = escapeHtmlEmail(leagueName || `League ${leagueId}`);

        const custSubj = lang === 'en'
          ? (status === 'awaiting_payment'
              ? `[FPLSaWaDiKa] Order Confirmation & PromptPay Link (${orderId})`
              : `[FPLSaWaDiKa] League Request Received (${orderId})`)
          : (status === 'awaiting_payment'
              ? `[FPLSaWaDiKa] ยืนยันคำสั่งซื้อและลิงก์ชำระเงิน (${orderId})`
              : `[FPLSaWaDiKa] ได้รับคำขอเปิดลีกของคุณแล้ว (${orderId})`);
        const custText = lang === 'en'
          ? (status === 'awaiting_payment'
              ? `Your order has been created.\nOrder ID: ${orderId}\nLeague ID: ${leagueId}\nExact transfer amount: ${amountDisplay}\n\nOpen your PromptPay QR & slip upload page here:\n${payUrl}\n\n100% money-back guarantee if not launched within 24h after slip verification.`
              : `Your league request has been received.\nOrder ID: ${orderId}\nLeague ID: ${leagueId}\nWe will reply via Email or LINE within 24h.\n\nTrack order status here:\n${payUrl}`)
          : (status === 'awaiting_payment'
              ? `คำสั่งซื้อของคุณถูกสร้างเรียบร้อยแล้ว\nOrder ID: ${orderId}\nLeague ID: ${leagueId}\nยอดโอนเฉพาะออเดอร์นี้: ${amountDisplay}\n\nเปิดหน้าสแกน QR / แนบสลิป / เช็กสถานะได้ที่:\n${payUrl}\n\nรับประกันคืนเงิน 100% หากไม่สามารถเปิดใช้งานลีกได้ภายใน 24 ชั่วโมงหลังยืนยันยอดโอน`
              : `ได้รับคำขอเปิดลีกของคุณแล้ว\nOrder ID: ${orderId}\nLeague ID: ${leagueId}\nติดต่อแอดมินได้ทาง support@fplsawadika.com หรือ LINE\n\nติดตามสถานะได้ที่:\n${payUrl}`);
        const custHtml = lang === 'en'
          ? `
              <div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;">
                <h2 style="margin: 0 0 12px;">${status === 'awaiting_payment' ? 'FPLSaWaDiKa Order Confirmation' : 'FPLSaWaDiKa Request Received'}</h2>
                <p style="margin: 0 0 12px;">Order ID: <code>${safeOid}</code><br>League ID: <code>${safeLid}</code><br>Amount: <strong>${safeAmt}</strong></p>
                <p style="margin: 18px 0;">
                  <a href="${safePayUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 18px; border-radius: 10px;">Open Checkout &amp; Tracking Page →</a>
                </p>
                <p style="font-size: 12px; color: #64748b;">100% money-back guarantee if not launched within 24h after verification • Support: support@fplsawadika.com</p>
              </div>
            `
          : `
              <div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;">
                <h2 style="margin: 0 0 12px;">${status === 'awaiting_payment' ? 'ยืนยันคำสั่งซื้อ FPLSaWaDiKa' : 'ได้รับคำขอเปิดลีกของคุณแล้ว'}</h2>
                <p style="margin: 0 0 12px;">รหัสออเดอร์: <code>${safeOid}</code><br>League ID: <code>${safeLid}</code><br>ยอดชำระ: <strong>${safeAmt}</strong></p>
                <p style="margin: 18px 0;">
                  <a href="${safePayUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 18px; border-radius: 10px;">เปิดหน้าชำระเงิน / เช็กสถานะออเดอร์ →</a>
                </p>
                <p style="font-size: 12px; color: #64748b;">รับประกันคืนเงิน 100% หากไม่สามารถเปิดใช้งานลีกได้ภายใน 24 ชั่วโมงหลังยืนยันยอดโอน • ติดต่อ: support@fplsawadika.com</p>
              </div>
            `;

        const custMailRes = await sendTransactionalEmail(env, {
          to: customerEmail,
          replyTo: 'support@fplsawadika.com',
          subject: custSubj,
          text: custText,
          html: custHtml,
        });

        let adminQuoteMailRes = null;
        if (status === 'quote_requested' && env.ADMIN_NOTIFY_EMAIL) {
          adminQuoteMailRes = await sendTransactionalEmail(env, {
            to: env.ADMIN_NOTIFY_EMAIL,
            subject: `[NEW QUOTE] ${orderId} — League ${leagueId} (${currency})`,
            text: `New quote request:\nOrder: ${orderId}\nLeague: ${leagueName || leagueId} (${leagueId}, ${teamCount} teams)\nPlan: ${plan} (${currency})\nEmail: ${customerEmail}\nLINE: ${customerLine || '-'}\nRules: ${rulesText || '-'}\n\nOpen ${adminPortalUrl}/#sec-orders`,
            html: `<p><strong>New Quote Request:</strong> <code>${safeOid}</code></p><p>League: ${safeLname} (${safeLid}, ${teamCount} teams)<br>Plan: ${escapeHtmlEmail(plan)} (${escapeHtmlEmail(currency)})<br>Email: ${escapeHtmlEmail(customerEmail)}<br>LINE: ${escapeHtmlEmail(customerLine || '-')}</p><p>Rules:<br>${safeRules}</p><p><a href="${adminPortalUrl}/#sec-orders">Open Admin Portal →</a></p>`,
          });
        }
        const createAuditSt = formatEmailAuditStatus([
          ['customer_create', custMailRes],
          ['admin_quote', adminQuoteMailRes],
        ]);
        if (createAuditSt) {
          await env.DB.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(createAuditSt, orderId).run().catch(() => {});
        }

        return new Response(
          JSON.stringify({
            success: true,
            order_id: orderId,
            token: rawToken,
            status,
            league_id: leagueId,
            league_name: leagueName,
            team_count: teamCount,
            plan,
            currency,
            amount_satang: amountSatang,
            amount_display: amountDisplay,
            expires_at: expiresAt,
            payment_mode: isPromptPayStandard ? payCfg.mode : 'quote',
            qr_image_url: '',
            promptpay_payload: promptpayPayload,
            account_name: accountName,
            email_sent: Boolean(custMailRes && custMailRes.sent),
            lang,
          }),
          { status: 201, headers: orderJsonHeaders }
        );
      } catch (err) {
        console.warn('Public order creation failed:', err);
        await refundOrderQuotas();
        return new Response(JSON.stringify({
          success: false,
          error: lang === 'en'
            ? 'Order creation failed. Please try again or contact support.'
            : 'สร้างคำสั่งซื้อไม่สำเร็จ กรุณาลองใหม่อีกครั้งหรือติดต่อแอดมิน',
        }), {
          status: 500,
          headers: orderJsonHeaders,
        });
      }
    }

    if (path === '/api/public/orders/resend') {
      const orderCors = buildOrderCorsHeaders(request, env);
      const orderJsonHeaders = { ...orderCors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
          status: 405,
          headers: orderJsonHeaders,
        });
      }
      const reqOrigin = request.headers.get('origin');
      if (!isOrderOriginAllowed(reqOrigin, env) && !(env && env.ENVIRONMENT === 'staging' && !reqOrigin)) {
        return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
          status: 403,
          headers: orderJsonHeaders,
        });
      }
      if (!(await allowIpRateLimit(request, 'public_orders_resend', 3, ctx, true, env))) {
        return new Response(JSON.stringify({ success: false, error: 'Too many requests. Please wait a minute before trying again.' }), {
          status: 429,
          headers: orderJsonHeaders,
        });
      }
      if (!env || !env.DB) {
        return new Response(JSON.stringify({ success: false, error: 'Database unavailable' }), {
          status: 503,
          headers: orderJsonHeaders,
        });
      }
      const bodyRes = await readBodyWithByteLimit(request, 8192);
      if (!bodyRes.ok) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid request body' }), {
          status: bodyRes.status === 413 ? 413 : 400,
          headers: orderJsonHeaders,
        });
      }
      let body = {};
      try { body = JSON.parse(bodyRes.text); } catch (_) { body = null; }
      if (!body || typeof body !== 'object') {
        return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
          status: 400,
          headers: orderJsonHeaders,
        });
      }
      const leagueId = String(body.league_id || '').trim();
      const customerEmail = String(body.email || '').trim().toLowerCase();
      const lang = String(body.lang || 'th').trim().toLowerCase() === 'en' ? 'en' : 'th';
      if (!/^\d{1,12}$/.test(leagueId) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail) || customerEmail.length > 160) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid league ID or email address' }), {
          status: 400,
          headers: orderJsonHeaders,
        });
      }
      const tsErrResend = await verifyOrderTurnstile(request, env, body && body.turnstile_token, ['order_create', 'order_resend'], lang, orderJsonHeaders);
      if (tsErrResend) return tsErrResend;
      if (!(await allowD1RateLimit(request, env.DB, 'public_orders_resend_daily', 6, 86400000, true, env))) {
        return new Response(JSON.stringify({
          success: false,
          error: lang === 'en'
            ? 'Daily limit for resending checkout links reached. Please check your inbox or contact us via LINE or Email.'
            : 'คำขอส่งลิงก์ชำระเงินซ้ำครบโควตาประจำวันแล้ว กรุณาตรวจสอบอีเมลหรือติดต่อแอดมินทาง LINE',
        }), {
          status: 429,
          headers: orderJsonHeaders,
        });
      }
      try {
        await ensureLeagueOrdersTable(env.DB);
        const resendGraceCutoffIso = new Date(Date.now() - 24 * 3600000).toISOString();
        const row = await env.DB.prepare(`
          SELECT order_id, league_id, league_name, currency, amount_satang, customer_email, lang, status, reupload_token_hash, token_history_json
          FROM league_orders
          WHERE league_id = ? AND customer_email = ?
            AND status IN ('awaiting_payment', 'quote_requested', 'rejected', 'expired')
            AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1
        `).bind(leagueId, customerEmail, resendGraceCutoffIso).first();
        // Per inbox, whoever asks and from any network. A skipped send keeps the current link and answers the same.
        let maySend = false;
        if (row) {
          const inboxHash = (await sha256Hex(`resend:${normalizeInboxKey(row.customer_email)}`)).slice(0, 32);
          maySend = (await takeD1Cooldown(env.DB, `resend_gap:${inboxHash}`, RESEND_LINK_COOLDOWN_MS))
            && (await takeD1Quota(env.DB, `resend_inbox:${inboxHash}`, RESEND_LINK_MAX_PER_DAY));
        }
        if (row && maySend) {
          const freshToken = generateAccessToken();
          const freshHash = await sha256Hex(freshToken);
          const nextHistory = appendTokenHashHistory(row.token_history_json, row.reupload_token_hash);
          await env.DB.prepare(`
            UPDATE league_orders
            SET reupload_token_hash = ?, token_history_json = ?, updated_at = CURRENT_TIMESTAMP
            WHERE order_id = ? AND status IN ('awaiting_payment', 'quote_requested', 'rejected', 'expired')
          `).bind(freshHash, nextHistory, row.order_id).run();
          const payUrl = getOrderPayUrl(resolvePublicSiteOrigin(env), row.order_id, freshToken, env);
          const mailLang = String(row.lang || lang).toLowerCase() === 'en' ? 'en' : 'th';
          const rowSt = String(row.status || '');
          const isQuote = rowSt === 'quote_requested';
          const isReupload = rowSt === 'rejected' || rowSt === 'expired';
          const amtDisp = formatSatangDisplay(row.amount_satang, row.currency, mailLang);
          const sOid = escapeHtmlEmail(row.order_id);
          const sLid = escapeHtmlEmail(row.league_id);
          const sAmt = escapeHtmlEmail(amtDisp);
          const sUrl = escapeHtmlEmail(payUrl);
          const subject = mailLang === 'en'
            ? (isQuote
                ? `[FPLSaWaDiKa] Your Order Status Link (${row.order_id})`
                : (isReupload ? `[FPLSaWaDiKa] Your Slip Upload Link (${row.order_id})` : `[FPLSaWaDiKa] Your Checkout Link (${row.order_id})`))
            : (isQuote
                ? `[FPLSaWaDiKa] ลิงก์ติดตามคำขอเปิดลีกของคุณ (${row.order_id})`
                : (isReupload ? `[FPLSaWaDiKa] ลิงก์อัปโหลดสลิปของคุณ (${row.order_id})` : `[FPLSaWaDiKa] ลิงก์หน้าชำระเงินของคุณ (${row.order_id})`));
          const textBody = mailLang === 'en'
            ? (isQuote
                ? `Here is your order status link for Request ${row.order_id} (${amtDisp}, League ${row.league_id}):\n${payUrl}`
                : `Here is your checkout & slip upload link for Order ${row.order_id} (${amtDisp}, League ${row.league_id}):\n${payUrl}`)
            : (isQuote
                ? `นี่คือลิงก์ติดตามสถานะคำขอเปิดลีก ${row.order_id} (${amtDisp}, ลีก ${row.league_id}):\n${payUrl}`
                : `นี่คือลิงก์หน้าชำระเงิน/อัปโหลดสลิปสำหรับออเดอร์ ${row.order_id} (${amtDisp}, ลีก ${row.league_id}):\n${payUrl}`);
          const htmlBody = mailLang === 'en'
            ? `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="margin: 0 0 12px;">${isQuote ? 'FPLSaWaDiKa Order Status Link' : 'FPLSaWaDiKa Checkout &amp; Slip Upload Link'}</h2><p style="margin: 0 0 12px;">Order ID: <code>${sOid}</code><br>League ID: <code>${sLid}</code><br>Amount: <strong>${sAmt}</strong></p><p style="margin: 18px 0;"><a href="${sUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 18px; border-radius: 10px;">${isQuote ? 'Open Order Status Page →' : 'Open Checkout / Upload Slip →'}</a></p></div>`
            : `<div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;"><h2 style="margin: 0 0 12px;">${isQuote ? 'ลิงก์ติดตามคำขอเปิดลีก FPLSaWaDiKa' : 'ลิงก์ชำระเงิน / แนบสลิป FPLSaWaDiKa'}</h2><p style="margin: 0 0 12px;">รหัสออเดอร์: <code>${sOid}</code><br>League ID: <code>${sLid}</code><br>ยอดชำระ: <strong>${sAmt}</strong></p><p style="margin: 18px 0;"><a href="${sUrl}" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 18px; border-radius: 10px;">${isQuote ? 'เปิดหน้าติดตามสถานะคำขอ →' : 'เปิดหน้าชำระเงิน / แนบสลิป →'}</a></p></div>`;
          await sendTransactionalEmail(env, {
            to: row.customer_email,
            replyTo: 'support@fplsawadika.com',
            subject,
            text: textBody,
            html: htmlBody,
          });
        }
        return new Response(
          JSON.stringify({
            success: true,
            message: lang === 'en'
              ? 'If an active order matches that league and email, we sent the tracking/checkout link.'
              : 'หากมีคำสั่งซื้อที่ใช้งานอยู่ตรงกับลีกและอีเมลนี้ ระบบได้ส่งลิงก์ไปยังอีเมลของคุณแล้ว',
          }),
          { status: 200, headers: orderJsonHeaders }
        );
      } catch (err) {
        console.warn('Public order resend failed:', err);
        return new Response(JSON.stringify({ success: false, error: 'Failed to resend link' }), {
          status: 500,
          headers: orderJsonHeaders,
        });
      }
    }

    if (path === '/api/public/orders/status') {
      const orderCors = buildOrderCorsHeaders(request, env);
      const orderJsonHeaders = { ...orderCors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
          status: 405,
          headers: orderJsonHeaders,
        });
      }
      if (!(await allowIpRateLimit(request, 'public_order_status', 60, ctx, true, env))) {
        return new Response(JSON.stringify({ success: false, error: 'Too many requests' }), {
          status: 429,
          headers: orderJsonHeaders,
        });
      }
      if (!env || !env.DB) {
        return new Response(JSON.stringify({ success: false, error: 'Database unavailable' }), {
          status: 503,
          headers: orderJsonHeaders,
        });
      }
      const orderId = String(url.searchParams.get('order') || '').trim();
      const rawToken = String(request.headers.get('X-Order-Token') || '').trim();
      if (!/^FPL-[A-Z0-9-]{4,24}$/.test(orderId) || !/^[a-f0-9]{16,128}$/i.test(rawToken)) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid order or token' }), {
          status: 404,
          headers: orderJsonHeaders,
        });
      }
      try {
        await ensureLeagueOrdersTable(env.DB);
        await ensureAppSettingsTable(env.DB);
        const includeSlip = url.searchParams.get('include_slip') !== '0';
        const tokenHash = await sha256Hex(rawToken);
        const row = await env.DB.prepare(`
          SELECT order_id, access_token_hash, reupload_token_hash, token_history_json, league_id, league_name, team_count, plan, currency, lang,
                 amount_satang, customer_email, customer_line, rules_text, status,
                 (CASE WHEN slip_data_url IS NOT NULL AND slip_data_url != '' THEN 1 ELSE 0 END) AS has_slip,
                 ${includeSlip ? 'slip_data_url' : 'NULL AS slip_data_url'},
                 slip_uploaded_at, admin_note, delivered_url, last_email_status, created_at, expires_at
          FROM league_orders WHERE order_id = ?
        `).bind(orderId).first();
        if (!row) {
          return new Response(JSON.stringify({ success: false, error: 'Order not found' }), {
            status: 404,
            headers: orderJsonHeaders,
          });
        }
        const adminLinkToken = await computeOrderAdminLinkToken(row.order_id, row.access_token_hash, env);
        const isCustomerToken = isCustomerOrderTokenMatch(row, tokenHash);
        const isAdminViewToken = Boolean(adminLinkToken) && timingSafeStringEqual(rawToken, adminLinkToken);
        if (!isCustomerToken && !isAdminViewToken) {
          return new Response(JSON.stringify({ success: false, error: 'Order not found' }), {
            status: 404,
            headers: orderJsonHeaders,
          });
        }
        let status = String(row.status || 'awaiting_payment');
        const GRACE_MS = 24 * 3600000;
        const nowMs = Date.now();
        const expMs = parseUtcTimestampMs(row.expires_at);
        let graceSlipAllowed = false;
        let graceExpiresAt = null;
        if ((status === 'awaiting_payment' || status === 'expired' || status === 'rejected') && Number.isFinite(expMs) && nowMs > (expMs + GRACE_MS)) {
          await pruneExpiredOrdersToStats(env.DB, new Date(nowMs).toISOString(), env);
          return new Response(JSON.stringify({ success: false, expired: true, error: 'Order expired after 24 hours. Please create a new order.' }), {
            status: 404,
            headers: orderJsonHeaders,
          });
        }
        if ((status === 'awaiting_payment' || status === 'expired' || status === 'rejected') && Number.isFinite(expMs) && nowMs > expMs && nowMs <= (expMs + GRACE_MS)) {
          if (status === 'awaiting_payment') {
            await env.DB.prepare("UPDATE league_orders SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE order_id = ? AND status = 'awaiting_payment'").bind(orderId).run();
          }
          // Past this point the amount may be given to another order, so no QR: a slip can still be sent
          status = 'expired';
          graceSlipAllowed = true;
          graceExpiresAt = new Date(expMs + GRACE_MS).toISOString();
        }
        const payCfg = await loadPaymentSettings(env.DB, env);
        let paymentMode = 'quote';
        let promptpayPayload = '';
        let qrImageUrl = '';
        if ((status === 'awaiting_payment' || status === 'rejected') && row.currency === 'THB' && Number(row.amount_satang) >= 50000) {
          if (payCfg.mode === 'static_qr') {
            paymentMode = 'static_qr';
            qrImageUrl = payCfg.qr_data_url;
          } else if (payCfg.mode === 'dynamic_qr') {
            paymentMode = 'dynamic_qr';
            promptpayPayload = buildPromptPayPayload(payCfg.env_pp_id, (Number(row.amount_satang) / 100).toFixed(2));
          } else {
            paymentMode = 'unconfigured';
          }
        }
        const orderLang = String(row.lang || 'th').toLowerCase() === 'en' ? 'en' : 'th';
        const safeSlipDataUrl = includeSlip ? await loadOrderSlip(env, row.slip_data_url) : null;
        const respBody = JSON.stringify({
          success: true,
          order_id: row.order_id,
          status,
          league_id: row.league_id,
          league_name: row.league_name,
          team_count: row.team_count,
          plan: row.plan,
          currency: row.currency,
          lang: orderLang,
          amount_satang: row.amount_satang,
          amount_display: formatSatangDisplay(row.amount_satang, row.currency, orderLang),
          customer_email: row.customer_email,
          customer_line: row.customer_line,
          rules_text: row.rules_text,
          has_slip: Boolean(row.has_slip),
          slip_data_url: safeSlipDataUrl,
          slip_uploaded_at: row.slip_uploaded_at || null,
          reject_reason: status === 'rejected' ? (row.admin_note || '') : '',
          delivered_url: status === 'live' ? (row.delivered_url || `${resolvePublicSiteOrigin(env)}/${row.league_id}/`) : '',
          created_at: row.created_at,
          expires_at: row.expires_at,
          grace_slip_allowed: graceSlipAllowed,
          grace_expires_at: graceExpiresAt,
          payment_mode: paymentMode,
          qr_image_url: qrImageUrl,
          promptpay_payload: promptpayPayload,
          account_name: payCfg.account_name,
          read_only: !isCustomerToken,
        });
        return new Response(request.method === 'HEAD' ? null : respBody, {
          status: 200,
          headers: orderJsonHeaders,
        });
      } catch (err) {
        console.warn('Public order status read failed:', err);
        return new Response(JSON.stringify({ success: false, error: 'Failed to load order status' }), {
          status: 500,
          headers: orderJsonHeaders,
        });
      }
    }

    if (path === '/api/public/orders/slip') {
      const orderCors = buildOrderCorsHeaders(request, env);
      const orderJsonHeaders = { ...orderCors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), {
          status: 405,
          headers: orderJsonHeaders,
        });
      }
      const reqOrigin = request.headers.get('origin');
      if (!isOrderOriginAllowed(reqOrigin, env) && !(env && env.ENVIRONMENT === 'staging' && !reqOrigin)) {
        return new Response(JSON.stringify({ success: false, error: 'Forbidden origin' }), {
          status: 403,
          headers: orderJsonHeaders,
        });
      }
      if (!(await allowIpRateLimit(request, 'public_order_slip', 10, ctx, true, env))) {
        return new Response(JSON.stringify({ success: false, error: 'Too many uploads. Please wait a minute.' }), {
          status: 429,
          headers: orderJsonHeaders,
        });
      }
      if (!env || !env.DB) {
        return new Response(JSON.stringify({ success: false, error: 'Database unavailable' }), {
          status: 503,
          headers: orderJsonHeaders,
        });
      }
      const slipBodyRes = await readBodyWithByteLimit(request, 450000);
      if (!slipBodyRes.ok) {
        return new Response(JSON.stringify({ success: false, error: slipBodyRes.status === 413 ? 'Slip payload exceeds maximum size' : 'Empty body' }), {
          status: slipBodyRes.status,
          headers: orderJsonHeaders,
        });
      }
      const rawText = slipBodyRes.text;
      let body = null;
      try {
        body = JSON.parse(rawText);
      } catch (_) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid JSON payload' }), {
          status: 400,
          headers: orderJsonHeaders,
        });
      }
      const orderId = String((body && body.order_id) || '').trim();
      const rawToken = String((body && body.token) || '').trim();
      const slipDataUrl = String((body && body.slip_data_url) || '').trim();
      if (!/^FPL-[A-Z0-9-]{4,24}$/.test(orderId) || !/^[a-f0-9]{16,128}$/i.test(rawToken)) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid order or token' }), {
          status: 404,
          headers: orderJsonHeaders,
        });
      }
      if (slipDataUrl.length > 380000 || !/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(slipDataUrl)) {
        return new Response(JSON.stringify({ success: false, error: 'กรุณาแนบไฟล์รูปภาพสลิป (.jpg, .png, .webp) ที่ถูกต้อง' }), {
          status: 400,
          headers: orderJsonHeaders,
        });
      }
      try {
        await ensureLeagueOrdersTable(env.DB);
        const tokenHash = await sha256Hex(rawToken);
        const row = await env.DB.prepare(`
          SELECT order_id, access_token_hash, reupload_token_hash, token_history_json, league_id, league_name, currency, lang, amount_satang,
                 customer_email, customer_line, rules_text, status, slip_data_url, review_flags, created_at, expires_at
          FROM league_orders WHERE order_id = ?
        `).bind(orderId).first();
        if (!row) {
          return new Response(JSON.stringify({ success: false, error: 'Order not found' }), {
            status: 404,
            headers: orderJsonHeaders,
          });
        }
        const usedReuploadToken = Boolean(
          row.reupload_token_hash && timingSafeStringEqual(row.reupload_token_hash, tokenHash)
        );
        const isCustomerSlipToken = isCustomerOrderTokenMatch(row, tokenHash);
        if (!isCustomerSlipToken) {
          return new Response(JSON.stringify({ success: false, error: 'Order not found' }), {
            status: 404,
            headers: orderJsonHeaders,
          });
        }
        const GRACE_MS = 24 * 3600000;
        const expMs = parseUtcTimestampMs(row.expires_at);
        const nowMs = Date.now();
        const canUpload =
          (row.status === 'awaiting_payment' || row.status === 'expired' || row.status === 'rejected') &&
          nowMs <= (expMs + GRACE_MS);

        if (!canUpload) {
          if (row.status === 'awaiting_payment' || row.status === 'rejected' || row.status === 'expired') {
            if (row.status === 'awaiting_payment') {
              await env.DB.prepare("UPDATE league_orders SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE order_id = ? AND status = 'awaiting_payment'").bind(orderId).run();
            }
            return new Response(JSON.stringify({ success: false, error: 'Order expired. Please create a new order.' }), {
              status: 410,
              headers: orderJsonHeaders,
            });
          }
          return new Response(JSON.stringify({ success: false, error: `Order is already in status: ${row.status}` }), {
            status: 409,
            headers: orderJsonHeaders,
          });
        }

        const nowIso = new Date().toISOString();
        const orderLang = String(row.lang || 'th').toLowerCase() === 'en' ? 'en' : 'th';
        const payCfg = await loadPaymentSettings(env.DB, env);
        const verifyRes = await verifySlipWithProvider(env, env.DB, {
          orderRow: row,
          slipDataUrl,
          accountName: payCfg.account_name,
        });
        // After a new amount was issued the customer may hold a good slip for the old one
        const amountReissued = String(row.review_flags || '').split(',').includes('amount_reissued');
        if (verifyRes.outcome === 'rejected_api' && !amountReissued) {
          return new Response(JSON.stringify({
            success: false,
            code: verifyRes.code || 'slip_rejected',
            error: orderLang === 'en' ? verifyRes.error_en : verifyRes.error_th,
          }), { status: 422, headers: orderJsonHeaders });
        }
        if (verifyRes.outcome === 'duplicate_ref') {
          return new Response(JSON.stringify({
            success: false,
            code: 'slip_duplicate_ref',
            error: orderLang === 'en' ? verifyRes.error_en : verifyRes.error_th,
          }), { status: 409, headers: orderJsonHeaders });
        }

        let reviewFlags = amountReissued ? 'amount_reissued' : '';
        const slipVerified = verifyRes.outcome === 'verified';
        if (verifyRes.enabled && !slipVerified && verifyRes.outcome !== 'manual') {
          reviewFlags = addReviewFlag(reviewFlags, `verify:${verifyRes.reason || verifyRes.code || 'inconclusive'}`);
        }
        // Two people can each hold an open order for one league: keep the slip, let the admin decide
        const duplicateOrder = await findPaidLeagueOrder(env.DB, row.league_id, orderId);
        if (duplicateOrder) reviewFlags = addReviewFlag(reviewFlags, 'duplicate_league');
        if (!slipVerified && await findSameAmountOrder(env.DB, row, nowMs)) {
          reviewFlags = addReviewFlag(reviewFlags, 'amount_reused');
        }
        const autoVerified = slipVerified && !duplicateOrder;
        const nextStatus = autoVerified ? 'paid' : 'slip_submitted';
        const nextVerifiedAt = autoVerified ? nowIso : null;
        const verifyProviderVal = slipVerified ? String(verifyRes.provider || '') : '';
        const verifyRefVal = slipVerified ? String(verifyRes.transRef || '') : '';

        const nextTokenHistory = usedReuploadToken
          ? appendTokenHashHistory(row.token_history_json, row.reupload_token_hash)
          : String(row.token_history_json || '[]');
        const nextReuploadHash = usedReuploadToken ? '' : String(row.reupload_token_hash || '');
        const storedSlipVal = await storeOrderSlip(env, orderId, slipDataUrl);
        let upd;
        try {
          upd = await env.DB.prepare(`
            UPDATE league_orders
            SET status = ?,
                slip_data_url = ?,
                slip_uploaded_at = ?,
                verified_at = COALESCE(?, verified_at),
                slip_verify_provider = CASE WHEN ? != '' THEN ? ELSE slip_verify_provider END,
                slip_verify_ref = CASE WHEN ? != '' THEN ? ELSE slip_verify_ref END,
                review_flags = ?,
                reupload_token_hash = ?,
                token_history_json = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE order_id = ? AND status IN ('awaiting_payment', 'rejected', 'expired')
          `).bind(
            nextStatus, storedSlipVal, nowIso, nextVerifiedAt,
            verifyProviderVal, verifyProviderVal,
            verifyRefVal, verifyRefVal,
            reviewFlags,
            nextReuploadHash, nextTokenHistory, orderId
          ).run();
        } catch (updErr) {
          await deleteOrderSlip(env, storedSlipVal);
          const msg = String((updErr && updErr.message) || updErr || '');
          if (/UNIQUE constraint/i.test(msg) && /slip_verify_ref/i.test(msg)) {
            return new Response(JSON.stringify({
              success: false,
              code: 'slip_duplicate_ref',
              error: orderLang === 'en'
                ? 'This bank transfer slip reference was already used for another order.'
                : 'สลิปอ้างอิงนี้ถูกใช้งานไปแล้วกับออเดอร์อื่น กรุณาใช้สลิปการโอนเงินใหม่สำหรับออเดอร์นี้',
            }), { status: 409, headers: orderJsonHeaders });
          }
          throw updErr;
        }
        if (!upd || !upd.meta || upd.meta.changes !== 1) {
          await deleteOrderSlip(env, storedSlipVal);
          return new Response(JSON.stringify({ success: false, error: 'Order status changed concurrently; please refresh' }), {
            status: 409,
            headers: orderJsonHeaders,
          });
        }
        if (row.slip_data_url && row.slip_data_url !== storedSlipVal && String(row.slip_data_url).startsWith('r2:')) {
          const delOld = deleteOrderSlip(env, row.slip_data_url);
          if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(delOld);
          else await delOld;
        }

        const payOrigin = resolvePublicSiteOrigin(env);
        const payUrl = getOrderPayUrl(payOrigin, orderId, rawToken, env);
        const adminPortalUrl = (env && env.ENVIRONMENT === 'staging') ? 'http://127.0.0.1:8787/admin' : 'https://admin.fplsawadika.com';
        const amountDisplay = formatSatangDisplay(row.amount_satang, row.currency, orderLang);
        const safeOid = escapeHtmlEmail(orderId);
        const safeLname = escapeHtmlEmail(row.league_name || `League ${row.league_id}`);
        const safeLid = escapeHtmlEmail(row.league_id);
        const safeAmt = escapeHtmlEmail(amountDisplay);
        const safeEmail = escapeHtmlEmail(row.customer_email);
        const safeLine = escapeHtmlEmail(row.customer_line || '-');
        const safeRules = escapeHtmlEmail(row.rules_text || '-');

        const adminSubject = autoVerified
          ? `[AUTO-VERIFIED PAID] ${orderId} • ${amountDisplay} • League ${row.league_id}`
          : `[SLIP UPLOADED${reviewFlags ? ' • CHECK' : ''}] ${orderId} • ${amountDisplay} • League ${row.league_id}`;
        const reviewNotes = describeReviewFlags(reviewFlags, 'th');
        const adminHeadline = autoVerified
          ? `ตรวจสลิปอัตโนมัติผ่านแล้ว (${escapeHtmlEmail(verifyProviderVal)} · ${escapeHtmlEmail(verifyRefVal || '-')})`
          : 'มีลูกค้าแจ้งโอนและแนบสลิปเข้ามาใหม่!';

        const adminMailPromise = env.ADMIN_NOTIFY_EMAIL
          ? sendTransactionalEmail(env, {
              to: env.ADMIN_NOTIFY_EMAIL,
              subject: adminSubject,
              text: `${autoVerified ? 'ตรวจสลิปอัตโนมัติผ่านแล้ว!' : 'ลูกค้าแนบสลิปโอนเงินแล้ว!'}\nOrder: ${orderId}\nยอดที่ต้องตรวจสอบ: ${amountDisplay}\nLeague: ${row.league_name || row.league_id} (ID: ${row.league_id})\nEmail: ${row.customer_email}\nLINE: ${row.customer_line || '-'}${autoVerified ? `\nVerify Ref: ${verifyProviderVal} / ${verifyRefVal}` : ''}${reviewNotes.map((n) => `\nต้องตรวจ: ${n}`).join('')}\nRules:\n${row.rules_text || '-'}\n\nเปิดหน้า Admin Portal เพื่อกด Auto-Onboard / ตรวจสอบ:\n${adminPortalUrl}/#sec-orders`,
              html: `
                <div style="font-family: sans-serif; max-width: 560px; margin: 0 auto; padding: 20px; color: #0f172a;">
                  <h2 style="color: #059669; margin: 0 0 12px;">${adminHeadline}</h2>
                  <p style="margin: 0 0 10px;">
                    <strong>Order:</strong> <code>${safeOid}</code><br>
                    <strong>ยอดโอนเฉพาะออเดอร์:</strong> <span style="color: #059669; font-weight: bold;">${safeAmt}</span><br>
                    <strong>มินิลีก:</strong> ${safeLname} (<code>${safeLid}</code>)<br>
                    <strong>Email:</strong> ${safeEmail}<br>
                    <strong>LINE:</strong> ${safeLine}
                  </p>
                  ${reviewNotes.length ? `<div style="background: #fffbeb; border: 1px solid #fde68a; padding: 10px 12px; border-radius: 8px; margin: 12px 0;"><strong>ต้องตรวจก่อนยืนยัน:</strong><br>${reviewNotes.map(escapeHtmlEmail).join('<br>')}</div>` : ''}
                  <div style="background: #f8fafc; border: 1px solid #e2e8f0; padding: 10px 12px; border-radius: 8px; margin: 12px 0;">
                    <strong>กติกาที่ลูกค้าระบุ:</strong><br>${safeRules}
                  </div>
                  <p style="margin: 18px 0;">
                    <a href="${adminPortalUrl}/#sec-orders" style="display: inline-block; background: #0f172a; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 18px; border-radius: 10px;">เปิดหน้า Admin Portal →</a>
                  </p>
                </div>
              `,
            })
          : Promise.resolve({ sent: false, reason: 'missing_recipient' });
        const custMailPromise = autoVerified
          ? sendOrderStatusEmail(env, row, 'paid', { trackUrl: payUrl })
          : sendOrderStatusEmail(env, row, 'slip_submitted', { payUrl });
        const [adminSlipRes, custSlipRes] = await Promise.all([adminMailPromise, custMailPromise]);
        const slipEmailAudit = formatEmailAuditStatus([
          ['admin_slip', adminSlipRes],
          ['customer_slip', custSlipRes],
        ]);
        if (slipEmailAudit) {
          await env.DB.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(slipEmailAudit, orderId).run().catch(() => {});
        }

        return new Response(
          JSON.stringify({
            success: true,
            order_id: orderId,
            status: nextStatus,
            auto_verified: autoVerified,
            slip_verify_provider: verifyProviderVal,
            slip_verify_ref: verifyRefVal,
            slip_uploaded_at: nowIso,
            email_sent: Boolean(custSlipRes && custSlipRes.sent),
            email_mode: custSlipRes && custSlipRes.mode ? custSlipRes.mode : '',
            admin_notified: Boolean(adminSlipRes && adminSlipRes.sent),
          }),
          { status: 200, headers: orderJsonHeaders }
        );
      } catch (err) {
        console.warn('Public slip upload failed:', err);
        return new Response(JSON.stringify({ success: false, error: 'Slip upload failed. Please try again.' }), {
          status: 500,
          headers: orderJsonHeaders,
        });
      }
    }

    // 1.8 Signed/Verified GitHub Actions Callback after Cloud Auto-Onboard + Pages Deploy
    if (path === '/api/public/onboard-callback') {
      const cbHeaders = { ...SHARED_SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ success: false, error: 'Method not allowed' }), { status: 405, headers: cbHeaders });
      }
      if (!(await allowIpRateLimit(request, 'onboard-callback', 15, ctx, true, env))) {
        return new Response(JSON.stringify({ success: false, error: 'Too many callback requests' }), {
          status: 429,
          headers: { ...cbHeaders, 'Retry-After': '60' },
        });
      }
      if (!env || !env.DB) {
        return new Response(JSON.stringify({ success: false, error: 'Database unavailable' }), { status: 503, headers: cbHeaders });
      }
      const cbBodyRes = await readBodyWithByteLimit(request, 8192);
      if (!cbBodyRes.ok) {
        return new Response(JSON.stringify({ success: false, error: cbBodyRes.error }), { status: cbBodyRes.status, headers: cbHeaders });
      }
      let body = null;
      try { body = JSON.parse(cbBodyRes.text); } catch (_) { body = null; }
      const orderId = String((body && body.order_id) || '').trim();
      const leagueId = String((body && body.league_id) || '').trim();
      const nonce = String((body && body.nonce) || '').trim();
      const runId = String((body && body.run_id) || '').trim();
      if (!/^FPL-[A-Z0-9-]{4,24}$/.test(orderId) || !/^\d{1,12}$/.test(leagueId) || !/^[a-f0-9]{16,64}$/i.test(nonce) || !/^\d{1,20}$/.test(runId)) {
        return new Response(JSON.stringify({ success: false, error: 'Invalid callback payload' }), { status: 400, headers: cbHeaders });
      }
      const expectedCbSecret = (env && typeof env.ONBOARD_CALLBACK_SECRET === 'string') ? env.ONBOARD_CALLBACK_SECRET.trim() : '';
      const isStagingEnv = String((env && env.ENVIRONMENT) || '').toLowerCase() === 'staging';
      if (!expectedCbSecret && !isStagingEnv) {
        return new Response(JSON.stringify({ success: false, error: 'ONBOARD_CALLBACK_SECRET not configured' }), { status: 503, headers: cbHeaders });
      }
      if (expectedCbSecret) {
        const gotSec = String(request.headers.get('X-Onboard-Secret') || '').trim();
        if (!gotSec || !timingSafeStringEqual(gotSec, expectedCbSecret)) {
          return new Response(JSON.stringify({ success: false, error: 'Unauthorized callback secret' }), { status: 401, headers: cbHeaders });
        }
      }
      try {
        await ensureLeagueOrdersTable(env.DB);
        const row = await env.DB.prepare(`
          SELECT order_id, access_token_hash, league_id, league_name, currency, lang, amount_satang, customer_email, status, delivered_url, onboard_status, review_flags
          FROM league_orders WHERE order_id = ? AND league_id = ?
        `).bind(orderId, leagueId).first();
        if (!row) {
          return new Response(JSON.stringify({ success: false, error: 'Order not found' }), { status: 404, headers: cbHeaders });
        }
        const expectedPending = `dispatched:${nonce}`;
        if (!row.onboard_status || !timingSafeStringEqual(String(row.onboard_status), expectedPending)) {
          return new Response(JSON.stringify({ success: false, error: 'Callback nonce mismatch or expired' }), { status: 403, headers: cbHeaders });
        }
        const ghOnbCfg = resolveGitHubOnboardConfig(env);
        if (!ghOnbCfg.token) {
          return new Response(JSON.stringify({ success: false, error: 'GITHUB_DISPATCH_TOKEN not configured' }), { status: 503, headers: cbHeaders });
        }
        const runResp = await fetchUpstreamWithTimeout(
          `https://api.github.com/repos/${ghOnbCfg.safeRepo}/actions/runs/${encodeURIComponent(runId)}`,
          {
            headers: {
              'Authorization': `Bearer ${ghOnbCfg.token}`,
              'Accept': 'application/vnd.github+json',
              'User-Agent': 'FPLSaWaDiKa-OnboardCallback/1.0',
              'X-GitHub-Api-Version': '2022-11-28',
            },
            cf: { cacheTtl: 0, cacheEverything: false },
          },
          5000
        );
        if (!runResp || !runResp.ok) {
          if (runResp && runResp.body) await runResp.body.cancel().catch(() => {});
          return new Response(JSON.stringify({ success: false, error: 'Unable to verify GitHub workflow run' }), { status: 403, headers: cbHeaders });
        }
        const runData = await runResp.json().catch(() => null);
        const runPath = String((runData && runData.path) || '');
        const runConclusion = String((runData && runData.conclusion) || '');
        const runStatus = String((runData && runData.status) || '');
        if (!runPath.endsWith(`/${ghOnbCfg.safeWorkflow}`) || (runConclusion && runConclusion !== 'success') || (runStatus !== 'in_progress' && runStatus !== 'completed')) {
          return new Response(JSON.stringify({ success: false, error: 'Workflow run validation failed' }), { status: 403, headers: cbHeaders });
        }
        const siteBase = resolvePublicSiteOrigin(env);
        const deliveredUrl = `${siteBase}/${leagueId}/`;
        let probeOk = false;
        try {
          const pResp = await fetchUpstreamWithTimeout(deliveredUrl, { method: 'GET', redirect: 'follow', cf: { cacheTtl: 0, cacheEverything: false } }, 5000);
          const reqPath = `/${leagueId}`;
          let finPath = '';
          try { finPath = new URL((pResp && pResp.url) || deliveredUrl).pathname || ''; } catch (_) { finPath = ''; }
          probeOk = Boolean(pResp && pResp.status === 200 && finPath.includes(reqPath));
          if (pResp && pResp.body) await pResp.body.cancel().catch(() => {});
        } catch (_) {
          probeOk = false;
        }
        if (!probeOk) {
          return new Response(JSON.stringify({ success: false, code: 'live_url_not_ready', error: `Target URL ${deliveredUrl} did not respond HTTP 200 yet` }), {
            status: 409,
            headers: cbHeaders,
          });
        }
        const runHtmlUrl = (runData && typeof runData.html_url === 'string' && runData.html_url.startsWith('https://github.com/'))
          ? runData.html_url
          : ghOnbCfg.workflowUrl;
        // The callback only knows that the page is up. Money is confirmed by an admin or the slip check, so an
        // order without that stays where it is, and nobody but a paying customer gets the "ready" email.
        const prevStatus = String(row.status || '');
        const goesLive = prevStatus === 'paid' || prevStatus === 'quote_requested';
        const nextStatus = goesLive ? 'live' : prevStatus;
        const nextFlags = (goesLive || prevStatus === 'live')
          ? String(row.review_flags || '')
          : addReviewFlag(row.review_flags, 'deployed_unverified');
        const upd = await env.DB.prepare(`
          UPDATE league_orders
          SET status = ?,
              review_flags = ?,
              delivered_url = ?,
              onboard_status = 'completed',
              onboard_run_url = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE order_id = ? AND onboard_status = ? AND status = ?
        `).bind(nextStatus, nextFlags, deliveredUrl, runHtmlUrl, orderId, expectedPending, prevStatus).run();
        if (!upd || !upd.meta || upd.meta.changes !== 1) {
          return new Response(JSON.stringify({ success: false, error: 'Callback already processed concurrently' }), {
            status: 409,
            headers: cbHeaders,
          });
        }
        const emailRes = goesLive
          ? await sendOrderStatusEmail(env, row, 'live', { deliveredUrl })
          : { sent: false, reason: prevStatus === 'live' ? 'already_live' : 'payment_not_verified' };
        const cbAudit = formatEmailAuditStatus([['customer_live_callback', emailRes]]);
        if (cbAudit) {
          await env.DB.prepare('UPDATE league_orders SET last_email_status = ? WHERE order_id = ?').bind(cbAudit, orderId).run().catch(() => {});
        }
        console.log(JSON.stringify({ event: 'onboard_callback', order_id: orderId, league_id: leagueId, run_id: runId, email_sent: Boolean(emailRes && emailRes.sent) }));
        return new Response(JSON.stringify({
          success: true,
          order_id: orderId,
          league_id: leagueId,
          status: nextStatus,
          delivered_url: deliveredUrl,
          onboard_run_url: runHtmlUrl,
          email_sent: Boolean(emailRes && emailRes.sent),
        }), { status: 200, headers: cbHeaders });
      } catch (err) {
        console.warn('onboard-callback error:', err);
        return new Response(JSON.stringify({ success: false, error: 'Callback failed' }), { status: 500, headers: cbHeaders });
      }
    }

    // Enforce HTTP Method & Route Allowlist before touching Edge Cache or FPL Upstream
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(
        JSON.stringify({ error: 'Method not allowed' }),
        {
          status: 405,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        }
      );
    }

    const ALLOWED_RELAY_PATHS = new Set(['/', '/live', '/picks', '/api/picks', '/fixtures', '/standings', '/api/standings']);
    if (!ALLOWED_RELAY_PATHS.has(path)) {
      return new Response(
        JSON.stringify({ error: 'Not found', path }),
        {
          status: 404,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        }
      );
    }

    // 2.2 Tier 2 Live Standings Relay Endpoint (/standings?league={id}&from=1&to=12)
    if (path === '/standings' || path === '/api/standings') {
      const leagueParam = String(url.searchParams.get('league') || '').trim();
      if (!/^\d{1,10}$/.test(leagueParam)) {
        return new Response(
          JSON.stringify({ error: 'Invalid or missing league parameter' }),
          {
            status: 400,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      }

      const rawFrom = url.searchParams.get('from');
      const rawTo = url.searchParams.get('to');
      const fromPage = rawFrom !== null ? Number(rawFrom) : 1;
      const requestedTo = rawTo !== null ? Number(rawTo) : (fromPage + 11);
      if (
        !Number.isInteger(fromPage) || fromPage < 1 || fromPage > 200 ||
        !Number.isInteger(requestedTo) || requestedTo < fromPage
      ) {
        return new Response(
          JSON.stringify({ error: 'Invalid from/to page range (1-200)' }),
          {
            status: 400,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
          }
        );
      }
      // Cap at 12 upstream pages per invocation so Worker stays well under Cloudflare's 50-subrequest limit
      const toPage = Math.min(200, requestedTo, fromPage + 11);
      if (!(await allowIpRateLimit(request, 'public_standings', 30, ctx, false, env))) {
        return new Response(
          JSON.stringify({ error: 'Too many standings requests. Please wait a moment.' }),
          {
            status: 429,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
          }
        );
      }
      const isForceStandings = url.searchParams.get('force') === '1';
      if (isForceStandings && !(await allowIpRateLimit(request, 'public_force_standings', 8, ctx, false, env))) {
        return new Response(
          JSON.stringify({ error: 'Too many force-refresh requests. Please wait a few seconds.' }),
          {
            status: 429,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '10' },
          }
        );
      }

      const cacheKeyUrl = new URL(request.url);
      cacheKeyUrl.pathname = '/standings';
      if (isForceStandings) {
        const forceBucket = Math.floor(Date.now() / 5000);
        cacheKeyUrl.search = `?path=/standings&league=${leagueParam}&from=${fromPage}&to=${toPage}&force=1&b=${forceBucket}`;
      } else {
        cacheKeyUrl.search = `?path=/standings&league=${leagueParam}&from=${fromPage}&to=${toPage}`;
      }
      const standingsCacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });
      const cache = caches.default;

      const cachedStandings = await cache.match(standingsCacheKey);
      if (cachedStandings) {
        scheduleWorkerCacheMetric(env, ctx, true);
        const hitHeaders = new Headers(cachedStandings.headers);
        hitHeaders.set('X-FPL-Edge-Cache', 'HIT');
        hitHeaders.set('X-FPL-Edge-Colo', colo);
        return new Response(cachedStandings.body, {
          status: cachedStandings.status,
          headers: hitHeaders,
        });
      }

      try {
        const allResults = [];
        let lastFetchedPage = fromPage - 1;
        let hasNext = false;

        // Fetch in waves of 4 parallel pages and stop immediately once has_next is false
        for (let waveStart = fromPage; waveStart <= toPage; waveStart += 4) {
          const wavePages = [];
          for (let p = waveStart; p <= Math.min(toPage, waveStart + 3); p++) {
            wavePages.push(p);
          }

          const wavePayloads = await Promise.all(
            wavePages.map(async (p) => {
              const upstreamUrl = `https://fantasy.premierleague.com/api/leagues-classic/${leagueParam}/standings/?page_standings=${p}&page_new_entries=1`;
              const resp = await fetchUpstreamWithTimeout(upstreamUrl, { headers: FPL_HEADERS });
              if (!resp.ok) {
                if (resp.body) await resp.body.cancel().catch(() => {});
                throw new Error(`FPL standings upstream returned ${resp.status} for page ${p}`);
              }
              return resp.json();
            })
          );

          let stopEarly = false;
          for (let i = 0; i < wavePayloads.length; i++) {
            const pNum = wavePages[i];
            const st = wavePayloads[i] && wavePayloads[i].standings ? wavePayloads[i].standings : {};
            const rows = Array.isArray(st.results) ? st.results : [];
            for (let j = 0; j < rows.length; j++) {
              const r = rows[j];
              if (!r || !r.entry) continue;
              allResults.push({
                entry: Number(r.entry),
                entry_name: String(r.entry_name || ''),
                player_name: String(r.player_name || ''),
                rank: Number(r.rank || 0),
                last_rank: Number(r.last_rank || 0),
                event_total: Number(r.event_total || 0),
                total: Number(r.total || 0),
              });
            }
            lastFetchedPage = pNum;
            hasNext = Boolean(st.has_next);
            if (!hasNext || rows.length === 0) {
              hasNext = false;
              stopEarly = true;
              break;
            }
          }
          if (stopEarly) break;
        }

        const standingsBody = JSON.stringify({
          league_id: leagueParam,
          from_page: fromPage,
          to_page: toPage,
          last_fetched_page: lastFetchedPage,
          has_next: hasNext,
          updated_at: new Date().toISOString(),
          colo,
          results: allResults,
        });

        const ttl = 60;
        const standingsResp = new Response(standingsBody, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': `public, max-age=${ttl}, s-maxage=${ttl}, stale-while-revalidate=60`,
            'X-FPL-Edge-Cache': 'MISS',
            'X-FPL-Edge-Colo': colo,
          },
        });

        if (isForceStandings) {
          const normalUrl = new URL(request.url);
          normalUrl.pathname = '/standings';
          normalUrl.search = `?path=/standings&league=${leagueParam}&from=${fromPage}&to=${toPage}`;
          const normalKey = new Request(normalUrl.toString(), { method: 'GET' });
          ctx.waitUntil(Promise.all([
            cache.put(standingsCacheKey, standingsResp.clone()),
            cache.put(normalKey, standingsResp.clone()),
          ]).catch(() => {}));
        } else {
          ctx.waitUntil(cache.put(standingsCacheKey, standingsResp.clone()).catch(() => {}));
        }

        scheduleWorkerCacheMetric(env, ctx, false, true);
        return standingsResp;
      } catch (err) {
        scheduleWorkerHealthMetric(env, ctx, true, 'upstream_5xx');
        return new Response(
          JSON.stringify({
            error: 'Upstream FPL standings unavailable',
            message: err && err.message ? err.message : String(err),
            league_id: leagueParam,
            colo,
          }),
          {
            status: 502,
            headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
          }
        );
      }
    }

    // Parse Gameweek event parameter (strict integer 1..38; reject non-numeric or conflicting event/gw params)
    const rawEvent = url.searchParams.get('event');
    const rawGw = url.searchParams.get('gw');
    if (
      (rawEvent !== null && !/^\d+$/.test(rawEvent)) ||
      (rawGw !== null && !/^\d+$/.test(rawGw)) ||
      (rawEvent !== null && rawGw !== null && Number(rawEvent) !== Number(rawGw))
    ) {
      return new Response(
        JSON.stringify({ error: 'Invalid event/gameweek parameter (must be 1-38)' }),
        {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        }
      );
    }
    const eventParam = rawEvent !== null ? rawEvent : rawGw;
    const cache = caches.default;
    const gw = eventParam !== null ? Number(eventParam) : await resolveCurrentFplGw(request.url, cache, ctx);
    if (!Number.isInteger(gw) || gw < 1 || gw > 38) {
      return new Response(
        JSON.stringify({ error: 'Invalid event/gameweek parameter (must be 1-38)' }),
        {
          status: 400,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        }
      );
    }

    const rawSlimParam = url.searchParams.get('slim');
    const slimLevel = rawSlimParam === '2' ? 2 : ((rawSlimParam === '1' || url.searchParams.get('mode') === 'slim') ? 1 : 0);
    const isSlim = slimLevel === 1;
    const isForce = url.searchParams.get('force') === '1';
    if (isForce && !(await allowIpRateLimit(request, 'public_force_refresh', 10, ctx, false, env))) {
      return new Response(
        JSON.stringify({ error: 'Too many force-refresh requests. Please wait a few seconds.' }),
        {
          status: 429,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '10' },
        }
      );
    }
    const entryParam = url.searchParams.get('entry') || '';
    const isPicksPath = path === '/picks' || path === '/api/picks';
    const isFixturesPath = path === '/fixtures' || path === '/api/fixtures';
    const cacheSlimLevel = isFixturesPath ? 0 : slimLevel;

    // 2. Construct Edge Cache Key
    // Force refresh (?force=1) uses 5-second burst protection bucket; standard poll uses clean URL cache key with dynamic edge TTL
    const cacheKeyUrl = new URL(request.url);
    const entrySuffix = (isPicksPath && entryParam) ? `&entry=${encodeURIComponent(entryParam)}` : '';
    if (isForce) {
      const forceBucket = Math.floor(Date.now() / 5000);
      cacheKeyUrl.search = `?path=${path}&gw=${gw}&slim=${cacheSlimLevel}${entrySuffix}&force=1&b=${forceBucket}`;
    } else {
      cacheKeyUrl.search = `?path=${path}&gw=${gw}&slim=${cacheSlimLevel}${entrySuffix}`;
    }
    const cacheKey = new Request(cacheKeyUrl.toString(), { method: 'GET' });

    let cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      scheduleWorkerCacheMetric(env, ctx, true);
      const hitHeaders = new Headers(cachedResponse.headers);
      hitHeaders.set('X-FPL-Edge-Cache', 'HIT');
      hitHeaders.set('X-FPL-Edge-Colo', colo);
      return new Response(cachedResponse.body, {
        status: cachedResponse.status,
        headers: hitHeaders,
      });
    }

    try {
      // 2.5 Team Picks Endpoint (/picks?entry={id}&gw={gw} or /api/picks)
      if (path === '/picks' || path === '/api/picks') {
        const entryId = url.searchParams.get('entry');
        if (!entryId || !/^\d{1,12}$/.test(entryId)) {
          return new Response(
            JSON.stringify({ error: 'Valid entry ID parameter is required (e.g. ?entry=7563)' }),
            {
              status: 400,
              headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
            }
          );
        }
        if (!(await allowIpRateLimit(request, 'public_picks', 30, ctx, false, env))) {
          return new Response(
            JSON.stringify({ error: 'Too many team picks requests. Please wait a moment.' }),
            {
              status: 429,
              headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
            }
          );
        }

        const [picksResp, entryResp] = await Promise.all([
          fetchUpstreamWithTimeout(`https://fantasy.premierleague.com/api/entry/${entryId}/event/${gw}/picks/`, {
            headers: FPL_HEADERS,
          }),
          fetchUpstreamWithTimeout(`https://fantasy.premierleague.com/api/entry/${entryId}/`, {
            headers: FPL_HEADERS,
          }).catch(() => null),
        ]);

        if (!picksResp.ok) {
          if (picksResp.body) await picksResp.body.cancel().catch(() => {});
          if (entryResp && entryResp.body) await entryResp.body.cancel().catch(() => {});
          if (picksResp.status >= 500) {
            scheduleWorkerHealthMetric(env, ctx, true, 'upstream_picks');
          }
          return new Response(
            JSON.stringify({
              error: `FPL picks upstream returned ${picksResp.status}`,
              status: picksResp.status,
              entry: Number(entryId),
              gw,
            }),
            {
              status: picksResp.status,
              headers: {
                ...CORS_HEADERS,
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              },
            }
          );
        }

        const picksData = await picksResp.json();
        let summaryOverallRank = null;
        if (entryResp && entryResp.ok) {
          try {
            const entryData = await entryResp.json();
            if (entryData && Number(entryData.summary_overall_rank) > 0) {
              summaryOverallRank = Number(entryData.summary_overall_rank);
            }
          } catch (_) {}
        } else if (entryResp && entryResp.body) {
          await entryResp.body.cancel().catch(() => {});
        }
        const ttl = 1800; // 30 minutes cache for team picks (15 players are locked post-deadline)
        const responseBody = JSON.stringify({
          entry_id: Number(entryId),
          gw,
          active_chip: picksData.active_chip,
          automatic_subs: picksData.automatic_subs || [],
          entry_history: picksData.entry_history || {},
          summary_overall_rank: summaryOverallRank,
          picks: (picksData.picks || []).map(p => ({
            element: p.element,
            position: p.position,
            multiplier: p.multiplier,
            is_captain: Boolean(p.is_captain),
            is_vice_captain: Boolean(p.is_vice_captain),
            element_type: p.element_type,
          })),
          updated_at: new Date().toISOString(),
          colo,
        });

        const picksResponse = new Response(responseBody, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': `public, max-age=${ttl}, s-maxage=${ttl}, stale-while-revalidate=60`,
            'X-FPL-Edge-Cache': 'MISS',
            'X-FPL-Edge-Colo': colo,
          },
        });

        if (isForce) {
          const normalKeyUrl = new URL(request.url);
          normalKeyUrl.search = `?path=${path}&gw=${gw}&slim=${slimLevel}${entrySuffix}`;
          const normalKey = new Request(normalKeyUrl.toString(), { method: 'GET' });
        ctx.waitUntil(Promise.all([cache.put(cacheKey, picksResponse.clone()), cache.put(normalKey, picksResponse.clone())]).catch(() => {}));
      } else {
        ctx.waitUntil(cache.put(cacheKey, picksResponse.clone()).catch(() => {}));
      }

        scheduleWorkerCacheMetric(env, ctx, false, true);
        return picksResponse;
      }
      // 3. Fetch Fixtures Only endpoint (/fixtures?event={gw})
      if (path === '/fixtures') {
        const fixturesKvKey = `stale_cache:fixtures:${gw}`;
        try {
          const fixturesPayloadStr = await runSingleflight(`fixtures:${gw}`, async () => {
            const fixResp = await fetchUpstreamWithTimeout(`https://fantasy.premierleague.com/api/fixtures/?event=${gw}`, {
              headers: FPL_HEADERS,
              cf: { cacheTtl: 10, cacheEverything: true },
            });
            if (!fixResp.ok) {
              if (fixResp.body) await fixResp.body.cancel().catch(() => {});
              throw new Error(`FPL fixtures upstream returned ${fixResp.status}`);
            }
            const fixturesRaw = await fixResp.json();
            const fixtures = Array.isArray(fixturesRaw)
              ? fixturesRaw.map(f => ({
                  id: f.id,
                  kickoff_time: f.kickoff_time,
                  started: Boolean(f.started),
                  finished: Boolean(f.finished),
                  finished_provisional: Boolean(f.finished_provisional),
                  postponed: Boolean(f.postponed),
                  minutes: Number(f.minutes) || 0,
                  team_h: f.team_h,
                  team_a: f.team_a,
                  team_h_score: f.team_h_score,
                  team_a_score: f.team_a_score,
                }))
              : [];
            const activeFixturesOnly = fixtures.filter(f => !f.postponed);
            const anyFixStarted = activeFixturesOnly.some(f => Boolean(f.started));
            const allFixFinished = activeFixturesOnly.length > 0 && activeFixturesOnly.every(f => Boolean(f.started) && (Boolean(f.finished) || Boolean(f.finished_provisional)));
            const fixInPlay = activeFixturesOnly.filter(f => Boolean(f.started) && !f.finished && !f.finished_provisional).length > 0;
            const fixTtl = fixInPlay ? 15 : (allFixFinished ? 300 : 120);
            const shouldCacheKv = fixInPlay || (anyFixStarted && !allFixFinished);
            const body = JSON.stringify({
              gw,
              colo,
              updated_at: new Date().toISOString(),
              fixtures,
            });
            return { body, fixTtl, shouldCacheKv };
          });

          if (fixturesPayloadStr.shouldCacheKv) {
            writeStaleKvSnapshot(env, ctx, fixturesKvKey, fixturesPayloadStr.body, 600000);
          }
          const response = new Response(fixturesPayloadStr.body, {
            status: 200,
            headers: {
              ...CORS_HEADERS,
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': `public, max-age=${fixturesPayloadStr.fixTtl}, s-maxage=${fixturesPayloadStr.fixTtl}, stale-while-revalidate=30`,
              'X-FPL-Edge-Cache': 'MISS',
              'X-FPL-Edge-Colo': colo,
            },
          });
          if (isForce) {
            const normalKeyUrl = new URL(request.url);
            normalKeyUrl.search = `?path=${path}&gw=${gw}&slim=${slimLevel}`;
            const normalKey = new Request(normalKeyUrl.toString(), { method: 'GET' });
            ctx.waitUntil(Promise.all([cache.put(cacheKey, response.clone()), cache.put(normalKey, response.clone())]).catch(() => {}));
          } else {
            ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
          }
          scheduleWorkerCacheMetric(env, ctx, false, true);
          return response;
        } catch (fixErr) {
          const staleBody = await readStaleKvSnapshot(env, fixturesKvKey);
          if (staleBody) {
            try {
              const parsedStale = JSON.parse(staleBody);
              parsedStale.stale_fallback = true;
              return new Response(JSON.stringify(parsedStale), {
                status: 200,
                headers: {
                  ...CORS_HEADERS,
                  'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': 'public, max-age=30, s-maxage=30',
                  'X-FPL-Edge-Cache': 'STALE-KV',
                  'X-FPL-Edge-Colo': colo,
                },
              });
            } catch (_) {}
          }
          throw fixErr;
        }
      }

      // 4. Default Live Endpoint (/ or /live) -> Singleflight Upstream Fetch + Stale KV Fallback
      const slimTag = slimLevel === 2 ? 'slim2' : (slimLevel === 1 ? 'slim' : 'full');
      const liveKvKey = `stale_cache:live:${gw}:${slimTag}`;
      const fixturesKvKey = `stale_cache:fixtures:${gw}`;
      try {
        const liveComputed = await runSingleflight(`live:${gw}:${slimTag}`, async () => {
          const upstream = await runSingleflight(`live_upstream:${gw}`, async () => {
            const [liveResp, fixResp] = await Promise.all([
              fetchUpstreamWithTimeout(`https://fantasy.premierleague.com/api/event/${gw}/live/`, { headers: FPL_HEADERS, cf: { cacheTtl: 10, cacheEverything: true } }),
              fetchUpstreamWithTimeout(`https://fantasy.premierleague.com/api/fixtures/?event=${gw}`, { headers: FPL_HEADERS, cf: { cacheTtl: 10, cacheEverything: true } }).catch(() => null),
            ]);

            if (!liveResp.ok) {
              if (liveResp.body) await liveResp.body.cancel().catch(() => {});
              if (fixResp && fixResp.body) await fixResp.body.cancel().catch(() => {});
              throw new Error(`FPL live upstream returned ${liveResp.status}`);
            }

            const liveData = await liveResp.json();
            const rawElements = Array.isArray(liveData.elements) ? liveData.elements : [];

            let fixtures = [];
            let fixturesRawForBonus = null;
            let inPlayCount = 0;
            let allFinishedProvisional = false;
            let allFinishedOfficial = false;
            let anyStarted = false;
            let fixturesOk = false;

            if (fixResp && fixResp.ok) {
              try {
                const fixturesRaw = await fixResp.json();
                if (Array.isArray(fixturesRaw)) {
                  fixturesOk = true;
                  fixturesRawForBonus = fixturesRaw;
                  const activeFixtures = fixturesRaw.filter(f => !f.postponed);
                  anyStarted = activeFixtures.some(f => Boolean(f.started));
                  allFinishedProvisional =
                    activeFixtures.length > 0 &&
                    activeFixtures.every(f => Boolean(f.started) && (Boolean(f.finished) || Boolean(f.finished_provisional)));
                  allFinishedOfficial =
                    activeFixtures.length > 0 &&
                    activeFixtures.every(f => Boolean(f.started) && Boolean(f.finished));
                  inPlayCount = activeFixtures.filter(
                    f => Boolean(f.started) && !f.finished && !f.finished_provisional
                  ).length;

                  fixtures = fixturesRaw.map(f => ({
                    id: f.id,
                    kickoff_time: f.kickoff_time,
                    started: Boolean(f.started),
                    finished: Boolean(f.finished),
                    finished_provisional: Boolean(f.finished_provisional),
                    postponed: Boolean(f.postponed),
                    minutes: Number(f.minutes) || 0,
                    team_h: f.team_h,
                    team_a: f.team_a,
                    team_h_score: f.team_h_score,
                    team_a_score: f.team_a_score,
                  }));
                }
              } catch (_) {}
            } else if (fixResp && fixResp.body) {
              await fixResp.body.cancel().catch(() => {});
            }

            if (!fixturesOk) {
              const staleFixturesStr = await readStaleKvSnapshot(env, fixturesKvKey);
              if (staleFixturesStr) {
                try {
                  const parsedFix = JSON.parse(staleFixturesStr);
                  if (parsedFix && Array.isArray(parsedFix.fixtures) && parsedFix.fixtures.length > 0) {
                    fixtures = parsedFix.fixtures;
                    // Stale KV fixtures omit .stats; leave null so computeProvisionalBonusByFixture uses el.explain fallback
                    fixturesRawForBonus = null;
                    const activeFixtures = fixtures.filter(f => !f.postponed);
                    anyStarted = activeFixtures.some(f => Boolean(f.started));
                    allFinishedProvisional =
                      activeFixtures.length > 0 &&
                      activeFixtures.every(f => Boolean(f.started) && (Boolean(f.finished) || Boolean(f.finished_provisional)));
                    allFinishedOfficial =
                      activeFixtures.length > 0 &&
                      activeFixtures.every(f => Boolean(f.started) && Boolean(f.finished));
                    inPlayCount = activeFixtures.filter(
                      f => Boolean(f.started) && !f.finished && !f.finished_provisional
                    ).length;
                  }
                } catch (_) {}
              }
            }

            let eventDataChecked = false;
            if (allFinishedProvisional) {
              try {
                eventDataChecked = await resolveGwDataChecked(gw, request.url, cache, ctx);
              } catch (_) {
                eventDataChecked = false;
              }
            }

            // 5. Compute Provisional Bonus (BPS) per fixture
            const { playerProvBonus, fixtureBonusSummary } = computeProvisionalBonusByFixture(rawElements, fixturesRawForBonus);

            return {
              rawElements,
              fixtures,
              fixturesOk,
              inPlayCount,
              anyStarted,
              allFinishedProvisional,
              allFinishedOfficial,
              eventDataChecked,
              playerProvBonus,
              fixtureBonusSummary,
            };
          });

          const {
            rawElements,
            fixtures,
            fixturesOk,
            inPlayCount,
            anyStarted,
            allFinishedProvisional,
            allFinishedOfficial,
            eventDataChecked,
            playerProvBonus,
            fixtureBonusSummary,
          } = upstream;

          // 6. Enrich & optionally slim elements (in-place mutation for non-slim, zero-closure loops for slim)
          const elLen = rawElements.length;
          const enrichedElements = new Array(elLen);
          const mutateInPlace = slimLevel === 0;
          if (slimLevel === 2) {
            for (let i = 0; i < elLen; i += 1) {
              const el = rawElements[i];
              enrichedElements[i] = formatElementSlim2(el, playerProvBonus.get(el.id) || 0);
            }
          } else {
            for (let i = 0; i < elLen; i += 1) {
              const el = rawElements[i];
              enrichedElements[i] = formatElement(el, playerProvBonus.get(el.id) || 0, isSlim, mutateInPlace);
            }
          }

          const payload = {
            gw,
            colo,
            updated_at: new Date().toISOString(),
            in_play_count: inPlayCount,
            any_started: anyStarted,
            all_finished: allFinishedProvisional,
            all_finished_provisional: allFinishedProvisional,
            all_finished_official: allFinishedOfficial,
            data_checked: eventDataChecked,
            fixtures,
            provisional_bonus_by_fixture: fixtureBonusSummary,
            ...(slimLevel === 2 ? { slim_v: 2 } : {}),
            elements: enrichedElements,
          };
          if (!fixturesOk) {
            payload.fixtures_degraded = true;
          }
          return {
            payloadStr: JSON.stringify(payload),
            fixturesOk,
            inPlayCount,
            anyStarted,
            allFinishedProvisional,
            eventDataChecked,
          };
        });

        const { payloadStr, fixturesOk, inPlayCount, anyStarted, allFinishedProvisional, eventDataChecked } = liveComputed;
        if (fixturesOk && (inPlayCount > 0 || (anyStarted && !eventDataChecked))) {
          writeStaleKvSnapshot(env, ctx, liveKvKey, payloadStr, 600000);
        }

        // Intelligent Dynamic Edge TTL (prevent retry storms when degraded):
        // 1. In-play matches active: 15s TTL
        // 2. Official data_checked settled: 600s TTL (10 minutes)
        // 3. Provisionally finished: 300s TTL (5 minutes)
        // 4. Pre-kickoff / between match days: 120s TTL
        // 5. Degraded fixtures upstream: short 30s TTL instead of no-store
        const ttl = !fixturesOk ? 30 : (inPlayCount > 0 ? 15 : (eventDataChecked ? 600 : (allFinishedProvisional ? 300 : 120)));
        const swrTtl = !fixturesOk ? 30 : (inPlayCount > 0 ? 15 : 60);
        const cacheControlHeader = `public, max-age=${ttl}, s-maxage=${ttl}, stale-while-revalidate=${swrTtl}`;
        const response = new Response(payloadStr, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': cacheControlHeader,
            'X-FPL-Edge-Cache': fixturesOk ? 'MISS' : 'DEGRADED',
            'X-FPL-Edge-Colo': colo,
          },
        });

        if (fixturesOk) {
          if (isForce) {
            const normalKeyUrl = new URL(request.url);
            normalKeyUrl.search = `?path=${path}&gw=${gw}&slim=${slimLevel}`;
            const normalKey = new Request(normalKeyUrl.toString(), { method: 'GET' });
            ctx.waitUntil(Promise.all([
              cache.put(cacheKey, response.clone()),
              cache.put(normalKey, response.clone())
            ]).catch(() => {}));
          } else {
            ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
          }
          scheduleWorkerCacheMetric(env, ctx, false, true);
        } else {
          ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
          scheduleWorkerHealthMetric(env, ctx, true, 'upstream_fixtures');
        }
        return response;
      } catch (liveErr) {
        const staleLiveStr = await readStaleKvSnapshot(env, liveKvKey);
        if (staleLiveStr) {
          try {
            const parsedStale = JSON.parse(staleLiveStr);
            parsedStale.stale_fallback = true;
            return new Response(JSON.stringify(parsedStale), {
              status: 200,
              headers: {
                ...CORS_HEADERS,
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'public, max-age=30, s-maxage=30',
                'X-FPL-Edge-Cache': 'STALE-KV',
                'X-FPL-Edge-Colo': colo,
              },
            });
          } catch (_) {}
        }
        throw liveErr;
      }
    } catch (err) {
      scheduleWorkerHealthMetric(env, ctx, true, 'upstream_5xx');
      return new Response(
        JSON.stringify({
          error: 'Upstream FPL API unavailable',
          message: err && err.message ? err.message : String(err),
          gw,
          colo,
        }),
        {
          status: 502,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=15, s-maxage=15',
          },
        }
      );
    }
  },
};
// Auto-build trigger Tue Nov  3 00:02:37 +07 2026
