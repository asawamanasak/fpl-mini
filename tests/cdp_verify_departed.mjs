import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';
import { CONFIG, MAX_GW, league, departedTeam, skip } from './fixtures/season_data.mjs';

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const FLAGSHIP = Object.keys(CONFIG).find((lid) => CONFIG[lid].is_default);
const TIER2 = Object.keys(CONFIG).find((lid) => CONFIG[lid].tier === 2);
const LEFT_LEAGUES = ['187827', '567387'];
const TIER2_LEFT = departedTeam(TIER2);
const WEEKLY_PRIZE = String(CONFIG['40700'].features.weekly_prize_amount);
// A team of the flagship league, if possible one that has left another league, and the leagues it is not in
const SHARED = (() => {
  const others = Object.keys(CONFIG).filter((lid) => lid !== FLAGSHIP && CONFIG[lid].tier !== 2);
  const hasLeft = (id) => others.some((lid) => (league(lid).departed_teams || {})[id]);
  const { teams } = league(FLAGSHIP);
  const team = teams.find((t) => hasLeft(t.entry_id)) || teams[0];
  return { name: team.entry_name, notIn: others.filter((lid) => !league(lid).teams.some((t) => t.entry_id === team.entry_id)).map((lid) => CONFIG[lid].short_name) };
})();

