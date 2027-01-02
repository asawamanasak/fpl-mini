# FPLSaWaDiKa — Claude Code Project Guide (`CLAUDE.md`)

Read this file first before inspecting or modifying anything in `/Users/micky/Desktop/Antigravity/FPLSaWaDiKa`.
For deeper architecture and historical context, also refer to `PROJECT_CONTEXT.md` (especially Sections 1, 9, and 10) and `GEMINI.md`.

## 1. User Profile & Communication Preferences
* **User Workflow:** The user operates via **Claude Code Desktop Application** and prefers **not** to run terminal commands manually. Run all read-only checks, builds, and verification scripts on the user's behalf, and explain findings in clear, plain language without unnecessary terminal jargon.
* **Language Rules:**
  * When the user writes in **Thai**, respond clearly in **Thai** (no duplicated English section).
  * When the user writes in **English** (or another non-Thai language), respond in **English** first, followed by **Thai (`ภาษาไทย`)** second.
* **Detailed Reporting:** Always cite exact file paths, line numbers, severity (`Critical / High / Medium / Low`), concrete reproduction/impact, and exact verification command outcomes.

## 2. Strict Safety & Deployment Gatekeeper
* **NEVER** run `git commit`, `git push`, `git reset --hard`, `./rollback.sh save`, or `wrangler deploy` unless the user **explicitly** asks you to commit, push, or deploy.
* **Report First, Edit Only When Instructed:**
  * During audit/review requests, do **NOT** modify repository source files. Write audit reports only inside `scratch/claude-audit/` (which is gitignored).
  * When the user **explicitly asks you to fix code**, follow the Source-of-Truth and Mandatory Verification rules in Sections 3–5 below.
* **Secrets & Sensitive Files — NEVER Print, Copy, or Commit:**
  * Do **not** read/display secret values or commit anything from `.env`, `workers/.dev.vars`, or credentials (`ADMIN_SECRET_KEY`, `ADMIN_SESSION_SECRET`, `TURNSTILE_SECRET_KEY`, API keys).
* **Large Data & Compiled Files — Do Not Load Whole Files Into Context:**
  * Avoid reading `multi_fpl_data.json` (~10 MB) or compiled bundles (`assets/styles.css`, `assets/dashboard-app.js`, generated `*/index.html`) in full. Audit and edit their source files instead.
* **A push to `main` is a production deploy:** it publishes GitHub Pages **and** deploys the Worker `fpl-live-relay` (Cloudflare Workers Builds, not shown in `.github/workflows`). Say so when you ask for approval. Any secret or binding the new code or `workers/wrangler.toml` needs must exist **before** the push.
* **Git Auto-Sync Awareness:** GitHub Actions auto-syncs live FPL data onto `origin/main` periodically (`fpl_auto_sync.yml`). Never force-push or overwrite fresh data commits.

## 3. Architecture & Source of Truth
All development lives in this single workspace (`/Users/micky/Desktop/Antigravity/FPLSaWaDiKa`, branch `main`). Do not reference any retired worktree directories.

| Layer | Source of Truth (Audit & Edit Here) | Generated / Built Output (NEVER edit alone) |
|---|---|---|
| **Frontend, Landing & Pay** | `update_preview.py`, `src/minigame-admin.js`, `src/minigame-runtime.js`, `assets/tailwind-input.css`, `assets/dashboard-custom.css`, `assets/seasonal-christmas.css`, `assets/seasonal-christmas.js` | `assets/dashboard-app.js`, `assets/chunk-*.js`, `assets/minigame-*.js`, `assets/styles.css`, `index.html`, `preview.html`, `404.html`, `pay/index.html`, `sitemap.xml`, `robots.txt`, all `{league_id}/index.html` |
| **League & Site Config** | `config/leagues_config.json` (showcase leagues only), `config/site_config.json`, `config/minigame_teams.json`, `config/bramann_prediction.txt`, `config/bramann_challenge.json`, `config/shi62_special.txt` | `data/leagues/{id}.json`, `data/radar.json` |
| **Cloudflare Worker & Admin** | `workers/fpl-live-worker.js`, `workers/private-leagues.js`, `workers/admin-dashboard.js`, `workers/minigame-api.js`, `workers/minigame-engine.js`, `workers/schema.sql`, `workers/wrangler.toml`, `workers/admin-tailwind-input.css`, `workers/build-admin-css.mjs` | `workers/admin-styles.js` (generated via `npm run build:admin-css`) |
| **Python Sync & Onboarding** | `sync_live_fpl.py`, `sync_guard.py`, `onboard_league.py`, `private_league_job.py`, `private_guard.py`, `rollover_season.py`, `parse_bramann_games.py`, `parse_shi62_special.py`, `minigame_text_issues.py`, `fpl_prediction_settlement.py`, `verify_live_accuracy.py`, `audit_tier1_suite.py` | `multi_fpl_data.json`, `data/leagues/*.json`, `data/sync_health.json` |
| **CI/CD & Staging** | `.github/workflows/fpl_auto_sync.yml`, `.github/workflows/deploy_pages.yml`, `.github/workflows/private_leagues.yml`, `scripts/stage_pages.sh`, `scripts/check_site_files.py`, `release_gate.py`, `scripts/send_alert_email.py` | GitHub Pages production deployment |

