import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function startStaticServer(rootDir) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      let filePath = path.join(rootDir, urlPath === '/' ? 'index.html' : urlPath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res);
      this.ws.addEventListener('error', rej);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method) {
        const cbs = this.listeners.get(msg.method) || [];
        for (const cb of cbs) cb(msg.params);
      }
    });
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function waitForPort(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) return await r.json();
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Chrome CDP port did not open');
}

const DEVICES = [
  { name: 'Desktop 1440px', width: 1440, height: 900, mobile: false, touch: false },
  { name: 'Laptop 1055px', width: 1055, height: 800, mobile: false, touch: false },
  { name: 'Touch Tablet 820px', width: 820, height: 1180, mobile: true, touch: true },
  { name: 'Touch Mobile 390px', width: 390, height: 844, mobile: true, touch: true },
];

async function setDevice(cdp, dev) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: dev.width, height: dev.height, deviceScaleFactor: dev.touch ? 2 : 1, mobile: dev.mobile,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: dev.touch, maxTouchPoints: dev.touch ? 5 : 1 });
  await cdp.send('Emulation.setEmulatedMedia', {
    features: dev.touch
      ? [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }]
      : [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }],
  });
}

async function evalJS(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
  return res.result?.value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { srv, port } = await startStaticServer(WORKSPACE);
  const baseUrl = `http://127.0.0.1:${port}`;
  const cdpPort = 9429 + Math.floor(Math.random() * 400);
  const tmpProfile = fs.mkdtempSync('/tmp/cdp-dep-');
  const chrome = spawn(CHROME, [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tmpProfile}`,
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });

  const errors = [];
  try {
    const targets = await waitForPort(cdpPort);
    const cdp = new CDPClient((targets.find((t) => t.type === 'page') || targets[0]).webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const msg = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (!msg.includes('favicon.ico')) errors.push(`CONSOLE: ${msg}`);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      errors.push(`EXCEPTION: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`);
    });

    for (const dev of DEVICES) {
      await setDevice(cdp, dev);
      await evalJS(cdp, `(() => { try { localStorage.clear(); } catch(_) {} return true; })()`);

      // 1. Real departed Non-Prize in 187827 (GEMINI UNITED = 306983)
      await cdp.send('Page.navigate', { url: `${baseUrl}/187827/` });
      await sleep(700);
      const res187 = await evalJS(cdp, `(async () => {
        app.switchTab('gameweek-view');
        app.setLanguage('th');
        await app.selectGW(11);
        const ovText = document.getElementById('overall-standings-body')?.innerText || '';
        const md11Text = document.getElementById('matchday-table-body')?.innerText || '';
        await app.selectGW(10);
        const md10Text = document.getElementById('matchday-table-body')?.innerText || '';
        app.switchTab('hall-of-fame-view');
        const hofText = document.getElementById('hall-of-fame-table-body')?.innerText || '';
        app.switchTab('competition-view');
        const compText = document.getElementById('competition-view')?.innerText || '';
        app.switchTab('transfers-view');
        const trText = document.getElementById('transfers-view')?.innerText || '';
        app.switchTab('prizes-view');
        const prText = document.getElementById('prizes-view')?.innerText || '';
        const ovPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
        return {
          inOverall: ovText.includes('GEMINI UNITED'),
          inMd11: md11Text.includes('GEMINI UNITED'),
          inMd10: md10Text.includes('GEMINI UNITED'),
          md10HasLeftBadge: md10Text.includes('ออกจากลีก'),
          inHof: hofText.includes('GEMINI UNITED'),
          inComp: compText.includes('GEMINI UNITED'),
          inTransfers: trText.includes('GEMINI UNITED'),
          inPrizes: prText.includes('GEMINI UNITED'),
          ovPx,
        };
      })()`);
      assert.equal(res187.inOverall, false, `${dev.name} 187827 Overall should hide departed non-prize`);
      assert.equal(res187.inMd11, false, `${dev.name} 187827 MD11 should exclude departed`);
      assert.equal(res187.inMd10, true, `${dev.name} 187827 MD10 should preserve historical record`);
      assert.equal(res187.md10HasLeftBadge, true, `${dev.name} 187827 MD10 should show ออกจากลีก badge`);
      assert.equal(res187.inHof, false, `${dev.name} 187827 HoF should hide departed non-prize`);
      assert.equal(res187.inComp, false, `${dev.name} 187827 Chips should hide departed`);
      assert.equal(res187.inTransfers, false, `${dev.name} 187827 Transfers should hide departed`);
      assert.equal(res187.inPrizes, false, `${dev.name} 187827 Prizes should hide departed non-prize`);
      assert.ok(res187.ovPx <= 1, `${dev.name} 187827 overflow ${res187.ovPx}`);

      // 2. Real departed Prize-Eligible in 567387 (GEMINI UNITED = 306983; standard prize_model = pending rules placeholder)
      await cdp.send('Page.navigate', { url: `${baseUrl}/567387/` });
      await sleep(700);
      const res567 = await evalJS(cdp, `(async () => {
        app.switchTab('gameweek-view');
        app.setLanguage('th');
        await app.selectGW(11);
        const ovRows = Array.from(document.querySelectorAll('#overall-standings-body tr')).map(tr => tr.innerText);
        const lastRowText = ovRows[ovRows.length - 1] || '';
        const md11Text = document.getElementById('matchday-table-body')?.innerText || '';
        await app.selectGW(10);
        const md10Text = document.getElementById('matchday-table-body')?.innerText || '';
        app.switchTab('hall-of-fame-view');
        const hofText = document.getElementById('hall-of-fame-table-body')?.innerText || '';
        app.switchTab('competition-view');
        const compText = document.getElementById('competition-view')?.innerText || '';
        app.switchTab('gameweek-view');
        app.setLanguage('en');
        const ovEnRows = Array.from(document.querySelectorAll('#overall-standings-body tr')).map(tr => tr.innerText);
        const lastEnRowText = ovEnRows[ovEnRows.length - 1] || '';
        app.setLanguage('th');
        const ovPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
        return {
          lastRowHasGemini: lastRowText.includes('GEMINI UNITED'),
          lastRowHasLeftBadge: lastRowText.includes('ออกจากลีก (GW 10)'),
          lastRowEnHasLeftBadge: lastEnRowText.includes('GEMINI UNITED') && lastEnRowText.includes('Left (GW 10)'),
          inMd11: md11Text.includes('GEMINI UNITED'),
          inMd10: md10Text.includes('GEMINI UNITED'),
          md10HasLeftBadge: md10Text.includes('ออกจากลีก'),
          inHof: hofText.includes('GEMINI UNITED'),
          hofHasLeftBadge: hofText.includes('ออกจากลีก (GW 10)'),
          inComp: compText.includes('GEMINI UNITED'),
          ovPx,
        };
      })()`);
      assert.equal(res567.lastRowHasGemini, true, `${dev.name} 567387 Overall bottom row should be departed prize team GEMINI UNITED`);
      assert.equal(res567.lastRowHasLeftBadge, true, `${dev.name} 567387 Overall should show ออกจากลีก (GW 10)`);
      assert.equal(res567.lastRowEnHasLeftBadge, true, `${dev.name} 567387 Overall EN should show Left (GW 10)`);
      assert.equal(res567.inMd11, false, `${dev.name} 567387 MD11 should exclude departed`);
      assert.equal(res567.inMd10, true, `${dev.name} 567387 MD10 should keep departed history`);
      assert.equal(res567.md10HasLeftBadge, true, `${dev.name} 567387 MD10 should show ออกจากลีก`);
      assert.equal(res567.inHof, true, `${dev.name} 567387 HoF should keep departed prize team`);
      assert.equal(res567.hofHasLeftBadge, true, `${dev.name} 567387 HoF should show ออกจากลีก (GW 10)`);
      assert.equal(res567.inComp, false, `${dev.name} 567387 Chips should hide departed`);
      assert.ok(res567.ovPx <= 1, `${dev.name} 567387 overflow ${res567.ovPx}`);

      // 3. Multi-league isolation: 40700 STILL has GEMINI UNITED active & NOT departed + Global Radar
      await cdp.send('Page.navigate', { url: `${baseUrl}/40700/` });
      await sleep(700);
      const res407 = await evalJS(cdp, `(async () => {
        app.switchTab('gameweek-view');
        app.setLanguage('th');
        await app.selectGW(11);
        const md11Rows = Array.from(document.querySelectorAll('#matchday-table-body tr')).map(tr => tr.innerText);
        const ovRows = Array.from(document.querySelectorAll('#overall-standings-body tr')).map(tr => tr.innerText);
        const md11GeminiRow = md11Rows.find(t => t.includes('GEMINI UNITED')) || '';
        const ovGeminiRow = ovRows.find(t => t.includes('GEMINI UNITED')) || '';
        const md11TextLen = (document.getElementById('matchday-table-body')?.innerText || '').length;
        const ovTextLen = (document.getElementById('overall-standings-body')?.innerText || '').length;
        app.switchTab('global-radar-view');
        await new Promise(r => setTimeout(r, 400));
        const radarRows = Array.from(document.querySelectorAll('#global-radar-table-body tr')).map(tr => tr.innerText);
        const geminiRadar = radarRows.find(t => t.includes('GEMINI UNITED')) || '';
        const ovPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
        return {
          activeIn407Md11: md11GeminiRow.includes('GEMINI UNITED') && !md11GeminiRow.includes('ออกจากลีก'),
          activeIn407Ov: ovGeminiRow.includes('GEMINI UNITED') && !ovGeminiRow.includes('ออกจากลีก'),
          md11TextLen,
          ovTextLen,
          geminiInRadar: geminiRadar.includes('GEMINI UNITED'),
          geminiRadarExcludes187827: !geminiRadar.includes('Shi62') && !geminiRadar.includes('รอแมนโอน'),
          ovPx,
        };
      })()`);
      assert.equal(res407.activeIn407Md11, true, `${dev.name} 40700 MD11 should keep GEMINI UNITED active without departed badge (md11TextLen=${res407.md11TextLen})`);
      assert.equal(res407.activeIn407Ov, true, `${dev.name} 40700 Overall should keep GEMINI UNITED active without departed badge (ovTextLen=${res407.ovTextLen})`);
      assert.equal(res407.geminiInRadar, true, `${dev.name} Global Radar should still show GEMINI UNITED for active leagues`);
      assert.equal(res407.geminiRadarExcludes187827, true, `${dev.name} Global Radar should exclude departed leagues from GEMINI UNITED`);
      assert.ok(res407.ovPx <= 1, `${dev.name} 40700 Radar overflow ${res407.ovPx}`);

      // 4. Tier 2 check (139836): Bosssps (1265742, departed GW 10) excluded from GW 11 & current standings
      await cdp.send('Page.navigate', { url: `${baseUrl}/139836/` });
      await sleep(800);
      const res139 = await evalJS(cdp, `(async () => {
        app.switchTab('gameweek-view');
        app.setLanguage('th');
        await app.selectGW(11);
        const md11Text = document.getElementById('matchday-table-body')?.innerText || '';
        const ovText = document.getElementById('overall-standings-body')?.innerText || '';
        const ovPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
        return {
          bossInMd11: md11Text.includes('Bosssps'),
          bossInOv: ovText.includes('Bosssps'),
          md11HasRows: md11Text.trim().length > 0,
          ovHasRows: ovText.trim().length > 0,
          ovPx,
        };
      })()`);
      assert.equal(res139.md11HasRows, true, `${dev.name} 139836 MD11 should render rows`);
      assert.equal(res139.ovHasRows, true, `${dev.name} 139836 Overall should render rows`);
      assert.equal(res139.bossInMd11, false, `${dev.name} 139836 MD11 should exclude departed Bosssps`);
      assert.equal(res139.bossInOv, false, `${dev.name} 139836 Overall should exclude departed Bosssps`);
      assert.ok(res139.ovPx <= 1, `${dev.name} 139836 overflow ${res139.ovPx}`);
    }

    assert.equal(errors.length, 0, `CDP Errors: ${errors.join(' | ')}`);
    console.log('ALL 4-DEVICE REAL DEPARTED & MULTI-LEAGUE ISOLATION CDP CHECKS PASSED (187827 Non-Prize, 567387 Prize, 40700 Active + Global Radar, 0 errors, 0 overflow)!');
    cdp.close();
  } finally {
    chrome.kill('SIGKILL');
    srv.close();
    await new Promise((r) => setTimeout(r, 200));
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