async function main() {
  assert.ok(MAX_GW >= 2, 'These checks need two Gameweeks of data');
  if (!TIER2_LEFT) skip('nobody has left the Tier 2 league yet: its departed check did not run');
  const { srv, port } = await startStaticServer(WORKSPACE);
  const baseUrl = `http://127.0.0.1:${port}`;
  const cdpPort = 9429 + Math.floor(Math.random() * 400);
  const tmpProfile = fs.mkdtempSync('/tmp/cdp-dep-');
  const chrome = spawn(CHROME, [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tmpProfile}`,
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', ...OFFLINE_CHROME_ARGS, 'about:blank',
  ], { stdio: 'ignore' });

  const errors = [];
  try {
    const targets = await waitForPort(cdpPort);
    const cdp = new CDPClient((targets.find((t) => t.type === 'page') || targets[0]).webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await watchPage(cdp);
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

      // 1-2. A Non-Prize team that left: kept in the Gameweeks it played, hidden everywhere else
      for (const lid of LEFT_LEAGUES) {
        await cdp.send('Page.navigate', { url: `${baseUrl}/${lid}/` });
        await settle(cdp, 700);
        const left = await evalJS(cdp, `(async () => {
          app.switchTab('gameweek-view');
          app.setLanguage('th');
          let team = ${JSON.stringify(departedTeam(lid))};
          if (!team) { // nobody has left this season: let the last team leave after the previous Gameweek
            const t = app.data.teams[app.data.teams.length - 1];
            const lastGw = ${MAX_GW - 1};
            for (const gw of [lastGw, lastGw + 1]) await app.selectGW(gw);
            team = { entry_id: t.entry_id, entry_name: t.entry_name, player_name: t.player_name, last_gw: lastGw, is_non_prize: true };
            app.config.non_prize_teams = [...(app.config.non_prize_teams || []), t.entry_id];
            app.data.teams = app.data.teams.filter(x => x !== t);
            app.data.departed_teams = { ...app.data.departed_teams, [t.entry_id]: team };
            for (const [gw, g] of Object.entries(app.data.gameweeks)) if (Number(gw) > lastGw) g.results = g.results.filter(r => r.entry_id !== t.entry_id);
            app._renderedState = {};
          }
          const has = (id) => (document.getElementById(id)?.innerText || '').includes(team.entry_name);
          const out = { team };
          await app.selectGW(team.last_gw + 1);
          out.inOverall = has('overall-standings-body');
          out.inNextGw = has('matchday-table-body');
          await app.selectGW(team.last_gw);
          out.inLastGw = has('matchday-table-body');
          out.hasLeftBadge = (document.getElementById('matchday-table-body')?.innerText || '').includes('ออกจากลีก');
          for (const [key, tab, id] of [['inHof', 'hall-of-fame-view', 'hall-of-fame-table-body'], ['inChips', 'competition-view'], ['inTransfers', 'transfers-view'], ['inPrizes', 'prizes-view']]) {
            await app.switchTab(tab);
            out[key] = has(id || tab);
          }
          out.ovPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
          return out;
        })()`);
        const { team, ovPx, ...seen } = left;
        assert.deepEqual(seen, { inOverall: false, inNextGw: false, inLastGw: true, hasLeftBadge: true, inHof: false, inChips: false, inTransfers: false, inPrizes: false },
          `${dev.name} ${lid}: ${team.entry_name} left after GW ${team.last_gw}`);
        assert.ok(ovPx <= 1, `${dev.name} ${lid} overflow ${ovPx}`);
      }

      // 3. Leaving one league changes nothing in another: the team stays active here, and Global Radar lists only the leagues it is in
      await cdp.send('Page.navigate', { url: `${baseUrl}/${FLAGSHIP}/` });
      await settle(cdp, 700);
      const other = await evalJS(cdp, `(async () => {
        app.switchTab('gameweek-view');
        app.setLanguage('th');
        await app.selectGW(${MAX_GW});
        const row = (sel) => Array.from(document.querySelectorAll(sel + ' tr')).map(tr => tr.innerText).find(t => t.includes(${JSON.stringify(SHARED.name)})) || '';
        const matchday = row('#matchday-table-body');
        const overall = row('#overall-standings-body');
        app.switchTab('global-radar-view');
        await window.__settle(400);
        return { matchday, overall, radar: row('#global-radar-table-body'), ovPx: Math.round(document.documentElement.scrollWidth - window.innerWidth) };
      })()`);
      for (const view of ['matchday', 'overall']) {
        assert.ok(other[view] && !other[view].includes('ออกจากลีก'), `${dev.name} ${FLAGSHIP} ${view} must keep ${SHARED.name} active: "${other[view]}"`);
      }
      assert.ok(other.radar, `${dev.name} Global Radar should show ${SHARED.name}`);
      for (const name of SHARED.notIn) assert.ok(!other.radar.includes(name), `${dev.name} Global Radar must not list ${name} for ${SHARED.name}: "${other.radar}"`);
      assert.ok(other.ovPx <= 1, `${dev.name} ${FLAGSHIP} Radar overflow ${other.ovPx}`);

      // 3b. Simulated mid-season joiner in 40700: backfilled Gameweeks are shown but never pay a weekly prize
      const resJoin = await evalJS(cdp, `(async () => {
        // A Gameweek before the current one with a clear first and second place, whose winner won no other week
        const ranking = (gw) => app.data.gameweeks[gw].results.filter(r => app.isPrizeEligible(r.entry_id)).sort((a, b) => b.net_points - a.net_points);
        const gws = Object.keys(app.data.gameweeks).map(Number).filter(gw => app.data.gameweeks[gw].is_finished && ranking(gw).length > 2);
        const wins = (id) => gws.filter(gw => ranking(gw).some(r => r.entry_id === id && r.net_points === ranking(gw)[0].net_points)).length;
        const G = gws.find(gw => {
          const [a, b, c] = ranking(gw);
          return gw < ${MAX_GW} && a.net_points > b.net_points && b.net_points > c.net_points && wins(a.entry_id) === 1;
        });
        if (!G) return null;
        const rows = ranking(G);
        const [winner, second] = rows;
        const rowText = (sel, name) => (Array.from(document.querySelectorAll(sel)).map(tr => tr.innerText.replace(/\\s+/g, ' ')).find(t => t.includes(name)) || '');
        const snap = async () => {
          await app.switchTab('gameweek-view');
          await app.selectGW(G);
          const out = { winnerRow: rowText('#matchday-table-body tr', winner.team_name), secondRow: rowText('#matchday-table-body tr', second.team_name) };
          out.ovPx = Math.round(document.documentElement.scrollWidth - window.innerWidth);
          await app.selectGW(${MAX_GW});
          out.laterRow = rowText('#matchday-table-body tr', winner.team_name);
          await app.switchTab('prizes-view');
          out.prizeRow = rowText('#prizes-view tr', winner.team_name);
          return out;
        };
        const before = await snap();
        app.data.joined_teams = { [winner.entry_id]: { joined_gw: G + 1, not_counted: [[1, G]] } };
        const after = await snap();
        delete app.data.joined_teams;
        return { gw: G, before, after };
      })()`);
      if (!resJoin) skip(`${dev.name}: no Gameweek with a one-time clear winner yet, the late joiner check did not run`);
      else {
        assert.ok(resJoin.before.winnerRow.startsWith('1 '), `${dev.name} 40700 GW${resJoin.gw} winner should rank 1 before the simulation`);
        assert.ok(resJoin.after.winnerRow.startsWith('- ') && resJoin.after.winnerRow.includes(`เข้าลีก GW ${resJoin.gw + 1}`), `${dev.name} late joiner should be unranked with a joined badge: ${resJoin.after.winnerRow}`);
        assert.ok(resJoin.after.secondRow.startsWith('1 '), `${dev.name} runner-up should win when the top team had not joined yet: ${resJoin.after.secondRow}`);
        assert.equal(resJoin.after.laterRow, resJoin.before.laterRow, `${dev.name} Gameweeks after joining must not change`);
        assert.ok(resJoin.before.prizeRow.includes(WEEKLY_PRIZE) && !resJoin.after.prizeRow.includes(WEEKLY_PRIZE), `${dev.name} weekly prize must leave the late joiner: ${resJoin.after.prizeRow}`);
        assert.ok(resJoin.after.ovPx <= 1, `${dev.name} 40700 joined badge overflow ${resJoin.after.ovPx}`);
      }

      // 3b. First weeks of a season: mini-game tabs without rounds (audit Med #27)
      for (const [lid, key, tab] of [['5349', 'bramannPredData', 'bramann-prediction-view'], ['5349', 'bramannChalData', 'bramann-challenge-view'], ['187827', 'shi62Data', 'shi62-special-view']]) {
        await cdp.send('Page.navigate', { url: `${baseUrl}/${lid}/` });
        await settle(cdp, 800);
        const empty = await evalJS(cdp, `(async () => {
          const view = () => document.getElementById('${tab}');
          app.setLanguage('th');
          app.switchTab('${tab}');
          for (let i = 0; i < 50 && !view().innerText.includes('GW'); i++) await new Promise(r => setTimeout(r, 100));
          const full = app.${key};
          app.${key} = { ...full, gameweeks: [], cumulative_standings: [] };
          app.switchTab('gameweek-view');
          app._renderedState = {};
          app.switchTab('${tab}');
          await window.__settle(200);
          const button = view().querySelector('[data-minigame-admin]');
          return { text: view().innerText, buttonHeight: button ? button.getBoundingClientRect().height : 0, ovPx: Math.round(document.documentElement.scrollWidth - window.innerWidth) };
        })()`);
        assert.ok(empty.text.includes('ยังไม่มีงวดในฤดูกาลนี้'), `${dev.name} ${tab} must explain that there are no rounds yet: ${empty.text.slice(0, 120)}`);
        assert.ok(empty.buttonHeight >= 32, `${dev.name} ${tab} must keep the admin button, or the first round can never be added`);
        assert.ok(empty.ovPx <= 1, `${dev.name} ${tab} empty state overflow ${empty.ovPx}`);
      }

      // 4. Tier 2: a team that left is gone from the next Gameweek and the overall table
      if (TIER2_LEFT) {
        await cdp.send('Page.navigate', { url: `${baseUrl}/${TIER2}/` });
        await settle(cdp, 800);
        const tier2 = await evalJS(cdp, `(async () => {
          app.switchTab('gameweek-view');
          app.setLanguage('th');
          await app.selectGW(${TIER2_LEFT.last_gw + 1});
          // Every row of the Gameweek, not only the 50 on the first page
          const inGw = app.data.gameweeks['${TIER2_LEFT.last_gw + 1}'].results.some(r => Number(r.entry_id) === ${TIER2_LEFT.entry_id});
          const text = (id) => (document.getElementById(id)?.innerText || '').trim();
          return { inGw, inOverall: app.getLeaderboardTeams().some(t => Number(t.entry_id) === ${TIER2_LEFT.entry_id}),
            matchday: text('matchday-table-body'), overall: text('overall-standings-body'), ovPx: Math.round(document.documentElement.scrollWidth - window.innerWidth) };
        })()`);
        assert.ok(tier2.matchday && tier2.overall, `${dev.name} ${TIER2} both tables should render rows`);
        assert.deepEqual([tier2.inGw, tier2.inOverall, tier2.matchday.includes(TIER2_LEFT.entry_name), tier2.overall.includes(TIER2_LEFT.entry_name)], [false, false, false, false], `${dev.name} ${TIER2} must exclude ${TIER2_LEFT.entry_name}`);
        assert.ok(tier2.ovPx <= 1, `${dev.name} ${TIER2} overflow ${tier2.ovPx}`);
      }
    }

    assert.equal(errors.length, 0, `CDP Errors: ${errors.join(' | ')}`);
    console.log(`ALL 4-DEVICE DEPARTED, LATE JOINER & MULTI-LEAGUE ISOLATION CDP CHECKS PASSED (${LEFT_LEAGUES.join(', ')} Non-Prize, ${FLAGSHIP} Active + Global Radar, ${TIER2} Tier 2, 0 errors, 0 overflow)!`);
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