**Critical Build Rule:** After editing `update_preview.py`, `config/*.json`, `src/minigame-*.js`, or `workers/admin-tailwind-input.css`, ALWAYS run `npm run build` (`npm run build:admin-css && python3 update_preview.py`) to regenerate all compiled assets and HTML entrypoints.

## 4. Domain & Security Invariants (Must Never Break)
1. **9 Showcase Leagues (`visibility: "showcase"`, `tenant_group: "showcase"`):**
   `40700`, `675290`, `38491`, `1101958`, `438691`, `187827`, `5349`, `567387`, `139836` (Tier-2).
   These act as **both** public showcase demos and the live beta group. Keep them demo-safe (zero exposed personal PII or bank accounts) and verified healthy after every shared edit.
2. **Private Customer League Isolation:**
   Any new private customer league must remain strictly isolated (`visibility: "private"`, `tenant_group: "private_<id>"`, `noindex`, excluded from `data/radar.json` and public `sitemap.xml`).
   * **Nothing about a customer may enter this public repo**, GitHub Pages, or an Actions log, artifact or job summary. Settings live in Cloudflare D1, pages in KV (`PRIVATE_KV`), served at `/p/<secret key>/` by `workers/private-leagues.js`. GitHub only gets a random job ID. `private_guard.py` stops a build or publish that contains a private league.
   * Open, change, pause, or delete a customer league only in the admin page. `onboard_league.py` is for showcase leagues.
   * The secret key must never be sent to telemetry, other sites, or the page itself.
   * A league goes live only when its data is complete and the job has opened its link from outside.
3. **Active Feature Rules to Preserve:**
   * **Weekly Side-Pool (`features.weekly_addon`, GW 20–38):**
     * **Shi62 (`187827`):** 11 opt-in teams (explicit `eligible_teams` list, without `5340913` = `Winwinwin`), 100 THB/GW, exact 50/30/20 Zero-Sum podium `550 / 330 / 220 THB` **only while all 11 teams are in**, tie-breaker `captain_vc_players`.
     * **Bramann (`5349`):** 13 opt-in teams (`eligible_teams` including `2477350` = `-Nk_KOP`), 100 THB/GW collected season-end, exact 50/30/20 Zero-Sum podium `650 / 390 / 260 THB` **only while all 13 teams are in**, tie-breaker `captain_vc_players`.
     * **Line-up:** Always list teams in `eligible_teams`. Never switch back to `excluded_teams`, which auto-enrolls and back-charges any new league member.
     * **Team leaves mid-season:** Keep its ID in `eligible_teams`. It counts through its `last_gw` and past GW results/money never change. Later GW pools = remaining teams x 100 THB split 50/30/20 (Shi62 10 teams = `500 / 300 / 200`, Bramann 12 teams = `600 / 360 / 240`).
     * **Splits & tie-break:** Side-pool ties split to the satang (`73.34 / 73.33 / 73.33`); all other leagues keep their own rounding. A promoted Vice-Captain counts as Captain with the VC slot = 0, Bench Boost counts all 15 players, and vectors of different length are padded with 0.
     * **Team joins mid-season (all leagues):** The sync records it in `joined_teams` (`joined_gw`, `not_counted` GW ranges) inside `multi_fpl_data.json`. Those GWs are shown as statistics but never pay weekly, monthly, side-pool or Bramann Prize 1 money. Pass the GW to `isPrizeEligible(entryId, gw)` in any per-GW prize code. Never use `non_prize_teams` for this.
     * **Important:** Never add non-weekly teams into `non_prize_teams` — they still compete in Annual Zero-Sum / Dual Prize.
   * **Mini-game text (Bramann / Shi62):** `workers/minigame-engine.js` and the Python parsers must read the same text the same way and report the same problems. When you change one, change the other and add a case to `tests/verify_minigame_parity.mjs`. Problems must be confirmed before import in the league admin page, and fail `verify_local.py` when they are in `config/*.txt`.
   * **Orders and slips (`tests/verify_orders.mjs`):**
     * Demo leagues cannot be ordered or onboarded. `SHOWCASE_LEAGUE_IDS` in `workers/fpl-live-worker.js` must list the same IDs as item 1. Order tests need other real leagues.
     * Each open THB order holds one of 99 satang amounts. An order without a slip gives it back at expiry. Rejected orders and their slips stay 30 days without holding one.
     * The order form needs a passed Turnstile check: `turnstile_site_key` in `config/site_config.json`, `REQUIRE_TURNSTILE` in `workers/wrangler.toml` and the secret `TURNSTILE_SECRET_KEY` belong together. Local pages skip it. Try a new site key on the live domain before pushing it.
     * Only a wrong amount or an unreadable QR rejects a slip automatically. Anything else waits for the admin with the slip stored and a reason in `review_flags`.
     * Only an admin or a successful slip check confirms money (`verified_at`). The "ready" email goes out only when an order really becomes `live` after its private `/p/` link is verified reachable.
     * If what is stored, or for how long, changes, update `PRIVACY_NOTICE` in `update_preview.py`.
   * **Temporary Christmas Theme:** "Boxing Day Frost & Pine" (`assets/seasonal-christmas.js`, `assets/seasonal-christmas.css`) is active on landing (`index.html`), all 9 dashboards, `preview.html`, and `404.html`, and intentionally **excluded** from `/pay/` and `/admin`. It turns itself off after `seasonal_theme.ends_on` in `config/site_config.json` (last day shown, Thailand time).
