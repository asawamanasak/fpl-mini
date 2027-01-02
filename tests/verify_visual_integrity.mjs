import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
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

const AUDIT_HELPERS = `(() => {
  const cvs = document.createElement('canvas');
  cvs.width = 1; cvs.height = 1;
  const ctx = cvs.getContext('2d', { willReadFrequently: true });
  function toRgba(cssColor) {
    if (!cssColor || cssColor === 'none' || cssColor === 'transparent') return [0, 0, 0, 0];
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillStyle = cssColor;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  }
  function blendOver(fg, bg) {
    const a = fg[3];
    return [
      Math.round(fg[0] * a + bg[0] * (1 - a)),
      Math.round(fg[1] * a + bg[1] * (1 - a)),
      Math.round(fg[2] * a + bg[2] * (1 - a)),
      1,
    ];
  }
  function luminance(rgb) {
    const norm = [rgb[0], rgb[1], rgb[2]].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * norm[0] + 0.7152 * norm[1] + 0.0722 * norm[2];
  }
  function contrastRatio(c1, c2) {
    const l1 = luminance(c1);
    const l2 = luminance(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  function resolveBgBehind(el, fallbackCss) {
    let acc = toRgba(fallbackCss || '#ffffff');
    if (acc[3] < 1) acc = [255, 255, 255, 1];
    const chain = [];
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) chain.push(cur);
    chain.reverse();
    for (const node of chain) {
      const bg = toRgba(getComputedStyle(node).backgroundColor);
      if (bg[3] > 0) acc = blendOver(bg, acc);
    }
    return acc;
  }
  window.__VISUAL_AUDIT__ = { toRgba, blendOver, contrastRatio, resolveBgBehind };
})()`;

