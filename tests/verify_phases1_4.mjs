import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { startMockUpstream, MOCKED_WORKER_ARGS, OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { adminKey, assertPortsFree } from './fixtures/local_worker.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';
import { league } from './fixtures/season_data.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS_DIR = path.join(ROOT, 'workers');
const STATIC_PORT = 8000;
const WORKER_PORT = 8787;
const CDP_PORT = 9231;
const STATIC_BASE = `http://127.0.0.1:${STATIC_PORT}`;
// Real public FPL league of 30 teams or fewer that is not ours: demo leagues cannot be ordered
const ORDER_LEAGUE = '900021';
const WORKER_BASE = `http://127.0.0.1:${WORKER_PORT}`;

const DEVICES = [
  { name: 'Desktop 1440px', width: 1440, height: 900, mobile: false, touch: false },
  { name: 'Laptop 1055px', width: 1055, height: 800, mobile: false, touch: false },
  { name: 'Touch Tablet 820px', width: 820, height: 1180, mobile: true, touch: true },
  { name: 'Touch Mobile 390px', width: 390, height: 844, mobile: true, touch: true },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Runs in the page. The Excel library comes from another site, so a stand-in records the workbook that it would write.
const exportExcel = `async () => {
  const sheets = {}, files = [];
  app.ensureXlsxLoaded = async () => true;
  window.XLSX = { utils: { book_new: () => ({}), aoa_to_sheet: (rows) => ({ rows }), book_append_sheet: (wb, sheet, name) => { sheets[name] = sheet.rows.length; } }, writeFile: (wb, file) => { files.push(file); } };
  try { await app.exportToExcel(); } finally { delete window.XLSX; delete app.ensureXlsxLoaded; }
  return { sheets, files };
}`;
/** One .xlsx of that league, with the three sheets, and every team in the leaderboard. */
const excelOk = ({ sheets, files }, lid) => files.length === 1 && files[0].includes(`_${lid}_`) && files[0].endsWith('.xlsx')
  && Object.keys(sheets).join() === 'Total Leaderboard,Gameweek Standings,Prize Summary' && sheets['Total Leaderboard'] > league(lid).teams.length;

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, STATIC_BASE);
        let reqPath = decodeURIComponent(u.pathname);
        if (reqPath.endsWith('/')) reqPath += 'index.html';
        let filePath = path.resolve(ROOT, '.' + reqPath);
        if (!filePath.startsWith(ROOT)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
          filePath = path.join(filePath, 'index.html');
        }
        if (!fs.existsSync(filePath)) {
          const fallback404 = path.join(ROOT, '404.html');
          res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(fs.readFileSync(fallback404));
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(filePath).pipe(res);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
    server.on('error', reject);
    server.listen(STATIC_PORT, '127.0.0.1', () => resolve(server));
  });
}

