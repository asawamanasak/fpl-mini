// Answers every request the local staging Worker sends out, so no suite needs the real FPL or GitHub servers.
// FPL is invented here. GitHub raw files and the public site are read from this workspace, so the Worker
// always checks the files being tested instead of what was last pushed.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MOCK_PORT = 8791; // also in tests/fixtures/order_worker_entry.mjs
const PAGE_SIZE = 50;

/** Put these right after `wrangler dev` to run the real Worker with its outgoing requests sent to the mock. */
export const MOCKED_WORKER_ARGS = ['../tests/fixtures/order_worker_entry.mjs', '--config', 'wrangler.toml'];

/** Chrome flags that cut every host except this computer, so a page cannot quietly depend on a live service. */
export const OFFLINE_CHROME_ARGS = ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost'];

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/** A Gameweek in one of three states. Player 1 leads the bonus points (BPS) of fixture GW*10+1. */
function fixturesOf(gw, phase) {
  return [0, 1].map((i) => ({
    id: gw * 10 + 1 + i, event: gw, kickoff_time: '2026-08-15T14:00:00Z', team_h: i * 2 + 1, team_a: i * 2 + 2,
    started: phase !== 'upcoming', finished: phase === 'finished', finished_provisional: phase === 'finished', postponed: false,
    minutes: phase === 'finished' ? 90 : phase === 'live' ? 70 : 0,
    team_h_score: phase === 'upcoming' ? null : 1, team_a_score: phase === 'upcoming' ? null : 0,
    stats: phase === 'upcoming' ? [] : [{ identifier: 'bps', h: [{ element: i * 2 + 1, value: 40 }], a: [{ element: i * 2 + 2, value: 30 }] }],
  }));
}
function elementsOf(gw, phase) {
  return Array.from({ length: 300 }, (_, i) => {
    const id = i + 1;
    const fixture = gw * 10 + 1 + (Math.floor(i / 2) % 2);
    const played = phase !== 'upcoming' && id <= 4;
    const minutes = played ? (phase === 'finished' ? 90 : 70) : 0;
    const bonus = phase === 'finished' && played ? (id % 2 ? 3 : 2) : 0;
    const bps = played ? (id % 2 ? 40 : 30) : 0;
    return {
      id,
      stats: { minutes, total_points: played ? 2 + bonus : 0, bonus, bps, starts: played ? 1 : 0 },
      explain: [{ fixture, stats: played ? [{ identifier: 'minutes', points: 2, value: minutes }, { identifier: 'bps', points: 0, value: bps }, { identifier: 'bonus', points: bonus, value: bonus }] : [] }],
    };
  });
}

/**
 * Start the mock. Change `state` while a suite runs to play another situation:
 *   down      HTTP status every FPL request gets (0 = FPL is up)
 *   broken    url fragment -> HTTP status, for one failing FPL address
 *   slowMs    delay before FPL answers
 *   teams     league ID -> number of teams (default 10, 0 = the league does not exist)
 *   phases    Gameweek -> 'upcoming' | 'live' | 'finished' (default: finished up to currentGw)
 *   files     path in this repo -> object served instead of the real file, or null for 404
 */
