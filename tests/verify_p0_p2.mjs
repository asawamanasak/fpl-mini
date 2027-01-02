import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { CONFIG, SEASON, MAX_GW } from './fixtures/season_data.mjs';
import { adminKey, assertPortsFree } from './fixtures/local_worker.mjs';
import { startMockUpstream, MOCKED_WORKER_ARGS, OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS_DIR = path.join(ROOT, 'workers');
const STATIC_PORT = 8000;
const WORKER_PORT = 8787;
const CDP_PORT = 9239;
const STATIC_BASE = `http://127.0.0.1:${STATIC_PORT}`;
// Leagues of 30 teams or fewer that only exist in the mock: demo leagues cannot be ordered
const ORDER_LEAGUE = '900021';
const REUP_LEAGUE = '300007';
const GRACE_LEAGUE = '500011';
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
  let workerProc, chromeProc, cdp, staticServer, mock;
  let workerLogs = '';

  try {
    console.log('0. Verifying onboard_league.py Cup prize schema, --params-json parser, & Showcase Guard/Removal...');
    execSync(`python3 -c "import argparse, onboard_league as o; cfg=o.build_league_entry('999999','CupTest','CupTest',1,'standard','active','private_999999','private','weekly',300,[],False,cup_prize_raw='1000/500'); assert cfg['features'].get('cup_champion_prize')=='1,000 THB' and cfg['features'].get('cup_runner_up_prize')=='500 THB' and 'cup_champion_prize' not in cfg, cfg; ns=argparse.Namespace(league_id='',tier=1,plan=None,prize_model='weekly',currency='THB',weekly_prize=300,monthly_champ=600,monthly_runner=400,penalty_tiers='',entry_fee='',total_pool='',season_prizes='',cup_prize='',no_cup=False,non_prize_teams='',tenant_group='',visibility=None,status=None,expires_at=None,short_name='',league_name='',overwrite=False); o.apply_params_json(ns, {'league_id':'77777','prize_model':'custom','monthly_champ':800,'has_cup':False,'non_prize_teams':[111,222]}); assert ns.league_id=='77777' and ns.prize_model=='standard' and ns.monthly_champ==800 and ns.no_cup is True and ns.non_prize_teams=='111,222', vars(ns)"`, { cwd: ROOT });

    const tmpOnbDir = `/tmp/test_onboard_guard_${Date.now()}`;
    try {
      fs.mkdirSync(path.join(tmpOnbDir, 'config'), { recursive: true });
      fs.mkdirSync(path.join(tmpOnbDir, '40700'), { recursive: true });
      fs.mkdirSync(path.join(tmpOnbDir, 'data', 'leagues'), { recursive: true });
      fs.writeFileSync(path.join(tmpOnbDir, 'config', 'leagues_config.json'), JSON.stringify({
        '40700': { id: 40700, name: 'Demo Flagship', visibility: 'showcase', status: 'active', is_default: true },
        '675290': { id: 675290, name: 'Demo Two', visibility: 'showcase', status: 'active' },
      }));
      fs.writeFileSync(path.join(tmpOnbDir, 'multi_fpl_data.json'), JSON.stringify({
        season: '2026/27', league_order: ['40700', '675290'], leagues: { '40700': { id: 40700 }, '675290': { id: 675290 } },
      }));
      fs.writeFileSync(path.join(tmpOnbDir, '40700', 'index.html'), '<html></html>');
      fs.writeFileSync(path.join(tmpOnbDir, 'data', 'leagues', '40700.json'), '{}');
      fs.writeFileSync(path.join(tmpOnbDir, 'data', 'cup_opponents_40700.json'), '{}');

      let blockedOverwrite = false;
      try {
        execSync(`python3 "${path.join(ROOT, 'onboard_league.py')}" --base-dir "${tmpOnbDir}" --league-id 40700 --overwrite --skip-fpl-check --skip-sync --skip-build`, { cwd: ROOT, stdio: 'pipe' });
      } catch (e) {
        blockedOverwrite = e.status !== 0;
      }
      assert(blockedOverwrite, 'onboard_league.py must block overwriting showcase league without --allow-showcase-write');

      execSync(`python3 -c "import onboard_league as o; denied=False\ntry:\n o.remove_league_from_workspace('${tmpOnbDir}', '40700', allow_showcase=False, skip_build=True)\nexcept PermissionError:\n denied=True\nassert denied, 'remove_league_from_workspace must raise PermissionError without allow_showcase=True'; res=o.remove_league_from_workspace('${tmpOnbDir}', '40700', allow_showcase=True, skip_build=True); assert res['removed_id']=='40700' and res['new_default_id']=='675290', res"`, { cwd: ROOT });
      assert(!fs.existsSync(path.join(tmpOnbDir, '40700')), '40700 dir must be deleted');
      assert(!fs.existsSync(path.join(tmpOnbDir, 'data', 'leagues', '40700.json')), 'data/leagues/40700.json must be deleted');
      assert(!fs.existsSync(path.join(tmpOnbDir, 'data', 'cup_opponents_40700.json')), 'cup_opponents_40700.json must be deleted');
      const remCfg = JSON.parse(fs.readFileSync(path.join(tmpOnbDir, 'config', 'leagues_config.json'), 'utf8'));
      const remMaster = JSON.parse(fs.readFileSync(path.join(tmpOnbDir, 'multi_fpl_data.json'), 'utf8'));
      assert(!remCfg['40700'] && remCfg['675290']?.is_default === true, `Default promotion failed: ${JSON.stringify(remCfg)}`);
      assert(!remMaster.leagues['40700'] && !remMaster.league_order.includes('40700'), 'multi_fpl_data.json still contains removed league 40700');
    } finally {
      fs.rmSync(tmpOnbDir, { recursive: true, force: true });
    }
    console.log('  [PASS] onboard_league.py Cup schema, --params-json, Showcase Protection Guard & safe removal');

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
    // This repo is public: the onboarding form must never hand out a command that writes a customer league into it
    assert(!renderedAdm.includes('onbOutCli') && !renderedAdm.includes('--tenant-group'),
      'The onboarding form must not build a local onboard_league.py command');
    assert(renderedAdm.includes('function setBtnDisabled(id, isDisabled)') && renderedAdm.indexOf('function setBtnDisabled(id, isDisabled)') < renderedAdm.indexOf('function syncOrderActionButtons('),
      'setBtnDisabled must be hoisted to top-level scope above syncOrderActionButtons so launchCloudAutoOnboard never throws ReferenceError');

    const workerJs = fs.readFileSync(path.join(WORKERS_DIR, 'fpl-live-worker.js'), 'utf8');
    const svStart = workerJs.indexOf('function sanitizeOrderRulesStructured(');
    const svEnd = workerJs.indexOf('\nasync function verifySlipWithProvider(');
    assert(svStart !== -1 && svEnd > svStart, 'Could not locate pure slip/rules helpers in fpl-live-worker.js');
    const svFactory = new Function(`${workerJs.slice(svStart, svEnd)}; return { sanitizeOrderRulesStructured, doesReceiverNameMatch, parseSlipProviderResponse };`);
    const { sanitizeOrderRulesStructured, doesReceiverNameMatch, parseSlipProviderResponse } = svFactory();
    const cleanRule = sanitizeOrderRulesStructured({ prize_model: 'monthly', monthly_champ: '800', monthly_runner: 200, has_cup: false, entry_fee: '500' });
    assert(cleanRule.prize_model === 'monthly' && cleanRule.monthly_champ === 800 && cleanRule.has_cup === false && cleanRule.entry_fee === '500', `sanitizeOrderRulesStructured mismatch: ${JSON.stringify(cleanRule)}`);
    assert(doesReceiverNameMatch('นายสมชาย ใจดี', 'SOMCHAI JAIDEE') === false && doesReceiverNameMatch('นายสมชาย ใจดี', 'สมชาย ใจดี') === true, 'doesReceiverNameMatch check failed');
    assert(doesReceiverNameMatch('FPLSaWaDiKa', 'นายใครก็ได้') === false && doesReceiverNameMatch('นายสมชาย ใจดี', 'ส') === false, 'doesReceiverNameMatch must reject placeholders and 1-char reverse substrings');
    const pOkSlipOk = parseSlipProviderResponse('slipok', true, { success: true, data: { amount: 500.21, transRef: 'REF001', receiver: { displayName: 'นายสมชาย ใจดี' } } }, 500.21, 'นายสมชาย ใจดี');
    const pNoCfgRecv = parseSlipProviderResponse('slipok', true, { success: true, data: { amount: 500.21, transRef: 'REF004', receiver: { displayName: 'นายสมชาย ใจดี' } } }, 500.21, '');
    const pMissingApiRecv = parseSlipProviderResponse('slipok', true, { success: true, data: { amount: 500.21, transRef: 'REF005' } }, 500.21, 'นายสมชาย ใจดี');
    const pStaleSlip = parseSlipProviderResponse('slipok', true, { success: true, data: { amount: 500.21, transRef: 'REF006', transTimestamp: '2025-01-01T00:00:00Z', receiver: { displayName: 'นายสมชาย ใจดี' } } }, 500.21, 'นายสมชาย ใจดี', '2026-12-28T10:00:00Z');
    const pBadAmt = parseSlipProviderResponse('easyslip', true, { status: 200, data: { amount: { amount: 500.00 }, transRef: 'REF002' } }, 500.21, 'นายสมชาย ใจดี');
    const pBadRecv = parseSlipProviderResponse('slip2go', true, { code: '200000', data: { amount: 500.21, referenceId: 'REF003', receiver: { account: { name: 'คนอื่น ไม่ใช่' } } } }, 500.21, 'สมชาย ใจดี');
    const pBadQr = parseSlipProviderResponse('slipok', false, { code: 1007 }, 500.21, 'นายสมชาย ใจดี');
    const pDown = parseSlipProviderResponse('slip2go', false, null, 500.21, 'นายสมชาย ใจดี');
    assert(pOkSlipOk.outcome === 'verified' && pOkSlipOk.transRef === 'REF001', `slipok verify failed: ${JSON.stringify(pOkSlipOk)}`);
    assert(pNoCfgRecv.outcome === 'fallback_manual' && pNoCfgRecv.reason === 'missing_receiver_verification', `missing expected receiver must fallback manual: ${JSON.stringify(pNoCfgRecv)}`);
    assert(pMissingApiRecv.outcome === 'fallback_manual' && pMissingApiRecv.reason === 'missing_receiver_verification', `missing API receiver must fallback manual: ${JSON.stringify(pMissingApiRecv)}`);
    assert(pStaleSlip.outcome === 'fallback_manual' && pStaleSlip.reason === 'slip_timestamp_out_of_range', `stale slip timestamp must wait for the admin: ${JSON.stringify(pStaleSlip)}`);
    assert(pBadAmt.outcome === 'rejected_api' && pBadAmt.code === 'amount_mismatch', `easyslip mismatch failed: ${JSON.stringify(pBadAmt)}`);
    assert(pBadRecv.outcome === 'fallback_manual' && pBadRecv.reason === 'receiver_mismatch', `slip2go receiver mismatch must wait for the admin: ${JSON.stringify(pBadRecv)}`);
    assert(pBadQr.outcome === 'rejected_api' && pBadQr.code === 'slipok_1007', `slipok bad QR failed: ${JSON.stringify(pBadQr)}`);
    assert(pDown.outcome === 'fallback_manual', `downstream fallback failed: ${JSON.stringify(pDown)}`);
    console.log('  [PASS] 2-fixture DGW, Tier 2 captain auto-sub, Slip Verification (slipok/easyslip/slip2go), & Admin helper checks');

    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --file=schema.sql`, { cwd: WORKERS_DIR, stdio: 'pipe' });
    await assertPortsFree(STATIC_PORT, WORKER_PORT);
    staticServer = await startStaticServer();
    mock = await startMockUpstream();
    workerProc = spawn('npx', ['wrangler', 'dev', ...MOCKED_WORKER_ARGS, '--local', '--env', 'staging', '--persist-to', persistDir, '--port', String(WORKER_PORT),
      '--var', 'GITHUB_DISPATCH_TOKEN:'], { // no token, also on a computer that has one; verify_worker_api.mjs tests with one
      cwd: WORKERS_DIR, stdio: ['ignore', 'pipe', 'pipe'],
    });
    workerProc.stdout.on('data', (d) => workerLogs += d.toString());
    workerProc.stderr.on('data', (d) => workerLogs += d.toString());
    await waitForHttp(`${WORKER_BASE}/health`);

    console.log('\n=== 1. P0-P2 Worker API & Token Lifecycle Tests ===');
    const loginRes = await fetch(`${WORKER_BASE}/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: WORKER_BASE },
      body: new URLSearchParams({ passkey: adminKey() }).toString(), redirect: 'manual',
    });
    const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const email = `p0p2-${Date.now()}@example.com`;
    const showcaseTry = await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.20' },
      body: JSON.stringify({ league_id: '40700', email, currency: 'THB', team_tier: 'tier1', lang: 'en' }),
    });
    const showcaseTryJson = await showcaseTry.json().catch(() => null);
    assert(showcaseTry.status === 409 && showcaseTryJson?.code === 'showcase_league' && /demo/i.test(showcaseTryJson.error),
      `Demo league 40700 must be refused at order time: ${showcaseTry.status} ${JSON.stringify(showcaseTryJson)}`);

    const oCreate = await (await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
      body: JSON.stringify({
        league_id: ORDER_LEAGUE, league_name: 'Init', team_count: 10, email, currency: 'THB', team_tier: 'tier1', lang: 'th', rules_text: 'Initial rules',
      }),
    })).json();
    assert(oCreate.success && oCreate.qr_image_url === '', `Create should omit heavy qr_image_url: ${JSON.stringify(oCreate)}`);

    const oReuse = await (await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
      body: JSON.stringify({
        league_id: ORDER_LEAGUE,
        email,
        currency: 'THB',
        team_tier: 'tier1',
        lang: 'th',
        rules_text: 'Updated Rules v2',
        rules_structured: { prize_model: 'monthly', monthly_champ: 800, monthly_runner: 200, entry_fee: '500', has_cup: false, season_prizes: '1st:5000' },
        line_id: '@updatedLine',
        existing_token: oCreate.token,
      }),
    })).json();
    assert(oReuse.reused === true && oReuse.qr_image_url === '', 'Order reuse failed');

    const stInitial = await (await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(oCreate.order_id)}`, {
      headers: { 'X-Order-Token': oCreate.token },
    })).json();
    assert(stInitial.rules_text === 'Updated Rules v2' && stInitial.customer_line === '@updatedLine', `Reuse did not update rules/line: ${JSON.stringify(stInitial)}`);
    console.log('  [PASS] Order reuse updates mutable fields & omits qr_image_url');

    // Admin list check: customer_pay_url has &api=local on staging & resolves to :8000 & exposes structured rules
    const admOrders = await (await fetch(`${WORKER_BASE}/api/admin/orders`, { headers: { Cookie: adminCookie } })).json();
    const admRow = (admOrders.orders || []).find((x) => x.order_id === oCreate.order_id);
    assert(admRow && admRow.customer_pay_url.startsWith(`${STATIC_BASE}/pay/`) && admRow.customer_pay_url.includes('&api=local')
      && admRow.rules_structured && admRow.rules_structured.prize_model === 'monthly'
      && admRow.rules_structured.monthly_champ === 800 && admRow.rules_structured.has_cup === false,
      `Admin customer_pay_url or rules_structured mismatch: ${JSON.stringify(admRow)}`);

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
    assert(admData.sync_wakeup.configured === false && trgResp.status === 503 && trgJson && trgJson.reason === 'missing_token',
      `Expected 503 missing_token without GITHUB_DISPATCH_TOKEN, got ${trgResp.status} ${JSON.stringify(trgJson)}`);

    const flushRes = await (await fetch(`${WORKER_BASE}/api/admin/flush-cache`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ gw: 12, leagues: ['139836'] }),
    })).json();
    assert(flushRes.scope === 'current_pop', `flush-cache missing scope: ${JSON.stringify(flushRes)}`);

    // Dedicated order to verify reject -> reuploadToken preservation -> /pay/ reload 200 OK
    const reupEmail = `reup-${Date.now()}@example.com`;
    const reupOrd = await (await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
      body: JSON.stringify({ league_id: REUP_LEAGUE, league_name: 'SmallReup', team_count: 15, email: reupEmail, currency: 'THB', team_tier: 'tier1', lang: 'en' }),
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
    const resendRej = await fetch(`${WORKER_BASE}/api/public/orders/resend`, {
      method: 'POST', headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
      body: JSON.stringify({ league_id: REUP_LEAGUE, email: reupEmail, lang: 'en' }),
    });
    assert(resendRej.status === 200, `Resend on rejected order failed: ${resendRej.status}`);
    // Read previous reupload_token_hash generated by resendRej -> then overwrite via D1, verify BOTH remain authorized via token_history_json after next step? Wait: simulate resend #2 overwriting resend #1 -> check!
    const reupTok = crypto.randomBytes(24).toString('hex');
    const reupTokHash = crypto.createHash('sha256').update(reupTok).digest('hex');
    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --command="UPDATE league_orders SET reupload_token_hash='${reupTokHash}' WHERE order_id='${reupOrd.order_id}'"`, { cwd: WORKERS_DIR, stdio: 'pipe' });
    // A resend inside the 2-minute gap answers 200 but must neither send nor replace the current link
    const reupHashNow = () => execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --json --command="SELECT reupload_token_hash AS h FROM league_orders WHERE order_id='${reupOrd.order_id}'"`, { cwd: WORKERS_DIR, stdio: 'pipe' }).toString();
    const resendTooSoon = await fetch(`${WORKER_BASE}/api/public/orders/resend`, {
      method: 'POST', headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.25' },
      body: JSON.stringify({ league_id: REUP_LEAGUE, email: reupEmail, lang: 'en' }),
    });
    assert(resendTooSoon.status === 200 && reupHashNow().includes(reupTokHash), 'A resend inside the 2-minute gap must keep the current link');
    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --command="DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'resend_gap:%'"`, { cwd: WORKERS_DIR, stdio: 'pipe' });
    // Trigger another /orders/resend so reupTok moves into token_history_json (proving old resend links stay valid!)
    const resendRej2 = await fetch(`${WORKER_BASE}/api/public/orders/resend`, {
      method: 'POST', headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
      body: JSON.stringify({ league_id: REUP_LEAGUE, email: reupEmail, lang: 'en' }),
    });
    assert(resendRej2.status === 200, `Resend #2 on rejected order failed: ${resendRej2.status}`);
    const upRe2 = await fetch(`${WORKER_BASE}/api/public/orders/slip`, {
      method: 'POST', headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
      body: JSON.stringify({ order_id: reupOrd.order_id, token: reupTok, slip_data_url: tinyPng }),
    });
    const upRe2Json = await upRe2.json().catch(() => null);
    assert(upRe2.status === 200 && upRe2Json && typeof upRe2Json.email_sent === 'boolean' && typeof upRe2Json.admin_notified === 'boolean',
      `oReup slip upload with reuploadToken failed: ${upRe2.status} ${JSON.stringify(upRe2Json)}`);
    const stAfterReup = await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(reupOrd.order_id)}`, {
      headers: { 'X-Order-Token': reupTok },
    });
    const stAfterReupJson = await stAfterReup.json().catch(() => null);
    assert(stAfterReup.status === 200 && stAfterReupJson?.status === 'slip_submitted',
      `reuploadToken must work on /status reload: ${stAfterReup.status} ${JSON.stringify(stAfterReupJson)}`);
    // Original customer token MUST ALSO remain valid after reuploadToken slip submission!
    const stOrigAfterReup = await fetch(`${WORKER_BASE}/api/public/orders/status?order=${encodeURIComponent(reupOrd.order_id)}`, {
      headers: { 'X-Order-Token': reupOrd.token },
    });
    const stOrigAfterReupJson = await stOrigAfterReup.json().catch(() => null);
    assert(stOrigAfterReup.status === 200 && stOrigAfterReupJson?.status === 'slip_submitted' && stOrigAfterReupJson?.read_only === false,
      `Original token must NOT be overwritten when reuploadToken is used: ${stOrigAfterReup.status} ${JSON.stringify(stOrigAfterReupJson)}`);

    // Duplicate League ID guard when an active slip_submitted order already exists for the league (different email)
    const dupOtherEmail = await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.23' },
      body: JSON.stringify({
        league_id: ORDER_LEAGUE, email: `dup-${Date.now()}@example.com`, currency: 'THB', team_tier: 'tier1', lang: 'en',
      }),
    });
    const dupOtherJson = await dupOtherEmail.json().catch(() => null);
    assert(dupOtherEmail.status === 409 && dupOtherJson?.code === 'league_order_in_progress',
      `Expected 409 league_order_in_progress when league already has slip_submitted order: ${dupOtherEmail.status} ${JSON.stringify(dupOtherJson)}`);

    // verify_payment returns email result; mark_live_and_notify blocks 404 URL (409 live_url_not_ready) & succeeds on 200 URL
    const vpRes = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: reupOrd.order_id, action: 'verify_payment' }),
    });
    const vpJson = await vpRes.json().catch(() => null);
    assert(vpRes.status === 200 && vpJson?.status === 'paid' && vpJson?.email && typeof vpJson.email.sent === 'boolean',
      `verify_payment must return paid status & email object: ${vpRes.status} ${JSON.stringify(vpJson)}`);
    const mlBlocked = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: reupOrd.order_id, action: 'mark_live_and_notify', delivered_url: `${STATIC_BASE}/999999888/` }),
    });
    const mlBlockedJson = await mlBlocked.json().catch(() => null);
    assert(mlBlocked.status === 409 && mlBlockedJson?.code === 'live_url_not_ready',
      `mark_live_and_notify must block 404 URL with 409 live_url_not_ready: ${mlBlocked.status} ${JSON.stringify(mlBlockedJson)}`);
    const mlForceOk = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: reupOrd.order_id, action: 'mark_live_and_notify', delivered_url: `${STATIC_BASE}/38491/`, force_live: true }),
    });
    const mlForceJson = await mlForceOk.json().catch(() => null);
    assert(mlForceOk.status === 200 && mlForceJson?.status === 'live' && mlForceJson?.force_live === true,
      `mark_live_and_notify with force_live failed: ${mlForceOk.status} ${JSON.stringify(mlForceJson)}`);
    // Reset to paid and verify non-forced HTTP 200 URL also succeeds
    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --command="UPDATE league_orders SET status='paid' WHERE order_id='${reupOrd.order_id}'"`, { cwd: WORKERS_DIR, stdio: 'pipe' });
    const mlLiveOk = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: reupOrd.order_id, action: 'mark_live_and_notify', delivered_url: `${STATIC_BASE}/38491/` }),
    });
    const mlLiveOkJson = await mlLiveOk.json().catch(() => null);
    assert(mlLiveOk.status === 200 && mlLiveOkJson?.status === 'live',
      `mark_live_and_notify on HTTP 200 URL failed: ${mlLiveOk.status} ${JSON.stringify(mlLiveOkJson)}`);
    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --command="DELETE FROM league_orders WHERE order_id='${reupOrd.order_id}'"`, { cwd: WORKERS_DIR, stdio: 'pipe' });

    // Multi-page inspect-league check (a league of three pages)
    mock.state.teams['800130'] = 130;
    const inspBig = await (await fetch(`${WORKER_BASE}/api/admin/inspect-league?id=800130`, { headers: { Cookie: adminCookie } })).json();
    assert(inspBig.success && inspBig.team_count === 130 && inspBig.pages_fetched === 3,
      `inspect-league multi-page failed: team_count=${inspBig.team_count}, pages=${inspBig.pages_fetched}`);

    // Expired-in-grace order for resend + 4-device /pay/ Grace UI check
    const graceEmail = `grace-${Date.now()}@example.com`;
    const graceOrd = await (await fetch(`${WORKER_BASE}/api/public/orders`, {
      method: 'POST',
      headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.24' },
      body: JSON.stringify({ league_id: GRACE_LEAGUE, league_name: 'GraceTest', team_count: 10, email: graceEmail, currency: 'THB', team_tier: 'tier1', lang: 'th' }),
    })).json();
    assert(graceOrd.success && graceOrd.order_id, `Create graceOrd failed: ${JSON.stringify(graceOrd)}`);
    execSync(`npx wrangler d1 execute fpl-database-staging --local --env staging --persist-to "${persistDir}" --command="UPDATE league_orders SET expires_at=datetime('now','-2 hours') WHERE order_id='${graceOrd.order_id}'"`, { cwd: WORKERS_DIR, stdio: 'pipe' });
    const resendGrace = await fetch(`${WORKER_BASE}/api/public/orders/resend`, {
      method: 'POST', headers: { Origin: STATIC_BASE, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.24' },
      body: JSON.stringify({ league_id: GRACE_LEAGUE, email: graceEmail, lang: 'th' }),
    });
    assert(resendGrace.status === 200, `Resend on expired-in-grace order failed: ${resendGrace.status}`);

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
      body: new URLSearchParams({ passkey: adminKey() }).toString(),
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

    // 2) POST /api/public/orders with non-existent League ID 999999999 rejects with 400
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

    // 5) Tier 2 history: a team that joined late once got the numbers of a later Gameweek in GW 1. In GW 1 nobody has earlier points.
    const tier2Id = Object.keys(CONFIG).find((lid) => CONFIG[lid].tier === 2);
    const tier2Gw1 = JSON.parse(fs.readFileSync(`${ROOT}/data/leagues/${tier2Id}/gw1.json`, 'utf8'));
    const corrupt = tier2Gw1.results.filter((r) => r[10] !== 0 || r[9] !== r[5] - r[7]);
    assert(corrupt.length === 0, `${tier2Id} GW1 rows with earlier points or a wrong total: ${JSON.stringify(corrupt.slice(0, 3))}`);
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
      && typeof rOrdPg.launch_readiness.slip_verify_ready === 'boolean'
      && typeof rOrdPg.launch_readiness.turnstile_backend_ready === 'boolean'
      && typeof rOrdPg.launch_readiness.github_dispatch_ready === 'boolean',
      `launch_readiness contract failed: ${JSON.stringify(rOrdPg.launch_readiness)}`);

    // Phase 2 Admin resend_status_email, auto-onboard auth/guards, and private job API guards
    const rResendStatus = await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oCreate.order_id, action: 'resend_status_email' }),
    });
    const rResendJson = await rResendStatus.json().catch(() => null);
    assert(rResendStatus.status === 200 && rResendJson?.success && rResendJson?.email && rResendJson?.email.mode === 'staging_mock',
      `resend_status_email failed: ${rResendStatus.status} ${JSON.stringify(rResendJson)}`);

    const rAutoUnauth = await fetch(`${WORKER_BASE}/api/admin/auto-onboard`, {
      method: 'POST', headers: { Origin: WORKER_BASE, 'Content-Type': 'application/json' }, body: '{"params":{"league_id":"40700"}}',
    });
    assert(rAutoUnauth.status === 401, `Unauth auto-onboard must be 401, got ${rAutoUnauth.status}`);
    const rAutoCsrf = await fetch(`${WORKER_BASE}/api/admin/auto-onboard`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: 'https://evil.example.com', 'Content-Type': 'application/json' }, body: '{"params":{"league_id":"40700"}}',
    });
    assert(rAutoCsrf.status === 403, `Evil Origin auto-onboard must be 403, got ${rAutoCsrf.status}`);
    const rAutoShowcase = await fetch(`${WORKER_BASE}/api/admin/auto-onboard`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { league_id: '40700', prize_model: 'monthly', monthly_champ: 800 } }),
    });
    const rAutoShowcaseJson = await rAutoShowcase.json().catch(() => null);
    assert(rAutoShowcase.status === 403 && rAutoShowcaseJson?.code === 'showcase_protected',
      `Expected 403 showcase_protected for showcase league 40700, got ${rAutoShowcase.status} ${JSON.stringify(rAutoShowcaseJson)}`);

    const rAutoNoTok = await fetch(`${WORKER_BASE}/api/admin/auto-onboard`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { league_id: '999991', prize_model: 'monthly', monthly_champ: 800 } }),
    });
    const rAutoNoTokJson = await rAutoNoTok.json().catch(() => null);
    assert(rAutoNoTok.status === 503 && rAutoNoTokJson?.reason === 'missing_token',
      `Expected 503 missing_token from auto-onboard for non-showcase ID, got ${rAutoNoTok.status} ${JSON.stringify(rAutoNoTokJson)}`);

    const rOldCallback = await fetch(`${WORKER_BASE}/api/public/onboard-callback`, {
      method: 'POST', headers: { Origin: WORKER_BASE, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert([404, 405].includes(rOldCallback.status), `The old onboard-callback must be gone, got ${rOldCallback.status}`);
    const rJobNoToken = await fetch(`${WORKER_BASE}/api/private-jobs/claim?job=${'0'.repeat(32)}`, { method: 'POST', body: '{}' });
    assert(rJobNoToken.status === 401, `Private job API without a GitHub token must be 401, got ${rJobNoToken.status}`);

    const rLive = await fetch(`${WORKER_BASE}/live?event=1&slim=1`);
    const liveJson = await rLive.json();
    assert(rLive.status === 200 && liveJson.all_finished_provisional === true && liveJson.all_finished_official === true && liveJson.data_checked === true,
      `/live must expose all_finished_provisional, all_finished_official, data_checked: ${rLive.status} ${JSON.stringify(Object.keys(liveJson))}`);
    execSync(`python3 -c "import onboard_league as o; cfg=o.build_league_entry('999998','PgTest','PgTest',1,'standard','active','private_999998','private','weekly',300,[],False,billing_note='secret-note'); assert 'billing_note' not in cfg, cfg; cfgM=o.build_league_entry('999997','MonTest','MonTest',1,'standard','active','private_999997','private','monthly',300,[],False,monthly_champ=0,monthly_runner=0); assert 'monthly_prize_amount' not in cfgM['features'] and cfgM['features'].get('monthly_champion_prize')==0, cfgM"`, { cwd: ROOT });
    execSync(`python3 -c "import sync_live_fpl as s; assert hasattr(s, '_fpl_backoff_until') and callable(s.get_gw_fixtures_cached)"`, { cwd: ROOT });
    const wrToml = fs.readFileSync(path.join(WORKERS_DIR, 'wrangler.toml'), 'utf8');
    assert(wrToml.includes('[triggers]') && wrToml.includes('"*/15 * * * *"') && (wrToml.includes('"7 20 * * *"') || wrToml.includes('"0 20 * * *"')), 'wrangler.toml missing cron triggers');
    console.log('  [PASS] Phase P1 Orders pagination/search, /live official/provisional split, cron, & billing_note hygiene');

    // Phase P2 1-Season Retention, Dynamic Season, Split/Postponed/Collision Prediction Checks & Isolated Rollover Test
    const multiData = JSON.parse(fs.readFileSync(path.join(ROOT, 'multi_fpl_data.json'), 'utf8'));
    assert(/^20\d\d\/\d\d$/.test(SEASON) && multiData.season === SEASON, `multi_fpl_data.json must hold season ${SEASON}: ${multiData.season}`);
    const tier2Gw1Slim = multiData.leagues?.[tier2Id]?.gameweeks?.['1']?.results || [];
    assert(tier2Gw1Slim.length === 0 || MAX_GW <= 1, `multi_fpl_data.json Tier 2 GW1 results must be stripped (got ${tier2Gw1Slim.length})`);
    assert(tier2Gw1.results.length > 0 && tier2Gw1.season === SEASON, `data/leagues/${tier2Id}/gw1.json missing results/season: ${tier2Gw1.season}`);

    execSync(`python3 -c "import sync_live_fpl as s; assert s.derive_season_from_events([{'deadline_time':'2027-08-14T17:30:00Z'}])=='2027/28'; import parse_shi62_special as sh; assert sh.format_match_title('ARS -0.5/1 v CHE')=='ARS (-0.5/1) vs CHE', sh.format_match_title('ARS -0.5/1 v CHE'); import fpl_prediction_settlement as fp; fx=fp.resolve_fixture_for_match({(13,'ARS','CHE'):[{'id':1,'home':'ARS','away':'CHE','started':False,'finished':False,'kickoff_time':None,'home_score':None,'away_score':None,'postponed':True}]}, 13, 'ARS', 'CHE'); assert fx and fx.get('postponed') is True and fx.get('done') is False, fx; import parse_bramann_games as bg; assert bg.resolve_livescore_team('M.', 'MCI vs MUN', 1)['code']=='mci' and bg.resolve_livescore_team('M.', 'MCI vs MUN', 2)['code']=='mun'; p,_,st=bg.calculate_bramann_payouts([{'name':'A','legs':1}],[{'name':'B','legs':1}],None); assert st=='pending' and p['A']['status']=='pending'"`, { cwd: ROOT });

    // Isolated /tmp rollover_season.py close + D1 SQL test (never touches real repo files). Unit tests: tests/test_rollover.py
    const tmpRolloverDir = `/tmp/test_rollover_${Date.now()}`;
    try {
      fs.mkdirSync(path.join(tmpRolloverDir, 'config'), { recursive: true });
      fs.mkdirSync(path.join(tmpRolloverDir, '40700'), { recursive: true });
      fs.mkdirSync(path.join(tmpRolloverDir, '567387'), { recursive: true });
      fs.mkdirSync(path.join(tmpRolloverDir, 'data/leagues/40700'), { recursive: true });
      fs.mkdirSync(path.join(tmpRolloverDir, 'archives/seasons/2025-26'), { recursive: true });
      fs.writeFileSync(path.join(tmpRolloverDir, '40700/index.html'), '<html></html>');
      fs.writeFileSync(path.join(tmpRolloverDir, '567387/index.html'), '<html></html>');
      fs.writeFileSync(path.join(tmpRolloverDir, 'config/leagues_config.json'), JSON.stringify({
        '40700': { id: 40700, season: '2026/27', name: 'Flagship', visibility: 'showcase', status: 'active', is_default: true, non_prize_teams: [111] },
        '5349': { id: 5349, season: '2026/27', name: 'Bramann', visibility: 'showcase', status: 'active', non_prize_teams: [222], features: { has_bramann_prediction: true } },
        '567387': { id: 567387, season: '2026/27', name: 'DropMe', visibility: 'showcase', status: 'active' },
        '888888': { id: 888888, season: '2026/27', name: 'Customer Keep', visibility: 'private', status: 'active', tenant_group: 'private_888888' },
      }));
      fs.writeFileSync(path.join(tmpRolloverDir, 'archives/seasons/2025-26/season_snapshot.tar.gz'), 'old');
      fs.writeFileSync(path.join(tmpRolloverDir, 'multi_fpl_data.json'), JSON.stringify({ season: '2026/27', max_gw: 38, season_finished: true, leagues: { '40700': { id: 40700, teams: [{ entry_id: 1 }], gameweeks: { 38: { results: [] } } } } }));
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/leagues/40700/gw1.json'), '{}');
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/fixtures_results.json'), '{}');
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/radar.json'), '{}');
      fs.writeFileSync(path.join(tmpRolloverDir, 'data/transfer_suggestions.json'), '{}');
      const remapArg = JSON.stringify({ '40700': '940700', '5349': '905349', '567387': null });
      execSync(`python3 "${path.join(ROOT, 'rollover_season.py')}" close --archive-season 2026/27 --base-dir "${tmpRolloverDir}" --remap-json '${remapArg}' --allow-unmapped --execute`, { cwd: ROOT });
      assert(fs.existsSync(path.join(tmpRolloverDir, 'archives/seasons/2026-27/season_snapshot.tar.gz')), 'Rollover did not create 2026-27 archive');
      assert(!fs.existsSync(path.join(tmpRolloverDir, 'archives/seasons/2025-26')), 'Rollover did not prune older 2025-26 archive with keep-seasons=1');
      assert(!fs.existsSync(path.join(tmpRolloverDir, 'data/leagues/40700')), 'Rollover did not reset data/leagues/40700');
      assert(!fs.existsSync(path.join(tmpRolloverDir, '40700')) && !fs.existsSync(path.join(tmpRolloverDir, '567387')), 'Rollover did not delete retired HTML folders 40700/567387');
      const remappedCfg = JSON.parse(fs.readFileSync(path.join(tmpRolloverDir, 'config/leagues_config.json'), 'utf8'));
      assert(remappedCfg['940700']?.id === 940700 && remappedCfg['940700']?.is_default === true && remappedCfg['940700']?.season === '2027/28', `Remap 940700 failed: ${JSON.stringify(remappedCfg['940700'])}`);
      assert(remappedCfg['905349']?.id === 905349 && Array.isArray(remappedCfg['905349']?.non_prize_teams) && remappedCfg['905349'].non_prize_teams.length === 0, `Remap 905349 failed: ${JSON.stringify(remappedCfg['905349'])}`);
      assert(!remappedCfg['567387'] && remappedCfg['888888']?.season === '2026/27', 'Drop 567387 or keep unmapped 888888 on its old season failed');
      const d1SqlPath = path.join(tmpRolloverDir, 'archives/seasons/2026-27/migrate_d1_minigames.sql');
      assert(fs.existsSync(d1SqlPath), 'Missing migrate_d1_minigames.sql');
      const d1SqlTxt = fs.readFileSync(d1SqlPath, 'utf8');
      assert(d1SqlTxt.includes("SELECT '905349'") && d1SqlTxt.includes("WHERE league_id = '5349'") && d1SqlTxt.includes('league_minigame_admins') && d1SqlTxt.includes('password_version') && d1SqlTxt.includes('SET enabled = 0'), `Unexpected D1 migration SQL: ${d1SqlTxt}`);
      execSync(`python3 -c "import sqlite3; db=sqlite3.connect(':memory:'); db.executescript(open('workers/schema.sql').read()); db.execute(\\\"INSERT INTO league_minigame_admins(league_id,username,display_name,password_hash,enabled,password_version) VALUES('5349','adm','Admin','h',1,2)\\\"); db.execute(\\\"INSERT INTO league_admin_notes(league_id,note) VALUES('5349','vip')\\\"); db.executescript(open('${d1SqlPath}').read()); rows=dict((r[0],(r[1],r[2])) for r in db.execute('SELECT league_id,enabled,password_version FROM league_minigame_admins')); assert rows['905349']==(1,2) and rows['5349']==(0,2), rows; n=db.execute(\\\"SELECT note FROM league_admin_notes WHERE league_id='905349'\\\").fetchone(); assert n and n[0]=='vip', n"`, { cwd: ROOT });
      const rolledMeta = JSON.parse(fs.readFileSync(path.join(tmpRolloverDir, 'multi_fpl_data.json'), 'utf8'));
      assert(rolledMeta.season === '2027/28' && rolledMeta.max_gw === 0 && rolledMeta.season_finished === false && Object.keys(rolledMeta.leagues || {}).length === 0 && rolledMeta.league_order.includes('940700') && !rolledMeta.league_order.includes('567387'), `Unexpected rolled metadata: ${JSON.stringify(rolledMeta)}`);
    } finally {
      fs.rmSync(tmpRolloverDir, { recursive: true, force: true });
    }
    console.log('  [PASS] Phase P2 season split, dynamic season/edge cases & isolated rollover_season.py close (+ D1 SQL) test');

    // Keep one slip_submitted order oCreate for Chrome Admin UI checks, delete in finally!
    console.log('\n=== 2. 4-Device Headless Chrome CDP P0-P2 Checks ===');
    chromeProc = spawn(CHROME, [
      '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', ...OFFLINE_CHROME_ARGS, 'about:blank',
    ], { stdio: 'ignore' });
    await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/list`);
    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    cdp = new CDP(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await watchPage(cdp);
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    for (const dev of DEVICES) {
      console.log(`\n--- Device: ${dev.name} ---`);
      await setDevice(cdp, dev, [{ name: 'prefers-color-scheme', value: 'dark' }]);

      // 2a. OS Dark Mode consistency on fresh storage across /, /40700/, /404.html, /pay/
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/?api=local` });
      await settle(cdp, 900);
      await cdp.eval(`localStorage.clear();`);
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/?api=local` });
      await settle(cdp, 900);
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
        `Turnstile must stay hidden with 0 script requests on a local page (${dev.name}): ${JSON.stringify(tsState)}`);
      // Verify Landing Structured Rule Builder works cleanly across all 4 devices
      const ruleUi = await cdp.eval(`
        const preset = document.getElementById('order-rule-preset');
        const advBtn = document.getElementById('order-advanced-toggle');
        const advBox = document.getElementById('order-advanced-rules');
        const cupCb = document.getElementById('order-has-cup');
        const mChamp = document.getElementById('order-monthly-champ');
        if (!preset || !advBtn || !advBox || !cupCb || !mChamp) return { ok: false, reason: 'missing DOM' };
        preset.value = 'monthly';
        preset.dispatchEvent(new Event('change', { bubbles: true }));
        mChamp.value = '800';
        mChamp.dispatchEvent(new Event('input', { bubbles: true }));
        advBtn.click();
        cupCb.checked = false;
        cupCb.dispatchEvent(new Event('change', { bubbles: true }));
        const preview = document.getElementById('order-summary-preview')?.textContent || '';
        const lApp = typeof landingApp !== 'undefined' ? landingApp : window.landingApp;
        const built = lApp?.buildStructuredRules ? lApp.buildStructuredRules() : null;
        const monthlyVis = !document.getElementById('order-monthly-wrap')?.classList.contains('hidden');
        const weeklyHid = Boolean(document.getElementById('order-weekly-wrap')?.classList.contains('hidden'));
        const advOpen = !advBox.classList.contains('hidden');
        const has800 = preview.includes('800');
        const hasNoCupTxt = preview.includes('ไม่มีบอลถ้วย') || preview.includes('No Cup');
        const builtOk = Boolean(built && built.structured && built.structured.prize_model === 'monthly' && built.structured.monthly_champ === 800 && built.structured.has_cup === false);
        return {
          monthlyVis, weeklyHid, advOpen, has800, hasNoCupTxt, builtOk,
          ok: monthlyVis && weeklyHid && advOpen && has800 && hasNoCupTxt && builtOk,
        };
      `);
      assert(ruleUi.ok === true, `Landing Structured Rule Builder check failed (${dev.name}): ${JSON.stringify(ruleUi)}`);

      // Turnstile as on the real domain, with a stand-in for Cloudflare's script: nothing is sent before the check passes
      const siteKey = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/site_config.json'), 'utf8')).turnstile_site_key;
      const tsFlow = await cdp.eval(`
        const lApp = typeof landingApp !== 'undefined' ? landingApp : window.landingApp;
        const realFetch = window.fetch;
        const realIsLocal = lApp.isLocalOrigin;
        const sent = [];
        let opts = null;
        let resets = 0;
        const told = () => document.getElementById('order-copy-feedback').textContent;
        document.getElementById('order-league-id').value = '800079';
        document.getElementById('order-email').value = 'buyer@example.com';
        // Cloudflare's script is blocked: a tag that never loads stands in for it
        const blocked = document.createElement('meta');
        blocked.id = 'cf-turnstile-script';
        document.head.appendChild(blocked);
        lApp.isLocalOrigin = () => false;
        await lApp.submitOrder();
        const blockedSaysLine = told().includes('LINE') && sent.length === 0;
        blocked.remove();
        window.turnstile = {
          render: (el, o) => { opts = o; const box = document.createElement('div'); box.style.cssText = 'width:300px;height:65px'; el.appendChild(box); return 'w1'; },
          reset: () => { resets += 1; },
        };
        window.fetch = async (url, init) => {
          if (!String(url).includes('/api/public/orders')) return new Response('{}', { status: 503 });
          sent.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ success: false, error: 'stop here' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
        };
        try {
          lApp.initTurnstileWidget();
          const wrap = document.getElementById('order-turnstile-wrap');
          await lApp.submitOrder();
          const sentWithoutCheck = sent.length;
          const saysTick = told().includes('ด้านบน') || told().includes('above');
          opts['error-callback']();
          await lApp.submitOrder();
          const failedSaysLine = told().includes('LINE') && sent.length === 0;
          opts.callback('test-token');
          await lApp.submitOrder();
          return {
            siteKey: opts.sitekey, action: opts.action, visible: !wrap.classList.contains('hidden') && wrap.offsetHeight >= 65,
            blockedSaysLine, sentWithoutCheck, saysTick, failedSaysLine, token: sent[0] && sent[0].turnstile_token, sentTotal: sent.length, resets, tokenAfter: lApp._turnstileToken,
          };
        } finally {
          lApp.isLocalOrigin = realIsLocal;
          window.fetch = realFetch;
        }
      `);
      const tsWant = { siteKey, action: 'order_create', visible: true, blockedSaysLine: true, sentWithoutCheck: 0, saysTick: true, failedSaysLine: true, token: 'test-token', sentTotal: 1, resets: 1, tokenAfter: '' };
      assert(siteKey && JSON.stringify(tsFlow) === JSON.stringify(tsWant), `Turnstile order flow failed (${dev.name}): ${JSON.stringify(tsFlow)}`);
      await checkOverflow(cdp, `Landing OS Dark (${dev.name})`);

      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/404.html?api=local` });
      await settle(cdp, 600);
      const c404 = await cdp.eval(`return { dark: document.documentElement.classList.contains('dark'), devApi: sessionStorage.getItem('fpl_dev_api_base') };`);
      assert(c404.dark === true && c404.devApi === 'http://127.0.0.1:8787', `404 OS dark or api persist failed: ${JSON.stringify(c404)}`);
      await checkOverflow(cdp, `404 (${dev.name})`);

      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/pay/?order=${encodeURIComponent(oCreate.order_id)}&token=${encodeURIComponent(oCreate.token)}` });
      await settle(cdp, 1000);
      const payDark = await cdp.eval(`return { dark: document.documentElement.classList.contains('dark'), valid: !document.getElementById('pay-content')?.classList.contains('hidden') };`);
      assert(landDark === true && payDark.dark === true && payDark.valid === true, `OS Dark parity failed: land=${landDark}, pay=${JSON.stringify(payDark)}`);
      await checkOverflow(cdp, `/pay (${dev.name})`);

      // Verify 24h Grace /pay/ amount copy box renders cleanly with 0 overflow on all 4 devices
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/pay/?order=${encodeURIComponent(graceOrd.order_id)}&token=${encodeURIComponent(graceOrd.token)}` });
      await settle(cdp, 900);
      const graceUi = await cdp.eval(`
        const box = document.getElementById('pay-grace-amount-box');
        const val = document.getElementById('grace-amt-val')?.textContent || '';
        const btn = document.getElementById('btn-copy-grace-amount');
        return {
          boxVisible: Boolean(box && !box.classList.contains('hidden')),
          hasAmount: /500\\.\\d{2}/.test(val),
          hasBtn: Boolean(btn),
        };
      `);
      assert(graceUi.boxVisible && graceUi.hasAmount && graceUi.hasBtn,
        `/pay/ Grace UI missing amount/copy box (${dev.name}): ${JSON.stringify(graceUi)}`);
      await checkOverflow(cdp, `/pay grace (${dev.name})`);

      // 2b. Fresh /40700/ tab telemetry check + defer attribute check
      cdp.beacons = [];
      await cdp.send('Page.navigate', { url: `${STATIC_BASE}/40700/?api=local` });
      await settle(cdp, 2300);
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
      await settle(cdp, 1500);
      const dwellInit = cdp.beacons.map((b) => JSON.parse(b)).find((x) => x.type === 'dwell_time' && x.league_id === '40700');
      assert(!dwellInit || !dwellInit.tabs || !dwellInit.tabs['gameweek-view'], `False initial tab count detected: ${JSON.stringify(dwellInit)}`);

      // 2c. preview.html switchLeague -> keeps /preview.html?..., loads hydrated 675290 rules, Back restores prior league
      const prevBef = await cdp.eval(`return window.app?.activeLeagueId;`);
      await cdp.eval(`await window.app.switchLeague('675290');`);
      await settle(cdp, 1000);
      const prevAft = await cdp.eval(`
        await window.app.switchTab('rules-view', false, false, true);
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
      await settle(cdp, 900);
      const prevBack = await cdp.eval(`return { path: location.pathname, lid: window.app?.activeLeagueId };`);
      assert(prevBack.path.endsWith('/preview.html') && prevBack.lid === prevBef, `preview Back did not restore ${prevBef}: ${JSON.stringify(prevBack)}`);

      // 2d. Admin Portal boot (1 orders call!), archived pill, filtered verify_payment keeps panel open & delete disabled, D1 note survives lang toggle!
      await cdp.send('Network.clearBrowserCookies');
      await cdp.send('Page.navigate', { url: `${WORKER_BASE}/admin` });
      await settle(cdp, 700);
      cdp.requests = [];
      await cdp.eval(`document.getElementById('tokenInput').value = ${JSON.stringify(adminKey())}; document.querySelector('form[action="/login"]').submit();`);
      await settle(cdp, 2400);
      const bootOrderCalls = cdp.requests.filter((u) => u.includes('/api/admin/orders')).length;
      assert(bootOrderCalls === 1, `Expected 1 /api/admin/orders call on Admin boot, got ${bootOrderCalls}`);
      const hasOrdP1Ui = await cdp.eval(`
        const pills = document.querySelectorAll('#ordersReadinessStrip span').length;
        const pitchLinks = document.querySelectorAll('#pitchDemoLinksContainer a').length;
        return {
          ordUi: Boolean(document.getElementById('ordSearchInput')) && Boolean(document.getElementById('ordersPaginationBar')),
          readinessPills: pills,
          pitchLinks,
        };
      `);
      assert(hasOrdP1Ui.ordUi === true && hasOrdP1Ui.readinessPills === 8 && hasOrdP1Ui.pitchLinks >= 10,
        `Admin Orders search/pagination/readiness/pitchLinks DOM mismatch on ${dev.name}: ${JSON.stringify(hasOrdP1Ui)}`);
      await checkOverflow(cdp, `Admin Portal (${dev.name})`);

      if (dev.name === 'Desktop 1440px') {
        const admState = await cdp.eval(`
          const hasArchPill = Boolean(document.querySelector('[data-portfolio-filter="archived"]'));
          // Test filtered verify_payment on oCreate (slip_submitted -> paid)
          document.querySelector('[data-order-filter="slip_submitted"]')?.click();
          await window.__settle(700);
          const row = Array.from(document.querySelectorAll('#ordersTableBody tr')).find(tr => tr.textContent.includes(${JSON.stringify(oCreate.order_id)}));
          row?.querySelector('[data-inspect-order]')?.click();
          await window.__settle(500);
          // Test prefillOnboardingFromOrder auto-populates structured JSON fields from oCreate
          document.getElementById('btnOrdPrefillOnb')?.click();
          await window.__settle(400);
          const structPrefillOk = document.getElementById('onbPrizeModel')?.value === 'monthly'
            && document.getElementById('onbMonthlyChamp')?.value === '800'
            && document.getElementById('onbNoCup')?.checked === true
            && Boolean(document.getElementById('btnOrdCloudOnboard') && document.getElementById('btnOrdResendEmail') && document.getElementById('btnOnbCloudLaunch'));
          const cloudBtnNow = () => document.getElementById('btnOrdCloudOnboard')?.disabled === true;
          const ownCloudBtnDisabled = cloudBtnNow();
          syncOrderActionButtons({ status: 'paid', league_id: '40700' });
          const showcaseCloudBtnDisabled = cloudBtnNow() && !ownCloudBtnDisabled;
          syncOrderActionButtons(selectedOrderObj);
          // Money actions ask first: "Cancel" must change nothing
          const confirmTexts = [];
          window.confirm = (m) => { confirmTexts.push(String(m)); return false; };
          await submitOrderAction('verify_payment');
          const cancelKept = selectedOrderObj.status === 'slip_submitted' && confirmTexts.length === 1
            && confirmTexts[0].includes(selectedOrderObj.customer_email);
          window.confirm = () => true;
          await submitOrderAction('verify_payment');
          await window.__settle(700);
          const panelStillOpen = !document.getElementById('orderDetailPanel')?.classList.contains('hidden');
          const delUnpaidStillDisabled = document.getElementById('btnOrdDeleteUnpaid')?.disabled;
          const resendStillEnabled = document.getElementById('btnOrdResendEmail')?.disabled === false;
          const hasForceLiveCb = Boolean(document.getElementById('orderForceLiveCheckbox'));
          const emailWarnHiddenInMock = document.getElementById('ordDetEmailWarn')?.classList.contains('hidden');

          // The AI prompt leaves out the weekly prize when prizeModel is 'monthly'
          const pmSel = document.getElementById('onbPrizeModel');
          const lidOnb = document.getElementById('onbLeagueId');
          let monthlyPromptOmitsWeekly = false;
          if (pmSel && lidOnb) {
            lidOnb.value = '40700';
            pmSel.value = 'monthly';
            refreshOnboardingOutputs();
            const prompt = document.getElementById('onbOutAiPrompt')?.value || '';
            monthlyPromptOmitsWeekly = /รางวัลประจำเดือน:|Monthly Prizes:/.test(prompt) && !/รางวัลประจำสัปดาห์:|Weekly Prize:/.test(prompt);
          }

          // Test D1 note persists after TH -> EN toggle
          openLifecycleActionPanel('40700');
          await window.__settle(200);
          const ni = document.getElementById('lcNoteInput');
          if (ni) {
            ni.value = 'P0P2_NOTE_CHECK';
            await saveLeagueNoteToD1();
            await window.__settle(500);
          }
          setLanguage('en');
          await window.__settle(400);
          const noteAfterLang = Boolean(
            document.getElementById('lcPanelBillingNote')?.textContent?.includes('P0P2_NOTE_CHECK') &&
            document.getElementById('lcNoteInput')?.value === 'P0P2_NOTE_CHECK'
          );
          setLanguage('th');
          const helpersOk = Boolean(
            typeof parseOrderUtcDate === 'function' && parseOrderUtcDate('2026-12-01 10:00:00')?.toISOString() === '2026-12-01T10:00:00.000Z'
          );
          return { hasArchPill, structPrefillOk, showcaseCloudBtnDisabled, cancelKept, panelStillOpen, delUnpaidStillDisabled, resendStillEnabled, hasForceLiveCb, emailWarnHiddenInMock, monthlyPromptOmitsWeekly, noteAfterLang, helpersOk };
        `);
        assert(admState.hasArchPill && admState.structPrefillOk && admState.showcaseCloudBtnDisabled && admState.cancelKept && admState.panelStillOpen && admState.delUnpaidStillDisabled && admState.resendStillEnabled && admState.hasForceLiveCb && admState.emailWarnHiddenInMock && admState.monthlyPromptOmitsWeekly && admState.noteAfterLang && admState.helpersOk,
          `Admin UI invariants failed: ${JSON.stringify(admState)}`);
      }

      assert(cdp.errors.length === 0, `CDP console/runtime errors (${dev.name}): ${cdp.errors.join('; ')}`);
      cdp.errors = [];
      console.log(`  [PASS] All P0-P2 checks passed on ${dev.name}`);
    }

    await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: oCreate.order_id, action: 'delete_test', confirm_order_id: oCreate.order_id }),
    });
    await fetch(`${WORKER_BASE}/api/admin/orders/action`, {
      method: 'POST', headers: { Cookie: adminCookie, Origin: WORKER_BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: graceOrd.order_id, action: 'delete_test', confirm_order_id: graceOrd.order_id }),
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
    if (mock) mock.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

main();