async function waitForHttp(url, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status > 0) return;
    } catch (_) {}
    await sleep(300);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  async connect() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`JS Eval Exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result ? res.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

async function setDevice(cdp, dev) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: dev.width,
    height: dev.height,
    deviceScaleFactor: dev.mobile ? 2 : 1,
    mobile: dev.mobile,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', {
    enabled: dev.touch,
    maxTouchPoints: dev.touch ? 5 : 1,
  });
  // Emulate hover:none & pointer:coarse on touch devices
  await cdp.send('Emulation.setEmulatedMedia', {
    features: dev.touch
      ? [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }]
      : [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }],
  });
}

function drainErrors(cdp, allowHttp404 = false) {
  const errs = [];
  while (cdp.events.length) {
    const ev = cdp.events.shift();
    if (ev.method === 'Runtime.exceptionThrown') {
      errs.push(`Runtime.exceptionThrown: ${JSON.stringify(ev.params.exceptionDetails)}`);
    } else if (ev.method === 'Runtime.consoleAPICalled' && ev.params.type === 'error') {
      const text = (ev.params.args || []).map((a) => a.value || a.description || '').join(' ');
      if (allowHttp404 && /404|status of 404/i.test(text)) continue;
      errs.push(`Console.error: ${text}`);
    }
  }
  return errs;
}

async function navigate(cdp, url, waitMs = 1200) {
  cdp.events.length = 0;
  await cdp.send('Page.navigate', { url });
  await settle(cdp, waitMs);
}

async function checkOverflow(cdp, label) {
  const res = await cdp.eval(`
    return {
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body ? document.body.scrollWidth : 0
    };
  `);
  const maxW = Math.max(res.scrollWidth, res.bodyScrollWidth);
  assert(
    maxW <= res.innerWidth + 1,
    `${label}: horizontal overflow detected (${maxW} > ${res.innerWidth})`
  );
}

async function runWorkerApiAndSecurityTests() {
  console.log('\n=== 1. Worker API & Security Contract Tests ===');

  // 1a. GET /logout -> 405
  const logoutGet = await fetch(`${WORKER_BASE}/logout`, { redirect: 'manual' });
  assert(logoutGet.status === 405, `GET /logout expected 405, got ${logoutGet.status}`);
  console.log('  [PASS] GET /logout -> 405');

  // 1b. Unauthenticated /api/admin/data -> 401
  const unauthAdmin = await fetch(`${WORKER_BASE}/api/admin/data`);
  assert(unauthAdmin.status === 401, `Unauth /api/admin/data expected 401, got ${unauthAdmin.status}`);
  console.log('  [PASS] Unauthenticated /api/admin/data -> 401');

  // 1c. Login via POST /login
  const loginForm = new URLSearchParams({ passkey: adminKey() });
  const loginRes = await fetch(`${WORKER_BASE}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: WORKER_BASE },
    body: loginForm.toString(),
    redirect: 'manual',
  });
  assert(loginRes.status === 302 || loginRes.status === 303, `POST /login expected 302/303, got ${loginRes.status}`);
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert(cookiePair.includes('fpl_admin_auth='), `Missing admin session cookie: ${setCookie}`);
  console.log('  [PASS] POST /login authenticated cleanly');

  // 1d. CSRF Origin check on /api/admin/flush-cache
  const csrfBad = await fetch(`${WORKER_BASE}/api/admin/flush-cache`, {
    method: 'POST',
    headers: { Cookie: cookiePair, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert(csrfBad.status === 403, `Evil Origin flush-cache expected 403, got ${csrfBad.status}`);

  const csrfGood = await fetch(`${WORKER_BASE}/api/admin/flush-cache`, {
    method: 'POST',
    headers: { Cookie: cookiePair, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert(csrfGood.status === 200, `Valid Origin flush-cache expected 200, got ${csrfGood.status}`);
  console.log('  [PASS] CSRF Origin guard (403 on evil, 200 on valid)');

  // 1e. Oversized body (>8KB) on POST /api/public/orders -> 413
  const bigStr = 'x'.repeat(9500);
  const bigRes = await fetch(`${WORKER_BASE}/api/public/orders`, {
    method: 'POST',
    headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ league_id: '40700', email: 'test@example.com', rules_text: bigStr }),
  });
  assert(bigRes.status === 413, `Oversized POST /api/public/orders expected 413, got ${bigRes.status}`);
  console.log('  [PASS] Oversized request body (>8KB) -> 413');

  // 1f. Full order lifecycle + token separation
  const testEmail = `verify-${Date.now()}@example.com`;
  const createRes = await fetch(`${WORKER_BASE}/api/public/orders`, {
    method: 'POST',
    headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      league_id: ORDER_LEAGUE,
      league_name: 'Verify Test League',
      team_count: 10,
      email: testEmail,
      line_id: '@verify',
      currency: 'THB',
      team_tier: 'tier1',
      lang: 'th',
      rules_text: 'Test verification order',
    }),
  });
  const createJson = await createRes.json();
  assert(createRes.status === 201 && createJson.success && createJson.order_id && createJson.token,
    `Order create failed: ${createRes.status} ${JSON.stringify(createJson)}`);
  const oid = createJson.order_id;
  const custToken = createJson.token;
  console.log(`  [PASS] Order created: ${oid}`);

  try {
    // Duplicate without existing_token -> 409 existing_order_exists (must NOT leak order_id)
    const dupNoTok = await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: ORDER_LEAGUE, email: testEmail, currency: 'THB', team_tier: 'tier1', lang: 'en' }),
    });
    const dupNoTokJson = await dupNoTok.json();
    assert(dupNoTok.status === 409 && dupNoTokJson.code === 'existing_order_exists' && !dupNoTokJson.order_id,
      `Duplicate w/o token expected 409 existing_order_exists without order_id, got ${dupNoTok.status} ${JSON.stringify(dupNoTokJson)}`);

    // Resend payment link -> uniform 200 for both matching and non-matching email
    const resendOk = await fetch(`${WORKER_BASE}/api/public/orders/resend`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: ORDER_LEAGUE, email: testEmail, lang: 'en' }),
    });
    const resendOkJson = await resendOk.json();
    assert(resendOk.status === 200 && resendOkJson.success === true,
      `POST /api/public/orders/resend failed: ${resendOk.status} ${JSON.stringify(resendOkJson)}`);
    const resendMiss = await fetch(`${WORKER_BASE}/api/public/orders/resend`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ league_id: ORDER_LEAGUE, email: 'wrong-email@example.com', lang: 'en' }),
    });
    const resendMissJson = await resendMiss.json();
    assert(resendMiss.status === 200 && resendMissJson.success === true && resendMissJson.message === resendOkJson.message,
      `POST /api/public/orders/resend non-matching should return uniform 200 message: ${JSON.stringify(resendMissJson)}`);

    // Duplicate WITH existing_token -> 200 reused:true
    const dupWithTok = await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        league_id: ORDER_LEAGUE, email: testEmail, currency: 'THB', team_tier: 'tier1', existing_token: custToken,
      }),
    });
    const dupWithTokJson = await dupWithTok.json();
    assert(dupWithTok.status === 200 && dupWithTokJson.reused === true && dupWithTokJson.order_id === oid,
      `Duplicate with token expected 200 reused:true, got ${dupWithTok.status} ${JSON.stringify(dupWithTokJson)}`);
    console.log('  [PASS] Duplicate existing_order_exists (409) & existing_token reuse (200)');

    // Admin list orders -> get admin view token
    const adminOrdersRes = await fetch(`${WORKER_BASE}/api/admin/orders`, { headers: { Cookie: cookiePair } });
    assert(adminOrdersRes.status === 200, `GET /api/admin/orders failed: ${adminOrdersRes.status}`);
    const adminOrdersJson = await adminOrdersRes.json();
    const myOrder = (adminOrdersJson.orders || []).find((o) => o.order_id === oid);
    assert(myOrder && myOrder.customer_pay_url, `Order ${oid} missing customer_pay_url in /api/admin/orders`);
    const adminViewUrl = new URL(myOrder.customer_pay_url);
    const adminTok = new URLSearchParams((adminViewUrl.hash || '').replace(/^#/, '')).get('token') || adminViewUrl.searchParams.get('token');
    assert(adminTok && adminTok !== custToken, 'Admin link token must differ from customer token');

    // Query-string ?token= without X-Order-Token header must fail (404, M10)
    const stQueryRejected = await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oid)}&token=${encodeURIComponent(adminTok)}`);
    assert(stQueryRejected.status === 404, `Query-string ?token= must be rejected with 404, got ${stQueryRejected.status}`);

    // Admin token on /status via X-Order-Token header -> 200 & read_only: true
    const stAdminRes = await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oid)}`, {
      headers: { 'X-Order-Token': adminTok },
    });
    const stAdminJson = await stAdminRes.json();
    assert(stAdminRes.status === 200 && stAdminJson.read_only === true,
      `Admin token status expected 200 read_only:true, got ${stAdminRes.status} ${JSON.stringify(stAdminJson)}`);

    // Admin token CANNOT upload slip -> 404
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const slipWithAdminTok = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oid, token: adminTok, slip_data_url: tinyPng }),
    });
    assert(slipWithAdminTok.status === 404, `Admin token slip upload expected 404, got ${slipWithAdminTok.status}`);

    // Customer token CAN upload slip -> 200
    const slipWithCustTok = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oid, token: custToken, slip_data_url: tinyPng }),
    });
    const slipCustJson = await slipWithCustTok.json();
    assert(slipWithCustTok.status === 200 && slipCustJson.status === 'slip_submitted',
      `Customer slip upload failed: ${slipWithCustTok.status} ${JSON.stringify(slipCustJson)}`);
    console.log('  [PASS] Admin view token read_only + blocked slip vs Customer slip upload');

    // Reject preserves customer token + allows re-upload
    const rejRes = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oid, action: 'reject', admin_note: 'Test blurry slip' }),
    });
    assert(rejRes.status === 200, `Reject action failed: ${rejRes.status}`);

    const stAfterRej = await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oid)}`, {
      headers: { 'X-Order-Token': custToken },
    });
    const stAfterRejJson = await stAfterRej.json();
    assert(stAfterRej.status === 200 && stAfterRejJson.status === 'rejected' && stAfterRejJson.read_only === false,
      `Customer token broken after reject: ${stAfterRej.status} ${JSON.stringify(stAfterRejJson)}`);

    const reSlip = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oid, token: custToken, slip_data_url: tinyPng }),
    });
    assert(reSlip.status === 200, `Customer re-upload after reject failed: ${reSlip.status}`);
    console.log('  [PASS] Reject preserves customer token & allows slip re-upload');

    // delete_unpaid on slip_submitted -> 409
    const delUnpaidBlocked = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oid, action: 'delete_unpaid' }),
    });
    assert(delUnpaidBlocked.status === 409, `delete_unpaid on slip_submitted expected 409, got ${delUnpaidBlocked.status}`);
    console.log('  [PASS] delete_unpaid blocked on slip_submitted (409)');
  } finally {
    // Clean up test order via delete_test
    const delTest = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oid, action: 'delete_test', confirm_order_id: oid }),
    });
    assert(delTest.status === 200, `Cleanup delete_test failed: ${delTest.status}`);
    console.log(`  [PASS] Cleaned up test order ${oid} via delete_test`);
  }

  // 1g. /api/admin/data USD GMV + /admin HTML PUBLIC_SITE_ORIGIN + prune-telemetry
  const adminDataRes = await fetch(`${WORKER_BASE}/api/admin/data`, { headers: { Cookie: cookiePair } });
  const adminData = await adminDataRes.json();
  assert(adminDataRes.status === 200 && adminData.portfolio && 'total_pool_gmv' in adminData.portfolio && 'total_pool_usd' in adminData.portfolio,
    `Missing portfolio pool GMV/USD in /api/admin/data: ${JSON.stringify(adminData.portfolio)}`);

  const adminHtmlRes = await fetch(`${WORKER_BASE}/admin`, { headers: { Cookie: cookiePair } });
  const adminHtml = await adminHtmlRes.text();
  assert(adminHtmlRes.status === 200 && adminHtml.includes('const __PUBLIC_SITE_ORIGIN__ = "http://127.0.0.1:8000"') && adminHtml.includes('window.__PUBLIC_SITE_ORIGIN__ = __PUBLIC_SITE_ORIGIN__'),
    'Missing __PUBLIC_SITE_ORIGIN__ = "http://127.0.0.1:8000" in /admin HTML');

  const pruneRes = await fetch(`${WORKER_BASE}/api/admin/prune-telemetry`, {
    method: 'POST',
    headers: { Cookie: cookiePair, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert(pruneRes.status === 200, `POST /api/admin/prune-telemetry expected 200, got ${pruneRes.status}`);

  // Phase A (C2): Daily D1 resend cap triggers 429 across bursts on dedicated IP
  const resendBurstIp = '198.51.100.211';
  let resend429Seen = false;
  for (let i = 0; i < 8; i++) {
    const r = await fetch(`${WORKER_BASE}/api/public/orders/resend`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': resendBurstIp },
      body: JSON.stringify({ league_id: ORDER_LEAGUE, email: `rl${i}@example.com`, lang: 'en' }),
    });
    if (r.status === 429) {
      resend429Seen = true;
      break;
    }
  }
  assert(resend429Seen, 'Expected 429 rate limit on /api/public/orders/resend burst/daily cap');
  console.log('  [PASS] /api/admin/data USD GMV, /admin PUBLIC_SITE_ORIGIN, prune-telemetry & D1 daily resend limit');

  return { cookiePair };
}

async function runCdpChecks(cdp) {
  console.log('\n=== 2. 4-Device Headless Chrome CDP E2E Checks ===');

  // Seed one order cleanly for /pay/ visual verification (using a distinct forwarded test IP so API rate limit doesn't collide)
  const seedRes = await fetch(`${WORKER_BASE}/api/public/orders`, {
    method: 'POST',
    headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
    body: JSON.stringify({
      league_id: ORDER_LEAGUE,
      league_name: 'CDP Checkout Preview',
      team_count: 10,
      email: `cdp-${Date.now()}@example.com`,
      currency: 'THB',
      team_tier: 'tier1',
      lang: 'th',
    }),
  });
  const seedOrder = await seedRes.json();
  assert(seedRes.status === 201 && seedOrder.order_id && seedOrder.token, 'Failed to seed CDP checkout order');

  // Admin login cookie for deleting later
  const loginRes = await fetch(`${WORKER_BASE}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: WORKER_BASE },
    body: new URLSearchParams({ passkey: adminKey() }).toString(),
    redirect: 'manual',
  });
  const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

  try {
    for (const dev of DEVICES) {
      console.log(`\n--- Device: ${dev.name} (${dev.width}x${dev.height}, touch=${dev.touch}) ---`);
      await setDevice(cdp, dev);

      // A. Landing Page (TH & EN, Dark & Light)
      await navigate(cdp, `${STATIC_BASE}/?api=local`, 1800);
      await checkOverflow(cdp, `Landing TH (${dev.name})`);

      // Verify tier2 text matches live 139836 team count and visitor badge has no '...'
      const expectedTier2Count = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/leagues/139836.json'), 'utf8')).teams.length.toLocaleString('en-US');
      const landCheckTh = await cdp.eval(`
        return {
          tier2Text: document.getElementById('tier2-link-text')?.textContent?.trim() || '',
          visitorText: document.getElementById('landing-visitor-badge')?.textContent?.trim() || '',
          themeMeta: document.getElementById('landing-theme-color')?.getAttribute('content') || '',
          htmlDark: document.documentElement.classList.contains('dark'),
          tickerAnim: getComputedStyle(document.querySelector('.bm-ticker-track') || document.body).animationName
        };
      `);
      assert(landCheckTh.tier2Text.includes(expectedTier2Count),
        `Landing tier2Text mismatch (expected ${expectedTier2Count}): ${landCheckTh.tier2Text}`);
      assert(!landCheckTh.visitorText.includes('…'),
        `Landing visitor badge still has ellipsis: ${landCheckTh.visitorText}`);

      // Toggle Theme -> verify #landing-theme-color changes between #f8fafc and #09090b
      await cdp.eval(`document.getElementById('landing-theme-btn').click();`);
      await settle(cdp, 250);
      const afterTheme = await cdp.eval(`
        return {
          meta: document.getElementById('landing-theme-color')?.getAttribute('content'),
          dark: document.documentElement.classList.contains('dark')
        };
      `);
      assert(afterTheme.meta === (afterTheme.dark ? '#09090b' : '#f8fafc'),
        `Theme color meta mismatch after toggle: dark=${afterTheme.dark}, meta=${afterTheme.meta}`);
      await checkOverflow(cdp, `Landing Toggled Theme (${dev.name})`);

      // Toggle Language -> EN, test currency consistency + League Finder + interactive UI
      await cdp.eval(`document.getElementById('landing-lang-btn').click();`);
      await settle(cdp, 300);
      const enCheck = await cdp.eval(`
        const heroHtml = document.querySelector('#pricing-plans-wrap')?.textContent || '';
        const orderBadge = document.getElementById('order-price-badge')?.textContent || '';
        document.getElementById('curr-btn-usd').click();
        return { heroThbCheck: orderBadge, usdBadge: document.getElementById('order-price-badge')?.textContent || '' };
      `);
      assert(enCheck.heroThbCheck.includes('500 THB'), `EN default currency badge expected 500 THB, got ${enCheck.heroThbCheck}`);
      assert(enCheck.usdBadge.includes('$19'), `EN USD currency badge expected $19, got ${enCheck.usdBadge}`);
      await cdp.eval(`document.getElementById('curr-btn-thb').click();`);
      await settle(cdp, 200);

      // Mobile drawer test on touch viewports
      if (dev.width <= 960) {
        await cdp.eval(`document.getElementById('mobile-menu-toggle').click();`);
        await settle(cdp, 200);
        const drawerOpen = await cdp.eval(`return !document.getElementById('mobile-nav-drawer').classList.contains('hidden');`);
        assert(drawerOpen, `${dev.name}: Mobile nav drawer did not open`);
        await cdp.eval(`document.getElementById('mobile-menu-toggle').click();`);
        await settle(cdp, 150);
      }

      // 6-screen switcher, drama feed, FAQ accordion, League Finder, Order form validation & URL extract
      const interRes = await cdp.eval(`
        for (const s of ['pitch', 'transfers', 'chips', 'prizes', 'radar', 'live']) {
          document.getElementById('tab-screen-' + s)?.click();
        }
        const activeImg = document.getElementById('hero-stage-img')?.getAttribute('src') || '';
        document.getElementById('drama-item-1')?.click();
        document.getElementById('faq-btn-1')?.click();
        const faqOpen = !document.getElementById('faq-panel-1')?.hasAttribute('hidden');
        document.getElementById('faq-btn-1')?.click();

        // Pricing button & disabled custom button
        const disBtns = document.querySelectorAll('#pricing-plans-wrap button[disabled]').length;
        document.querySelector('#pricing-plans-wrap button:not([disabled])')?.click();

        // League Finder modal
        document.getElementById('nav-cta-btn').click();
        const lfNote = document.getElementById('lf-count-note')?.textContent?.trim() || '';
        document.getElementById('lf-close-btn').click();

        // Order URL extraction & validation error & copy slip
        const lidEl = document.getElementById('order-league-id');
        lidEl.value = 'https://fantasy.premierleague.com/leagues/40700/standings/c';
        lidEl.dispatchEvent(new Event('input', { bubbles: true }));
        const emailEl = document.getElementById('order-email');
        emailEl.value = 'bad-email';
        emailEl.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('order-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        const emailErrVisible = !document.getElementById('order-email-error')?.classList.contains('hidden');

        // Ticker transition check (transform or animation active)
        const tickerTrack = document.querySelector('.bm-ticker-track');
        const tickerPaused = tickerTrack ? getComputedStyle(tickerTrack).animationPlayState : 'running';

        return { activeImg, faqOpen, disBtns, lfNote, extractedLid: lidEl.value, emailErrVisible, tickerPaused };
      `);
      assert(interRes.faqOpen === true, `${dev.name}: FAQ accordion did not expand`);
      assert(interRes.disBtns >= 1, `${dev.name}: Custom roadmap disabled button missing`);
      assert(interRes.lfNote.toLowerCase().includes('9'), `${dev.name}: LF count note unexpected: ${interRes.lfNote}`);
      assert(interRes.extractedLid === '40700', `${dev.name}: URL extraction failed: ${interRes.extractedLid}`);
      assert(interRes.emailErrVisible === true, `${dev.name}: Invalid email error not shown on submit`);
      assert(interRes.tickerPaused !== 'paused', `${dev.name}: Ticker animation paused unexpectedly`);

      // Switch back to TH and check overflow + errors
      await cdp.eval(`document.getElementById('landing-lang-btn').click();`);
      await settle(cdp, 200);
      await checkOverflow(cdp, `Landing EN/TH Final (${dev.name})`);
      const landErrs = drainErrors(cdp);
      assert(landErrs.length === 0, `Landing JS/Console errors (${dev.name}): ${landErrs.join('; ')}`);
      console.log(`  [PASS] Landing (${dev.name})`);

      // B. 404.html?lang=en&theme=dark
      await navigate(cdp, `${STATIC_BASE}/404.html?lang=en&theme=dark`, 700);
      await checkOverflow(cdp, `404.html (${dev.name})`);
      const c404 = await cdp.eval(`
        return {
          title: document.getElementById('e404-title')?.textContent?.trim() || '',
          demosText: document.getElementById('e404-demos-row')?.textContent?.trim() || '',
          dark: document.documentElement.classList.contains('dark'),
          styleLoaded: Boolean(document.getElementById('e404-styles')?.sheet)
        };
      `);
      assert(c404.title.includes('Not Found') || /[A-Za-z]{4,}/.test(c404.title), `404 title not EN: ${c404.title}`);
      assert(c404.dark === true && c404.styleLoaded === true && c404.demosText.length > 10, `404 EN/Dark failed: ${JSON.stringify(c404)}`);
      const errs404 = drainErrors(cdp, true);
      assert(errs404.length === 0, `404 errors (${dev.name}): ${errs404.join('; ')}`);
      console.log(`  [PASS] 404.html (${dev.name})`);

      // C. Checkout /pay/ invalid & valid
      await navigate(cdp, `${STATIC_BASE}/pay/?lang=en&theme=dark&api=local`, 900);
      await checkOverflow(cdp, `/pay invalid (${dev.name})`);
      const payErrBadge = await cdp.eval(`return document.getElementById('pay-error-badge')?.textContent?.trim() || '';`);
      assert(/Not Found|Invalid/i.test(payErrBadge), `pay-error-badge not EN: ${payErrBadge}`);
      drainErrors(cdp); // ignore intentional 400 on missing order/token if logged

      await navigate(cdp, `${STATIC_BASE}/pay/?order=${encodeURIComponent(seedOrder.order_id)}&token=${encodeURIComponent(seedOrder.token)}&lang=th&theme=light&api=local`, 1200);
      await checkOverflow(cdp, `/pay valid TH (${dev.name})`);
      const payValid = await cdp.eval(`return !document.getElementById('pay-content')?.classList.contains('hidden');`);
      assert(payValid === true, `/pay valid order content did not display (${dev.name})`);
      const errsPay = drainErrors(cdp);
      assert(errsPay.length === 0, `/pay valid errors (${dev.name}): ${errsPay.join('; ')}`);
      console.log(`  [PASS] /pay/ invalid & valid (${dev.name})`);

      // D. User Dashboards
      // D1: Tier 2 (139836) + ?view=prizes guard (falls back to gameweek-view) + openTeamModal + exportToExcel
      await navigate(cdp, `${STATIC_BASE}/139836/?view=prizes&api=local`, 1700);
      await checkOverflow(cdp, `Dashboard 139836 (${dev.name})`);
      const d139 = await cdp.eval(`
        const activeTab = window.app?.activeTab;
        const selGw = window.app?.selectedGW;
        const firstEntry = window.app?.data?.standings?.[0]?.entry_id
          || window.app?.data?.standings?.[0]?.entry
          || window.app?.data?.gameweeks?.[selGw]?.results?.[0]?.entry_id;
        if (firstEntry && window.app?.openTeamModal) {
          window.app.openTeamModal(firstEntry);
        }
        await window.__settle(450);
        const modalOpen = !document.getElementById('team-modal')?.classList.contains('hidden');
        window.app?.closeTeamModal?.();
        const excel = await (${exportExcel})();
        return { activeTab, modalOpen, excel, hasFirstEntry: Boolean(firstEntry) };
      `);
      assert(d139.activeTab === 'gameweek-view', `139836 ?view=prizes Tier 2 guard expected gameweek-view, got: ${d139.activeTab}`);
      assert(d139.hasFirstEntry && d139.modalOpen === true && excelOk(d139.excel, '139836'), `139836 modal/excel failed: ${JSON.stringify(d139)}`);
      const errs139 = drainErrors(cdp);
      assert(errs139.length === 0, `139836 errors (${dev.name}): ${errs139.join('; ')}`);
      console.log(`  [PASS] Dashboard 139836 Tier 2 (${dev.name})`);

      // D2: 567387 (?tab=cup now opens cup-view on all 8 Tier-1 demo leagues) & 139836 (?tab=cup fallback because Tier-2 has_cup=false)
      await navigate(cdp, `${STATIC_BASE}/567387/?tab=cup&api=local`, 1400);
      await checkOverflow(cdp, `Dashboard 567387 (${dev.name})`);
      const tab567 = await cdp.eval(`return window.app?.activeTab;`);
      assert(tab567 === 'cup-view', `567387 ?tab=cup expected cup-view, got: ${tab567}`);
      const errs567 = drainErrors(cdp);
      assert(errs567.length === 0, `567387 errors (${dev.name}): ${errs567.join('; ')}`);

      await navigate(cdp, `${STATIC_BASE}/139836/?tab=cup&api=local`, 1400);
      const tab139Cup = await cdp.eval(`return window.app?.activeTab;`);
      assert(tab139Cup === 'gameweek-view', `139836 ?tab=cup expected gameweek-view fallback, got: ${tab139Cup}`);
      const errs139Cup = drainErrors(cdp);
      assert(errs139Cup.length === 0, `139836 cup fallback errors (${dev.name}): ${errs139Cup.join('; ')}`);

      // D3: ?view=prizes alias on Tier 1 prize league (40700) + Excel check across 40700, 438691, 675290, 187827
      for (const lid of ['40700', '438691', '675290', '187827']) {
        const suffix = lid === '40700' ? '?view=prizes&api=local' : '?api=local';
        await navigate(cdp, `${STATIC_BASE}/${lid}/${suffix}`, 1300);
        await checkOverflow(cdp, `Dashboard ${lid} (${dev.name})`);
        const dRes = await cdp.eval(`
          const activeTab = window.app?.activeTab;
          return { activeTab, excel: await (${exportExcel})() };
        `);
        if (lid === '40700') {
          assert(dRes.activeTab === 'prizes-view', `40700 ?view=prizes expected prizes-view, got: ${dRes.activeTab}`);
        }
        assert(excelOk(dRes.excel, lid), `Dashboard ${lid} exportToExcel failed (${dev.name}): ${JSON.stringify(dRes)}`);
        const dErrs = drainErrors(cdp);
        assert(dErrs.length === 0, `Dashboard ${lid} errors (${dev.name}): ${dErrs.join('; ')}`);
      }
      console.log(`  [PASS] Dashboards 567387, 40700 (?view=prizes), 438691, 675290, 187827 (${dev.name})`);

      // E. Admin Login Screen + Authenticated Admin Console
      await cdp.send('Network.clearBrowserCookies');
      await navigate(cdp, `${WORKER_BASE}/admin?lang=en&theme=light`, 1000);
      await checkOverflow(cdp, `Admin Login (${dev.name})`);
      const loginUi = await cdp.eval(`
        const titleEn = document.getElementById('loginTitle')?.textContent?.trim() || '';
        const isDark1 = document.documentElement.classList.contains('dark');
        window.toggleLoginLang();
        const titleTh = document.getElementById('loginTitle')?.textContent?.trim() || '';
        window.toggleLoginTheme();
        const isDark2 = document.documentElement.classList.contains('dark');
        document.getElementById('tokenInput').value = ${JSON.stringify(adminKey())};
        return { titleEn, isDark1, titleTh, isDark2 };
      `);
      assert(loginUi.isDark1 === false && loginUi.isDark2 === true && loginUi.titleEn !== loginUi.titleTh,
        `Admin login lang/theme failed: ${JSON.stringify(loginUi)}`);
      await cdp.eval(`document.querySelector('form[action="/login"]').submit();`);
      await settle(cdp, 1600);
      await checkOverflow(cdp, `Admin Portal (${dev.name})`);

      const adminUi = await cdp.eval(`
        const pubOrig = window.__PUBLIC_SITE_ORIGIN__;
        const pmOpts = Array.from(document.querySelectorAll('#onbPrizeModel option')).map(o => o.value);
        const stOpts = Array.from(document.querySelectorAll('#onbStatus option')).map(o => o.value);
        const onbLid = document.getElementById('onbLeagueId');
        if (onbLid) {
          onbLid.value = '40700';
          onbLid.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const onbName = document.getElementById('onbName');
        if (onbName) {
          onbName.value = "My O'Brien League";
          onbName.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const cmdOut = document.getElementById('onbCliOutput')?.textContent || document.getElementById('onbCmdPreview')?.textContent || '';
        return { pubOrig, pmOpts, stOpts, cmdOut };
      `);
      assert(adminUi.pubOrig === 'http://127.0.0.1:8000', `Admin __PUBLIC_SITE_ORIGIN__ mismatch: ${adminUi.pubOrig}`);
      assert(adminUi.pmOpts.includes('none'), `onbPrizeModel missing 'none': ${adminUi.pmOpts}`);
      assert(adminUi.stOpts.includes('archived'), `onbStatus missing 'archived': ${adminUi.stOpts}`);
      if (adminUi.cmdOut) {
        assert(!adminUi.cmdOut.includes(`"My O'Brien`), `CLI output not single-quote safe: ${adminUi.cmdOut}`);
      }
      const errsAdmin = drainErrors(cdp);
      assert(errsAdmin.length === 0, `Admin Portal errors (${dev.name}): ${errsAdmin.join('; ')}`);
      console.log(`  [PASS] Admin Login & Portal (${dev.name})`);
    }
  } finally {
    await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: seedOrder.order_id, action: 'delete_test', confirm_order_id: seedOrder.order_id }),
    }).catch(() => {});
  }
}

