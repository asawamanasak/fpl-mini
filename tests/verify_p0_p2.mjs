import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS_DIR = path.join(ROOT, 'workers');
const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const STATIC_PORT = 8000;
const WORKER_PORT = 8787;
const CDP_PORT = 9239;
const STATIC_BASE = `http://127.0.0.1:${STATIC_PORT}`;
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
};

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, STATIC_BASE);
      let reqPath = decodeURIComponent(u.pathname);
      if (reqPath.endsWith('/')) reqPath += 'index.html';
      let fp = path.resolve(ROOT, '.' + reqPath);
      if (!fp.startsWith(ROOT)) { res.writeHead(403); return res.end('Forbidden'); }
      if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) fp = path.join(fp, 'index.html');
      if (!fs.existsSync(fp)) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(ROOT, '404.html')));
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream' });
      fs.createReadStream(fp).pipe(res);
    });
    server.on('error', reject);
    server.listen(STATIC_PORT, '127.0.0.1', () => resolve(server));
  });
}

async function waitForHttp(url, timeoutMs = 25000) {
  const s = Date.now();
  while (Date.now() - s < timeoutMs) {
    try { const r = await fetch(url); if (r.status > 0) return; } catch (_) {}
    await sleep(300);
  }
  throw new Error('Timeout: ' + url);
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0; this.pending = new Map(); this.errors = []; this.requests = []; this.beacons = [];
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      } else if (m.method === 'Network.requestWillBeSent') {
        const u = m.params.request.url;
        this.requests.push(u);
        if (u.includes('/api/telemetry/event') && m.params.request.postData) {
          this.beacons.push(m.params.request.postData);
        }
      } else if (m.method === 'Runtime.exceptionThrown') {
        this.errors.push(`Runtime.exception: ${JSON.stringify(m.params.exceptionDetails)}`);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        const txt = (m.params.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!/404|status of 404/i.test(txt)) this.errors.push(`Console.error: ${txt}`);
      }
    });
  }
  async connect() {
    if (this.ws.readyState !== WebSocket.OPEN) {
      await new Promise((r, j) => {
        this.ws.addEventListener('open', r, { once: true });
        this.ws.addEventListener('error', j, { once: true });
      });
    }
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: `(async()=>{ ${expr} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(`JS Eval Error: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function setDevice(cdp, dev, extraFeatures = []) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: dev.width, height: dev.height, deviceScaleFactor: dev.mobile ? 2 : 1, mobile: dev.mobile,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: dev.touch, maxTouchPoints: dev.touch ? 5 : 1 });
  const features = dev.touch
    ? [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }, ...extraFeatures]
    : [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }, ...extraFeatures];
  await cdp.send('Emulation.setEmulatedMedia', { features });
}

async function checkOverflow(cdp, label) {
  const res = await cdp.eval(`return { iw: window.innerWidth, sw: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0) };`);
  assert(res.sw <= res.iw + 1, `${label}: horizontal overflow ${res.sw} > ${res.iw}`);
}

