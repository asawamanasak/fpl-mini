import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';
import { CONFIG } from './fixtures/season_data.mjs';

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TIER1_COUNT = Object.values(CONFIG).filter((c) => c.tier === 1).length;

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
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
  close() {
    try { this.ws.close(); } catch (_) {}
  }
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
    width: dev.width,
    height: dev.height,
    deviceScaleFactor: dev.touch ? 2 : 1,
    mobile: dev.mobile,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', {
    enabled: dev.touch,
    maxTouchPoints: dev.touch ? 5 : 1,
  });
  await cdp.send('Emulation.setEmulatedMedia', {
    features: dev.touch
      ? [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }]
      : [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }],
  });
}

async function evalJS(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res.result?.value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verifyDashboardDevCorner(cdp, baseUrl, relPath, dev, failures) {
  const url = `${baseUrl}/${relPath}`;
  await cdp.send('Page.navigate', { url });
  await settle(cdp, 900);

  // Switch to Dev Corner tab
  const clicked = await evalJS(cdp, `(() => {
    const btn = document.getElementById('tab-btn-about');
    if (!btn || getComputedStyle(btn).display === 'none') return false;
    btn.click();
    return true;
  })()`);
  if (!clicked) {
    failures.push(`[${dev.name}] ${relPath}: #tab-btn-about missing or hidden`);
    return;
  }
  await settle(cdp, 300);

  // Test TH Dark, TH Light, EN Dark, EN Light
  const combos = [
    { lang: 'th', theme: 'dark' },
    { lang: 'th', theme: 'light' },
    { lang: 'en', theme: 'dark' },
    { lang: 'en', theme: 'light' },
  ];

  for (const combo of combos) {
    await evalJS(cdp, `(() => {
      if (window.app) {
        if (app.currentLang !== '${combo.lang}' && typeof app.setLanguage === 'function') {
          app.setLanguage('${combo.lang}');
        }
        const wantDark = ${combo.theme === 'dark'};
        const isDark = document.documentElement.classList.contains('dark');
        if (wantDark !== isDark && typeof app.toggleTheme === 'function') {
          app.toggleTheme();
        }
        app.renderAboutView?.();
      }
      const about = document.getElementById('about-view');
      if (about) {
        about.querySelectorAll('details').forEach(d => { d.open = true; });
        about.querySelectorAll('img').forEach(img => {
          if (getComputedStyle(img).display !== 'none') {
            img.scrollIntoView({ behavior: 'instant', block: 'center' });
          }
        });
      }
      return { lang: window.app?.currentLang || '' };
    })()`);
    await settle(cdp, 450);

    const check = await evalJS(cdp, `(() => {
      const about = document.getElementById('about-view');
      if (!about) return { error: 'missing #about-view' };
      const text = about.innerText || '';
      const html = about.innerHTML || '';
      const langOk = !window.app || app.currentLang === '${combo.lang}';

      const footer = document.getElementById('site-footer');
      const expLeagues = Number(footer?.dataset?.leagues || 0);
      const expTeams = Number(footer?.dataset?.teams || 0);
      const expTeamsFmt = expTeams ? expTeams.toLocaleString('en-US') : '';

      const stalePatterns = ['v2.4 Jamstack', 'v2.4', '15m Cron', 'Cron 15m', 'ทุก 15 นาที', 'ทุก 30 วินาที', '1,943', 'Standings Only', 'Azure Functions', 'Dual-Cadence 1h/4h', '1h/4h cron'];
      const foundStale = [...stalePatterns, '1,921'].filter(p => p !== expTeamsFmt && text.includes(p));

      const leakPatterns = ['/api/admin', '/admin', 'admin_summary', 'admin_orders', '/pay/'];
      const foundLeaks = leakPatterns.filter(p => html.toLowerCase().includes(p));

      // Check orphan <li> outside .grid inside <details>
      let orphanLis = 0;
      about.querySelectorAll('details').forEach(d => {
        for (const child of d.children) {
          if (child.tagName === 'LI') orphanLis++;
        }
      });

      // Count visible 01..06 pillars
      const pillarBadges = Array.from(about.querySelectorAll('span')).filter(s => /^0[1-6]$/.test((s.textContent || '').trim())).map(s => s.textContent.trim());

      // Check visible Tech Stack images (display !== none)
      const imgs = Array.from(about.querySelectorAll('img'))
        .filter(img => getComputedStyle(img).display !== 'none')
        .map(img => ({
          alt: img.alt,
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          src: img.getAttribute('src')
        }));

      // Check SVG text vs node rect width inside architecture SVG
      const svgOverflows = [];
      about.querySelectorAll('svg').forEach(svg => {
        const rects = Array.from(svg.querySelectorAll('rect'));
        svg.querySelectorAll('text').forEach(t => {
          const tLen = t.getComputedTextLength ? t.getComputedTextLength() : 0;
          const tRect = t.getBoundingClientRect();
          // Find smallest enclosing <rect> by center point if any
          const cx = tRect.left + tRect.width / 2;
          const cy = tRect.top + tRect.height / 2;
          const containers = rects
            .map(r => r.getBoundingClientRect())
            .filter(rr => cx >= rr.left - 4 && cx <= rr.right + 4 && cy >= rr.top - 4 && cy <= rr.bottom + 4 && rr.width > 40)
            .sort((a, b) => (a.width * a.height) - (b.width * b.height));
          if (containers.length > 0) {
            const box = containers[0];
            if (tRect.width > box.width + 6) {
              svgOverflows.push({ text: (t.textContent || '').trim(), textW: Math.round(tRect.width), boxW: Math.round(box.width), tLen: Math.round(tLen) });
            }
          }
        });
      });

      const overflowPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
      const mediaCheck = {
        hoverNone: window.matchMedia('(hover: none)').matches,
        pointerCoarse: window.matchMedia('(pointer: coarse)').matches,
      };
      return {
        langOk,
        hasV3: text.includes('v3.0 Hybrid Edge'),
        expLeagues,
        expTeamsFmt,
        hasFleetCount: expLeagues > 0 && expTeams > 0 && (${combo.lang === 'th'} ? text.includes(expLeagues + ' ลีก • ' + expTeamsFmt + ' ทีม') : text.includes(expLeagues + ' Leagues • ' + expTeamsFmt + ' Teams')),
        hasTier1Count: ${combo.lang === 'th'} ? text.includes('${TIER1_COUNT} ลีก Tier 1') : text.includes('${TIER1_COUNT} Tier 1 leagues'),
        foundStale,
        foundLeaks,
        orphanLis,
        pillarCount: new Set(pillarBadges).size,
        imgs,
        svgOverflows,
        overflowPx,
        mediaCheck,
      };
    })()`);

    const tag = `[${dev.name}] ${relPath} (${combo.lang}/${combo.theme})`;
    if (check.error) failures.push(`${tag}: ${check.error}`);
    if (!check.langOk) failures.push(`${tag}: app.currentLang did not switch cleanly`);
    if (!check.hasV3) failures.push(`${tag}: missing "v3.0 Hybrid Edge"`);
    if (!check.hasFleetCount) failures.push(`${tag}: missing fleet count (${check.expLeagues} / ${check.expTeamsFmt})`);
    if (!check.hasTier1Count) failures.push(`${tag}: missing Tier 1 count (8)`);
    if (check.foundStale?.length) failures.push(`${tag}: stale strings found: ${check.foundStale.join(', ')}`);
    if (check.foundLeaks?.length) failures.push(`${tag}: leaked internal strings: ${check.foundLeaks.join(', ')}`);
    if (check.orphanLis > 0) failures.push(`${tag}: ${check.orphanLis} orphan <li> elements outside grid`);
    if (check.pillarCount !== 6) failures.push(`${tag}: expected 6 pillars (01-06), got ${check.pillarCount}`);
    for (const img of check.imgs || []) {
      if (!img.complete || img.naturalWidth === 0) {
        failures.push(`${tag}: broken <img> src=${img.src}`);
      }
    }
    if (check.svgOverflows?.length) {
      failures.push(`${tag}: SVG text wider than node rect: ${JSON.stringify(check.svgOverflows)}`);
    }
    if (check.overflowPx > 1) {
      failures.push(`${tag}: horizontal overflow ${check.overflowPx}px`);
    }
    if (dev.touch && (!check.mediaCheck.hoverNone || !check.mediaCheck.pointerCoarse)) {
      failures.push(`${tag}: touch media emulation failed (${JSON.stringify(check.mediaCheck)})`);
    }
  }

  // Verify Pillar 03, 05, 06 quick-jump buttons switch tabs cleanly
  const jumpTargets = ['transfers-view', 'transfer-advisor-view', 'prizes-view', 'cup-view', 'hall-of-fame-view', 'global-radar-view'];
  for (const targetId of jumpTargets) {
    const jumpRes = await evalJS(cdp, `(() => {
      if (window.app && typeof app.switchTab === 'function') app.switchTab('about-view');
      const about = document.getElementById('about-view');
      if (!about) return { skipped: true };
      const btn = Array.from(about.querySelectorAll('button')).find(b => (b.getAttribute('onclick') || '').includes("'${targetId}'"));
      if (!btn) return { skipped: true };
      btn.click();
      const targetEl = document.getElementById('${targetId}');
      return {
        skipped: false,
        active: Boolean(targetEl && !targetEl.classList.contains('hidden'))
      };
    })()`);
    if (!jumpRes.skipped && !jumpRes.active) {
      failures.push(`[${dev.name}] ${relPath}: Dev Corner quick-jump button -> ${targetId} failed to activate tab`);
    }
  }
}

async function verifyLanding(cdp, baseUrl, dev, failures) {
  await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
  await settle(cdp, 600);

  // 1. Mobile nav drawer on touch widths
  if (dev.width <= 900) {
    const drawerRes = await evalJS(cdp, `(() => {
      const btn = document.getElementById('mobile-menu-toggle');
      const drawer = document.getElementById('mobile-nav-drawer');
      if (!btn || !drawer) return { error: 'missing mobile drawer controls' };
      btn.click();
      const opened = !drawer.classList.contains('hidden');
      btn.click();
      const closed = drawer.classList.contains('hidden');
      return { opened, closed };
    })()`);
    if (!drawerRes?.opened || !drawerRes?.closed) {
      failures.push(`[${dev.name}] index.html: mobile nav drawer toggle failed: ${JSON.stringify(drawerRes)}`);
    }
  }

  // 2. Theme Dark/Light + Language TH/EN + Currency THB/USD + Pricing CTA & Disabled Roadmap Guard
  const uiRes = await evalJS(cdp, `(() => {
    const html = document.documentElement;
    const t0 = html.classList.contains('dark');
    document.getElementById('landing-theme-btn')?.click();
    const t1 = html.classList.contains('dark');
    document.getElementById('landing-theme-btn')?.click();
    const t2 = html.classList.contains('dark');

    const l0 = html.lang;
    document.getElementById('landing-lang-btn')?.click();
    const l1 = html.lang;
    document.getElementById('landing-lang-btn')?.click();
    const l2 = html.lang;

    document.getElementById('curr-btn-usd')?.click();
    const usdText = document.getElementById('pricing-plans-wrap')?.innerText || '';
    document.getElementById('curr-btn-thb')?.click();
    const thbText = document.getElementById('pricing-plans-wrap')?.innerText || '';

    // Check pricing CTA + disabled roadmap guard
    const disabledBtns = Array.from(document.querySelectorAll('#pricing-plans-wrap button[disabled], #pricing-plans-wrap [aria-disabled="true"], #pricing-plans-wrap .is-disabled'));
    const activePricingBtns = Array.from(document.querySelectorAll('#pricing-plans-wrap button:not([disabled]), #pricing-plans-wrap a'));
    const selectPlanWorked = activePricingBtns.length > 0;
    if (activePricingBtns[0]) activePricingBtns[0].click();

    return {
      themeOk: t0 !== t1 && t2 === t0,
      langOk: l0 !== l1 && l2 === l0,
      usdOk: usdText.includes('$'),
      thbOk: thbText.includes('฿') || thbText.includes('THB'),
      disabledCount: disabledBtns.length,
      disabledProperlyBlocked: disabledBtns.every(b => b.disabled || b.getAttribute('aria-disabled') === 'true'),
      selectPlanWorked,
    };
  })()`);
  if (!uiRes?.themeOk || !uiRes?.langOk || !uiRes?.usdOk || !uiRes?.thbOk || !uiRes?.selectPlanWorked || !uiRes?.disabledProperlyBlocked) {
    failures.push(`[${dev.name}] index.html: theme/lang/currency/pricing failed: ${JSON.stringify(uiRes)}`);
  }

  // 3. Touch tap/swipe + ticker animation still running
  if (dev.touch) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: 180, y: 200 }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: 80, y: 200 }],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
  }
  const tickerBefore = await evalJS(cdp, `(() => {
    const el = document.querySelector('.bm-ticker-track, [class*="ticker"]');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { left: el.getBoundingClientRect().left, transform: cs.transform, playState: cs.animationPlayState };
  })()`);
  await sleep(300);
  const tickerAfter = await evalJS(cdp, `(() => {
    const el = document.querySelector('.bm-ticker-track, [class*="ticker"]');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { left: el.getBoundingClientRect().left, transform: cs.transform, playState: cs.animationPlayState };
  })()`);
  if (tickerBefore && tickerAfter) {
    if (tickerAfter.playState === 'paused' || (tickerBefore.transform === tickerAfter.transform && tickerBefore.left === tickerAfter.left)) {
      failures.push(`[${dev.name}] index.html: ticker animation did not keep moving (${JSON.stringify({ tickerBefore, tickerAfter })})`);
    }
  }

  // 4. 6-screen switcher, matchday drama items, demo links, FAQ accordion, order form
  const flowRes = await evalJS(cdp, `(async () => {
    const screens = ['live', 'pitch', 'transfers', 'chips', 'prizes', 'radar'];
    const waitImg = (im) => im.complete ? Promise.resolve() : new Promise((res) => {
      const done = () => res();
      im.addEventListener('load', done, { once: true });
      im.addEventListener('error', done, { once: true });
      setTimeout(done, 2500);
    });
    let screenOk = true;
    const screenBroken = [];
    const stageImg = document.getElementById('hero-stage-img');
    for (const s of screens) {
      const btn = document.getElementById('tab-screen-' + s);
      if (!btn) { screenOk = false; continue; }
      btn.click();
      if (btn.getAttribute('aria-selected') !== 'true') screenOk = false;
      if (stageImg) {
        await waitImg(stageImg);
        if (!stageImg.complete || stageImg.naturalWidth === 0) screenBroken.push(stageImg.getAttribute('src'));
      }
    }

    const dramaItems = Array.from(document.querySelectorAll('[id^="drama-item-"]'));
    dramaItems.forEach(item => item.click());
    const demoHref = document.getElementById('drama-demo-link')?.getAttribute('href') || '';

    const panel0Before = document.getElementById('faq-panel-0');
    let faqOk = false;
    if (document.getElementById('faq-btn-0') && panel0Before) {
      const h0 = panel0Before.hidden;
      document.getElementById('faq-btn-0').click();
      const h1 = document.getElementById('faq-panel-0')?.hidden;
      document.getElementById('faq-btn-0')?.click();
      const h2 = document.getElementById('faq-panel-0')?.hidden;
      faqOk = h0 !== h1 && h2 === h0;
    }

    // Order form URL extract + validation + copy slip
    const lidInput = document.getElementById('order-league-id');
    const emailInput = document.getElementById('order-email');
    const submitBtn = document.getElementById('btn-submit-order');
    const emailErr = document.getElementById('order-email-error');
    const copyBtn = document.getElementById('btn-copy-order');
    const copyFb = document.getElementById('order-copy-feedback');

    let extractedLid = '';
    let emailErrorShown = false;
    let copyFeedbackText = '';
    if (lidInput && emailInput && submitBtn && copyBtn) {
      lidInput.value = 'https://fantasy.premierleague.com/leagues/40700/standings/c';
      lidInput.dispatchEvent(new Event('input', { bubbles: true }));
      lidInput.dispatchEvent(new Event('change', { bubbles: true }));
      extractedLid = lidInput.value.trim();

      emailInput.value = 'not-an-email';
      submitBtn.click();
      emailErrorShown = !emailErr?.classList.contains('hidden');

      emailInput.value = 'buyer@example.com';
      emailInput.dispatchEvent(new Event('input', { bubbles: true }));
      copyBtn.click();
      copyFeedbackText = (copyFb?.textContent || '').trim();
    }

    await Promise.all(Array.from(document.querySelectorAll('img')).map(waitImg));
    const brokenImgs = Array.from(new Set([
      ...screenBroken,
      ...Array.from(document.querySelectorAll('img')).filter(im => !im.complete || im.naturalWidth === 0).map(im => im.getAttribute('src')),
    ]));
    const overflowPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
    return {
      screenOk,
      dramaCount: dramaItems.length,
      demoHref,
      faqOk,
      extractedLid,
      emailErrorShown,
      copyFeedbackText,
      brokenImgs,
      overflowPx,
    };
  })()`);

  if (!flowRes?.screenOk) failures.push(`[${dev.name}] index.html: 6-screen switcher failed`);
  if (!flowRes?.dramaCount || !flowRes?.demoHref) failures.push(`[${dev.name}] index.html: matchday drama/demo link failed: ${JSON.stringify(flowRes)}`);
  if (!flowRes?.faqOk) failures.push(`[${dev.name}] index.html: FAQ accordion failed`);
  if (flowRes?.extractedLid !== '40700') failures.push(`[${dev.name}] index.html: URL extract failed (got "${flowRes?.extractedLid}")`);
  if (!flowRes?.emailErrorShown) failures.push(`[${dev.name}] index.html: invalid email did not show error`);
  if (flowRes?.brokenImgs?.length) failures.push(`[${dev.name}] index.html: broken images detected: ${JSON.stringify(flowRes.brokenImgs)}`);
  if (flowRes?.overflowPx > 1) failures.push(`[${dev.name}] index.html: horizontal overflow ${flowRes.overflowPx}px`);
}