export async function startMockUpstream() {
  const meta = readJson('data/admin_summary.json');
  const state = { down: 0, broken: {}, slowMs: 0, teams: { 999999999: 0 }, phases: {}, files: {}, currentGw: Math.max(1, Number(meta.max_gw) || 1) };
  const requests = [];
  const dispatches = [];
  const emails = [];
  const unexpected = [];

  const phaseOf = (gw) => state.phases[gw] || (gw <= state.currentGw ? 'finished' : 'upcoming');

  function fpl(url) {
    const p = url.pathname.replace('/fantasy.premierleague.com/api/', '');
    if (p === 'event-status/') return { status: [], leagues: 'Updated' };
    if (p === 'bootstrap-static/') {
      return {
        events: Array.from({ length: 38 }, (_, i) => ({
          id: i + 1, name: `Gameweek ${i + 1}`, is_current: i + 1 === state.currentGw, is_next: i === state.currentGw,
          finished: phaseOf(i + 1) === 'finished', data_checked: phaseOf(i + 1) === 'finished',
        })),
        teams: [], elements: [],
      };
    }
    if (p === 'fixtures/') return fixturesOf(Number(url.searchParams.get('event')), phaseOf(Number(url.searchParams.get('event'))));
    let m = /^event\/(\d+)\/live\/$/.exec(p);
    if (m) return { elements: elementsOf(Number(m[1]), phaseOf(Number(m[1]))) };
    m = /^leagues-classic\/(\d+)\/standings\/$/.exec(p);
    if (m) {
      const total = state.teams[m[1]] ?? 10;
      if (total === 0) return null;
      const page = Math.max(1, Number(url.searchParams.get('page_standings')) || 1);
      const first = (page - 1) * PAGE_SIZE;
      const count = Math.max(0, Math.min(PAGE_SIZE, total - first));
      return {
        league: { id: Number(m[1]), name: `Mock League ${m[1]}`, created: '2026-07-20T00:00:00Z', admin_entry: 1 },
        standings: {
          has_next: first + count < total,
          results: Array.from({ length: count }, (_, i) => {
            const n = first + i + 1;
            return { entry: n, entry_name: `Team ${n}`, player_name: `Manager ${n}`, rank: n, last_rank: n, event_total: 50, total: 5000 - n };
          }),
        },
        new_entries: { has_next: false, results: [] },
      };
    }
    m = /^entry\/(\d+)\/event\/(\d+)\/picks\/$/.exec(p);
    if (m) {
      return {
        active_chip: null, automatic_subs: [], entry_history: { event: Number(m[2]), points: 60, total_points: 600 },
        picks: Array.from({ length: 15 }, (_, i) => ({ element: i + 1, position: i + 1, multiplier: i === 0 ? 2 : i < 11 ? 1 : 0, is_captain: i === 0, is_vice_captain: i === 1, element_type: 3 })),
      };
    }
    m = /^entry\/(\d+)\/$/.exec(p);
    return m ? { id: Number(m[1]), summary_overall_rank: 12345 } : null;
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const url = new URL(req.url, 'http://mock');
    const host = url.pathname.split('/')[1];
    requests.push(`${host}${url.pathname.slice(host.length + 1)}${url.search}`);
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };
    const file = (rel) => {
      if (rel in state.files) return state.files[rel] === null ? json(404, {}) : json(200, state.files[rel]);
      let abs = path.join(ROOT, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) abs = path.join(abs, 'index.html');
      if (!abs.startsWith(ROOT + path.sep) || !fs.existsSync(abs)) return json(404, {});
      res.writeHead(200, { 'Content-Type': abs.endsWith('.json') ? 'application/json' : 'text/html; charset=utf-8' });
      return fs.createReadStream(abs).pipe(res);
    };

    if (host === 'fantasy.premierleague.com') {
      if (state.slowMs) await new Promise((r) => setTimeout(r, state.slowMs));
      const broken = Object.entries(state.broken).find(([part]) => url.pathname.includes(part));
      if (state.down || broken) return json(state.down || broken[1], {});
      const body = fpl(url);
      return json(body === null ? 404 : 200, body === null ? {} : body);
    }
    if (host === 'raw.githubusercontent.com') return file(decodeURIComponent(url.pathname.split('/').slice(5).join('/')));
    if (host === '127.0.0.1:8000' || host === 'localhost:8000') {
      const rel = decodeURIComponent(url.pathname.slice(host.length + 2));
      if (rel in state.files) return file(rel);
      try { // the suite's own site, when it runs one
        const site = await fetch(`http://127.0.0.1:8000${url.pathname.slice(host.length + 1)}${url.search}`);
        res.writeHead(site.status, { 'Content-Type': site.headers.get('content-type') || 'text/plain' });
        return res.end(Buffer.from(await site.arrayBuffer()));
      } catch (_) { return file(rel); }
    }
    if (host === 'api.resend.com') { emails.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); return json(200, { id: 'mock' }); }
    if (host === 'api.github.com') {
      if (url.pathname.endsWith('/dispatches')) { dispatches.push(url.pathname); return json(204); }
      return json(200, { total_count: 0, workflow_runs: [] });
    }
    unexpected.push(host);
    return json(404, {});
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(MOCK_PORT, '127.0.0.1', resolve);
  });
  return { state, requests, dispatches, emails, unexpected, close: () => { server.closeAllConnections(); server.close(); } };
}
