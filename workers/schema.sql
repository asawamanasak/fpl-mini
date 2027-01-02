-- FPLSaWaDiKa Cloudflare D1 Schema (Local & Staging Initialization)
-- Matches all queries in workers/fpl-live-worker.js

CREATE TABLE IF NOT EXISTS telemetry_counters (
  metric TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  val INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_telemetry_counters_date
  ON telemetry_counters (date);

-- Permanent lifetime site view baseline (date = '9999-12-31' excluded from 30-day pruning)
INSERT OR IGNORE INTO telemetry_counters (metric, date, val)
VALUES ('lifetime:total_views', '9999-12-31', 2790);

-- Private admin customer notes per league (stored exclusively in Cloudflare D1, never committed to Git)
CREATE TABLE IF NOT EXISTS league_admin_notes (
  league_id TEXT PRIMARY KEY,
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Customer orders, PromptPay satang allocation, compressed slip image & delivery status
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
);

CREATE INDEX IF NOT EXISTS idx_league_orders_status_exp
  ON league_orders (status, expires_at);

CREATE INDEX IF NOT EXISTS idx_league_orders_created
  ON league_orders (created_at);

CREATE INDEX IF NOT EXISTS idx_league_orders_email_status_exp
  ON league_orders (customer_email, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_league_orders_league_email
  ON league_orders (league_id, customer_email, status, expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_league_orders_slip_ref_unique
  ON league_orders (slip_verify_ref)
  WHERE slip_verify_ref != '';

-- Replaces idx_league_orders_active_satang, which also locked the amounts of rejected/expired orders.
-- The Worker upgrades an existing database by itself (ensureLeagueOrdersTable).
CREATE UNIQUE INDEX IF NOT EXISTS idx_league_orders_pending_satang
  ON league_orders (amount_satang)
  WHERE currency = 'THB' AND amount_satang >= 50001 AND status = 'awaiting_payment';

DROP INDEX IF EXISTS idx_league_orders_active_satang;

-- Private application settings managed via /admin (e.g., static payment QR image & display account name)
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Server-side revocable Admin sessions (24h TTL, invalidated immediately on POST /logout)
CREATE TABLE IF NOT EXISTS admin_sessions (
  session_id TEXT PRIMARY KEY,
  admin_email TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_exp
  ON admin_sessions (expires_at);

-- Per-league multi-account minigame admins (Prediction & Challenge self-service)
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
);

CREATE INDEX IF NOT EXISTS idx_league_minigame_admins_league
  ON league_minigame_admins (league_id, enabled);

-- Server-side revocable per-league minigame admin sessions
CREATE TABLE IF NOT EXISTS league_admin_sessions (
  session_id TEXT PRIMARY KEY,
  league_id TEXT NOT NULL,
  username TEXT NOT NULL,
  password_version INTEGER NOT NULL DEFAULT 1,
  display_name TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_league_admin_sessions_lookup
  ON league_admin_sessions (league_id, username, expires_at);

CREATE INDEX IF NOT EXISTS idx_league_admin_sessions_exp
  ON league_admin_sessions (expires_at);

-- Per-league minigame GW overrides (overlay on static baseline JSONs)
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
);

CREATE INDEX IF NOT EXISTS idx_league_minigame_gws_lookup
  ON league_minigame_gws (league_id, game_type, gw_num);

-- Revision snapshots for 1-click Undo / Restore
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
);

CREATE INDEX IF NOT EXISTS idx_league_minigame_revisions_lookup
  ON league_minigame_revisions (league_id, game_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_league_minigame_revisions_gw
  ON league_minigame_revisions (league_id, game_type, gw_key, id DESC);

-- Distributed atomic rate-limit buckets (daily caps shared across all Cloudflare PoPs)
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_exp
  ON rate_limit_buckets (expires_at);

-- Login lockout for League Mini-Game Admins. username holds "<username>#<network hash>", so a stranger's
-- wrong guesses lock only their own network, not the real admin
CREATE TABLE IF NOT EXISTS league_admin_login_lockouts (
  league_id TEXT NOT NULL,
  username TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (league_id, username)
);

CREATE INDEX IF NOT EXISTS idx_league_admin_lockouts_until
  ON league_admin_login_lockouts (locked_until);

-- Private customer leagues (settings, versions, jobs, uploaded files). Same statements as SCHEMA in workers/private-leagues.js
CREATE TABLE IF NOT EXISTS private_leagues (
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
);

CREATE TABLE IF NOT EXISTS private_league_versions (
  league_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (league_id, version)
);

CREATE TABLE IF NOT EXISTS private_league_jobs (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_private_league_jobs_open
  ON private_league_jobs (league_id) WHERE status IN ('dispatched','running','waiting');

CREATE INDEX IF NOT EXISTS idx_private_league_jobs_updated ON private_league_jobs (status, updated_at);

CREATE TABLE IF NOT EXISTS private_league_files (
  build_id TEXT NOT NULL,
  path TEXT NOT NULL,
  league_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (build_id, path)
);