async function verifyStandaloneDocs(cdp, baseUrl, failures) {
  await setDevice(cdp, DEVICES[0]);
  for (const docPath of ['docs/architecture-workflow.html', 'docs/tech-stack-diagram.html']) {
    await cdp.send('Page.navigate', { url: `${baseUrl}/${docPath}` });
    await settle(cdp, 500);
    const res = await evalJS(cdp, `(() => {
      const text = document.body.innerText || '';
      const imgs = Array.from(document.querySelectorAll('img')).map(i => ({ complete: i.complete, w: i.naturalWidth }));
      const svgOverflows = [];
      document.querySelectorAll('svg').forEach(svg => {
        const rects = Array.from(svg.querySelectorAll('rect')).map(r => r.getBoundingClientRect());
        svg.querySelectorAll('text').forEach(t => {
          const tr = t.getBoundingClientRect();
          const cx = tr.left + tr.width / 2;
          const cy = tr.top + tr.height / 2;
          const boxes = rects.filter(r => cx >= r.left - 4 && cx <= r.right + 4 && cy >= r.top - 4 && cy <= r.bottom + 4 && r.width > 40)
            .sort((a, b) => (a.width * a.height) - (b.width * b.height));
          if (boxes.length && tr.width > boxes[0].width + 6) {
            svgOverflows.push({ text: (t.textContent || '').trim(), tw: Math.round(tr.width), bw: Math.round(boxes[0].width) });
          }
        });
      });
      return {
        hasAzureFn: text.includes('Azure Functions'),
        has15mCron: text.includes('15m Cron') || text.includes('Cron 15m'),
        hasDualCadence: text.includes('Dual-Cadence 1h/4h') || text.includes('1h/4h cron') || text.includes('1h/4h'),
        imgsOk: imgs.every(i => i.complete && i.w > 0),
        svgOverflows,
        overflowPx: Math.round(document.documentElement.scrollWidth - window.innerWidth),
      };
    })()`);
    if (res.hasAzureFn || res.has15mCron || res.hasDualCadence || !res.imgsOk || res.svgOverflows.length || res.overflowPx > 1) {
      failures.push(`[Standalone] ${docPath}: ${JSON.stringify(res)}`);
    }
  }
}

