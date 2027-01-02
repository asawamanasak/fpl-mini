// The dashboards on a phone and a tablet: real finger taps and swipes (each with its result checked), frozen table
// columns, the transfer advisor and highlights tabs, reduced motion, and the same pages in WebKit, the engine of Safari.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';
import { CONFIG, MAX_GW, league, skip } from './fixtures/season_data.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync('/tmp/verify_mobile_');
const PHONE = { name: 'phone 390px', width: 390, height: 844 };
const TABLET = { name: 'tablet 820px', width: 820, height: 1180 };
const TIER1 = Object.keys(CONFIG).filter((lid) => CONFIG[lid].tier === 1);
const TIER2 = Object.keys(CONFIG).filter((lid) => CONFIG[lid].tier === 2);
const LID = TIER1[0];
let site;
let chrome;
let cdp;
let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

function startSite() {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
  const missing = [];
  const srv = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]);
    const file = path.join(ROOT, rel.endsWith('/') ? `${rel}index.html` : rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { missing.push(rel); res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => { srv.listen(0, '127.0.0.1', () => resolve({ srv, missing, url: `http://127.0.0.1:${srv.address().port}` })); });
}

async function openChrome() {
  chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(tmp, 'chrome')}`, '--no-first-run', '--disable-gpu', ...OFFLINE_CHROME_ARGS, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(tmp, 'chrome', 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i += 1) await sleep(100);
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.addEventListener('open', r); });
  const pending = new Map();
  let seq = 0;
  cdp = { errors: [] };
  cdp.send = (method, params = {}) => new Promise((res, rej) => { seq += 1; pending.set(seq, { res, rej }); ws.send(JSON.stringify({ id: seq, method, params })); });
  cdp.eval = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') cdp.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') cdp.errors.push(m.params.args.map((a) => a.value || a.description).join(' '));
  });
  for (const d of ['Page', 'Runtime']) await cdp.send(`${d}.enable`);
  await watchPage(cdp);
}

async function until(expression, label) {
  for (let i = 0; i < 80; i += 1) { if (await cdp.eval(`return ${expression};`).catch(() => false)) return; await sleep(100); }
  throw new Error(`Timed out: ${label}`);
}

async function open(page, device, { theme = 'light', motion = 'no-preference' } = {}) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: device.width, height: device.height, deviceScaleFactor: 2, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }, { name: 'prefers-reduced-motion', value: motion }] });
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await cdp.send('Storage.clearDataForOrigin', { origin: site.url, storageTypes: 'local_storage' }); // the page remembers the chosen team
  await cdp.send('Page.navigate', { url: `${site.url}/${page}` });
  await until("location.protocol === 'http:' && document.readyState === 'complete'", `${page} loads`);
  if (/^\d+\//.test(page)) await until('window.app && app.data && app.activeTab', `${page} starts`);
  await settle(cdp, 300);
  if (theme === 'dark') await cdp.eval("document.documentElement.classList.add('dark');");
}

/** A finger on the middle of an element. Fails when something else lies on top of it there. */
async function tap(selector) {
  const point = await cdp.eval(`
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { missing: true };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await window.__settle(150);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    return { x, y, width: r.width, height: r.height, hit: !!top && (el === top || el.contains(top)), top: top ? top.outerHTML.slice(0, 120) : null };`);
  assert.ok(!point.missing, `nothing to tap: ${selector}`);
  assert.ok(point.hit, `${selector} is covered by ${point.top}`);
  assert.ok(Math.min(point.width, point.height) >= 32, `${selector} is too small for a finger: ${point.width}x${point.height}`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: point.x, y: point.y }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await settle(cdp, 350);
}

/** A finger that moves from one point to another. */
async function swipe(from, to) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  for (let i = 1; i <= 12; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + ((to.x - from.x) * i) / 12, y: from.y + ((to.y - from.y) * i) / 12 }] });
    await sleep(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await settle(cdp, 500);
}

// Runs in Chrome and in WebKit: what every sticky table that is clearly wider than the screen looks like after it was scrolled sideways.
// The two first columns must stay at the same place, hide what slides under them, and keep the header on top.
const FROZEN = `
  const frozen = () => [...document.querySelectorAll('.table-sticky-container')].filter((box) => box.offsetParent && box.scrollWidth > box.clientWidth + 30).map((box) => {
    const left = box.getBoundingClientRect().left;
    const cells = [...box.querySelectorAll('tr')].filter((tr) => tr.offsetParent).slice(0, 4).flatMap((tr) => [...tr.querySelectorAll('.sticky-col-rank, .sticky-col-team')]);
    return {
      scrolled: Math.round(box.scrollLeft),
      cells: cells.map((cell) => {
        const r = cell.getBoundingClientRect();
        const x = r.right - 4, y = r.top + r.height / 2;
        const onScreen = y > 0 && y < innerHeight && x < innerWidth;
        const color = getComputedStyle(cell).backgroundColor;
        const alpha = color === 'transparent' ? 0 : color.includes('/') ? parseFloat(color.split('/')[1]) : color.startsWith('rgba') ? parseFloat(color.split(',')[3]) : 1;
        return { kind: cell.classList.contains('sticky-col-rank') ? 'rank' : 'team', offset: Math.round(r.left - left), opaque: alpha === 1 && getComputedStyle(cell).opacity === '1', onTop: !onScreen || cell.contains(document.elementFromPoint(x, y)) };
      }),
    };
  });`;

function assertFrozen(tables, label) {
  for (const table of tables) {
    assert.ok(table.scrolled > 20, `${label}: the table did not move sideways (${table.scrolled}px)`);
    assert.ok(table.cells.some((c) => c.kind === 'rank') && table.cells.some((c) => c.kind === 'team'), `${label}: no frozen # and team columns`);
    for (const cell of table.cells) {
      const expected = cell.kind === 'rank' ? 0 : 50;
      assert.ok(Math.abs(cell.offset - expected) <= 2, `${label}: the ${cell.kind} column moved to ${cell.offset}px`);
      assert.ok(cell.opaque && cell.onTop, `${label}: the ${cell.kind} column lets the columns under it show: ${JSON.stringify(cell)}`);
    }
  }
}