async function main() {
  const persistDir = `/tmp/wrangler_phases1_4_${Date.now()}`;
  console.log('0. Initializing isolated Staging D1 schema...');
  execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --file=schema.sql`, {
    cwd: WORKERS_DIR,
    stdio: 'pipe',
  });

  await assertPortsFree(STATIC_PORT, WORKER_PORT);
  const staticServer = await startStaticServer();
  console.log(`Static server listening on ${STATIC_BASE}`);
  const mock = await startMockUpstream();

  const workerProc = spawn('npx', ['wrangler', 'dev', ...MOCKED_WORKER_ARGS, '--local', '--env', 'staging', '--persist-to', persistDir, '--port', String(WORKER_PORT)], {
    cwd: WORKERS_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let workerLogs = '';
  workerProc.stdout.on('data', (d) => { workerLogs += d.toString(); });
  workerProc.stderr.on('data', (d) => { workerLogs += d.toString(); });

  const userDataDir = `/tmp/cdp_phases1_4_${Date.now()}`;
  let chromeProc = null;
  let cdp = null;

  try {
    await waitForHttp(`${WORKER_BASE}/health`, 30000);
    console.log(`Staging Worker ready on ${WORKER_BASE}`);

    await runWorkerApiAndSecurityTests();

    chromeProc = spawn(CHROME, [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      ...OFFLINE_CHROME_ARGS,
      'about:blank',
    ], { stdio: 'ignore' });

    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/list`, 15000);
    const targetsRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    assert(pageTarget && pageTarget.webSocketDebuggerUrl, 'No Chrome CDP target found');

    cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await watchPage(cdp);
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    await runCdpChecks(cdp);
    console.log('\nALL PHASES 1-4 API + 4-DEVICE CDP VERIFICATIONS PASSED!');
  } catch (err) {
    console.error('\nVERIFICATION FAILED:', err);
    if (workerLogs) console.error('\n--- Recent Worker Logs ---\n' + workerLogs.slice(-1500));
    process.exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) {
      chromeProc.kill('SIGTERM');
      await sleep(300);
    }
    workerProc.kill('SIGTERM');
    staticServer.close();
    mock.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

main();