4. **Mobile & Tablet-First Standard (>50% of Users):**
   Maintain frozen identity columns (`#` + Team/Manager) with opaque backgrounds, `0px` horizontal overflow (`scrollWidth <= clientWidth`), and accessible touch targets (`>= 32px–44px`) across Desktop (`1440px`), Laptop (`1055px`), Touch Tablet (`820px`), and Touch Mobile (`390px`).
5. **Security & Telemetry Invariants:**
   * Third-party scripts are self-hosted in `assets/` at a pinned version with Subresource Integrity (`integrity="sha384-..."`, `crossorigin="anonymous"`). `assets/xlsx.full.min.js` must stay the exact SheetJS 0.18.5 file (`XLSX_SRI` in `update_preview.py`; the build stops otherwise). Do not add a CDN back to the CSP. `tests/test_asset_integrity.py` checks this.
   * Prefer `textContent`, `data-*` attributes, or `escapeHtml(...)` over raw interpolation in `innerHTML` or inline `onclick="..."`.
   * `scripts/check_site_files.py` lists every kind of file that may go public. A new kind of public file needs a line there, or the deploy stops and the admin is emailed.
   * The Worker accepts browser requests only from the origins in `SITE_ORIGINS` (`workers/fpl-live-worker.js`): `www`, the bare domain and `admin`. Add a new subdomain there by name.
   * Tests read the local admin key with `adminKey()` from `tests/fixtures/local_worker.mjs`. Never write it in a test file.
   * Keep Cloudflare D1 row `lifetime:total_views` (`date = '9999-12-31'`) excluded from 30-day telemetry pruning queries in `workers/fpl-live-worker.js`.
   * Keep local/staging telemetry isolation: `resolveWorkerApiBase()` locks production domains to `https://api.fplsawadika.com` and blocks localhost telemetry unless `?api=local` is passed.

6. **Data Guard (`sync_guard.py`):** If a league's config `season` differs from FPL's season, or the current GW goes backwards, saved data is kept and the admin is emailed. `--force` must not bypass this. Season changes follow `SEASON_ROLLOVER.md` (`rollover_season.py close` once per season, then `add-ids` as new league IDs arrive). A league without a new ID keeps its old `season`, so the guard never fetches its old ID. `RELEASE_GATE_MODE` in both `fpl_auto_sync.yml` and `deploy_pages.yml` is `block` (stops publishing and emails the admin on failure).

## 5. Verification Commands (Mandatory Before Concluding Any Code Fix)
Run these commands yourself — do not ask the user to run them:
* **Full Build:** `npm run build`
* **Fast Local Verification (Read-Only):** `python3 verify_local.py --check-only`
* **Python Unit Tests:** `python3 -m unittest discover -s tests -p "test_*.py" -v`
* **Minigame Settlement Parity:** `node tests/verify_minigame_parity.mjs`
* **Full 16-Suite 4-Device E2E Headless Chrome CDP Verification:** `npm run test:e2e` (runs `node tests/run_all.mjs`, including `tests/verify_private_leagues.mjs` with two fake customer leagues, across `1440px`, `1055px`, `820px` touch, `390px` touch in Dark/Light and TH/EN with `0` console errors and `0px` overflow). Ports `8000` and `8787` must be free. In a browser test, wait with `settle(cdp, ms)` or `window.__settle(ms)` from `tests/fixtures/browser.mjs`, not with a fixed delay. `CHROME_BIN` sets another Chrome
* **Local Staging Worker (if testing Worker/Admin locally):**
  `cd workers && npx wrangler dev --local --env staging --port 8787`
* **Local Web Server (if testing browser locally):**
  `python3 -m http.server 8000 --bind 127.0.0.1` (open `http://127.0.0.1:8000/?api=local`)
