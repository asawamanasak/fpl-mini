#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { startMockUpstream, MOCKED_WORKER_ARGS, OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { adminKey, assertPortsFree } from './fixtures/local_worker.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const WORKERS_DIR = path.join(ROOT, 'workers');

const STATIC_PORT = 8000;
const WORKER_PORT = 8787;
const CDP_PORT = 9241;

const STATIC_BASE = `http://127.0.0.1:${STATIC_PORT}`;
const WORKER_BASE = `http://127.0.0.1:${WORKER_PORT}`;
const ADMIN_PASSKEY = adminKey();

const DEVICES = [
  { name: 'Desktop 1440px', width: 1440, height: 900, mobile: false, touch: false },
  { name: 'Laptop 1055px', width: 1055, height: 800, mobile: false, touch: false },
  { name: 'Touch Tablet 820px', width: 820, height: 1180, mobile: true, touch: true },
  { name: 'Touch Mobile 390px', width: 390, height: 844, mobile: true, touch: true },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttp(url, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const resp = await fetch(url);
      if (resp.status >= 200 && resp.status < 500) return true;
    } catch (_) {}
    await sleep(300);
  }
  throw new Error(`Timed out waiting for HTTP ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.errors = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(new Error(`CDP WS error: ${err?.message || err}`)));
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch (_) {
          return;
        }
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
            else p.resolve(msg.result);
          }
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const det = msg.params?.exceptionDetails || {};
          const text = det.exception?.description || det.text || 'Runtime.exceptionThrown';
          this.errors.push(`RuntimeException: ${text}`);
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const args = (msg.params.args || []).map((a) => a.value || a.description || a.type).join(' ');
          if (!/404|status of 404/i.test(args)) {
            this.errors.push(`ConsoleError: ${args}`);
          }
        } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
          const entry = msg.params.entry;
          const txt = entry.text || '';
          const src = entry.source || 'unknown';
          // Ignore focus-without-user-activation permissions policy noise from synthetic script focus & favicon 404s
          if (/focus-without-user-activation/i.test(txt)) return;
          if (src === 'network' && /status of 404/i.test(txt)) return;
          // Other sites are cut off on purpose (OFFLINE_CHROME_ARGS)
          if (/ERR_NAME_NOT_RESOLVED/.test(txt) && !String(entry.url).includes('127.0.0.1')) return;
          this.errors.push(`BrowserLogError(${src}): ${txt}`);
        }
      });
    });

    await this.send('Page.enable');

    await watchPage(this);
    await this.send('Runtime.enable');
    await this.send('Network.enable');
    await this.send('Log.enable');
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  clearErrors() {
    this.errors.length = 0;
  }

  assertZeroErrors(contextLabel) {
    if (this.errors.length > 0) {
      throw new Error(`[${contextLabel}] Console/Runtime/CSP errors detected:\n  - ${this.errors.join('\n  - ')}`);
    }
  }

  async navigate(url) {
    const loadPromise = new Promise((resolve) => {
      const handler = (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
          if (msg.method === 'Page.loadEventFired') {
            this.ws.removeEventListener('message', handler);
            resolve();
          }
        } catch (_) {}
      };
      this.ws.addEventListener('message', handler);
      setTimeout(() => {
        this.ws.removeEventListener('message', handler);
        resolve();
      }, 15000);
    });
    await this.send('Page.navigate', { url });
    await loadPromise;
    await settle(this, 350);
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { return (${expression}); })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(`Page eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res?.result?.value;
  }

  async waitFor(predicateExpr, timeoutMs = 15000, label = predicateExpr) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await this.eval(`Boolean(${predicateExpr})`);
      if (ok) return true;
      await sleep(120);
    }
    throw new Error(`Timed out waiting for condition (${timeoutMs}ms): ${label}`);
  }

  async click(selector) {
    const ok = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      el.click();
      return true;
    })()`);
    assert(ok, `Selector not found for click: ${selector}`);
    await settle(this, 180);
  }

  async setValue(selector, value) {
    const ok = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, ${JSON.stringify(String(value))});
      else el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert(ok, `Selector not found for setValue: ${selector}`);
    await settle(this, 120);
  }

  async setDevice(device) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: device.width,
      height: device.height,
      deviceScaleFactor: device.touch ? 2 : 1,
      mobile: device.mobile,
    });
    await this.send('Emulation.setTouchEmulationEnabled', {
      enabled: Boolean(device.touch),
      ...(device.touch ? { maxTouchPoints: 5 } : {}),
    });
    if (device.touch) {
      await this.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'hover', value: 'none' },
          { name: 'pointer', value: 'coarse' },
        ],
      });
    } else {
      await this.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'hover', value: 'hover' },
          { name: 'pointer', value: 'fine' },
        ],
      });
    }
    await settle(this, 150);
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch (_) {}
  }
}

async function run() {
  const tag = `${process.pid}_${Date.now()}`;
  const persistDir = `/tmp/wrangler_mg_${tag}`;
  const chromeDir = `/tmp/chrome_mg_${tag}`;
  fs.mkdirSync(persistDir, { recursive: true });
  fs.mkdirSync(chromeDir, { recursive: true });

  const procs = [];
  let cdp = null;
  let mock = null;

  try {
    await assertPortsFree(STATIC_PORT, WORKER_PORT);
    console.log('1) Initializing local staging D1 database from workers/schema.sql...');
    execFileSync(
      'npx',
      ['wrangler', 'd1', 'execute', 'fpl-database-staging', '--local', '--env', 'staging', '--persist-to', persistDir, '--file=schema.sql'],
      { cwd: WORKERS_DIR, stdio: 'pipe' }
    );

    console.log('2) Starting staging Worker (8787) and static HTTP server (8000)...');
    const workerProc = spawn(
      'npx',
      ['wrangler', 'dev', ...MOCKED_WORKER_ARGS, '--local', '--env', 'staging', '--persist-to', persistDir, '--port', String(WORKER_PORT)],
      { cwd: WORKERS_DIR, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    procs.push(workerProc);

    const staticProc = spawn(
      'python3',
      ['-m', 'http.server', String(STATIC_PORT), '--bind', '127.0.0.1'],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    procs.push(staticProc);
    mock = await startMockUpstream();

    await Promise.all([
      waitForHttp(`${WORKER_BASE}/health`),
      waitForHttp(`${STATIC_BASE}/5349/`),
    ]);

    console.log('3) Launching Headless Chrome CDP...');
    const chromeProc = spawn(
      CHROME,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${chromeDir}`,
        '--window-size=1440,900',
        ...OFFLINE_CHROME_ARGS,
        'about:blank',
      ],
      { stdio: 'ignore' }
    );
    procs.push(chromeProc);

    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const target = pages.find((p) => p.type === 'page') || pages[0];
    assert(target?.webSocketDebuggerUrl, 'Missing CDP page target');

    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();

    // =========================================================================
    // SUITE 1: Super-Admin /admin API & Browser UI
    // =========================================================================
    console.log('\n[Suite 1] Super-Admin /admin API & Browser UI...');
    const loginRes = await fetch(`${WORKER_BASE}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: WORKER_BASE },
      body: new URLSearchParams({ passkey: ADMIN_PASSKEY }).toString(),
      redirect: 'manual',
    });
    assert(loginRes.status === 302 || loginRes.status === 200, `Expected /login 302/200, got ${loginRes.status}`);
    const adminCookieRaw = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert(adminCookieRaw.includes('='), 'Missing admin session cookie');
    const [cookieName, ...cookieValParts] = adminCookieRaw.split('=');
    const cookieVal = cookieValParts.join('=');

    const adminDataResp = await fetch(`${WORKER_BASE}/api/admin/data`, {
      headers: { Cookie: adminCookieRaw },
    });
    assert(adminDataResp.status === 200, `/api/admin/data should return 200, got ${adminDataResp.status}`);
    const adminData = await adminDataResp.json();
    const portfolioLeagues = (adminData && adminData.portfolio && adminData.portfolio.leagues) || {};
    const l5349 = portfolioLeagues['5349'];
    const l187827 = portfolioLeagues['187827'];
    assert(l5349 && l5349.minigame_types?.includes('bramann_prediction') && l5349.minigame_types?.includes('bramann_challenge'),
      `League 5349 missing minigame_types: ${JSON.stringify(l5349?.minigame_types)}`);
    assert(l187827 && l187827.minigame_types?.includes('shi62_special'),
      `League 187827 missing shi62_special: ${JSON.stringify(l187827?.minigame_types)}`);

    await cdp.send('Network.setCookie', {
      name: cookieName,
      value: cookieVal,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
      sameSite: 'Strict',
    });

    cdp.clearErrors();
    await cdp.navigate(`${WORKER_BASE}/admin`);
    await cdp.waitFor("!!document.querySelector('[data-manage-league-id=\"5349\"]')", 15000, 'Manage button for 5349 in /admin');
    await cdp.click('[data-manage-league-id="5349"]');
    await cdp.waitFor("(() => { const el = document.getElementById('lcMinigameAdminSection'); return el && !el.classList.contains('hidden'); })()", 10000, '#lcMinigameAdminSection visible');

    const OO_PASS_1 = 'OoPass2026!';
    const OO_PASS_2 = 'OoNewPass99!';
    const OAK_PASS_1 = 'OakPass2026!';
    const OAK_PASS_2 = 'OakReset88!';
    const TONG_PASS = 'TongPass2026!';

    await cdp.setValue('#lcMgUsernameInput', 'oo');
    await cdp.setValue('#lcMgDisplayNameInput', 'พี่อู๋ (Oo)');
    await cdp.setValue('#lcMgPasswordInput', OO_PASS_1);
    await cdp.click('#btnMgCreateAccount');

    await cdp.waitFor("(() => { const box = document.getElementById('lcMgCredentialsBox'); const txt = document.getElementById('lcMgCredLineMsg')?.value || ''; return box && !box.classList.contains('hidden') && txt.includes('oo') && txt.includes('/5349/'); })()", 10000, 'LINE credentials card populated for oo');
    const credMsg = await cdp.eval("document.getElementById('lcMgCredLineMsg').value");
    assert(credMsg.includes(OO_PASS_1) && credMsg.includes('oo') && credMsg.includes('/5349/'), `Unexpected LINE message: ${credMsg}`);
    cdp.assertZeroErrors('Suite 1 /admin UI');

    // Create oak (5349) & tong (187827) via Super-Admin API
    for (const [lid, username, displayName, password] of [
      ['5349', 'oak', 'Oak Bramann', OAK_PASS_1],
      ['187827', 'tong', "Tong Shi'62", TONG_PASS],
    ]) {
      const r = await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
        method: 'POST',
        headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create_account', league_id: lid, username, display_name: displayName, password }),
      });
      const j = await r.json();
      assert(r.status === 200 && j.success, `create_account failed for ${username}@${lid}: ${JSON.stringify(j)}`);
    }
    console.log('  -> Suite 1 PASSED (oo, oak on 5349; tong on 187827; /admin zero CSP/runtime errors)');

    // =========================================================================
    // SUITE 2: Security & Isolation Checks
    // =========================================================================
    console.log('\n[Suite 2] Security & Isolation Checks...');
    const apiLogin = async (lid, username, password) => {
      const r = await fetch(`${WORKER_BASE}/api/league-admin/login`, {
        method: 'POST',
        headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
        body: JSON.stringify({ league_id: lid, username, password }),
      });
      return { status: r.status, body: await r.json() };
    };

    const ooLogin = await apiLogin('5349', 'oo', OO_PASS_1);
    const oakLogin = await apiLogin('5349', 'oak', OAK_PASS_1);
    const tongLogin = await apiLogin('187827', 'tong', TONG_PASS);
    assert(ooLogin.status === 200 && ooLogin.body.token, 'oo login failed');
    assert(oakLogin.status === 200 && oakLogin.body.token, 'oak login failed');
    assert(tongLogin.status === 200 && tongLogin.body.token, 'tong login failed');

    // Wrong password -> 401
    const badLogin = await apiLogin('5349', 'oo', 'WrongPassword99');
    assert(badLogin.status === 401, `Wrong password should be 401, got ${badLogin.status}`);

    // Cross-league isolation -> 403
    const crossGet = await fetch(`${WORKER_BASE}/api/league-admin/session?league=187827`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${ooLogin.body.token}` },
    });
    assert(crossGet.status === 403, `Cross-league GET session should be 403, got ${crossGet.status}`);

    const crossPut = await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'PUT',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${ooLogin.body.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: '187827', game_type: 'shi62_special', gw_key: 'GW15', gw_num: 15, matches: [] }),
    });
    assert(crossPut.status === 403, `Cross-league PUT should be 403, got ${crossPut.status}`);

    // Privilege isolation -> league token cannot access /api/admin/data -> 401
    const privEsc = await fetch(`${WORKER_BASE}/api/admin/data`, {
      headers: { Authorization: `Bearer ${ooLogin.body.token}` },
    });
    assert(privEsc.status === 401, `League token on /api/admin/data must be 401, got ${privEsc.status}`);

    // Disable oak -> oak token rejected (403), oak login rejected (403), oo token still 200
    const disRes = await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
      method: 'POST',
      headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'toggle_enabled', league_id: '5349', username: 'oak', enabled: false }),
    });
    assert(disRes.status === 200, 'toggle_enabled failed');

    const oakSessAfterDis = await fetch(`${WORKER_BASE}/api/league-admin/session?league=5349`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${oakLogin.body.token}` },
    });
    assert(oakSessAfterDis.status === 401 || oakSessAfterDis.status === 403,
      `Disabled oak token must be 401 or 403, got ${oakSessAfterDis.status}`);
    const oakReLogin = await apiLogin('5349', 'oak', OAK_PASS_1);
    assert(oakReLogin.status === 403, `Disabled oak login must be 403, got ${oakReLogin.status}`);

    const ooStillOk = await fetch(`${WORKER_BASE}/api/league-admin/session?league=5349`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${ooLogin.body.token}` },
    });
    assert(ooStillOk.status === 200, `oo session must remain 200 after oak disabled, got ${ooStillOk.status}`);

    // Re-enable oak & reset password -> old oak token revoked (401/403)
    await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
      method: 'POST',
      headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'toggle_enabled', league_id: '5349', username: 'oak', enabled: true }),
    });
    const oakFresh = await apiLogin('5349', 'oak', OAK_PASS_1);
    assert(oakFresh.status === 200, 'Re-enabled oak should log in');
    await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
      method: 'POST',
      headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset_password', league_id: '5349', username: 'oak', password: OAK_PASS_2 }),
    });
    const oakAfterReset = await fetch(`${WORKER_BASE}/api/league-admin/session?league=5349`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${oakFresh.body.token}` },
    });
    assert(oakAfterReset.status === 401 || oakAfterReset.status === 403, `Old oak token after reset_password must fail, got ${oakAfterReset.status}`);

    // A wrong current password is refused without ending the login
    const wrongCur = await fetch(`${WORKER_BASE}/api/league-admin/change-password`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${ooLogin.body.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: '5349', current_password: 'NotMyPassword1', new_password: OO_PASS_2 }),
    });
    assert(wrongCur.status === 422, `Wrong current password must be 422 (a 401 signs the admin out), got ${wrongCur.status}`);

    // oo change-password -> old token invalidates (401), new token works (200)
    const chgRes = await fetch(`${WORKER_BASE}/api/league-admin/change-password`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${ooLogin.body.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: '5349', current_password: OO_PASS_1, new_password: OO_PASS_2 }),
    });
    const chgJson = await chgRes.json();
    assert(chgRes.status === 200 && chgJson.token, `change-password failed: ${JSON.stringify(chgJson)}`);
    const ooOldCheck = await fetch(`${WORKER_BASE}/api/league-admin/session?league=5349`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${ooLogin.body.token}` },
    });
    assert(ooOldCheck.status === 401, `Old oo token after change-password must be 401, got ${ooOldCheck.status}`);
    const ooNewCheck = await fetch(`${WORKER_BASE}/api/league-admin/session?league=5349`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}` },
    });
    assert(ooNewCheck.status === 200, `New oo token after change-password must be 200, got ${ooNewCheck.status}`);

    // Rate limit test on separate league bucket (40700) so 5349/187827 quota stays clean for Browser E2E
    let rlStatus = 0;
    for (let i = 1; i <= 7; i++) {
      const rl = await apiLogin('40700', 'baduser', 'badpass123');
      rlStatus = rl.status;
    }
    assert(rlStatus === 429, `7th rapid login attempt should trigger 429 rate limit, got ${rlStatus}`);

    // Phase A (C3): 8-char minimum password policy
    const shortCreateRes = await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
      method: 'POST',
      headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create_account', league_id: '40700', username: 'shortpw', display_name: 'Short', password: '1234567' }),
    });
    assert(shortCreateRes.status === 400, `7-char password create_account must be 400, got ${shortCreateRes.status}`);

    const shortChgRes = await fetch(`${WORKER_BASE}/api/league-admin/change-password`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: '5349', current_password: OO_PASS_2, new_password: '1234567' }),
    });
    assert(shortChgRes.status === 400, `7-char password change-password must be 400, got ${shortChgRes.status}`);

    // Phase A (C3): Per-account lockout (5 failures -> 429) & Super-Admin reset unlocks
    const lockAcctRes = await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
      method: 'POST',
      headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create_account', league_id: '5349', username: 'locktest', display_name: 'Lock Test', password: 'ValidPass2026!' }),
    });
    assert(lockAcctRes.status === 200, `locktest create_account failed: ${lockAcctRes.status}`);
    const lockLogin = async (ip, password) => {
      const r = await fetch(`${WORKER_BASE}/api/league-admin/login`, {
        method: 'POST',
        headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
        body: JSON.stringify({ league_id: '5349', username: 'locktest', password }),
      });
      return { status: r.status, retryAfter: Number(r.headers.get('retry-after')) || 0 };
    };
    const ATTACKER = '198.51.100.10';
    let fifth = null;
    for (let i = 1; i <= 5; i++) fifth = await lockLogin(ATTACKER, 'WrongPassword!');
    assert(fifth.status === 429, `5th wrong password from one network must trigger 429 lockout, got ${fifth.status}`);
    const lockedCorrect = await lockLogin(ATTACKER, 'ValidPass2026!');
    assert(lockedCorrect.status === 429 && lockedCorrect.retryAfter > 120, `The locked network must stay locked even with the right password: ${JSON.stringify(lockedCorrect)}`);
    const realAdmin = await lockLogin('198.51.100.99', 'ValidPass2026!');
    assert(realAdmin.status === 200, `A stranger's wrong guesses must not lock the real admin out, got ${realAdmin.status}`);
    for (let i = 1; i <= 5; i++) await lockLogin('198.51.100.20', 'WrongPassword!');
    await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
      method: 'POST',
      headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reset_password', league_id: '5349', username: 'locktest', password: 'UnlockedPass2026!' }),
    });
    const unlockedLogin = await lockLogin('198.51.100.20', 'UnlockedPass2026!');
    assert(unlockedLogin.status === 200, `Login after Super-Admin reset unlock must succeed (200), got ${unlockedLogin.status}`);
    await fetch(`${WORKER_BASE}/api/admin/league-admins`, {
      method: 'POST',
      headers: { Cookie: adminCookieRaw, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete_account', league_id: '5349', username: 'locktest' }),
    });

    // Phase A (C5 + C3): Optimistic locking on PUT/DELETE, zero revision rows on 409, soft-delete recreate, & public snapshot sanitization
    const put16 = await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'PUT',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        league_id: '5349', game_type: 'bramann_prediction', gw_key: 'GW16', gw_num: 16, sort_order: 1, expected_version: 0,
        matches: [{ side1_code: 'ARS', side2_code: 'CHE', side1_bets: [{ name: 'Dotman', legs: 1 }], side2_bets: [] }],
      }),
    });
    assert(put16.status === 200, `GW16 initial save failed: ${put16.status}`);
    const revsBefore409 = await (await fetch(`${WORKER_BASE}/api/league-admin/revisions?league=5349&game_type=bramann_prediction`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}` },
    })).json();
    const stalePut16 = await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'PUT',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        league_id: '5349', game_type: 'bramann_prediction', gw_key: 'GW16', gw_num: 16, sort_order: 1, expected_version: 0,
        matches: [{ side1_code: 'LIV', side2_code: 'MCI', side1_bets: [], side2_bets: [] }],
      }),
    });
    assert(stalePut16.status === 409, `Stale PUT expected 409, got ${stalePut16.status}`);
    const revsAfter409 = await (await fetch(`${WORKER_BASE}/api/league-admin/revisions?league=5349&game_type=bramann_prediction`, {
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}` },
    })).json();
    assert((revsAfter409.revisions || []).length === (revsBefore409.revisions || []).length,
      '409 conflict must NOT insert any revision row in D1');

    const staleDel16 = await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'DELETE',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: '5349', game_type: 'bramann_prediction', gw_key: 'GW16', gw_num: 16, expected_version: 99 }),
    });
    assert(staleDel16.status === 409, `Stale DELETE expected 409, got ${staleDel16.status}`);

    const del16 = await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'DELETE',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: '5349', game_type: 'bramann_prediction', gw_key: 'GW16', gw_num: 16, expected_version: 1 }),
    });
    assert(del16.status === 200, `Valid DELETE GW16 failed: ${del16.status}`);

    const pubDelSnap = await (await fetch(`${WORKER_BASE}/api/minigames/public?league=5349&fresh=1`)).json();
    const pubDelStr = JSON.stringify(pubDelSnap);
    assert(!pubDelStr.includes('updated_by_username'), 'Public minigames snapshot must NOT contain updated_by_username');
    const delRowPub = (pubDelSnap?.overrides?.bramann_prediction || []).find(r => r.gw_key === 'GW16');
    assert(delRowPub && delRowPub.is_deleted === 1 && delRowPub.payload_json === null,
      `Soft-deleted row must expose payload_json: null publicly, got ${JSON.stringify(delRowPub)}`);

    const recreate16 = await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'PUT',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        league_id: '5349', game_type: 'bramann_prediction', gw_key: 'GW16', gw_num: 16, sort_order: 1, expected_version: 0,
        matches: [{ side1_code: 'ARS', side2_code: 'CHE', side1_bets: [{ name: 'Dotman', legs: 1 }], side2_bets: [] }],
      }),
    });
    const recJson = await recreate16.json();
    assert(recreate16.status === 200 && recJson.version >= 3,
      `Recreating soft-deleted GW with expected_version:0 must succeed (200), got ${recreate16.status} ${JSON.stringify(recJson)}`);

    // Clean up GW16 back to soft-deleted so Suite 3 only focuses on GW15
    await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'DELETE',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${chgJson.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: '5349', game_type: 'bramann_prediction', gw_key: 'GW16', gw_num: 16, expected_version: recJson.version }),
    });
    console.log('  -> Suite 2 PASSED (401, 403 cross-league, 401 priv-esc, disable/revoke, change-pw, lockout, min-pw-8, C5 atomic/soft-recreate, public sanitize)');

    // =========================================================================
    // SUITE 3: League 5349 Prediction + Challenge Browser E2E
    // =========================================================================
    console.log('\n[Suite 3] League 5349 Prediction + Challenge Browser E2E...');
    cdp.clearErrors();
    await cdp.navigate(`${STATIC_BASE}/5349/?api=local`);
    await cdp.waitFor("window.app && window.app.configs && window.app.configs['5349']", 15000, '5349 app ready');
    await cdp.eval(`(async () => {
      await window.app.switchTab('bramann-prediction-view');
    })()`);
    await cdp.waitFor("!!document.getElementById('btn-manage-bramann-pred')", 10000, '#btn-manage-bramann-pred rendered');
    await cdp.click('#btn-manage-bramann-pred');
    await cdp.waitFor("!!document.querySelector('#mg-login-form')", 10000, 'Login modal open');

    await cdp.setValue('#mg-login-form input[name="username"]', 'oo');
    await cdp.setValue('#mg-login-form input[name="password"]', OO_PASS_2);

    // Phase B (M2): Show/Hide password preserves username & password inputs without re-render wipe
    await cdp.click('[data-act="toggle-show-pw"]');
    const pwToggle1 = await cdp.eval(`(() => ({
      type: document.querySelector('#mg-login-form input[name="password"]')?.type,
      user: document.querySelector('#mg-login-form input[name="username"]')?.value,
      pass: document.querySelector('#mg-login-form input[name="password"]')?.value,
    }))()`);
    assert(pwToggle1.type === 'text' && pwToggle1.user === 'oo' && pwToggle1.pass === OO_PASS_2,
      `M2 toggle-show-pw (show) failed or wiped input: ${JSON.stringify(pwToggle1)}`);
    await cdp.click('[data-act="toggle-show-pw"]');
    const pwToggle2 = await cdp.eval(`(() => ({
      type: document.querySelector('#mg-login-form input[name="password"]')?.type,
      user: document.querySelector('#mg-login-form input[name="username"]')?.value,
      pass: document.querySelector('#mg-login-form input[name="password"]')?.value,
    }))()`);
    assert(pwToggle2.type === 'password' && pwToggle2.user === 'oo' && pwToggle2.pass === OO_PASS_2,
      `M2 toggle-show-pw (hide) failed or wiped input: ${JSON.stringify(pwToggle2)}`);

    await cdp.click('#mg-login-form button[type="submit"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"set-input-mode\"][data-mode=\"paste\"]')", 10000, 'Studio logged in');

    // Paste LINE with typo Domanx5
    await cdp.click('[data-act="set-input-mode"][data-mode="paste"]');
    await cdp.waitFor("!!document.getElementById('mg-paste-textarea')", 5000, 'Paste textarea visible');
    await cdp.setValue('#mg-paste-textarea', 'GW15\nARS -0.5 vs BOU\nARS Domanx5 Oak ✅\nBOU Tongx2');
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"fix-typo\"][data-sug=\"Dotman\"]')", 5000, 'Typo fix suggestion Dotman visible');
    await cdp.click('[data-act="fix-typo"][data-sug="Dotman"]');
    await cdp.waitFor("document.getElementById('mg-paste-textarea').value.includes('Dotmanx5')", 5000, 'Typo fixed in textarea');
    await cdp.click('[data-act="apply-paste"]');
    // "Tong" is not in this league: the unknown name must be acknowledged before import (audit Med #20)
    await cdp.waitFor("(document.getElementById('mg-pending-confirm-banner')?.innerText || '').includes('Tong')", 5000, 'Unknown name needs confirmation');
    await cdp.click('[data-act="confirm-yes"]');

    await cdp.waitFor("document.getElementById('mg-gw-select')?.value === 'GW15' && !!document.querySelector('[data-act=\"save-draft\"]')", 8000, 'Visual Editor loaded GW15');
    const previewTxt = await cdp.eval("document.getElementById('mg-live-preview-strip')?.innerText || ''");
    assert(['GW15 (1 คู่)', '600 THB', 'สมดุล 0 THB'].every((t) => previewTxt.includes(t)), `Live preview missing expected summary: ${previewTxt}`);

    // Phase B (C6): Single Escape on dirty draft shows close confirmation & preserves draft
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
    await settle(cdp, 150);
    const escRes = await cdp.eval(`(() => ({
      modalOpen: !!document.getElementById('fpl-minigame-admin-modal'),
      confirmYesVisible: !!document.querySelector('[data-act="confirm-yes"]'),
      confirmNoVisible: !!document.querySelector('[data-act="confirm-no"]'),
      gwSelected: document.getElementById('mg-gw-select')?.value || '',
      preview: document.getElementById('mg-live-preview-strip')?.innerText || '',
    }))()`);
    assert(escRes.modalOpen && escRes.confirmYesVisible && escRes.confirmNoVisible && escRes.gwSelected === 'GW15' && escRes.preview === previewTxt,
      `C6 single Escape on dirty draft must keep modal open and show confirm banner: ${JSON.stringify(escRes)}`);
    await cdp.click('[data-act="confirm-no"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"save-draft\"]')", 5000, 'Save draft restored after dismissing close confirm');

    // A -0.5/1 handicap cannot be settled automatically, and the card says so (audit Low #27)
    const hdcNotice = () => cdp.eval(`(() => { const el = document.querySelector('[data-manual-result="0"]'); return el && !el.classList.contains('hidden') ? el.innerText : ''; })()`);
    const modeBefore = await cdp.eval("document.querySelector('select[data-match-idx=\"0\"][data-field=\"result_mode\"]').value");
    const setMode = (v) => cdp.eval(`(() => { const s = document.querySelector('select[data-match-idx="0"][data-field="result_mode"]'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await setMode('auto');
    assert(await hdcNotice() === '', 'A -0.5 handicap needs no notice');
    await cdp.click('[data-act="set-hdc"][data-match-idx="0"][data-side="1"][data-val="-0.5/1"]');
    assert((await hdcNotice()).includes('-0.5/1'), 'A split handicap in auto mode must say that the result is chosen by hand');
    await cdp.click('[data-act="set-hdc"][data-match-idx="0"][data-side="1"][data-val="-0.5"]');
    // FPL moved the match to another Gameweek: the card says that it counts as postponed (audit Low #34)
    await cdp.eval(`(() => {
      const clubs = [1, 2].map((n) => document.querySelector('select[data-match-idx="0"][data-field="side' + n + '_code"]').value);
      const { events } = app._fixturesResultsJson;
      window.__gw15 = events['15'];
      events['15'] = events['15'].filter((f) => !clubs.includes(f.home) && !clubs.includes(f.away));
      if (events['15'].length === window.__gw15.length) throw new Error('GW15 has no match of ' + clubs);
    })()`);
    await setMode('auto');
    assert((await hdcNotice()).includes('GW15'), 'A match that left the Gameweek must say so');
    await cdp.eval("(() => { app._fixturesResultsJson.events['15'] = window.__gw15; })()");
    await setMode(modeBefore);
    assert(await hdcNotice() === '', 'The notice must go away again');

    await cdp.setValue('#mg-save-note', 'สร้าง GW15 จาก LINE');
    // While the save is on its way nothing can be typed, switched or closed (audit A21 S9)
    const busyState = await cdp.eval(`(() => {
      document.querySelector('[data-act="save-draft"]').click();
      const root = document.getElementById('fpl-minigame-admin-modal');
      const open = Array.from(root.querySelectorAll('input, select, textarea, button')).filter((el) => !el.disabled).length;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return { open, busy: root.getAttribute('aria-busy'), still: !!document.getElementById('fpl-minigame-admin-modal') };
    })()`);
    assert(busyState.open === 0 && busyState.busy === 'true' && busyState.still, `The form must be locked while saving: ${JSON.stringify(busyState)}`);
    await cdp.waitFor("(() => { const s = document.getElementById('fpl-minigame-admin-modal')?.innerText || ''; return s.includes('บันทึก') || s.includes('Saved'); })()", 10000, 'Save GW15 success feedback');

    // Reload page and confirm GW15 persisted & updated Prizes tab
    await cdp.navigate(`${STATIC_BASE}/5349/?api=local`);
    await cdp.waitFor("window.app && window.app.configs && window.app.configs['5349']", 15000, '5349 app reloaded');
    await cdp.eval("window.app.switchTab('bramann-prediction-view')");
    await cdp.waitFor("document.getElementById('bramann-prediction-view')?.innerText?.includes('GW15')", 10000, 'GW15 rendered in Bramann Prediction tab');
    const predViewOk = await cdp.eval(`(() => {
      const txt = document.getElementById('bramann-prediction-view')?.innerText || '';
      return txt.includes('GW15') && txt.includes('ARS') && txt.includes('BOU');
    })()`);
    assert(predViewOk, 'GW15 ARS vs BOU not shown after reload');

    // Switch to Prizes tab to verify Dual-Prize integration
    await cdp.eval("window.app.switchTab('prizes-view')");
    await cdp.waitFor("(() => { const p = document.getElementById('prizes-view'); return p && !p.classList.contains('hidden') && (p.innerText || '').length > 100; })()", 10000, 'Bramann Dual-Prize view rendered');

    // Re-open Prediction tab & Studio modal (session restored from localStorage)
    await cdp.eval("window.app.switchTab('bramann-prediction-view')");
    await cdp.waitFor("!!document.getElementById('btn-manage-bramann-pred')", 5000, 'Manage button ready');
    await cdp.click('#btn-manage-bramann-pred');
    await cdp.waitFor("!!document.querySelector('[data-act=\"cycle-legs\"][data-name=\"Oak\"]')", 10000, 'Session restored & Visual Editor ready');
    await cdp.click('[data-act="cycle-legs"][data-name="Oak"]'); // x1 -> x2 (v1 -> v2)
    await cdp.setValue('#mg-save-note', 'แก้ขา Oak เป็น 2 ขา');
    await cdp.click('[data-act="save-draft"]');
    await settle(cdp, 600);

    // Verify 409 conflict check via API (stale expected_version: 1 after v2 save)
    const token5349 = await cdp.eval(`(() => {
      try {
        const raw = sessionStorage.getItem('fpl_mg_session_5349');
        return raw ? JSON.parse(raw).token : '';
      } catch (_) { return ''; }
    })()`);
    assert(token5349, 'Missing sessionStorage token for 5349');
    const conflictRes = await fetch(`${WORKER_BASE}/api/league-admin/gw`, {
      method: 'PUT',
      headers: { Origin: STATIC_BASE, Authorization: `Bearer ${token5349}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        league_id: '5349',
        game_type: 'bramann_prediction',
        gw_key: 'GW15',
        gw_num: 15,
        sort_order: 1,
        expected_version: 1,
        matches: [{ side1_code: 'ARS', side2_code: 'BOU', side1_bets: [{ name: 'Dotman', legs: 5 }], side2_bets: [{ name: 'Tong', legs: 2 }] }],
      }),
    });
    const conflictJson = await conflictRes.json();
    assert(conflictRes.status === 409 && conflictJson.error === 'version_conflict', `Expected 409 version_conflict, got ${conflictRes.status}: ${JSON.stringify(conflictJson)}`);

    // History view -> confirm oo appears as actor, restore v1
    await cdp.click('[data-act="set-view"][data-view="history"]');
    await cdp.waitFor("document.getElementById('fpl-minigame-admin-modal')?.innerText?.includes('พี่อู๋')", 8000, 'Actor oo visible in History');
    const revButtonsCount = await cdp.eval("document.querySelectorAll('[data-act=\"restore-rev\"]').length");
    assert(revButtonsCount >= 2, `Expected >=2 revisions for restore, got ${revButtonsCount}`);
    // Click second newest (v1 before Oak edit)
    await cdp.eval("document.querySelectorAll('[data-act=\"restore-rev\"]')[1].click()");
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Confirm restore banner open');
    await cdp.click('[data-act="confirm-yes"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"switch-game\"][data-game=\"bramann_challenge\"]')", 8000, 'Restored back to editor');

    // Switch to Bramann Challenge & create GW15 via dropdowns
    await cdp.click('[data-act="switch-game"][data-game="bramann_challenge"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"new-gw\"]')", 5000, 'Challenge editor active');
    await cdp.click('[data-act="new-gw"]');
    await cdp.setValue('#mg-new-gw-num', '15');
    await cdp.click('[data-act="confirm-new-gw"]');
    await cdp.waitFor("document.getElementById('mg-gw-select')?.value === 'GW15' && !!document.querySelector('select[data-match-idx=\"0\"][data-field=\"team1_id\"]') && document.querySelectorAll('select[data-match-idx=\"0\"][data-field=\"team1_id\"] option').length >= 2", 8000, 'Challenge GW15 & team dropdowns populated');
    await cdp.setValue('#mg-save-note', 'ท้าชน GW15 ทดสอบ');
    await cdp.click('[data-act="save-draft"]');
    await settle(cdp, 600);

    // Delete Challenge GW15 -> Confirm -> Restore from History
    await cdp.click('[data-act="delete-gw"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Delete GW confirmation shown');
    await cdp.click('[data-act="confirm-yes"]');
    await settle(cdp, 600);
    await cdp.click('[data-act="set-view"][data-view="history"]');
    await cdp.waitFor("document.querySelectorAll('[data-act=\"restore-rev\"]').length >= 1", 5000, 'Challenge revisions visible');
    // Second entry (before delete) restores the created GW15
    await cdp.eval("(document.querySelectorAll('[data-act=\"restore-rev\"]')[1] || document.querySelectorAll('[data-act=\"restore-rev\"]')[0]).click()");
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Restore challenge confirmation');
    await cdp.click('[data-act="confirm-yes"]');
    await settle(cdp, 600);
    await cdp.click('[data-act="close"]');
    cdp.assertZeroErrors('Suite 3 League 5349 E2E');
    console.log('  -> Suite 3 PASSED (5349 LINE paste+typo fix, save, Dual-Prize update, 409 conflict, History undo, Challenge create/delete/restore)');

    // =========================================================================
    // SUITE 4: League 187827 Shi'62 Special Browser E2E
    // =========================================================================
    console.log("\n[Suite 4] League 187827 Shi'62 Special Browser E2E...");
    cdp.clearErrors();
    await cdp.navigate(`${STATIC_BASE}/187827/?api=local`);
    await cdp.waitFor("window.app && window.app.configs && window.app.configs['187827']", 15000, '187827 app ready');
    await cdp.eval("window.app.switchTab('shi62-special-view')");
    await cdp.waitFor("!!document.getElementById('btn-manage-shi62')", 10000, '#btn-manage-shi62 rendered');
    await cdp.click('#btn-manage-shi62');
    await cdp.waitFor("!!document.querySelector('#mg-login-form')", 10000, '187827 login modal open');

    await cdp.setValue('#mg-login-form input[name="username"]', 'tong');
    await cdp.setValue('#mg-login-form input[name="password"]', TONG_PASS);
    await cdp.click('#mg-login-form button[type="submit"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"new-gw\"]')", 10000, 'tong logged into Shi62 Studio');
    const earlyMode = await cdp.eval(`(() => {
      const gw = document.getElementById('mg-gw-select');
      gw.value = 'GW5';
      gw.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-act="add-match"]').click();
      return Array.from(document.querySelectorAll('select[data-field="result_mode"]')).at(-1).value;
    })()`);

    await cdp.click('[data-act="new-gw"]');
    await cdp.setValue('#mg-new-gw-num', '15');
    await cdp.click('[data-act="confirm-new-gw"]');
    await cdp.waitFor("document.getElementById('mg-gw-select')?.value === 'GW15' && !!document.querySelector('[data-act=\"pull-fixtures\"]')", 8000, 'New Shi62 GW15 ready');
    const firstFx = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/fixtures_results.json'), 'utf8')).events['15'].find((f) => !f.postponed);
    await cdp.click('[data-act="pull-fixtures"]');
    await cdp.waitFor("document.querySelector('select[data-match-idx=\"0\"][data-field=\"side1_code\"]')?.value === '" + firstFx.home + "' && document.querySelector('select[data-match-idx=\"0\"][data-field=\"side2_code\"]')?.value === '" + firstFx.away + "'", 10000, 'EPL GW15 fixtures loaded into Shi62');

    // A new match waits for its result before GW13 too, and a cup match says who has to enter it (audit Low #28)
    const fresh = await cdp.eval(`(() => {
      const sel = document.querySelector('select[data-match-idx="0"][data-field="tournament"]');
      const old = sel.value;
      const pick = (v) => { const el = document.querySelector('select[data-match-idx="0"][data-field="tournament"]'); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const notice = () => { const el = document.querySelector('[data-manual-result="0"]'); return el.classList.contains('hidden') ? '' : el.innerText; };
      pick('UCL');
      const cup = notice();
      pick(old);
      return { cup, after: notice() };
    })()`);
    assert(earlyMode === 'pending' && fresh.cup.includes('UCL') && fresh.after === '', `New or cup match default is wrong: ${earlyMode} ${JSON.stringify(fresh)}`);

    // Verify 3-way Draw toggle off & back on, set handicap pill, pick bettors on side 0/1/2 (Draw), set manual winner opt_0
    await cdp.click('[data-act="toggle-shi62-draw"][data-match-idx="0"]');
    await cdp.click('[data-act="toggle-shi62-draw"][data-match-idx="0"]');
    await cdp.click('[data-act="set-hdc"][data-match-idx="0"][data-side="1"][data-val="-0.5"]');
    await cdp.eval(`(() => {
      const m0Btns = Array.from(document.querySelectorAll('[data-act="toggle-bettor"][data-match-idx="0"][data-side="0"]'));
      const m1Btns = Array.from(document.querySelectorAll('[data-act="toggle-bettor"][data-match-idx="0"][data-side="1"]'));
      const m2Btns = Array.from(document.querySelectorAll('[data-act="toggle-bettor"][data-match-idx="0"][data-side="2"]'));
      if (m0Btns[0]) m0Btns[0].click();
      if (m1Btns[1]) m1Btns[1].click();
      if (m2Btns[2]) m2Btns[2].click();
    })()`);
    await cdp.setValue('select[data-match-idx="0"][data-field="result_mode"]', 'opt_0');
    await cdp.setValue('#mg-save-note', "Shi62 GW15 ทดสอบ 3 ช่อง");
    await cdp.click('[data-act="save-draft"]');
    await settle(cdp, 700);

    // Reload 187827 and verify GW15 renders on Shi62 tab & Prizes tab
    await cdp.navigate(`${STATIC_BASE}/187827/?api=local`);
    await cdp.waitFor("window.app && window.app.configs && window.app.configs['187827']", 15000, '187827 app reloaded');
    await cdp.eval("window.app.switchTab('shi62-special-view')");
    await cdp.waitFor("document.getElementById('shi62-special-view')?.innerText?.includes('GW15')", 10000, 'GW15 visible in Shi62 Special tab');
    await cdp.eval("window.app.switchTab('prizes-view')");
    await cdp.waitFor("(() => { const p = document.getElementById('prizes-view'); return p && !p.classList.contains('hidden') && (p.innerText || '').length > 100; })()", 10000, 'Shi62 Prizes view rendered cleanly');

    // Re-open & test delete + restore
    await cdp.eval("window.app.switchTab('shi62-special-view')");
    await cdp.waitFor("!!document.getElementById('btn-manage-shi62')", 5000, '#btn-manage-shi62 ready');
    await cdp.click('#btn-manage-shi62');
    await cdp.waitFor("!!document.querySelector('[data-act=\"delete-gw\"]')", 10000, 'Shi62 Studio restored session');
    await cdp.click('[data-act="delete-gw"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Delete GW15 confirm');
    await cdp.click('[data-act="confirm-yes"]');
    await settle(cdp, 600);
    await cdp.click('[data-act="set-view"][data-view="history"]');
    await cdp.waitFor("document.querySelectorAll('[data-act=\"restore-rev\"]').length >= 1", 5000, 'Shi62 history list visible');
    await cdp.eval("(document.querySelectorAll('[data-act=\"restore-rev\"]')[1] || document.querySelectorAll('[data-act=\"restore-rev\"]')[0]).click()");
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Restore Shi62 GW15 confirm');
    await cdp.click('[data-act="confirm-yes"]');
    await settle(cdp, 600);
    await cdp.click('[data-act="close"]');
    cdp.assertZeroErrors("Suite 4 League 187827 E2E");
    console.log("  -> Suite 4 PASSED (187827 EPL fixtures pull, 3-way Draw bets, save, Prizes sync, delete & restore)");

    // =========================================================================
    // SUITE 6: Cross-League Admin Isolation (5349 <-> 187827) & Paste Guardrails
    // =========================================================================
    console.log('\n[Suite 6] Cross-League Admin Isolation (5349 <-> 187827) & Paste Guardrails...');
    cdp.clearErrors();
    await cdp.navigate(`${STATIC_BASE}/5349/?api=local`);
    await cdp.waitFor("window.app && window.app.configs && window.app.configs['5349']", 15000, '5349 app ready for Suite 6');
    await cdp.eval("window.app.switchTab('bramann-prediction-view')");
    await cdp.waitFor("!!document.getElementById('btn-manage-bramann-pred')", 10000, '#btn-manage-bramann-pred ready');
    await cdp.click('#btn-manage-bramann-pred');
    await cdp.waitFor("!!document.querySelector('[data-act=\"set-input-mode\"][data-mode=\"paste\"]')", 10000, '5349 Studio ready');

    // Save GW16 via Paste -> verify pasteText is auto-cleared after save
    await cdp.click('[data-act="set-input-mode"][data-mode="paste"]');
    await cdp.waitFor("!!document.getElementById('mg-paste-textarea')", 5000, '5349 Paste textarea ready');
    await cdp.setValue('#mg-paste-textarea', 'GW16\nARS -0.5 vs CHE\nARS Oakx5\nCHE Dotmanx5');
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"apply-paste\"]')", 5000, '5349 GW16 apply-paste ready');
    await cdp.click('[data-act="apply-paste"]');
    await cdp.waitFor("document.getElementById('mg-gw-select')?.value === 'GW16'", 8000, '5349 GW16 imported');
    await cdp.click('[data-act="save-draft"]');
    await cdp.waitFor("(() => { const s = document.getElementById('fpl-minigame-admin-modal')?.innerText || ''; return s.includes('GW16') && (s.includes('บันทึก') || s.includes('Saved')); })()", 10000, '5349 GW16 saved');
    await cdp.click('[data-act="set-input-mode"][data-mode="paste"]');
    await cdp.waitFor("document.getElementById('mg-paste-textarea')?.value === ''", 5000, '5349 paste textarea cleared after save');

    // Leave unsaved paste text in 5349, close modal, and SPA-switch to 187827 (same tab)
    await cdp.setValue('#mg-paste-textarea', 'GW17\nLIV vs MUN\nLIV Oakx5\nMUN Dotmanx5');
    await cdp.click('[data-act="close"]');
    await cdp.waitFor("!document.getElementById('fpl-minigame-admin-modal')", 5000, '5349 modal closed');

    await cdp.eval("window.app.switchLeague('187827')");
    await cdp.waitFor("window.app.activeLeagueId === '187827'", 15000, 'SPA switched to 187827');
    await cdp.eval("window.app.switchTab('shi62-special-view')");
    await cdp.waitFor("!!document.getElementById('btn-manage-shi62')", 10000, '#btn-manage-shi62 ready after SPA switch');
    await cdp.click('#btn-manage-shi62');
    await cdp.waitFor("!!document.querySelector('[data-act=\"set-input-mode\"][data-mode=\"paste\"]')", 10000, '187827 Studio opened');

    const shi62Isolation = await cdp.eval(`(() => ({
      modalText: document.getElementById('fpl-minigame-admin-modal')?.innerText || '',
      gwVal: document.getElementById('mg-gw-select')?.value || '',
    }))()`);
    assert(shi62Isolation.modalText.includes('#187827'), `Missing #187827 identity badge: ${shi62Isolation.modalText.slice(0, 200)}`);
    assert(shi62Isolation.gwVal !== 'GW16' && shi62Isolation.gwVal !== 'GW17', `5349 GW leaked into 187827: ${shi62Isolation.gwVal}`);

    await cdp.click('[data-act="set-input-mode"][data-mode="paste"]');
    await cdp.waitFor("!!document.getElementById('mg-paste-textarea')", 5000, '187827 paste textarea open');
    const leakedPaste = await cdp.eval("document.getElementById('mg-paste-textarea').value");
    assert(leakedPaste === '', `Cross-league paste leak detected in 187827: ${JSON.stringify(leakedPaste)}`);

    // Stale parse invalidation + Clear button
    await cdp.setValue('#mg-paste-textarea', 'GW16\nARS -0.5 v CHE\nARS / Oo\nCHE / Tong');
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"apply-paste\"]')", 5000, '187827 parse succeeded');
    await cdp.setValue('#mg-paste-textarea', 'GW16\nARS -0.5 v CHE\nARS / Oo Dow\nCHE / Tong');
    const staleCheck = await cdp.eval(`(() => ({
      hasApplyBtn: !!document.querySelector('[data-act="apply-paste"]'),
      resultTxt: document.getElementById('mg-paste-result')?.innerText || '',
    }))()`);
    assert(!staleCheck.hasApplyBtn && staleCheck.resultTxt.length > 0, `Stale parse invalidation failed: ${JSON.stringify(staleCheck)}`);
    await cdp.click('[data-act="clear-paste"]');
    await cdp.waitFor("document.getElementById('mg-paste-textarea').value === ''", 5000, 'Clear button emptied paste textarea');

    // Cross-league format mismatch Soft Guard (Bramann text pasted into Shi62)
    await cdp.setValue('#mg-paste-textarea', 'GW16\nARS -0.5 vs BOU\nARS Oakx5 Oo\nBOU Dotmanx5');
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"apply-paste\"]')", 5000, 'Parse finished for mismatch test');
    const mismatchBanner = await cdp.eval("document.getElementById('mg-paste-result')?.innerText || ''");
    assert(mismatchBanner.includes('5349') || mismatchBanner.includes('Bramann'), `Expected Bramann format mismatch warning, got: ${mismatchBanner}`);
    await cdp.click('[data-act="apply-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Format mismatch Soft Guard confirm required');
    await cdp.click('[data-act="confirm-no"]');

    // Existing GW overwrite Soft Guard (missing GW header targeting existing GW15)
    await cdp.setValue('#mg-paste-textarea', 'ARS -0.5 v BOU\nARS / Oo\nBOU / Tong');
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"apply-paste\"]')", 5000, 'Parse finished for overwrite guard test');
    await cdp.click('[data-act="apply-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Overwrite Soft Guard confirm required');
    const overwriteWarn = await cdp.eval("document.getElementById('mg-studio-body')?.innerText || ''");
    assert(overwriteWarn.includes('GW15'), `Expected overwrite warning mentioning GW15, got: ${overwriteWarn.slice(0, 300)}`);
    await cdp.click('[data-act="confirm-no"]');

    // Guest Enter key & alias normalization on 187827 (อู๋ -> Oo active chip, not duplicate guest)
    await cdp.click('[data-act="set-input-mode"][data-mode="visual"]');
    await cdp.waitFor("!!document.querySelector('input[data-guest-input=\"0-0\"]')", 5000, 'Visual guest input visible');
    await cdp.eval(`(() => {
      const inp = document.querySelector('input[data-guest-input="0-0"]');
      inp.value = 'อู๋';
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    await cdp.waitFor("(() => { const btn = document.querySelector('[data-act=\"toggle-bettor\"][data-match-idx=\"0\"][data-side=\"0\"][data-name=\"Oo\"]'); return btn && btn.parentElement && btn.parentElement.className.includes('bg-emerald-600'); })()", 5000, 'Alias อู๋ normalized to Oo chip via Enter');

    // Close 187827 (confirm dirty close) and SPA-switch back to 5349
    await cdp.click('[data-act="close"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Dirty close confirmation shown');
    await cdp.click('[data-act="confirm-yes"]');
    await cdp.waitFor("!document.getElementById('fpl-minigame-admin-modal')", 5000, '187827 modal closed');

    await cdp.eval("window.app.switchLeague('5349')");
    await cdp.waitFor("window.app.activeLeagueId === '5349'", 15000, 'SPA switched back to 5349');
    await cdp.eval("window.app.switchTab('bramann-prediction-view')");
    await cdp.waitFor("!!document.getElementById('btn-manage-bramann-pred')", 10000, '#btn-manage-bramann-pred ready again');
    await cdp.click('#btn-manage-bramann-pred');
    await cdp.waitFor("!!document.querySelector('[data-act=\"toggle-bettor\"]')", 10000, '5349 Studio reopened');
    const bramannBadge = await cdp.eval("document.getElementById('fpl-minigame-admin-modal')?.innerText || ''");
    assert(bramannBadge.includes('#5349'), 'Missing #5349 identity badge on 5349 Studio');

    // Paste UX hardening on 5349: empty click inline error, direct DOM value without input event + \u200b sanitization, and repeated clicks
    await cdp.click('[data-act="set-input-mode"][data-mode="paste"]');
    await cdp.waitFor("!!document.getElementById('mg-paste-textarea')", 5000, '5349 Paste textarea ready for hardening checks');
    await cdp.click('[data-act="clear-paste"]');
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("(document.getElementById('mg-paste-result')?.innerText || '').length > 5", 5000, 'Empty parse-paste inline error visible');
    await cdp.eval(`(() => {
      const ta = document.getElementById('mg-paste-textarea');
      ta.value = '\\u200bGW17\\n\\u200bEVE -0.5 vs SUN\\n\\u200bEVE Bx5\\n\\u200bSUN Oakx5';
    })()`);
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"apply-paste\"]')", 5000, 'Direct DOM value without input event parsed cleanly');
    const zwSanitizedCheck = await cdp.eval(`(() => ({
      seq1: document.querySelector('[data-act="parse-paste"]')?.dataset?.parseSeq || '',
      resultText: document.getElementById('mg-paste-result')?.innerText || '',
    }))()`);
    assert(zwSanitizedCheck.seq1 === '1' && zwSanitizedCheck.resultText.includes('GW17') && !zwSanitizedCheck.resultText.includes('\u200b'),
      `Direct DOM paste/sanitize check failed: ${JSON.stringify(zwSanitizedCheck)}`);
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("document.querySelector('[data-act=\"parse-paste\"]')?.dataset?.parseSeq === '2'", 5000, 'Repeated parse-paste increments data-parse-seq');

    // Text that would settle the wrong money is listed and must be acknowledged before import (audit Med #20)
    await cdp.setValue('#mg-paste-textarea', 'GW18\nARS vs CHE\nARS oakx10\n\nAVL vs LIV\nAVL oak×5\nLIV B x5');
    await cdp.click('[data-act="parse-paste"]');
    await cdp.waitFor("!!document.querySelector('[data-paste-issues]')", 5000, 'Paste issues listed');
    const issueTxt = await cdp.eval("document.querySelector('[data-paste-issues]').innerText");
    assert(issueTxt.includes('oakx10') && issueTxt.includes('ARS vs CHE') && !issueTxt.includes('LIV'), `Unexpected paste issues: ${issueTxt}`);
    const issueOverflow = await cdp.eval("(() => { const b = document.getElementById('mg-studio-body'); return b.scrollWidth - b.clientWidth; })()");
    assert(issueOverflow <= 0, `Paste issues overflow by ${issueOverflow}px`);
    await cdp.click('[data-act="apply-paste"]');
    await cdp.waitFor("(document.getElementById('mg-pending-confirm-banner')?.innerText || '').includes('oakx10')", 5000, 'Paste issues need confirmation');
    await cdp.click('[data-act="confirm-no"]');
    await cdp.waitFor("!!document.getElementById('mg-paste-textarea')", 5000, 'Declining keeps the text for editing');
    await cdp.click('[data-act="clear-paste"]');
    await cdp.click('[data-act="set-input-mode"][data-mode="visual"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"toggle-bettor\"]')", 5000, 'Back to 5349 visual editor');

    // Duplicate bettor on both sides warning in Bramann Prediction
    await cdp.eval(`(() => {
      const s1 = document.querySelector('[data-act="toggle-bettor"][data-match-idx="0"][data-side="1"][data-name="Oak"]');
      const s2 = document.querySelector('[data-act="toggle-bettor"][data-match-idx="0"][data-side="2"][data-name="Oak"]');
      if (s1 && !s1.parentElement.className.includes('bg-emerald-600')) s1.click();
      if (s2 && !s2.parentElement.className.includes('bg-emerald-600')) s2.click();
    })()`);
    await cdp.waitFor("document.querySelector('[data-dup-warning=\"1\"]')?.innerText?.includes('Oak')", 5000, 'Duplicate bettor Oak warning pill visible');

    // Challenge team switch removes previous auto-added team manager
    await cdp.click('[data-act="switch-game"][data-game="bramann_challenge"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Confirm dirty switch to Challenge');
    await cdp.click('[data-act="confirm-yes"]');
    await cdp.waitFor("!!document.querySelector('select[data-match-idx=\"0\"][data-field=\"team1_id\"]')", 8000, 'Challenge team1 dropdown ready');
    const teamSwitchRes = await cdp.eval(`(() => {
      const sel = document.querySelector('select[data-match-idx="0"][data-field="team1_id"]');
      const opts = Array.from(sel.options).map(o => o.value);
      const oldActive = Array.from(document.querySelectorAll('[data-act="toggle-bettor"][data-match-idx="0"][data-side="1"]'))
        .filter(b => b.parentElement.className.includes('bg-emerald-600'))
        .map(b => b.dataset.name);
      const nextVal = opts.find(v => v !== sel.value) || sel.value;
      sel.value = nextVal;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return { oldActive, nextVal };
    })()`);
    await settle(cdp, 200);
    const newActiveSide1 = await cdp.eval(`Array.from(document.querySelectorAll('[data-act="toggle-bettor"][data-match-idx="0"][data-side="1"]'))
      .filter(b => b.parentElement.className.includes('bg-emerald-600'))
      .map(b => b.dataset.name)`);
    assert(newActiveSide1.length === 1 && newActiveSide1[0] !== teamSwitchRes.oldActive[0],
      `Expected Challenge team switch to replace old manager ${JSON.stringify(teamSwitchRes.oldActive)} -> got ${JSON.stringify(newActiveSide1)}`);

    await cdp.click('[data-act="close"]');
    await cdp.waitFor("!!document.querySelector('[data-act=\"confirm-yes\"]')", 5000, 'Close Challenge confirm');
    await cdp.click('[data-act="confirm-yes"]');
    await cdp.waitFor("!document.getElementById('fpl-minigame-admin-modal')", 5000, '5349 modal closed after Suite 6');
    cdp.assertZeroErrors('Suite 6 Cross-League Isolation & Guardrails');
    console.log('  -> Suite 6 PASSED (0 cross-league state/paste leaks, stale parse invalidation, Clear button, mismatch/overwrite Soft Guards, alias Enter, dup warning, Challenge team swap)');

    // =========================================================================
    // SUITE 5: 4-Device x Dark/Light x TH/EN CDP Sweep
    // =========================================================================
    console.log('\n[Suite 5] 4-Device x Dark/Light x TH/EN Responsive Sweep...');
    const checkViewportFit = async (label, checkModal = false) => {
      const m = await cdp.eval(`(() => {
        const doc = document.documentElement;
        const overflow = doc.scrollWidth > doc.clientWidth;
        let modalOverflow = false;
        let modalBox = null;
        if (${Boolean(checkModal)}) {
          const mEl = document.querySelector('#fpl-minigame-admin-modal > div');
          if (mEl) {
            const r = mEl.getBoundingClientRect();
            modalBox = { left: r.left, right: r.right, width: r.width, vw: window.innerWidth };
            if (r.right > window.innerWidth + 1 || r.left < -1) modalOverflow = true;
          }
        }
        return { overflow, scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, modalOverflow, modalBox };
      })()`);
      assert(!m.overflow, `[${label}] Horizontal overflow detected: scrollWidth=${m.scrollWidth} > clientWidth=${m.clientWidth}`);
      assert(!m.modalOverflow, `[${label}] Modal exceeds viewport width: ${JSON.stringify(m.modalBox)}`);
    };

    for (const dev of DEVICES) {
      await cdp.setDevice(dev);

      // 5A. League 5349 (TH Light, EN Dark) + Modal (Visual + Paste + History)
      await cdp.navigate(`${STATIC_BASE}/5349/?api=local`);
      await cdp.waitFor("window.app && window.app.configs && window.app.configs['5349']", 15000, `${dev.name} 5349 ready`);

      for (const [lang, wantDark] of [['th', false], ['en', true]]) {
        cdp.clearErrors();
        await cdp.eval(`(() => {
          window.app.setLanguage(${JSON.stringify(lang)});
          const isDark = document.documentElement.classList.contains('dark');
          if (isDark !== ${wantDark}) window.app.toggleTheme();
        })()`);
        await cdp.eval("window.app.switchTab('bramann-prediction-view')");
        await settle(cdp, 250);
        await checkViewportFit(`${dev.name} /5349 pred ${lang} dark=${wantDark}`);

        await cdp.eval("window.app.switchTab('bramann-challenge-view')");
        await settle(cdp, 250);
        await checkViewportFit(`${dev.name} /5349 chal ${lang} dark=${wantDark}`);

        await cdp.click('#btn-manage-bramann-chal');
        await cdp.waitFor("!!document.getElementById('fpl-minigame-admin-modal')", 8000, 'Modal opened on 5349');
        await settle(cdp, 200);
        await checkViewportFit(`${dev.name} /5349 modal-visual ${lang} dark=${wantDark}`, true);

        await cdp.click('[data-act="switch-game"][data-game="bramann_prediction"]');
        await cdp.waitFor("!!document.querySelector('[data-act=\"set-input-mode\"][data-mode=\"paste\"]')", 5000, '5349 switched to bramann_prediction');
        await cdp.click('[data-act="set-input-mode"][data-mode="paste"]');
        await settle(cdp, 120);
        await checkViewportFit(`${dev.name} /5349 modal-paste ${lang} dark=${wantDark}`, true);
        await cdp.setValue('#mg-paste-textarea', 'GW17\n\u200bEVE -0.5 vs SUN\n\u200bEVE Bx5\n\u200bSUN Oakx5');
        await cdp.click('[data-act="parse-paste"]');
        await cdp.waitFor("!!document.querySelector('[data-act=\"apply-paste\"]')", 5000, `${dev.name} 5349 parse-paste succeeded`);
        const pasteUx5349 = await cdp.eval(`(() => {
          const body = document.getElementById('mg-studio-body');
          const resEl = document.getElementById('mg-paste-result');
          const actEl = document.getElementById('mg-paste-actions');
          const parseBtn = document.querySelector('[data-act="parse-paste"]');
          const ta = document.getElementById('mg-paste-textarea');
          const bRect = body.getBoundingClientRect();
          const rRect = resEl.getBoundingClientRect();
          const aRect = actEl.getBoundingClientRect();
          return {
            resVisiblePx: Math.min(rRect.bottom, bRect.bottom) - Math.max(rRect.top, bRect.top),
            actionsTopOk: aRect.top >= bRect.top - 2 && aRect.bottom <= bRect.bottom + 2,
            touchAction: parseBtn ? getComputedStyle(parseBtn).touchAction : '',
            taFontSize: ta ? parseFloat(getComputedStyle(ta).fontSize) : 0,
            winWidth: window.innerWidth,
          };
        })()`);
        assert(pasteUx5349.resVisiblePx >= 60, `[${dev.name} /5349] Paste result not scrolled into view: ${JSON.stringify(pasteUx5349)}`);
        assert(pasteUx5349.actionsTopOk, `[${dev.name} /5349] Paste actions clipped outside body: ${JSON.stringify(pasteUx5349)}`);
        assert(pasteUx5349.touchAction === 'manipulation', `[${dev.name} /5349] Expected touch-action: manipulation, got ${pasteUx5349.touchAction}`);
        if (pasteUx5349.winWidth < 640) {
          assert(pasteUx5349.taFontSize >= 16, `[${dev.name} /5349] Mobile textarea fontSize ${pasteUx5349.taFontSize} < 16px (iOS auto-zoom risk)`);
        }

        await cdp.click('[data-act="set-view"][data-view="history"]');
        await settle(cdp, 200);
        await checkViewportFit(`${dev.name} /5349 modal-history ${lang} dark=${wantDark}`, true);

        await cdp.click('[data-act="close"]');
        await settle(cdp, 150);
        cdp.assertZeroErrors(`${dev.name} /5349 ${lang} dark=${wantDark}`);
      }

      // 5B. League 187827 (TH Light, EN Dark) + Modal
      await cdp.navigate(`${STATIC_BASE}/187827/?api=local`);
      await cdp.waitFor("window.app && window.app.configs && window.app.configs['187827']", 15000, `${dev.name} 187827 ready`);

      for (const [lang, wantDark] of [['th', false], ['en', true]]) {
        cdp.clearErrors();
        await cdp.eval(`(() => {
          window.app.setLanguage(${JSON.stringify(lang)});
          const isDark = document.documentElement.classList.contains('dark');
          if (isDark !== ${wantDark}) window.app.toggleTheme();
        })()`);
        await cdp.eval("window.app.switchTab('shi62-special-view')");
        await settle(cdp, 250);
        await checkViewportFit(`${dev.name} /187827 shi62 ${lang} dark=${wantDark}`);

        await cdp.click('#btn-manage-shi62');
        await cdp.waitFor("!!document.getElementById('fpl-minigame-admin-modal')", 8000, 'Modal opened on 187827');
        await settle(cdp, 200);
        await checkViewportFit(`${dev.name} /187827 modal-visual ${lang} dark=${wantDark}`, true);

        await cdp.click('[data-act="set-input-mode"][data-mode="paste"]');
        await settle(cdp, 150);
        await checkViewportFit(`${dev.name} /187827 modal-paste ${lang} dark=${wantDark}`, true);

        await cdp.setValue('#mg-paste-textarea', 'GW17\n\u200bEVE -0.5 v SUN\n\u200bEVE / Oo\n\u200bSUN / Dow');
        await cdp.click('[data-act="parse-paste"]');
        await cdp.waitFor("!!document.querySelector('[data-act=\"apply-paste\"]')", 5000, `${dev.name} 187827 parse-paste succeeded`);
        const pasteUx = await cdp.eval(`(() => {
          const body = document.getElementById('mg-studio-body');
          const resEl = document.getElementById('mg-paste-result');
          const actEl = document.getElementById('mg-paste-actions');
          const parseBtn = document.querySelector('[data-act="parse-paste"]');
          const ta = document.getElementById('mg-paste-textarea');
          const bRect = body.getBoundingClientRect();
          const rRect = resEl.getBoundingClientRect();
          const aRect = actEl.getBoundingClientRect();
          return {
            resVisiblePx: Math.min(rRect.bottom, bRect.bottom) - Math.max(rRect.top, bRect.top),
            actionsTopOk: aRect.top >= bRect.top - 2 && aRect.bottom <= bRect.bottom + 2,
            touchAction: parseBtn ? getComputedStyle(parseBtn).touchAction : '',
            taFontSize: ta ? parseFloat(getComputedStyle(ta).fontSize) : 0,
            winWidth: window.innerWidth,
          };
        })()`);
        assert(pasteUx.resVisiblePx >= 60, `[${dev.name} /187827] Paste result not scrolled into view: ${JSON.stringify(pasteUx)}`);
        assert(pasteUx.actionsTopOk, `[${dev.name} /187827] Paste actions clipped outside body: ${JSON.stringify(pasteUx)}`);
        assert(pasteUx.touchAction === 'manipulation', `[${dev.name} /187827] Expected touch-action: manipulation, got ${pasteUx.touchAction}`);
        if (pasteUx.winWidth < 640) {
          assert(pasteUx.taFontSize >= 16, `[${dev.name} /187827] Mobile textarea fontSize ${pasteUx.taFontSize} < 16px (iOS auto-zoom risk)`);
        }

        await cdp.click('[data-act="close"]');
        await settle(cdp, 150);
        cdp.assertZeroErrors(`${dev.name} /187827 ${lang} dark=${wantDark}`);
      }

      // 5C. /admin with #lcMinigameAdminSection expanded on League 5349 (Light + Dark)
      await cdp.navigate(`${WORKER_BASE}/admin`);
      await cdp.waitFor("!!document.querySelector('[data-manage-league-id=\"5349\"]')", 15000, `${dev.name} /admin ready`);
      await cdp.click('[data-manage-league-id="5349"]');
      await cdp.waitFor("(() => { const el = document.getElementById('lcMinigameAdminSection'); return el && !el.classList.contains('hidden'); })()", 10000, `${dev.name} #lcMinigameAdminSection expanded`);

      for (const wantDark of [false, true]) {
        cdp.clearErrors();
        await cdp.eval(`(() => {
          const isDark = document.documentElement.classList.contains('dark');
          if (isDark !== ${wantDark}) document.getElementById('themeToggleBtn')?.click();
        })()`);
        await settle(cdp, 200);
        await checkViewportFit(`${dev.name} /admin dark=${wantDark}`);
        cdp.assertZeroErrors(`${dev.name} /admin dark=${wantDark}`);
      }

      console.log(`  -> ${dev.name}: 0 overflow, 0 errors across 5349 / 187827 / admin (TH/EN, Light/Dark)`);
    }

    console.log('\nALL MINIGAME E2E & 4-DEVICE CDP SUITES PASSED!');
  } finally {
    if (cdp) cdp.close();
    if (mock) mock.close();
    for (const p of procs) {
      try { p.kill('SIGTERM'); } catch (_) {}
    }
    await sleep(300);
    for (const p of procs) {
      try { if (!p.killed) p.kill('SIGKILL'); } catch (_) {}
    }
    try { fs.rmSync(persistDir, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(chromeDir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error('\nMINIGAME E2E FAILED:', err);
  process.exit(1);
});