async function main() {
  const { srv, port } = await startStaticServer(WORKSPACE);
  const baseUrl = `http://127.0.0.1:${port}`;
  const cdpPort = 9329 + Math.floor(Math.random() * 400);
  const tmpProfile = fs.mkdtempSync('/tmp/cdp-verify-');
  const chrome = spawn(CHROME, [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tmpProfile}`,
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    ...OFFLINE_CHROME_ARGS,
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: 'ignore' });

  const consoleErrors = [];
  const pageExceptions = [];
  const failures = [];

  try {
    const targets = await waitForPort(cdpPort);
    const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
    const cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);

    await cdp.send('Page.enable');

    await watchPage(cdp);
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const msg = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (!msg.includes('favicon.ico')) consoleErrors.push(msg);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageExceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Unknown exception');
    });

    for (const dev of DEVICES) {
      await setDevice(cdp, dev);
      await evalJS(cdp, `(() => { try { localStorage.clear(); } catch (_) {} return true; })()`);
      await verifyLanding(cdp, baseUrl, dev, failures);
      await evalJS(cdp, `(() => { try { localStorage.clear(); } catch (_) {} return true; })()`);
      for (const rel of ['preview.html', '40700/index.html']) {
        await verifyDashboardDevCorner(cdp, baseUrl, rel, dev, failures);
      }

      // Dynamic league switching guard in preview.html (clean state -> default league 40700 + ?tab=about strip check)
      await evalJS(cdp, `(() => { try { localStorage.clear(); } catch (_) {} return true; })()`);
      await cdp.send('Page.navigate', { url: `${baseUrl}/preview.html?league=40700&tab=about` });
      await settle(cdp, 700);
      const switchRes = await evalJS(cdp, `(async () => {
        if (!window.app) return { error: 'no app' };
        const btnBefore = document.getElementById('tab-btn-about');
        const visibleOn40700 = btnBefore ? getComputedStyle(btnBefore).display !== 'none' : false;
        const activeOn40700 = app.activeTab;

        // Also check #matchday-table-body whitespace-nowrap cells on 40700
        app.switchTab('gameweek-view');
        const mdBody = document.getElementById('matchday-table-body');
        const firstRow = mdBody ? mdBody.querySelector('tr') : null;
        const tds = firstRow ? Array.from(firstRow.querySelectorAll('td')) : [];
        const matchdayCellsNowrap = tds.length >= 6 && [3, 4, 5].every(idx => tds[idx] && tds[idx].classList.contains('whitespace-nowrap'));
        app.switchTab('about-view');

        await app.switchLeague('675290');
        const btnAfter675290 = document.getElementById('tab-btn-about');
        const hiddenOn675290 = btnAfter675290 ? getComputedStyle(btnAfter675290).display === 'none' : false;
        const activeOn675290 = app.activeTab;
        const aboutViewHidden = document.getElementById('about-view')?.classList.contains('hidden');
        const searchAfter675290 = window.location.search || '';
        const strippedTabAbout = !searchAfter675290.includes('tab=about');

        await app.switchLeague('40700');
        const btnBack = document.getElementById('tab-btn-about');
        const visibleBackOn40700 = btnBack ? getComputedStyle(btnBack).display !== 'none' : false;
        return {
          visibleOn40700,
          activeOn40700,
          matchdayCellsNowrap,
          hiddenOn675290,
          activeOn675290,
          aboutViewHidden,
          strippedTabAbout,
          searchAfter675290,
          visibleBackOn40700,
        };
      })()`);
      if (!switchRes?.visibleOn40700 || switchRes?.activeOn40700 !== 'about-view' || !switchRes?.matchdayCellsNowrap || !switchRes?.hiddenOn675290 || switchRes?.activeOn675290 !== 'gameweek-view' || !switchRes?.aboutViewHidden || !switchRes?.strippedTabAbout || !switchRes?.visibleBackOn40700) {
        failures.push(`[${dev.name}] preview.html league switch / whitespace-nowrap / tab=about strip failed: ${JSON.stringify(switchRes)}`);
      }

      // Verify Dev Corner hidden and unreachable on all 8 other leagues
      const hiddenLeagues = Object.keys(CONFIG).filter((lid) => !CONFIG[lid].features.has_dev_corner);
      for (const lid of hiddenLeagues) {
        await cdp.send('Page.navigate', { url: `${baseUrl}/${lid}/?tab=about` });
        await settle(cdp, 550);
        const hiddenCheck = await evalJS(cdp, `(() => {
          const btn = document.getElementById('tab-btn-about');
          const view = document.getElementById('about-view');
          const displayNoneOnLoad = btn ? getComputedStyle(btn).display === 'none' : true;
          const activeAfterUrl = window.app ? app.activeTab : '';
          if (window.app) app.switchTab('about-view');
          const activeAfterDirectSwitch = window.app ? app.activeTab : '';
          const viewStillHidden = view ? view.classList.contains('hidden') : true;
          const overflowPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
          return { displayNoneOnLoad, activeAfterUrl, activeAfterDirectSwitch, viewStillHidden, overflowPx };
        })()`);
        if (!hiddenCheck?.displayNoneOnLoad || hiddenCheck?.activeAfterUrl === 'about-view' || hiddenCheck?.activeAfterDirectSwitch === 'about-view' || !hiddenCheck?.viewStillHidden || hiddenCheck?.overflowPx > 1) {
          failures.push(`[${dev.name}] ${lid}/?tab=about Dev Corner leak: ${JSON.stringify(hiddenCheck)}`);
        }
      }
    }

    await verifyStandaloneDocs(cdp, baseUrl, failures);
    cdp.close();

    console.log('=== 4-DEVICE CDP E2E VERIFICATION REPORT ===');
    console.log(`Devices tested: ${DEVICES.map((d) => d.name).join(', ')}`);
    console.log(`Pages tested: index.html, preview.html, all 9 leagues (40700 + 8 hidden), docs/architecture-workflow.html, docs/tech-stack-diagram.html`);
    console.log(`Console errors: ${consoleErrors.length}`);
    if (consoleErrors.length) consoleErrors.forEach((e) => console.log('  CONSOLE ERROR:', e));
    console.log(`Runtime exceptions: ${pageExceptions.length}`);
    if (pageExceptions.length) pageExceptions.forEach((e) => console.log('  EXCEPTION:', e));
    console.log(`Assertion failures: ${failures.length}`);
    if (failures.length) failures.forEach((f) => console.log('  FAIL:', f));

    if (consoleErrors.length || pageExceptions.length || failures.length) {
      process.exitCode = 1;
    } else {
      console.log('ALL 4-DEVICE CDP CHECKS PASSED WITH 0 ERRORS AND 0 OVERFLOW!');
    }
  } finally {
    chrome.kill('SIGKILL');
    srv.close();
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