async function main() {
  let srvObj = null;
  let chromeProc = null;
  let cdp = null;
  const userDataDir = fs.mkdtempSync('/tmp/fpl-visual-audit-');

  try {
    // 1. Static Worker Migration & Minigame Prefix Checks
    const workerSrc = fs.readFileSync(path.join(WORKSPACE, 'workers/fpl-live-worker.js'), 'utf8');
    assert(workerSrc.includes("ALTER TABLE league_orders ADD COLUMN slip_verify_provider"), 'Worker missing ALTER TABLE slip_verify_provider');
    assert(workerSrc.includes("ALTER TABLE league_orders ADD COLUMN slip_verify_ref"), 'Worker missing ALTER TABLE slip_verify_ref');
    assert(workerSrc.includes("idx_telemetry_counters_date") && workerSrc.includes("idx_admin_sessions_exp"), 'Worker missing ensureCoreD1Indexes');

    const adminSrc = fs.readFileSync(path.join(WORKSPACE, 'workers/admin-dashboard.js'), 'utf8');
    assert(adminSrc.includes("function getMinigamePassPrefix(row)"), 'Admin dashboard missing getMinigamePassPrefix helper');
    console.log('  [PASS] Worker D1 runtime migration & Admin minigame prefix static guards OK');

    srvObj = await startStaticServer(WORKSPACE);
    const origin = `http://127.0.0.1:${srvObj.port}`;

    chromeProc = spawn(CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu',
      '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
      ...OFFLINE_CHROME_ARGS, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    const wsPort = await new Promise((resolve, reject) => {
      let buf = '';
      const tm = setTimeout(() => reject(new Error('Chrome startup timeout')), 12000);
      chromeProc.stderr.on('data', (d) => {
        buf += d.toString();
        const m = buf.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) { clearTimeout(tm); resolve(m[1]); }
      });
    });

    const targets = await (await fetch(`http://127.0.0.1:${wsPort}/json/list`)).json();
    cdp = new CDPClient(targets[0].webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });

    const errors = [];
    cdp.on('Runtime.exceptionThrown', (p) => {
      errors.push(p?.exceptionDetails?.text || 'Runtime exception');
    });
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const msg = (p.args || []).map((a) => a.value || a.description || '').join(' ');
        if (!msg.includes('favicon')) errors.push(msg);
      }
    });

    const evalJs = async (expr) => {
      const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(`Eval error: ${r.exceptionDetails.text} ${JSON.stringify(r.exceptionDetails.exception || {})}`);
      }
      return r.result?.value;
    };

    // 2. Check 40700/?tab=about in BOTH Dark & Light Modes
    for (const theme of ['dark', 'light']) {
      await cdp.send('Page.navigate', { url: `${origin}/40700/?tab=about&theme=${theme}` });
      await new Promise((r) => setTimeout(r, 900));
      await evalJs(`(async () => {
        if (window.app && window.app.switchTab) await window.app.switchTab('about');
      })()`);
      await new Promise((r) => setTimeout(r, 600));
      await evalJs(AUDIT_HELPERS);

      const aboutReport = await evalJs(`(() => {
        const A = window.__VISUAL_AUDIT__;
        const rootDark = document.documentElement.classList.contains('dark');
        const svg = document.querySelector('.arch-diagram svg');
        if (!svg) return { ok: false, reason: 'missing_arch_svg' };
        const texts = [...svg.querySelectorAll('text')].map((t) => {
          const fill = A.toRgba(getComputedStyle(t).fill);
          // Find nearest preceding rect behind center point for real paper/node fill contrast
          const tb = t.getBoundingClientRect();
          const cx = tb.left + tb.width / 2;
          const cy = tb.top + tb.height / 2;
          let bg = [rootDark ? 9 : 255, rootDark ? 13 : 255, rootDark ? 22 : 255, 1];
          for (const rect of svg.querySelectorAll('rect')) {
            const rb = rect.getBoundingClientRect();
            if (cx >= rb.left && cx <= rb.right && cy >= rb.top && cy <= rb.bottom) {
              const rcs = getComputedStyle(rect);
              const rf = A.toRgba(rcs.fill);
              const ro = parseFloat(rcs.opacity || '1');
              const rfo = parseFloat(rcs.fillOpacity || '1');
              rf[3] *= (Number.isFinite(ro) ? ro : 1) * (Number.isFinite(rfo) ? rfo : 1);
              if (rf[3] > 0) bg = A.blendOver(rf, bg);
            }
          }
          const cr = A.contrastRatio(fill, bg);
          return { txt: t.textContent.trim().slice(0, 32), cr: Number(cr.toFixed(2)), fill, bg };
        });
        const lowTexts = texts.filter((x) => x.cr < 4.5);

        const connectors = [...svg.querySelectorAll('line, path[marker-end]')].map((el) => {
          const cs = getComputedStyle(el);
          const stroke = A.toRgba(cs.stroke);
          return { tag: el.tagName, strokeCss: cs.stroke, alpha: stroke[3] };
        });
        const missingStrokes = connectors.filter((c) => c.strokeCss === 'none' || c.alpha === 0);

        const img = document.getElementById('tech-stack-diagram-img');
        const archLink = document.getElementById('arch-workflow-fullscreen-link');
        const stackLink = document.getElementById('tech-stack-fullscreen-link');
        return {
          ok: true,
          rootDark,
          textCount: texts.length,
          lowTexts,
          connectorCount: connectors.length,
          missingStrokes,
          imgSrc: img ? img.getAttribute('src') : '',
          imgLoaded: Boolean(img && img.complete && img.naturalWidth >= 1000),
          archHref: archLink ? archLink.getAttribute('href') : '',
          stackHref: stackLink ? stackLink.getAttribute('href') : '',
        };
      })()`);

      assert(aboutReport.ok, `Dev Corner audit failed to find SVG (${theme})`);
      assert.strictEqual(aboutReport.rootDark, theme === 'dark', `Expected dark=${theme === 'dark'}`);
      assert(aboutReport.textCount >= 30, `Unexpected SVG text count: ${aboutReport.textCount}`);
      assert.strictEqual(aboutReport.lowTexts.length, 0, `Dev Corner (${theme}) low contrast SVG texts: ${JSON.stringify(aboutReport.lowTexts)}`);
      assert(aboutReport.connectorCount >= 9, `Unexpected SVG connector count: ${aboutReport.connectorCount}`);
      assert.strictEqual(aboutReport.missingStrokes.length, 0, `Dev Corner (${theme}) invisible SVG strokes: ${JSON.stringify(aboutReport.missingStrokes)}`);
      assert(aboutReport.imgLoaded, `Tech Stack WebP did not load (${theme}): ${aboutReport.imgSrc}`);
      const expectedImgPart = theme === 'dark' ? 'tech-stack-diagram-dark.webp?v=7' : 'tech-stack-diagram.webp?v=7';
      assert(aboutReport.imgSrc.includes(expectedImgPart), `Expected img src ${expectedImgPart}, got ${aboutReport.imgSrc}`);
      assert(aboutReport.archHref.includes(`?theme=${theme}`), `Expected arch link ?theme=${theme}, got ${aboutReport.archHref}`);
      assert(aboutReport.stackHref.includes(`?theme=${theme}`), `Expected stack link ?theme=${theme}, got ${aboutReport.stackHref}`);
      console.log(`  [PASS] Dev Corner (${theme}): ${aboutReport.textCount} SVG texts >= 4.5:1, ${aboutReport.connectorCount} connectors visible, links & WebP v7 synced`);
    }

    // 3. Verify live toggleTheme updates image + fullscreen links without tab re-render
    const liveSwap = await evalJs(`(() => {
      app.toggleTheme();
      const isDarkAfter = document.documentElement.classList.contains('dark');
      const imgSrc = document.getElementById('tech-stack-diagram-img')?.getAttribute('src') || '';
      const archHref = document.getElementById('arch-workflow-fullscreen-link')?.getAttribute('href') || '';
      const stackHref = document.getElementById('tech-stack-fullscreen-link')?.getAttribute('href') || '';
      return { isDarkAfter, imgSrc, archHref, stackHref };
    })()`);
    assert(liveSwap.isDarkAfter === true && liveSwap.imgSrc.includes('tech-stack-diagram-dark.webp?v=7') && liveSwap.archHref.includes('?theme=dark') && liveSwap.stackHref.includes('?theme=dark'),
      `Live theme swap on Dev Corner failed: ${JSON.stringify(liveSwap)}`);
    console.log('  [PASS] Live app.toggleTheme() dynamically syncs WebP & ?theme= fullscreen links');

    // 4. Verify standalone docs/*.html in BOTH Dark & Light + #theme-toggle + SVG text contrast >= 4.0
    for (const docPage of ['docs/architecture-workflow.html', 'docs/tech-stack-diagram.html']) {
      for (const theme of ['dark', 'light']) {
        await cdp.send('Page.navigate', { url: `${origin}/${docPage}?theme=${theme}` });
        await new Promise((r) => setTimeout(r, 700));
        await evalJs(AUDIT_HELPERS);
        const docReport = await evalJs(`(() => {
          const A = window.__VISUAL_AUDIT__;
          const dt = document.documentElement.getAttribute('data-theme');
          const expectedDark = ${JSON.stringify(theme)} === 'dark';
          const btn = document.getElementById('theme-toggle');
          const svgs = [...document.querySelectorAll('svg')];
          const lowTexts = [];
          let totalTexts = 0;
          for (const svg of svgs) {
            for (const t of svg.querySelectorAll('text')) {
              const txt = t.textContent.trim();
              if (!txt) continue;
              totalTexts++;
              const fill = A.toRgba(getComputedStyle(t).fill);
              const tb = t.getBoundingClientRect();
              const cx = tb.left + tb.width / 2;
              const cy = tb.top + tb.height / 2;
              let bg = A.toRgba(getComputedStyle(document.body).backgroundColor);
              for (const rect of svg.querySelectorAll('rect')) {
                const rb = rect.getBoundingClientRect();
                if (cx >= rb.left && cx <= rb.right && cy >= rb.top && cy <= rb.bottom) {
                  const rcs = getComputedStyle(rect);
                  const rf = A.toRgba(rcs.fill);
                  const ro = parseFloat(rcs.opacity || '1');
                  const rfo = parseFloat(rcs.fillOpacity || '1');
                  rf[3] *= (Number.isFinite(ro) ? ro : 1) * (Number.isFinite(rfo) ? rfo : 1);
                  if (rf[3] > 0) bg = A.blendOver(rf, bg);
                }
              }
              const cr = A.contrastRatio(fill, bg);
              if (cr < 4.0) lowTexts.push({ txt: txt.slice(0, 28), cr: Number(cr.toFixed(2)) });
            }
          }
          if (btn) btn.click();
          const dtAfterToggle = document.documentElement.getAttribute('data-theme');
          const hasMetaCsp = Boolean(document.querySelector('meta[http-equiv="Content-Security-Policy"]'));
          return {
            dt,
            expectedDark,
            hasMetaCsp,
            hasToggleBtn: Boolean(btn),
            toggledChanged: dtAfterToggle !== dt,
            totalTexts,
            lowTexts,
          };
        })()`);
        assert(docReport.hasToggleBtn && docReport.toggledChanged, `${docPage} (${theme}) #theme-toggle missing or failed`);
        if (docPage.includes('tech-stack-diagram')) {
          assert.strictEqual(docReport.dt, theme === 'dark' ? 'dark' : null, `${docPage} wrong data-theme for ${theme}: ${docReport.dt}`);
        } else {
          assert.strictEqual(docReport.dt, theme, `${docPage} wrong data-theme for ${theme}: ${docReport.dt}`);
        }
        assert.strictEqual(docReport.lowTexts.length, 0, `${docPage} (${theme}) low contrast SVG texts: ${JSON.stringify(docReport.lowTexts)}`);
        assert(docReport.hasMetaCsp, `${docPage} missing <meta http-equiv="Content-Security-Policy">`);
        console.log(`  [PASS] ${docPage} (${theme}): theme synced, CSP meta present, toggle works, ${docReport.totalTexts} SVG texts >= 4.0:1`);
      }
    }

    // 4b. Verify 404.html contrast (#e404-line-btn & #e404-demos-lbl >= 4.5:1) in Dark & Light
    for (const theme of ['dark', 'light']) {
      await cdp.send('Page.navigate', { url: `${origin}/404.html?theme=${theme}` });
      await new Promise((r) => setTimeout(r, 600));
      await evalJs(AUDIT_HELPERS);
      const e404 = await evalJs(`(() => {
        const A = window.__VISUAL_AUDIT__;
        const fallback = ${JSON.stringify(theme)} === 'dark' ? '#020617' : '#f8fafc';
        const btn = document.getElementById('e404-line-btn');
        const lbl = document.getElementById('e404-demos-lbl');
        const btnCr = btn ? A.contrastRatio(A.toRgba(getComputedStyle(btn).color), A.resolveBgBehind(btn, fallback)) : 0;
        const lblCr = lbl ? A.contrastRatio(A.toRgba(getComputedStyle(lbl).color), A.resolveBgBehind(lbl, fallback)) : 0;
        return { btnCr: Number(btnCr.toFixed(2)), lblCr: Number(lblCr.toFixed(2)) };
      })()`);
      assert(e404.btnCr >= 4.5 && e404.lblCr >= 4.5, `404.html (${theme}) contrast < 4.5: ${JSON.stringify(e404)}`);
      console.log(`  [PASS] 404.html (${theme}): #e404-line-btn=${e404.btnCr}:1, #e404-demos-lbl=${e404.lblCr}:1`);
    }

    // 4c. Verify EN translation of #gameweek-standings-heading
    await cdp.send('Page.navigate', { url: `${origin}/40700/?lang=en` });
    await new Promise((r) => setTimeout(r, 800));
    const gwH2Txt = await evalJs(`document.getElementById('gameweek-standings-heading')?.textContent?.trim() || ''`);
    assert(gwH2Txt.includes('Weekly') && !/[\u0E00-\u0E7F]/.test(gwH2Txt),
      `40700/?lang=en #gameweek-standings-heading leaked Thai or missing EN: "${gwH2Txt}"`);
    console.log(`  [PASS] 40700/?lang=en #gameweek-standings-heading translated: "${gwH2Txt}"`);

    // 4d. Mobile 390px tap target checks on rules-view prize button & docs/*.html #theme-toggle
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
    });
    await cdp.send('Page.navigate', { url: `${origin}/40700/?tab=rules&theme=dark` });
    await new Promise((r) => setTimeout(r, 800));
    await evalJs(`(async () => { if (window.app?.switchTab) await window.app.switchTab('rules'); })()`);
    await new Promise((r) => setTimeout(r, 500));
    const ruleBtnBox = await evalJs(`(() => {
      const btn = [...document.querySelectorAll('#rules-view button')].find(b => b.textContent.includes('แท็บสรุปรางวัล') || b.textContent.includes('Prizes Tab'));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    assert(ruleBtnBox && ruleBtnBox.h >= 36, `Mobile rules-view Prizes Tab button height < 36px: ${JSON.stringify(ruleBtnBox)}`);

    for (const docPage of ['docs/architecture-workflow.html', 'docs/tech-stack-diagram.html']) {
      await cdp.send('Page.navigate', { url: `${origin}/${docPage}?theme=dark` });
      await new Promise((r) => setTimeout(r, 500));
      const tRect = await evalJs(`(() => {
        const b = document.getElementById('theme-toggle');
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height) };
      })()`);
      assert(tRect && tRect.h >= 36, `Mobile ${docPage} #theme-toggle height < 36px: ${JSON.stringify(tRect)}`);
    }
    console.log(`  [PASS] Mobile 390px tap targets: rules prize button=${ruleBtnBox.w}x${ruleBtnBox.h}, docs theme toggles >= 36px`);

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });

    // 5. Verify Cup light-mode hint labels >= 4.5:1 & Transfers shirt relative paths
    await cdp.send('Page.navigate', { url: `${origin}/40700/?tab=cup&theme=light` });
    await new Promise((r) => setTimeout(r, 800));
    await evalJs(`(async () => { if (window.app?.switchTab) await window.app.switchTab('cup'); })()`);
    await new Promise((r) => setTimeout(r, 500));
    await evalJs(AUDIT_HELPERS);
    const cupRes = await evalJs(`(() => {
      const A = window.__VISUAL_AUDIT__;
      const hints = [...document.querySelectorAll('#cup-view span')].filter(s => s.textContent.includes('แตะชื่อทีม') || s.textContent.includes('Tap team name'));
      const low = hints.map(el => ({
        txt: el.textContent.trim(),
        cr: Number(A.contrastRatio(A.toRgba(getComputedStyle(el).color), A.resolveBgBehind(el, '#ffffff')).toFixed(2)),
      })).filter(x => x.cr < 4.5);
      return { count: hints.length, low };
    })()`);
    assert(cupRes.count > 0 && cupRes.low.length === 0, `Cup light-mode contrast check failed: ${JSON.stringify(cupRes)}`);
    console.log(`  [PASS] Cup view (light): ${cupRes.count} tap-hint labels >= 4.5:1 contrast`);

    await cdp.send('Page.navigate', { url: `${origin}/40700/?tab=transfers` });
    await new Promise((r) => setTimeout(r, 800));
    await evalJs(`(async () => { if (window.app?.switchTab) await window.app.switchTab('transfers'); })()`);
    await new Promise((r) => setTimeout(r, 600));
    const shirtRes = await evalJs(`(() => {
      const imgs = [...document.querySelectorAll('img[src*="images/shirts/"]')];
      const rootAbs = imgs.filter(img => (img.getAttribute('src') || '').startsWith('/images/shirts/')).map(i => i.getAttribute('src'));
      const sample = imgs.slice(0, 3).map(i => i.getAttribute('src'));
      return { count: imgs.length, rootAbs, sample };
    })()`);
    assert(shirtRes.count > 0 && shirtRes.rootAbs.length === 0, `Transfers shirt URLs check failed: ${JSON.stringify(shirtRes)}`);
    console.log(`  [PASS] Transfers view: ${shirtRes.count} shirt <img> tags use relative prefix (sample: ${shirtRes.sample[0]})`);

    // 7. Phase 3 Guard: All 10 lazy chunks in manifest + slim=2 tuple decoding parity
    const appJsSrc = fs.readFileSync(path.join(WORKSPACE, 'assets/dashboard-app.js'), 'utf8');
    for (const cname of ['radar', 'minigames-views', 'about', 'excel', 'highlights', 'transfers', 'prizes', 'cup', 'hof', 'rules']) {
      assert(appJsSrc.includes(`file:"chunk-${cname}.js"`), `Missing chunk-${cname}.js in dashboard-app.js manifest`);
      assert(fs.existsSync(path.join(WORKSPACE, `assets/chunk-${cname}.js`)), `Missing built file assets/chunk-${cname}.js`);
    }
    const slim2Parity = await evalJs(`(() => {
      const sampleFixtures = [{ id: 10, started: true, finished: false, finished_provisional: false }];
      const p1Obj = {
        gw: 16, slim_v: 1, all_finished: false, fixtures: sampleFixtures,
        elements: [
          { id: 101, stats: { total_points: 12, base_points: 9, provisional_bonus: 3, bps: 44, minutes: 90, goals_scored: 1, assists: 1, clean_sheets: 1, goals_conceded: 0, own_goals: 0, penalties_saved: 0, penalties_missed: 0, yellow_cards: 1, red_cards: 0, saves: 0, played: true, starts: 1 }, explain: [{ fixture: 10, stats: [] }] },
          { id: 102, stats: { total_points: 0, base_points: 0, provisional_bonus: 0, bps: 0, minutes: 0, goals_scored: 0, assists: 0, clean_sheets: 0, goals_conceded: 0, own_goals: 0, penalties_saved: 0, penalties_missed: 0, yellow_cards: 0, red_cards: 0, saves: 0, played: false, starts: 0 }, explain: [{ fixture: 10, stats: [] }] },
        ]
      };
      const p2Arr = {
        gw: 16, slim_v: 2, all_finished: false, fixtures: sampleFixtures,
        elements: [
          [101, 12, 3, 44, 90, 1, 1, 1, 0, 0, 0, 0, 1, 0, 0, 1, [10]],
          [102, [10]]
        ]
      };
      const m1 = window.app.buildLiveMapFromJson(p1Obj)?.liveMap || {};
      const m2 = window.app.buildLiveMapFromJson(p2Arr)?.liveMap || {};
      const diffs = [];
      for (const id of ['101', '102']) {
        for (const k of Object.keys(m1[id] || {})) {
          if (m1[id][k] !== m2[id]?.[k]) diffs.push(id + '.' + k);
        }
      }
      return { keys1: Object.keys(m1).length, keys2: Object.keys(m2).length, diffs };
    })()`);
    assert(slim2Parity.keys1 === 2 && slim2Parity.keys2 === 2 && slim2Parity.diffs.length === 0,
      `slim=2 parity failed: ${JSON.stringify(slim2Parity)}`);
    console.log('  [PASS] Phase 3: 10/10 chunk manifest & slim=2 decoding parity verified OK');

    // 8. Regression Guard: Docs Cloudflare Insights CSP & Pay page zero broken images
    for (const docRel of ['docs/architecture-workflow.html', 'docs/tech-stack-diagram.html']) {
      const docHtml = fs.readFileSync(path.join(WORKSPACE, docRel), 'utf8');
      const cspMatch = docHtml.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
      assert(cspMatch, `${docRel} missing Content-Security-Policy meta tag`);
      const cspVal = cspMatch[1];
      assert(/script-src[^;]*https:\/\/static\.cloudflareinsights\.com/.test(cspVal),
        `${docRel} script-src missing https://static.cloudflareinsights.com`);
      assert(/connect-src[^;]*https:\/\/static\.cloudflareinsights\.com/.test(cspVal) &&
             /connect-src[^;]*https:\/\/cloudflareinsights\.com/.test(cspVal),
        `${docRel} connect-src missing Cloudflare Insights domains`);
    }
    await cdp.send('Page.navigate', { url: `${origin}/pay/` });
    await new Promise((r) => setTimeout(r, 800));
    const payImgs = await evalJs(`(() => {
      const imgs = [...document.querySelectorAll('img')];
      const broken = imgs.filter(img => !img.complete || img.naturalWidth <= 0).map(img => img.id || img.alt || img.src);
      return { total: imgs.length, broken };
    })()`);
    assert(payImgs.total >= 2 && payImgs.broken.length === 0, `Pay page broken images check failed: ${JSON.stringify(payImgs)}`);
    console.log(`  [PASS] Docs CSP (2/2) & Pay page images (${payImgs.total}/${payImgs.total} loaded, 0 broken) verified OK`);

    // 9. Seasonal Christmas Theme Verification (when active in config/site_config.json and not past its last day, Thailand time)
    const siteCfg = JSON.parse(fs.readFileSync(path.join(WORKSPACE, 'config/site_config.json'), 'utf8'));
    const theme = siteCfg.seasonal_theme || {};
    const todayTh = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    if (theme.active === 'christmas' && theme.ends_on && todayTh > theme.ends_on) {
      for (const route of ['/', '/preview.html', '/404.html', '/40700/']) {
        await cdp.send('Page.navigate', { url: `${origin}${route}` });
        await new Promise((r) => setTimeout(r, 700));
        const left = await evalJs(`({ season: document.documentElement.dataset.season || null, parts: document.querySelectorAll('#fpl-snow-canvas, #fpl-snow-toggle').length })`);
        assert(!left.season && left.parts === 0, `The theme ended on ${theme.ends_on} but still shows on ${route}: ${JSON.stringify(left)}`);
      }
      console.log(`  [PASS] Christmas seasonal theme is gone after its last day (${theme.ends_on})`);
    } else if (theme.active === 'christmas') {
      // Pay page must remain un-themed
      const paySeason = await evalJs(`({ season: document.documentElement.dataset.season || null, canvas: !!document.getElementById('fpl-snow-canvas'), toggle: !!document.getElementById('fpl-snow-toggle') })`);
      assert(!paySeason.season && !paySeason.canvas && !paySeason.toggle, `/pay/ must stay un-themed: ${JSON.stringify(paySeason)}`);

      // Landing, preview, 404 must mount Christmas theme + snow canvas + toggle cleanly
      for (const route of ['/', '/preview.html', '/404.html']) {
        await cdp.send('Page.navigate', { url: `${origin}${route}` });
        await new Promise((r) => setTimeout(r, 700));
        const res = await evalJs(`(() => {
          const cv = document.getElementById('fpl-snow-canvas');
          const tg = document.getElementById('fpl-snow-toggle');
          const sw = document.documentElement.scrollWidth;
          const cw = document.documentElement.clientWidth;
          return {
            season: document.documentElement.dataset.season || null,
            hasCanvas: Boolean(cv),
            pointerEvents: cv ? getComputedStyle(cv).pointerEvents : null,
            cwCanvas: cv ? cv.width : 0,
            hasToggle: Boolean(tg),
            toggleType: tg ? tg.type : null,
            toggleRect: tg ? tg.getBoundingClientRect().toJSON() : null,
            overflow: sw > cw + 1,
            flakeCount: window.__fplSnow ? window.__fplSnow.flakeCount() : 0,
          };
        })()`);
        assert(res.season === 'christmas' && res.hasCanvas && res.pointerEvents === 'none' && res.cwCanvas > 0 && !res.overflow,
          `Seasonal check failed on ${route}: ${JSON.stringify(res)}`);
        assert(res.hasToggle && res.toggleType === 'button' && res.toggleRect.width >= 36 && res.toggleRect.height >= 36,
          `Snow toggle failed on ${route}: ${JSON.stringify(res)}`);
      }

      // Toggle pause & resume on Landing Page
      await cdp.send('Page.navigate', { url: `${origin}/` });
      await new Promise((r) => setTimeout(r, 600));
      const tgState = await evalJs(`(() => {
        const b = document.getElementById('fpl-snow-toggle');
        const before = window.__fplSnow.isPaused();
        b.click();
        const afterPause = window.__fplSnow.isPaused();
        b.click();
        const afterResume = window.__fplSnow.isPaused();
        return { before, afterPause, afterResume };
      })()`);
      assert(tgState.before === false && tgState.afterPause === true && tgState.afterResume === false,
        `Snow toggle state failed: ${JSON.stringify(tgState)}`);

      // Dashboard continuous snowfall across multiple tabs on 40700
      await cdp.send('Page.navigate', { url: `${origin}/40700/` });
      await new Promise((r) => setTimeout(r, 900));
      await evalJs(`window.__testSnowCanvasRef = document.getElementById('fpl-snow-canvas')`);
      for (const tabName of ['highlights', 'prizes', 'cup', 'about']) {
        await evalJs(`(async () => { if (window.app?.switchTab) await window.app.switchTab('${tabName}'); })()`);
        await new Promise((r) => setTimeout(r, 400));
        const sameCanvas = await evalJs(`({ same: document.getElementById('fpl-snow-canvas') === window.__testSnowCanvasRef, connected: Boolean(document.getElementById('fpl-snow-canvas')?.isConnected), paused: window.__fplSnow ? window.__fplSnow.isPaused() : true, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 })`);
        assert(sameCanvas.same && sameCanvas.connected && !sameCanvas.paused && !sameCanvas.overflow,
          `Cross-tab snow continuity failed on tab=${tabName}: ${JSON.stringify(sameCanvas)}`);
      }
      console.log('  [PASS] Christmas seasonal theme (snowfall across all tabs, toggle, 0 overflow, /pay/ un-themed) verified OK');
    }

    assert.strictEqual(errors.length, 0, `Console/runtime errors occurred: ${errors.join('; ')}`);
    console.log('\nALL VISUAL INTEGRITY, CSS/SVG CONTRAST & ASSET PATH CHECKS PASSED!');
  } catch (err) {
    console.error('\nVISUAL INTEGRITY CHECK FAILED:', err);
    process.exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) { chromeProc.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 300)); }
    if (srvObj) srvObj.srv.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main();