async function main() {
  const persistDir = `/tmp/wrangler_p0p2_${Date.now()}`;
  const userDataDir = `/tmp/cdp_p0p2_${Date.now()}`;
  let workerProc, chromeProc, cdp, staticServer;
  let workerLogs = '';

  try {
    console.log('0. Verifying onboard_league.py Cup prize schema...');
    execSync(`python3 -c "import onboard_league as o; cfg=o.build_league_entry('999999','CupTest','CupTest',1,'standard','active','private_999999','private','weekly',300,[],False,cup_prize_raw='1000/500'); assert cfg['features'].get('cup_champion_prize')=='1,000 THB' and cfg['features'].get('cup_runner_up_prize')=='500 THB' and 'cup_champion_prize' not in cfg, cfg"`, { cwd: ROOT });
    console.log('  [PASS] onboard_league.py places cup prizes inside features');

    console.log('0b. Verifying sync_live_fpl.py 2-fixture DGW BPS & Tier 2 captain auto-sub unit checks...');
    execSync(`python3 -c "import sync_live_fpl as s; live={'elements':[{'id':10,'stats':{'minutes':90,'total_points':8,'bonus':0,'bps':35},'explain':[{'fixture':101,'stats':[]}]},{'id':11,'stats':{'minutes':90,'total_points':5,'bonus':0,'bps':28},'explain':[{'fixture':101,'stats':[]}]},{'id':20,'stats':{'minutes':90,'total_points':9,'bonus':0,'bps':40},'explain':[{'fixture':102,'stats':[]}]}]}; fx=[{'id':101,'started':True,'minutes':90,'finished_provisional':False,'finished':False,'stats':[{'identifier':'bps','h':[{'element':10,'value':35}],'a':[{'element':11,'value':28}]}]},{'id':102,'started':True,'minutes':90,'finished_provisional':False,'finished':False,'stats':[{'identifier':'bps','h':[{'element':20,'value':40}],'a':[]}]}]; pts,mins=s.extract_live_points_and_mins(live, fx); assert pts[10]==11 and pts[11]==7 and pts[20]==12 and mins[10]==90, (pts,mins)"`, { cwd: ROOT });
    execSync(`python3 -c "import sync_live_fpl as s; live={'elements':[{'id':10,'stats':{'minutes':180,'total_points':15,'bonus':0,'bps':70},'explain':[{'fixture':101,'stats':[{'identifier':'minutes','value':90},{'identifier':'bps','value':40}]},{'fixture':102,'stats':[{'identifier':'minutes','value':90},{'identifier':'bps','value':30}]}]},{'id':20,'stats':{'minutes':90,'total_points':6,'bonus':0,'bps':35},'explain':[{'fixture':102,'stats':[{'identifier':'minutes','value':90},{'identifier':'bps','value':35}]}]}]}; pts,_=s.extract_live_points_and_mins(live, None); assert pts[10]==20 and pts[20]==9, pts"`, { cwd: ROOT });
    const appJs = fs.readFileSync(path.join(ROOT, 'assets/dashboard-app.js'), 'utf8');
    assert(appJs.includes('is_sub_out') && appJs.includes('is_sub'), 'Minified dashboard-app.js missing Tier 2 auto-sub fields');
    const updPy = fs.readFileSync(path.join(ROOT, 'update_preview.py'), 'utf8');
    const chunkSnippetMatch = updPy.match(/if\s*\(autoSubs\.length\s*>\s*0\)\s*\{[\s\S]*?const vcIdx\s*=\s*starterPicks\.findIndex[\s\S]*?\}\s*\}\s*\}/);
    assert(chunkSnippetMatch, 'Could not locate Tier 2 autoSubs captaincy block in update_preview.py');
    const simFn = new Function('autoSubs', 'starterPicks', 'benchPicks', 'capId', 'vcId', 'capMult', `${chunkSnippetMatch[0]}; return { starterPicks, benchPicks };`);
    const simRes = simFn(
      [{ element_in: 99, element_out: 1 }],
      [{ element: 1, multiplier: 2, is_captain: true, is_vice: false }, { element: 2, multiplier: 1, is_captain: false, is_vice: true }],
      [{ element: 99, multiplier: 0, is_captain: false, is_vice: false }],
      1, 2, 2
    );
    assert(simRes.starterPicks[0].element === 99 && simRes.starterPicks[0].multiplier === 1 && simRes.starterPicks[0].is_captain === false && simRes.starterPicks[0].is_vice === false,
      `Subbed-in player must not inherit captaincy: ${JSON.stringify(simRes.starterPicks[0])}`);
    assert(simRes.starterPicks[1].element === 2 && simRes.starterPicks[1].multiplier === 2 && simRes.starterPicks[1].is_captain === true,
      `Vice-captain must inherit captain multiplier when captain subbed out: ${JSON.stringify(simRes.starterPicks[1])}`);
    const { renderDashboardHtml } = await import(path.join(ROOT, 'workers/admin-dashboard.js'));
    const renderedAdm = renderDashboardHtml({}, {}, {}, {}, 'unit-nonce');
    const qMatch = renderedAdm.match(/const quoteSh = [\s\S]*?;\n/);
    const fMatch = renderedAdm.match(/const fmtPreviewMoney = [\s\S]*?\n      \};/);
    assert(qMatch && fMatch, 'Could not find rendered quoteSh/fmtPreviewMoney in admin-dashboard.js output');
    const admFn = new Function('currency', `${qMatch[0]}\n${fMatch[0]}\nreturn { q: quoteSh("Barley's"), m: fmtPreviewMoney('500', '/ทีม', '/team') };`);
    const admOut = admFn('บาท');
    assert(admOut.q === "'Barley'\\''s'" && admOut.m.en === '500 THB/team' && admOut.m.th === '500 บาท/ทีม',
      `Rendered Admin helper output mismatch: ${JSON.stringify(admOut)}`);
    console.log('  [PASS] 2-fixture DGW provisional bonus, Tier 2 captain auto-sub, & rendered Admin helper unit checks');

    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --file=schema.sql`, { cwd: WORKERS_DIR, stdio: 'pipe' });
    staticServer = await startStaticServer();
    workerProc = spawn('npx', ['wrangler', 'dev', '--local', '--env', 'staging', '--persist-to', persistDir, '--port', String(WORKER_PORT)], {
      cwd: WORKERS_DIR, stdio: ['ignore', 'pipe', 'pipe'],
    });
    workerProc.stdout.on('data', (d) => workerLogs += d.toString());
    workerProc.stderr.on('data', (d) => workerLogs += d.toString());
    await waitForHttp(`${WORKER_BASE}/health`);

    console.log('\n=== 1. P0-P2 Worker API & Token Lifecycle Tests ===');
    const loginRes = await fetch(`${WORKER_BASE}/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: WORKER_BASE },
      body: new URLSearchParams({ passkey: 'staging-local-2026' }).toString(), redirect: 'manual',
    });
    const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const email = `p0p2-${Date.now()}@example.com`;
    const oCreate = await (await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
      body: JSON.stringify({
        league_id: '40700', league_name: 'Init', team_count: 10, email, currency: 'THB', team_tier: 'tier1', lang: 'th', rules_text: 'Initial rules',
      }),
    })).json();
    assert(oCreate.success && oCreate.qr_image_url === '', `Create should omit heavy qr_image_url: ${JSON.stringify(oCreate)}`);

    const oReuse = await (await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
      body: JSON.stringify({
        league_id: '40700', email, currency: 'THB', team_tier: 'tier1', lang: 'th', rules_text: 'Updated Rules v2', line_id: '@updatedLine', existing_token: oCreate.token,
      }),
    })).json();
    assert(oReuse.reused === true && oReuse.qr_image_url === '', 'Order reuse failed');

    const stInitial = await (await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oCreate.order_id)}`, {
      headers: { 'X-Order-Token': oCreate.token },
    })).json();
    assert(stInitial.rules_text === 'Updated Rules v2' && stInitial.customer_line === '@updatedLine', `Reuse did not update rules/line: ${JSON.stringify(stInitial)}`);
    console.log('  [PASS] Order reuse updates mutable fields & omits qr_image_url');

    // Admin list check: customer_pay_url has &api=local on staging & resolves to :8000
    const admOrders = await (await fetch(`${WORKER_BASE}/api/admin/orders`, { headers: { Cookie: adminCookie } })).json();
    const admRow = (admOrders.orders || []).find((x) => x.order_id === oCreate.order_id);
    assert(admRow && admRow.customer_pay_url.startsWith(`${STATIC_BASE}/pay/`) && admRow.customer_pay_url.includes('&api=local'),
      `Admin customer_pay_url staging mismatch: ${admRow?.customer_pay_url}`);

    // Upload slip -> Reject -> Verify reuploadToken works AND avoids :8787!
    const up1 = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
      body: JSON.stringify({ order_id: oCreate.order_id, token: oCreate.token, slip_data_url: tinyPng }),
    });
    assert(up1.status === 200, 'Slip upload 1 failed');

    // Also test ?include_slip=0 skips slip_data_url
    const stNoSlip = await (await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oCreate.order_id)}&include_slip=0`, {
      headers: { 'X-Order-Token': oCreate.token },
    })).json();
    assert(stNoSlip.has_slip === true && stNoSlip.slip_data_url === null, `include_slip=0 failed: ${JSON.stringify(stNoSlip)}`);

    const logsBeforeRej = workerLogs.length;
    const rejRes = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oCreate.order_id, action: 'reject', admin_note: 'Blurry slip check' }),
    });
    assert(rejRes.status === 200, 'Reject failed');
    await sleep(300);

    // Extract reupload URL from staging mock log? Wait: EMAIL_MOCK prints subject/to; check Worker /status via customer original token still read_only: false AND test direct status!
    const stCustAfterRej = await (await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oCreate.order_id)}`, {
      headers: { 'X-Order-Token': oCreate.token },
    })).json();
    assert(stCustAfterRej.status === 'rejected' && stCustAfterRej.read_only === false, 'Original customer token must remain writable');

    // Re-upload via original customer token and check status stays slip_submitted
    const up2 = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
      body: JSON.stringify({ order_id: oCreate.order_id, token: oCreate.token, slip_data_url: tinyPng }),
    });
    assert(up2.status === 200, 'Customer re-upload failed');

    const admData = await (await fetch(`${WORKER_BASE}/api/admin/data`, { headers: { Cookie: adminCookie } })).json();
    assert('archived' in (admData.portfolio?.lifecycle_summary || {}) && typeof admData.config_fetch_warning === 'boolean',
      'Missing archived counter or config_fetch_warning in /api/admin/data');
    assert(admData.sync_wakeup && typeof admData.sync_wakeup.configured === 'boolean' && admData.sync_wakeup.cron === '*/15 * * * *',
      `Missing sync_wakeup summary in /api/admin/data: ${JSON.stringify(admData.sync_wakeup)}`);

    const trgGet = await fetch(`${WORKER_BASE}/api/admin/trigger-sync`, { headers: { Cookie: adminCookie } });
    assert(trgGet.status === 405, `GET /api/admin/trigger-sync must return 405, got ${trgGet.status}`);
    const trgUnauth = await fetch(`${WORKER_BASE}/api/admin/trigger-sync`, { method: 'POST', headers: { Origin: WORKER_BASE } });
    assert(trgUnauth.status === 401, `Unauth POST /api/admin/trigger-sync must return 401, got ${trgUnauth.status}`);
    const trgCsrf = await fetch(`${WORKER_BASE}/api/admin/trigger-sync`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Origin: 'https://evil.example.com', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert(trgCsrf.status === 403, `Evil Origin POST /api/admin/trigger-sync must return 403, got ${trgCsrf.status}`);
    const trgResp = await fetch(`${WORKER_BASE}/api/admin/trigger-sync`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ force_rebuild: true }),
    });
    const trgJson = await trgResp.json().catch(() => null);
    if (!admData.sync_wakeup.configured) {
      assert(trgResp.status === 503 && trgJson && trgJson.reason === 'missing_token',
        `Expected 503 missing_token without GITHUB_DISPATCH_TOKEN, got ${trgResp.status} ${JSON.stringify(trgJson)}`);
    } else {
      assert(trgResp.status === 200 || trgResp.status === 502, `Unexpected status from trigger-sync: ${trgResp.status}`);
    }

    const flushRes = await (await fetch(`${WORKER_BASE}/api/admin/flush-cache`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ gw: 12, leagues: ['139836'] }),
    })).json();
    assert(flushRes.scope === 'current_pop', `flush-cache missing scope: ${JSON.stringify(flushRes)}`);

    // Dedicated order to verify reject -> reuploadToken promotion -> /pay/ reload 200 OK
    const reupOrd = await (await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
      body: JSON.stringify({ league_id: '38491', league_name: 'SmallReup', team_count: 15, email: `reup-${Date.now()}@example.com`, currency: 'THB', team_tier: 'tier1', lang: 'en' }),
    })).json();
    assert(reupOrd.success && reupOrd.order_id, `Create oReup failed: ${JSON.stringify(reupOrd)}`);
    const upRe1 = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST', headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
      body: JSON.stringify({ order_id: reupOrd.order_id, token: reupOrd.token, slip_data_url: tinyPng }),
    });
    assert(upRe1.status === 200, 'oReup initial slip failed');
    const rejReup = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: reupOrd.order_id, action: 'reject', admin_note: 'Test reupload token promotion' }),
    });
    assert(rejReup.status === 200, 'oReup reject failed');
    const reupTok = crypto.randomBytes(24).toString('hex');
    const reupTokHash = crypto.createHash('sha256').update(reupTok).digest('hex');
    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --command="UPDATE league_orders SET reupload_token_hash='${reupTokHash}' WHERE order_id='${reupOrd.order_id}'"`, { cwd: WORKERS_DIR, stdio: 'pipe' });
    const upRe2 = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST', headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
      body: JSON.stringify({ order_id: reupOrd.order_id, token: reupTok, slip_data_url: tinyPng }),
    });
    assert(upRe2.status === 200, `oReup slip upload with reuploadToken failed: ${upRe2.status}`);
    const stAfterReup = await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(reupOrd.order_id)}`, {
      headers: { 'X-Order-Token': reupTok },
    });
    const stAfterReupJson = await stAfterReup.json().catch(() => null);
    assert(stAfterReup.status === 200 && stAfterReupJson?.status === 'slip_submitted',
      `reuploadToken must promote to access_token_hash so /status returns 200 on reload: ${stAfterReup.status} ${JSON.stringify(stAfterReupJson)}`);
    await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: reupOrd.order_id, action: 'delete_test' }),
    });

    // Strict Admin CSP & compiled CSS asset check
    for (const [label, url, hdrs, expStatus] of [['login', `${WORKER_BASE}/admin`, {}, 401], ['admin', `${WORKER_BASE}/admin`, { Cookie: adminCookie }, 200]]) {
      const rHtml = await fetch(url, { headers: hdrs });
      const csp = rHtml.headers.get('content-security-policy') || '';
      const bodyTxt = await rHtml.text();
      assert(rHtml.status === expStatus, `${label} HTTP ${rHtml.status} (expected ${expStatus})`);
      const scriptSrc = (csp.match(/script-src\s+([^;]+)/i) || ['', ''])[1];
      assert(scriptSrc.includes("'self'") && scriptSrc.includes("'nonce-") && !scriptSrc.includes("'unsafe-inline'") && !csp.includes('cdn.tailwindcss.com'),
        `${label} CSP failed strict nonce check: ${csp}`);
      assert(!bodyTxt.includes('cdn.tailwindcss.com') && bodyTxt.includes('/admin/styles.css?v='),
        `${label} HTML still references tailwind CDN or misses compiled CSS`);
    }
    const rCss = await fetch(`${WORKER_BASE}/admin/styles.css`);
    assert(rCss.status === 200 && (rCss.headers.get('content-type') || '').includes('text/css'),
      `/admin/styles.css HTTP ${rCss.status} ${rCss.headers.get('content-type')}`);
    console.log('  [PASS] Rejection lifecycle, reuploadToken promotion, Admin strict CSP/CSS, archived lifecycle, & flush-cache');

    // Phase P0 Security & Data Integrity Assertions
    // 1) POST /logout revokes admin cookie server-side in D1 admin_sessions
    const tempLoginResp = await fetch(`${WORKER_BASE}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: WORKER_BASE, 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.89' },
      body: new URLSearchParams({ passkey: 'staging-local-2026' }).toString(),
    });
    assert(tempLoginResp.status === 302 || tempLoginResp.status === 200, `temp login failed: ${tempLoginResp.status}`);
    const tempCookie = (tempLoginResp.headers.get('set-cookie') || '').split(';')[0];
    assert(tempCookie && tempCookie.includes('='), 'temp login did not issue session cookie');
    const rPreLogout = await fetch(`${WORKER_BASE}/api/admin/metrics`, { headers: { Cookie: tempCookie } });
    assert(rPreLogout.status === 200, `temp cookie must be active before logout, got ${rPreLogout.status}`);
    const rLogout = await fetch(`${WORKER_BASE}/logout`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: WORKER_BASE, Cookie: tempCookie },
    });
    assert(rLogout.status === 302 || rLogout.status === 200, `logout unexpected status: ${rLogout.status}`);
    const rPostLogout = await fetch(`${WORKER_BASE}/api/admin/metrics`, { headers: { Cookie: tempCookie } });
    assert(rPostLogout.status === 401, `revoked admin cookie must return 401, got ${rPostLogout.status}`);

    // 2) POST /api/public/orders with non-existent League ID 999999999 rejects with 400 (if upstream FPL reachable)
    const rFakeOrd = await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.88' },
      body: JSON.stringify({ league_id: '999999999', email: 'fakeleague@example.com', currency: 'THB', team_tier: 'tier1', lang: 'en' }),
    });
    assert(rFakeOrd.status === 400, `Expected 400 for fake league ID 999999999, got ${rFakeOrd.status}`);

    // 3) GET /api/public/orders/status must NOT expose Access-Control-Allow-Origin: *
    const rStCors = await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oCreate.order_id)}`, {
      headers: { Origin: 'https://evil.example.com', 'X-Order-Token': oCreate.token },
    });
    assert(rStCors.headers.get('access-control-allow-origin') !== '*', 'orders/status must not return wildcard ACAO');

    // 4) POST /api/telemetry/event with spoofed github.io Origin returns 403
    const rEvilTelem = await fetch(`${WORKER_BASE}/api/telemetry/event`, {
      method: 'POST',
      headers: { Origin: 'https://evil.github.io', 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'page_view', league_id: '40700' }),
    });
    assert(rEvilTelem.status === 403, `Expected 403 for https://evil.github.io telemetry origin, got ${rEvilTelem.status}`);

    // 5) Repaired Tier 2 history check: league 139836 gw1.json entry 1149831 has prev_total === 0 and points !== 84
    const gw1_139836 = JSON.parse(fs.readFileSync(`${ROOT}/data/leagues/139836/gw1.json`, 'utf8'));
    const raw1149831 = (gw1_139836.results || []).find((t) =>
      String(Array.isArray(t) ? t[0] : (t && t.entry_id)) === '1149831'
    );
    const t1149831 = Array.isArray(raw1149831)
      ? { entry_id: raw1149831[0], points: raw1149831[5], prev_total: raw1149831[10] }
      : raw1149831;
    assert(t1149831 && t1149831.prev_total === 0 && t1149831.points !== 84,
      `139836 GW1 entry 1149831 corruption check failed: ${JSON.stringify(t1149831)}`);
    console.log('  [PASS] Phase P0 security & Tier 2 history assertions passed');

    // Phase P1 Reliability, Pagination, Hygiene & Live API Assertions
    const rOrdPg = await (await fetch(`${WORKER_BASE}/api/admin/orders?limit=1&offset=0&q=${encodeURIComponent(oCreate.order_id)}`, {
      headers: { Cookie: adminCookie },
    })).json();
    assert(rOrdPg.success && rOrdPg.pagination && rOrdPg.pagination.limit === 1 && rOrdPg.pagination.offset === 0
      && rOrdPg.pagination.total >= 1 && rOrdPg.orders.length === 1 && rOrdPg.orders[0].order_id === oCreate.order_id,
      `Orders pagination/search failed: ${JSON.stringify(rOrdPg)}`);
    assert(rOrdPg.launch_readiness
      && typeof rOrdPg.launch_readiness.session_secret_dedicated === 'boolean'
      && typeof rOrdPg.launch_readiness.email_resend_ready === 'boolean'
      && typeof rOrdPg.launch_readiness.admin_notify_email_set === 'boolean'
      && typeof rOrdPg.launch_readiness.payment_mode === 'string'
      && typeof rOrdPg.launch_readiness.r2_slips_bound === 'boolean'
      && typeof rOrdPg.launch_readiness.turnstile_backend_ready === 'boolean'
      && typeof rOrdPg.launch_readiness.github_dispatch_ready === 'boolean',
      `launch_readiness contract failed: ${JSON.stringify(rOrdPg.launch_readiness)}`);

    const rLive12 = await fetch(`${WORKER_BASE}/live?event=12&slim=1`);
    if (rLive12.status === 200) {
      const live12Json = await rLive12.json();
      assert(typeof live12Json.all_finished_provisional === 'boolean'
        && typeof live12Json.all_finished_official === 'boolean'
        && typeof live12Json.data_checked === 'boolean',
        `/live must expose all_finished_provisional, all_finished_official, data_checked: ${JSON.stringify(Object.keys(live12Json))}`);
    }
    execSync(`python3 -c "import onboard_league as o; cfg=o.build_league_entry('999998','PgTest','PgTest',1,'standard','active','private_999998','private','weekly',300,[],False,billing_note='secret-note'); assert 'billing_note' not in cfg, cfg"`, { cwd: ROOT });
    execSync(`python3 -c "import sync_live_fpl as s; assert hasattr(s, '_fpl_backoff_until') and callable(s.get_gw_fixtures_cached)"`, { cwd: ROOT });
    const wrToml = fs.readFileSync(path.join(WORKERS_DIR, 'wrangler.toml'), 'utf8');
    assert(wrToml.includes('[triggers]') && wrToml.includes('"*/15 * * * *"') && (wrToml.includes('"7 20 * * *"') || wrToml.includes('"0 20 * * *"')), 'wrangler.toml missing cron triggers');
    console.log('  [PASS] Phase P1 Orders pagination/search, /live official/provisional split, cron, & billing_note hygiene');

    // Phase P2 1-Season Retention, Dynamic Season, Split/Postponed/Collision Prediction Checks & Isolated Rollover Test
    const multiData = JSON.parse(fs.readFileSync(path.join(ROOT, 'multi_fpl_data.json'), 'utf8'));
    assert(multiData.season === '2026/27', `multi_fpl_data.json missing season 2026/27: ${multiData.season}`);
    const gw1_139836_slim = multiData.leagues?.['139836']?.gameweeks?.['1']?.results || [];
    assert(gw1_139836_slim.length === 0, `multi_fpl_data.json Tier 2 GW1 results must be stripped (got ${gw1_139836_slim.length})`);
    assert((gw1_139836.results || []).length > 0 && gw1_139836.season === '2026/27', `data/leagues/139836/gw1.json missing results/season: ${gw1_139836.season}`);

    execSync(`python3 -c "import sync_live_fpl as s; assert s.derive_season_from_events([{'deadline_time':'2027-08-14T17:30:00Z'}])=='2027/28'; import parse_shi62_special as sh; assert sh.format_match_title('ARS -0.5/1 v CHE')=='ARS (-0.5/1) vs CHE', sh.format_match_title('ARS -0.5/1 v CHE'); import fpl_prediction_settlement as fp; fx=fp.resolve_fixture_for_match({(13,'ARS','CHE'):[{'id':1,'home':'ARS','away':'CHE','started':False,'finished':False,'kickoff_time':None,'home_score':None,'away_score':None,'postponed':True}]}, 13, 'ARS', 'CHE'); assert fx and fx.get('postponed') is True and fx.get('done') is False, fx; import parse_bramann_games as bg; assert bg.resolve_livescore_team('M.', 'MCI vs MUN', 1)['code']=='mci' and bg.resolve_livescore_team('M.', 'MCI vs MUN', 2)['code']=='mun'; p,_,st=bg.calculate_bramann_payouts([{'name':'A','legs':1}],[{'name':'B','legs':1}],None); assert st=='pending' and p['A']['status']=='pending'"`, { cwd: ROOT });

    // Isolated /tmp rollover_season.py --execute --keep-seasons 1 test (never touches real repo files)
    const tmpRolloverDir = `/tmp/test_rollover_${Date.now()}`;
    try {
      fs.mkdirSync(path.join(tmpRolloverDir, 'data/leagues/40700'), { recursive: true });
      fs.mkdirSync(path.join(tmpRolloverDir, 'archives/seasons/2025-26'), { recursive: true });
      fs.writeFileSync(path.join(tmpRolloverDir, 'archives/seasons/2025-26/season_snapshot.tar.gz'), 'old');
      fs.writeFileSync(path.join(tmpRolloverDir, 'multi_fpl_data.json'), JSON.stringify({ season: '2026/27', max_gw: 38, leagues: {} }));
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/leagues/40700/gw1.json'), '{}');
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/fixtures_results.json'), '{}');
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/radar.json'), '{}');
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/transfer_suggestions.json'), '{}');
      execSync(`python3 "${path.join(ROOT, 'rollover_season.py')}" --base-dir "${tmpRolloverDir}" --execute --keep-seasons 1`, { cwd: ROOT });
      assert(fs.existsSync(path.join(tmpRolloverDir, 'archives/seasons/2026-27/season_snapshot.tar.gz')), 'Rollover did not create 2026-27 archive');
      assert(!fs.existsSync(path.join(tmpRolloverDir, 'archives/seasons/2025-26')), 'Rollover did not prune older 2025-26 archive with keep-seasons=1');
      assert(!fs.existsSync(path.join(tmpRolloverDir, 'data/leagues/40700')), 'Rollover did not reset data/leagues/40700');
      const rolledMeta = JSON.parse(fs.readFileSync(path.join(tmpRolloverDir, 'multi_fpl_data.json'), 'utf8'));
      assert(rolledMeta.season === '2027/28' && rolledMeta.max_gw === 0 && rolledMeta.season_finished === false && Object.keys(rolledMeta.leagues || {}).length === 0, `Unexpected rolled metadata: ${JSON.stringify(rolledMeta)}`);
    } finally {
      fs.rmSync(tmpRolloverDir, { recursive: true, force: true });
    }
    console.log('  [PASS] Phase P2 season split, dynamic season/edge cases & isolated rollover_season.py test');

    // Keep one slip_submitted order oCreate for Chrome Admin UI checks, delete in finally!
    console.log('\n=== 2. 4-Device Headless Chrome CDP P0-P2 Checks ===');
    chromeProc = spawn(CHROME_BIN, [
      '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank',
    ], { stdio: 'ignore' });
    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    cdp = new CDP(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    for (const dev of DEVICES) {
      console.log(`\n--- Device: ${dev.name} ---`);
      await setDevice(cdp, dev, [{ name: 'prefers-color-scheme', value: 'dark' }]);

      // 2a. OS Dark Mode consistency on fresh storage across /, /40700/, /404.html, /pay/
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/?api=local` });
      await sleep(900);
      await cdp.eval(`localStorage.clear();`);
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/?api=local` });
      await sleep(900);
      const landDark = await cdp.eval(`return document.documentElement.classList.contains('dark');`);
      const tsState = await cdp.eval(`
        const wrap = document.getElementById('order-turnstile-wrap');
        return {
          exists: Boolean(wrap),
          hidden: Boolean(wrap && wrap.classList.contains('hidden')),
          scriptLoaded: Boolean(document.getElementById('cf-turnstile-script')),
        };
      `);
      assert(tsState.exists && tsState.hidden && !tsState.scriptLoaded,
        `Turnstile wrap must remain hidden with 0 script requests when unconfigured (${dev.name}): ${JSON.stringify(tsState)}`);
      await checkOverflow(cdp, `Landing OS Dark (${dev.name})`);

      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/404.html?api=local` });
      await sleep(600);
      const c404 = await cdp.eval(`return { dark: document.documentElement.classList.contains('dark'), devApi: sessionStorage.getItem('fpl_dev_api_base') };`);
      assert(c404.dark === true && c404.devApi === 'http://127.0.0.1:8787', `404 OS dark or api persist failed: ${JSON.stringify(c404)}`);
      await checkOverflow(cdp, `404 (${dev.name})`);

      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/pay/?order=${encodeURIComponent(oCreate.order_id)}&token=${encodeURIComponent(oCreate.token)}` });
      await sleep(1000);
      const payDark = await cdp.eval(`return { dark: document.documentElement.classList.contains('dark'), valid: !document.getElementById('pay-content')?.classList.contains('hidden') };`);
      assert(landDark === true && payDark.dark === true && payDark.valid === true, `OS Dark parity failed: land=${landDark}, pay=${JSON.stringify(payDark)}`);
      await checkOverflow(cdp, `/pay (${dev.name})`);

      // 2b. Fresh /40700/ tab telemetry check + defer attribute check
      cdp.beacons = [];
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/40700/?api=local` });
      await sleep(2300);
      const d407 = await cdp.eval(`
        const scr = document.querySelector('script[src*="dashboard-app.js"]');
        return { dark: document.documentElement.classList.contains('dark'), hasDefer: Boolean(scr && scr.hasAttribute('defer')) };
      `);
      assert(d407.dark === true && d407.hasDefer === true, `/40700/ dark/defer check failed: ${JSON.stringify(d407)}`);
      const dynSchedule = await cdp.eval(`
        if (!window.app) return { ok: false, reason: 'no app' };
        const orig = window.app.config ? window.app.config.monthly_schedule : undefined;
        if (window.app.config) delete window.app.config.monthly_schedule;
        const sched = window.app.getMonthlySchedule ? window.app.getMonthlySchedule() : [];
        if (window.app.config && orig !== undefined) window.app.config.monthly_schedule = orig;
        return { ok: Array.isArray(sched) && sched.length >= 10 && sched[0].gws?.includes(1) && sched[sched.length - 1].gws?.includes(38), len: sched.length };
      `);
      assert(dynSchedule.ok === true, `Dynamic getMonthlySchedule() failed on /40700/: ${JSON.stringify(dynSchedule)}`);
      await checkOverflow(cdp, `/40700 (${dev.name})`);

      // Navigate away to flush initial dwell_time (must NOT contain tabs['gameweek-view']: 3!)
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/preview.html?api=local` });
      await sleep(1500);
      const dwellInit = cdp.beacons.map((b) => JSON.parse(b)).find((x) => x.type === 'dwell_time' && x.league_id === '40700');
      assert(!dwellInit || !dwellInit.tabs || !dwellInit.tabs['gameweek-view'], `False initial tab count detected: ${JSON.stringify(dwellInit)}`);

      // 2c. preview.html switchLeague -> keeps /preview.html?..., loads hydrated 675290 rules, Back restores prior league
      const prevBef = await cdp.eval(`return window.app?.activeLeagueId;`);
      await cdp.eval(`await window.app.switchLeague('675290');`);
      await sleep(1000);
      const prevAft = await cdp.eval(`
        window.app.switchTab('rules-view', false, false, true);
        return {
          path: location.pathname,
          href: location.href,
          lid: window.app?.activeLeagueId,
          rulesLen: (window.app?.config?.rules_cards || []).length
        };
      `);
      assert(prevAft.path.endsWith('/preview.html') && prevAft.lid === '675290' && prevAft.rulesLen > 0,
        `preview switchLeague/hydrated rules failed: ${JSON.stringify(prevAft)}`);
      await checkOverflow(cdp, `/preview 675290 rules (${dev.name})`);

      await cdp.eval(`history.back();`);
      await sleep(900);
      const prevBack = await cdp.eval(`return { path: location.pathname, lid: window.app?.activeLeagueId };`);
      assert(prevBack.path.endsWith('/preview.html') && prevBack.lid === prevBef, `preview Back did not restore ${prevBef}: ${JSON.stringify(prevBack)}`);

      // 2d. Admin Portal boot (1 orders call!), archived pill, filtered verify_payment keeps panel open & delete disabled, D1 note survives lang toggle!
      await cdp.send('Network.clearBrowserCookies');
      await cdp.send('Page.navigate', { url: `${WORKER_BASE}/admin` });
      await sleep(700);
      cdp.requests = [];
      await cdp.eval(`document.getElementById('tokenInput').value = 'staging-local-2026'; document.querySelector('form[action="/login"]').submit();`);
      await sleep(2400);
      const bootOrderCalls = cdp.requests.filter((u) => u.includes('/api/admin/orders')).length;
      assert(bootOrderCalls === 1, `Expected 1 /api/admin/orders call on Admin boot, got ${bootOrderCalls}`);
      const hasOrdP1Ui = await cdp.eval(`
        const pills = document.querySelectorAll('#ordersReadinessStrip span').length;
        return {
          ordUi: Boolean(document.getElementById('ordSearchInput')) && Boolean(document.getElementById('ordersPaginationBar')),
          readinessPills: pills,
        };
      `);
      assert(hasOrdP1Ui.ordUi === true && hasOrdP1Ui.readinessPills === 7,
        `Admin Orders search/pagination/readiness DOM mismatch on ${dev.name}: ${JSON.stringify(hasOrdP1Ui)}`);
      await checkOverflow(cdp, `Admin Portal (${dev.name})`);

      if (dev.name === 'Desktop 1440px') {
        const admState = await cdp.eval(`
          const hasArchPill = Boolean(document.querySelector('[data-portfolio-filter="archived"]'));
          // Test filtered verify_payment on oCreate (slip_submitted -> paid)
          document.querySelector('[data-order-filter="slip_submitted"]')?.click();
          await new Promise(r => setTimeout(r, 700));
          const row = Array.from(document.querySelectorAll('#ordersTableBody tr')).find(tr => tr.textContent.includes(${JSON.stringify(oCreate.order_id)}));
          row?.querySelector('[data-inspect-order]')?.click();
          await new Promise(r => setTimeout(r, 500));
          await submitOrderAction('verify_payment');
          await new Promise(r => setTimeout(r, 700));
          const panelStillOpen = !document.getElementById('orderDetailPanel')?.classList.contains('hidden');
          const delUnpaidStillDisabled = document.getElementById('btnOrdDeleteUnpaid')?.disabled;

          // Test D1 note persists after TH -> EN toggle
          openLifecycleActionPanel('40700');
          await new Promise(r => setTimeout(r, 200));
          const ni = document.getElementById('lcNoteInput');
          if (ni) {
            ni.value = 'P0P2_NOTE_CHECK';
            await saveLeagueNoteToD1();
            await new Promise(r => setTimeout(r, 500));
          }
          setLanguage('en');
          await new Promise(r => setTimeout(r, 400));
          const noteAfterLang = Boolean(
            document.getElementById('lcPanelBillingNote')?.textContent?.includes('P0P2_NOTE_CHECK') &&
            document.getElementById('lcNoteInput')?.value === 'P0P2_NOTE_CHECK'
          );
          setLanguage('th');
          const helpersOk = Boolean(
            typeof parseOrderUtcDate === 'function' && parseOrderUtcDate('2026-12-01 10:00:00')?.toISOString() === '2026-12-01T10:00:00.000Z'
          );
          return { hasArchPill, panelStillOpen, delUnpaidStillDisabled, noteAfterLang, helpersOk };
        `);
        assert(admState.hasArchPill && admState.panelStillOpen && admState.delUnpaidStillDisabled && admState.noteAfterLang && admState.helpersOk,
          `Admin UI invariants failed: ${JSON.stringify(admState)}`);
      }

      assert(cdp.errors.length === 0, `CDP console/runtime errors (${dev.name}): ${cdp.errors.join('; ')}`);
      cdp.errors = [];
      console.log(`  [PASS] All P0-P2 checks passed on ${dev.name}`);
    }

    await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oCreate.order_id, action: 'delete_test' }),
    });
    console.log('\nALL P0-P2 CROSS-SURFACE & 4-DEVICE CDP CHECKS PASSED!');
  } catch (err) {
    console.error('\nP0-P2 VERIFICATION FAILED:', err);
    if (workerLogs) console.error('\n--- Recent Worker Logs ---\n' + workerLogs.slice(-1200));
    process.exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) { chromeProc.kill('SIGTERM'); await sleep(300); }
    if (workerProc) workerProc.kill('SIGTERM');
    if (staticServer) staticServer.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

main();