// ---------------------------------------------------------------- touch
async function touch(device) {
  console.log(`\n=== Finger on a ${device.name} ===`);
  const overflow = () => cdp.eval('return document.documentElement.scrollWidth - document.documentElement.clientWidth;');

  await test('a tap on a tab opens that tab', async () => {
    await open(`${LID}/`, device);
    for (const view of ['competition-view', 'hall-of-fame-view', 'gameweek-view']) {
      await tap(`#primary-tabs-nav [data-tab-target="${view}"]`);
      await until(`app.activeTab === '${view}' && document.getElementById('${view}').offsetParent && document.querySelectorAll('.tab-content:not(.hidden)').length === 1`, `${view} is the only open tab`);
    }
  });

  await test('a sideways swipe moves the tab bar without opening a tab', async () => {
    const bar = await cdp.eval("const n = document.getElementById('primary-tabs-nav'); n.scrollLeft = 0; const r = n.getBoundingClientRect(); return { y: r.top + r.height / 2, left: r.left, right: r.right, wide: n.scrollWidth - n.clientWidth, tab: app.activeTab };");
    assert.ok(bar.wide > 50, 'the tab bar should be wider than the screen');
    await swipe({ x: bar.right - 60, y: bar.y }, { x: bar.left + 40, y: bar.y });
    const after = await cdp.eval("return { left: document.getElementById('primary-tabs-nav').scrollLeft, tab: app.activeTab };");
    assert.ok(after.left > 50, `the tab bar moved only ${after.left}px`);
    assert.equal(after.tab, bar.tab);
  });

  await test('an upward swipe scrolls the page', async () => {
    await cdp.eval('scrollTo(0, 0);');
    await swipe({ x: device.width / 2, y: device.height * 0.8 }, { x: device.width / 2, y: device.height * 0.3 });
    assert.ok(await cdp.eval('return scrollY;') > 100, 'the page did not scroll');
  });

  await test('a tap on a team opens its squad, and a tap on the cross closes it', async () => {
    await cdp.eval("await app.switchTab('hall-of-fame-view');");
    const entry = await cdp.eval("const b = document.querySelector('#hall-of-fame-view [onclick*=\"openTeamModal(\"]'); b.id = b.id || 'test-team'; return { id: b.id, entry: b.getAttribute('onclick').match(/openTeamModal\\((\\d+)/)[1] };");
    await tap(`#${entry.id}`);
    const team = league(LID).teams.find((t) => String(t.entry_id) === entry.entry);
    await until("!document.getElementById('team-modal').classList.contains('hidden')", 'the squad opens');
    assert.ok((await cdp.eval("return document.getElementById('team-modal').innerText;")).includes(team.entry_name), `the squad of ${team.entry_name}`);
    await tap('#team-modal button[onclick*="closeTeamModal"]');
    await until("document.getElementById('team-modal').classList.contains('hidden')", 'the squad closes');
  });

  for (const theme of ['light', 'dark']) {
    await test(`# and team stay in place when a finger swipes a table sideways (${theme})`, async () => {
      let swiped = 0;
      for (const view of ['hall-of-fame-view', 'global-radar-view', 'prizes-view']) {
        await open(`${LID}/`, device, { theme });
        await cdp.eval(`await app.switchTab('${view}'); await window.__settle(500);`);
        const boxes = await cdp.eval(`return [...document.querySelectorAll('.table-sticky-container')].map((box, i) => box.offsetParent && box.scrollWidth > box.clientWidth + 30 ? i : -1).filter((i) => i >= 0);`);
        for (const index of boxes) {
          const r = await cdp.eval(`
            const box = document.querySelectorAll('.table-sticky-container')[${index}];
            box.querySelector('tbody tr').scrollIntoView({ block: 'center', behavior: 'instant' });
            await window.__settle(200);
            const row = box.querySelector('tbody tr').getBoundingClientRect(), b = box.getBoundingClientRect();
            return { y: row.top + row.height / 2, left: b.left, right: Math.min(b.right, innerWidth) };`);
          await swipe({ x: r.right - 25, y: r.y }, { x: r.left + 25, y: r.y });
          const table = await cdp.eval(`${FROZEN} const all = [...document.querySelectorAll('.table-sticky-container')].filter((box) => box.offsetParent && box.scrollWidth > box.clientWidth + 30); return frozen()[all.indexOf(document.querySelectorAll('.table-sticky-container')[${index}])];`);
          assertFrozen([table], `${view} table ${index} ${theme} ${device.name}`);
          swiped += 1;
        }
        assert.ok(await overflow() <= 0, `${view} is wider than the screen`);
      }
      if (device === PHONE) assert.ok(swiped >= 2, `only ${swiped} tables were wide enough to swipe`);
    });
  }

  await test('transfer advisor: team, horizon and position react to a finger', async () => {
    await open(`${LID}/`, device);
    await tap('#tab-btn-transfer-advisor');
    await until("app.activeTab === 'transfer-advisor-view' && document.getElementById('comp-transfers-table-container')", 'the advisor opens');
    const view = async () => cdp.eval(`
      const text = (id) => document.getElementById(id).innerText;
      return { badge: text('comp-transfers-gw-badge'), table: text('comp-transfers-table-container'), advice: text('comp-transfers-advisor-wrapper'), chosen: document.getElementById('comp-transfers-team-select').value, options: [...document.getElementById('comp-transfers-team-select').options].map((o) => o.value).filter(Boolean) };`);
    const start = await view();
    const ids = league(LID).teams.map((t) => String(t.entry_id));
    assert.deepEqual([...start.options].sort(), [...ids].sort(), 'every team of the league can be chosen');
    const team = league(LID).teams[1];
    await cdp.eval(`const s = document.getElementById('comp-transfers-team-select'); s.value = '${team.entry_id}'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
    const chosen = await view();
    assert.equal(chosen.chosen, String(team.entry_id));
    assert.ok(chosen.advice !== start.advice && chosen.advice.includes(team.entry_name), `advice for ${team.entry_name}`);
    await tap('#transfer-advisor-view button[onclick*="setCompTransferHorizon(\'3gw\')"]');
    const three = await view();
    const gw = Number(start.badge.match(/\d+/)[0]);
    assert.ok(three.badge.includes(String(gw)) && three.badge.includes(String(gw + 2)), `3 Gameweeks: ${three.badge}`);
    assert.notEqual(three.table, start.table, 'the list must follow the horizon');
    await tap('#transfer-advisor-view button[onclick*="setCompTransferPos(\'GKP\')"]');
    const keepers = await view();
    assert.ok(/GKP/.test(keepers.table) && !/\((DEF|MID|FWD)\)/.test(keepers.table), `only goalkeepers: ${keepers.table.slice(0, 200)}`);
    assert.ok(await overflow() <= 0, 'no sideways overflow');
  });

  await test('highlights: the best score is the one in the data, and a tap shows the week before', async () => {
    await open(`${LID}/`, device);
    await tap('#tab-btn-highlights');
    await until("app.activeTab === 'highlights-view' && document.querySelectorAll('#highlights-cards-grid .glass-card').length > 3", 'the cards show');
    const check = async (gw) => {
      const r = await cdp.eval(`
        const results = app.data.gameweeks['${gw}'].results, best = Math.max(...results.map((t) => t.points));
        const grid = document.getElementById('highlights-cards-grid');
        return { gw: app.selectedGW, chosen: document.getElementById('highlights-gw-select').value, best, teams: results.filter((t) => t.points === best).map((t) => t.team_name), top: grid.querySelector('.glass-card').innerText, text: grid.innerText };`);
      assert.deepEqual([r.gw, r.chosen], [gw, String(gw)]);
      assert.ok(new RegExp(`\\b${r.best}\\b`).test(r.top) && r.teams.some((t) => r.top.includes(t)), `GW${gw}: the top card must show ${r.best} of ${r.teams}: ${r.top}`);
      return r.text;
    };
    const now = await cdp.eval('return app.selectedGW;');
    const text = await check(now);
    if (now > 1) {
      await tap('#hl-prev-gw-btn');
      assert.notEqual(await check(now - 1), text);
    } else skip('only one Gameweek so far, so there is no week before');
    assert.ok(await overflow() <= 0, 'no sideways overflow');
  });

  await test('a Tier 2 league has neither of these two tabs', async () => {
    for (const tab of ['transfer-advisor', 'highlights']) {
      await open(`${TIER2[0]}/?view=${tab}`, device);
      assert.deepEqual(await cdp.eval(`return [app.activeTab, document.getElementById('tab-btn-${tab}')?.offsetParent ? 'shown' : 'hidden'];`), ['gameweek-view', 'hidden']);
    }
  });
}

// ---------------------------------------------------------------- reduced motion
async function reducedMotion() {
  console.log('\n=== Reduced motion ===');
  const moving = () => cdp.eval(`
    return document.getAnimations({ subtree: true }).filter((a) => a.playState === 'running' && a.effect.getTiming().iterations === Infinity && a.effect.getTiming().duration > 1)
      .map((a) => (a.animationName || 'transition') + ' on ' + (a.effect.target.id || String(a.effect.target.className).slice(0, 60)));`);
  const snow = () => cdp.eval('return window.__fplSnow ? __fplSnow.isRunning() : null;');
  for (const page of ['', `${LID}/`, `${TIER2[0]}/`]) {
    const label = page || 'landing page';
    await test(`${label}: nothing keeps moving`, async () => {
      // First the normal case: without it the check below could pass because nothing ever moves.
      await open(page, PHONE);
      const normal = { moving: await moving(), snow: await snow() };
      assert.ok(normal.moving.length > 0 || normal.snow, `${label} should move without the setting`);
      await open(page, PHONE, { motion: 'reduce' });
      assert.deepEqual(await moving(), []);
      assert.ok(!(await snow()), 'the snow must stand still');
    });
  }
  await test('landing page: everything that fades in is visible, and the slides do not turn by themselves', async () => {
    await open('', PHONE, { motion: 'reduce' });
    const slide = "return [...document.querySelectorAll('#drama-screen')].map((d) => d.innerText).join();";
    const before = await cdp.eval(slide);
    assert.ok(before.length > 0);
    assert.equal(await cdp.eval("return [...document.querySelectorAll('[data-reveal]')].filter((n) => !n.classList.contains('is-in') || getComputedStyle(n).opacity !== '1').length;"), 0);
    await sleep(4000);
    assert.equal(await cdp.eval(slide), before);
  });
}

// ---------------------------------------------------------------- Safari
function safari() {
  console.log('\n=== WebKit, the engine of Safari ===');
  if (process.platform !== 'darwin') {
    skip('this computer is not a Mac, so the pages were not opened in the engine of Safari');
    return;
  }
  const tool = path.join(tmp, 'webkit_page');
  const built = spawnSync('swiftc', ['-O', path.join(ROOT, 'tests/fixtures/webkit_page.swift'), '-o', tool], { encoding: 'utf8' });
  assert.equal(built.status, 0, `The Safari check could not be built (needs macOS with Xcode): ${built.stderr || built.error}`);
  const script = `
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(1200);
    ${FROZEN}
    const wide = () => document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const out = { errors: __errors, wide: wide(), text: document.body.innerText.length, tabs: [] };
    if (window.app && app.switchTab && app.data) {
      for (const view of [...document.querySelectorAll('.tab-content')].map((v) => v.id)) {
        await app.switchTab(view);
        await wait(250);
        if (app.activeTab !== view) continue;
        for (const box of document.querySelectorAll('.table-sticky-container')) box.scrollTo({ left: 120, behavior: 'instant' });
        await wait(50);
        out.tabs.push({ view, wide: wide(), text: document.getElementById(view).innerText.trim().length, tables: frozen() });
      }
    }
    return out;`;
  const pages = ['', 'pay/', 'preview.html', ...Object.keys(CONFIG).map((lid) => `${lid}/`)];
  const jobs = pages.flatMap((page) => [PHONE, TABLET].map((d) => ({ page, device: d, url: `${site.url}/${page}`, width: d.width, height: d.height, script })));
  return new Promise((resolve, reject) => {
    const proc = spawn(tool, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('error', reject);
    proc.on('close', (code) => resolve({ code, jobs, results: out.trim().split('\n').map((l) => JSON.parse(l)) }));
    proc.stdin.end(JSON.stringify(jobs));
  }).then(async ({ code, results }) => {
    assert.deepEqual([code, results.length], [0, jobs.length], 'WebKit must answer for every page');
    for (const page of pages) {
      await test(`${page || 'landing page'} works, fits the screen and keeps its frozen columns`, async () => {
        jobs.forEach((job, i) => {
          if (job.page !== page) return;
          const label = `${page || 'landing page'} on a ${job.device.name}`;
          const r = results[i].value;
          assert.ok(r, `${label}: ${results[i].error}`);
          assert.deepEqual(r.errors, [], label);
          assert.ok(r.wide <= 0 && r.text > 200, `${label}: ${r.wide}px too wide, ${r.text} characters`);
          if (/^\d/.test(page)) assert.ok(r.tabs.length >= (CONFIG[page.slice(0, -1)].tier === 1 ? 8 : 2), `${label}: only ${r.tabs.length} tabs opened`);
          for (const tab of r.tabs) {
            assert.ok(tab.wide <= 0 && tab.text > 20, `${label} ${tab.view}: ${tab.wide}px too wide, ${tab.text} characters`);
            assertFrozen(tab.tables, `${label} ${tab.view}`);
          }
          if (job.device === PHONE && CONFIG[page.slice(0, -1)]?.tier === 1) assert.ok(r.tabs.flatMap((tab) => tab.tables).length >= 2, `${label}: too few tables to check`);
        });
      });
    }
  });
}

try {
  site = await startSite();
  await openChrome();
  await touch(PHONE);
  await touch(TABLET);
  await reducedMotion();
  assert.deepEqual(cdp.errors, [], 'console errors in Chrome');
  await safari();
  assert.deepEqual(site.missing, [], 'files that the pages ask for but that do not exist');
  console.log(`\nALL MOBILE, TOUCH, REDUCED MOTION & SAFARI CHECKS PASSED (${passed})`);
} catch (err) {
  console.error('\nMOBILE VERIFICATION FAILED:', err);
  process.exitCode = 1;
} finally {
  chrome?.kill('SIGKILL');
  site?.srv.close();
  site?.srv.closeAllConnections();
  await sleep(300);
  fs.rmSync(tmp, { recursive: true, force: true });
}
