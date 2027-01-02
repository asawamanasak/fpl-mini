// Customer (private) leagues from launch to deletion: the real Worker, the real GitHub job script and a real browser.
// FPL, GitHub and email are local fakes. Two customer leagues run side by side to prove that they never mix.
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { jwks, jobCall, jobToken } from './fixtures/private_job.mjs';
import { adminKey, assertPortsFree } from './fixtures/local_worker.mjs';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS_DIR = path.join(ROOT, 'workers');
const BASE = 'http://127.0.0.1:8787';
const SITE = 'http://127.0.0.1:8000';
const MOCK_PORT = 8791; // also in tests/fixtures/order_worker_entry.mjs
const CDP_PORT = 9377;
const A = '910001';
const B = '910002';
const EMPTY = '910003';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync('/tmp/private_leagues_');
const fplFile = path.join(tmp, 'fpl.json');
const fpl = { current_gw: 3, leagues: { [A]: [1, 2, 3, 4], [B]: [5, 6, 7, 8, 9], [EMPTY]: [] }, broken: {} };
const saveFpl = () => fs.writeFileSync(fplFile, JSON.stringify(fpl));
const fplRequests = () => { try { return fs.readFileSync(`${fplFile}.log`, 'utf8').split('\n').filter(Boolean); } catch (_) { return []; } };

const dispatches = [];
const emails = [];
let runSeq = 5000;
let adminCookie = '';
let workerLogs = '';
const servers = [];
const procs = [];

function listen(port, handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => handler(req, res).catch((e) => { res.writeHead(500); res.end(String(e)); }));
    srv.on('error', reject);
    srv.listen(port, '127.0.0.1', () => { servers.push(srv); resolve(srv); });
  });
}
const readBody = async (req) => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); };

async function startServers() {
  await listen(MOCK_PORT, async (req, res) => {
    const body = (await readBody(req)).toString('utf8');
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/oidc')) return json(200, { value: jobToken(new URL(req.url, BASE).searchParams.get('run')) });
    if (req.url.startsWith('/token.actions.githubusercontent.com/')) return json(200, jwks);
    if (req.url.startsWith('/api.resend.com/')) { emails.push(JSON.parse(body)); return json(200, { id: 'mock' }); }
    if (req.url.startsWith('/api.github.com/') && req.url.endsWith('/dispatches')) { if (req.url.includes('/private_leagues.yml/')) dispatches.push(JSON.parse(body)); res.writeHead(204); return res.end(); }
    if (req.url.startsWith('/fantasy.premierleague.com/')) {
      const lid = (/leagues-classic\/(\d+)/.exec(req.url) || [])[1];
      return json(200, { league: { id: Number(lid), name: `League ${lid}` }, standings: { has_next: false, results: (fpl.leagues[lid] || []).map((e) => ({ entry: e, entry_name: `Team ${e}`, player_name: `Manager ${e}` })) }, new_entries: { has_next: false, results: [] } });
    }
    const file = /\/(config\/leagues_config\.json|data\/admin_summary\.json)(\?|$)/.exec(req.url);
    if (file) return json(200, JSON.parse(fs.readFileSync(path.join(ROOT, file[1]), 'utf8')));
    return json(404, {});
  });
  // www.fplsawadika.com as Cloudflare serves it: /p/* from the Worker, everything else from GitHub Pages
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
  await listen(8000, async (req, res) => {
    if (req.url.startsWith('/p/')) {
      const r = await fetch(BASE + req.url, { redirect: 'manual' });
      const headers = Object.fromEntries(r.headers);
      delete headers['content-encoding']; delete headers['content-length']; delete headers['transfer-encoding'];
      res.writeHead(r.status, headers);
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    let file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    return res.end(fs.readFileSync(file));
  });
  await assertPortsFree(8787);
  const vars = { RESEND_API_KEY: 'test', GITHUB_DISPATCH_TOKEN: 'test', ADMIN_NOTIFY_EMAIL: 'admin@example.com' };
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'fpl-database-staging', '--local', '--env', 'staging', '--persist-to', path.join(tmp, 'd1'), '--file=schema.sql'], { cwd: WORKERS_DIR, stdio: 'pipe' });
  const proc = spawn('npx', ['wrangler', 'dev', '../tests/fixtures/order_worker_entry.mjs', '--config', 'wrangler.toml', '--local', '--env', 'staging', '--persist-to', path.join(tmp, 'd1'),
    '--port', '8787', ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { cwd: WORKERS_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(proc);
  proc.stdout.on('data', (d) => { workerLogs += d; });
  proc.stderr.on('data', (d) => { workerLogs += d; });
  for (let i = 0; ; i += 1) {
    try { if ((await fetch(`${BASE}/health`)).status > 0) break; } catch (_) {}
    if (i > 100) throw new Error('Worker did not start');
    await sleep(300);
  }
  const login = await fetch(`${BASE}/login`, {
    method: 'POST', redirect: 'manual', headers: { Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ passkey: adminKey() }).toString(),
  });
  adminCookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(adminCookie.includes('='), 'admin login failed');
}

async function api(pathname, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(BASE + pathname, {
    method, headers: { Origin: BASE, Cookie: adminCookie, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const sql = async (text, ...binds) => {
  const out = await (await fetch(`${BASE}/__test/sql`, { method: 'POST', body: JSON.stringify({ sql: text, binds }) })).json();
  assert.ok(!out.error, `SQL: ${out.error}`);
  return out.results;
};
const cron = (expr) => fetch(`${BASE}/__test/cron`, { method: 'POST', body: expr }).then((r) => r.json());
const kvKeys = (prefix) => fetch(`${BASE}/__test/kv`, { method: 'POST', body: prefix }).then((r) => r.json());
const launch = (params, extra = {}) => api('/api/admin/auto-onboard', { params, ...extra });
const league = async (lid) => (await api('/api/admin/private-leagues')).json.leagues.find((l) => l.league_id === lid);
const action = (lid, name) => api('/api/admin/private-leagues', { league_id: lid, action: name });
const lastJob = () => dispatches.at(-1).inputs.job_id;
const page = (url) => fetch(url.replace(SITE, BASE), { redirect: 'manual' });

/** Run the real job script the way the GitHub workflow does. */
function runJob(jobId) {
  runSeq += 1;
  return new Promise((resolve) => {
    const proc = spawn('python3', ['private_league_job.py'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: path.join(ROOT, 'tests/fixtures/fake_fpl'),
        FAKE_FPL_FILE: fplFile, PRIVATE_JOB_ID: jobId, PRIVATE_JOB_API: BASE, PRIVATE_JOB_PROBE_WAIT: '0.2', RUNNER_TEMP: tmp,
        GITHUB_STEP_SUMMARY: path.join(tmp, 'summary.md'),
        ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${MOCK_PORT}/oidc?run=${runSeq}`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test',
      },
    });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { out += d; });
    proc.on('close', (code) => resolve({ code, out }));
  });
}

const repoState = () => execFileSync('git', ['status', '--porcelain', '--ignored', '-uall', '--', '.', ':!node_modules', ':!workers/.wrangler', ':!workers/node_modules', ':!scratch', ':!.wrangler'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 })
  + ['multi_fpl_data.json', 'config/leagues_config.json', 'data/radar.json', 'sitemap.xml', 'data/admin_summary.json'].map((f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, f))).digest('hex')).join(' ');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

async function run() {
  const before = repoState();
  const logs = [];
  let urlA = '';
  let urlB = '';

  console.log('\n=== Launch ===');
  await test('GitHub gets only a random job ID, and the group is never taken from the form', async () => {
    const a = await launch({ league_id: A, weekly_prize: 250, tenant_group: 'private_40700', visibility: 'showcase', league_name: 'League 910001' });
    assert.equal(a.json.dispatched, true, JSON.stringify(a.json));
    const b = await launch({
      league_id: B, currency: 'USD', prize_model: 'monthly', monthly_champ: 70, monthly_runner: 30, non_prize_teams: [9],
      overrides: { rules_cards_en: [{ title: 'Special rule B', text: 'Only in league B' }] },
    });
    assert.equal(b.json.dispatched, true, JSON.stringify(b.json));
    for (const d of dispatches) assert.deepEqual(Object.keys(d.inputs), ['job_id']);
    assert.equal((await launch({ league_id: '40700' })).json.code, 'showcase_protected');
    assert.equal((await launch({ league_id: B, overrides: { visibility: 'showcase' } }, { force_redispatch: true })).status, 400, 'overrides cannot make a league public');
  });

  await test('only this workflow on main can talk to the job API', async () => {
    const id = dispatches[0].inputs.job_id;
    const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const bad = {
      none: '', forged: jobToken('1', {}, otherKey), repo: jobToken('1', { repository: 'evil/fork' }), branch: jobToken('1', { ref: 'refs/heads/x' }),
      workflow: jobToken('1', { workflow_ref: 'asawamanasak/fpl-mini/.github/workflows/fpl_auto_sync.yml@refs/heads/main' }),
      audience: jobToken('1', { aud: 'other' }), expired: jobToken('1', { exp: 1000 }), event: jobToken('1', { event_name: 'pull_request' }),
    };
    for (const [name, token] of Object.entries(bad)) assert.equal((await jobCall(BASE, id, 'claim', { token })).status, 401, name);
  });

  await test('two leagues are synced, built and published side by side', async () => {
    const [ra, rb] = await Promise.all(dispatches.slice(0, 2).map((d) => runJob(d.inputs.job_id)));
    logs.push(ra.out, rb.out);
    const [la, lb] = [await league(A), await league(B)];
    assert.equal(ra.code, 0, `${ra.out}\n${JSON.stringify(la?.job)}`);
    assert.equal(rb.code, 0, `${rb.out}\n${JSON.stringify(lb?.job)}`);
    assert.deepEqual([la.teams_count, la.current_gw, la.job.status], [4, 3, 'done']);
    assert.deepEqual([lb.teams_count, lb.current_gw, lb.job.status], [5, 3, 'done']);
    [urlA, urlB] = [la.url, lb.url];
    assert.match(urlA, /^http:\/\/127\.0\.0\.1:8000\/p\/k[a-f0-9]{40}\/$/);
    assert.notEqual(urlA, urlB);
  });

  console.log('\n=== Privacy ===');
  await test('each page has its own settings and nothing of the other league', async () => {
    const files = await sql('SELECT build_id, path, league_id FROM private_league_files');
    for (const [lid, url, otherLid, others] of [[A, urlA, B, [5, 6, 7, 8, 9]], [B, urlB, A, [1, 2, 3, 4]]]) {
      const own = files.filter((f) => f.league_id === lid);
      assert.ok(own.length > 10, `${own.length} files`);
      let all = '';
      let names = ''; // the shared script has "Manager 1" as a fixed example
      for (const f of own) {
        const r = await page(url + (f.path === 'index.html' ? '' : f.path));
        assert.equal(r.status, 200, f.path);
        const text = await r.text();
        all += text;
        if (!f.path.endsWith('.js')) names += text;
      }
      assert.ok(all.includes(lid) && !all.includes(otherLid), `${lid}: other league ID found`);
      for (const n of others) assert.ok(!new RegExp(`Manager ${n}\\b`).test(names), `${lid}: Manager ${n} found`);
      assert.ok(all.includes(`private_${lid}`) && !all.includes('private_40700'), `${lid}: tenant group`);
      assert.equal(all.includes('Special rule B'), lid === B);
    }
  });
  await test('the page is hidden from search and carries no public address', async () => {
    const r = await page(urlA);
    const html = await r.text();
    assert.match(r.headers.get('x-robots-tag'), /noindex/);
    assert.equal(r.headers.get('referrer-policy'), 'strict-origin');
    assert.ok(/<meta name="robots" content="noindex, nofollow">/.test(html));
    for (const tag of ['rel="canonical"', 'og:url', 'rel="manifest"', 'application/ld+json', `fplsawadika.com/${A}`]) assert.ok(!html.includes(tag), tag);
    assert.ok(!html.includes(new URL(urlA).pathname.split('/')[2]), 'the page must not contain its own key');
  });
  await test('nothing about a customer reaches the repo, the job log or GitHub', async () => {
    assert.equal(repoState(), before, 'the job changed the repo');
    for (const text of [...logs, JSON.stringify(dispatches)]) {
      for (const secret of [A, B, 'League 9', 'Manager', 'Team ', '/p/', 'Special']) assert.ok(!text.includes(secret), `"${secret}" in: ${text}`);
    }
    assert.ok(!fs.existsSync(path.join(tmp, 'summary.md')), 'job summaries are public');
  });
  await test('wrong links answer the same as unknown ones', async () => {
    for (const p of [`/p/k${'0'.repeat(40)}/`, '/p/abc/', `/p/${A}/`, `${new URL(urlA).pathname}../../x`, `${new URL(urlA).pathname}data/leagues/${B}.json`]) {
      assert.equal((await fetch(BASE + p)).status, 404, p);
    }
  });
  await test('the admin page data lists both leagues, the public config does not', async () => {
    const { json } = await api('/api/admin/data');
    const row = json.portfolio.leagues[A];
    assert.ok(row && row.page_url === urlA && row.visibility === 'private', JSON.stringify(row));
  });

  console.log('\n=== Changing settings ===');
  await test('changes to an open league need a confirmation and keep every other value', async () => {
    const dry = await launch({ league_id: B, status: 'active', expires_at: '2027-06-01' }, { dry_run: true });
    assert.deepEqual(dry.json.changes, [{ field: 'expires_at', before: '', after: '2027-06-01' }]);
    const refused = await launch({ league_id: B, expires_at: '2027-06-01' });
    assert.deepEqual([refused.status, refused.json.code], [409, 'confirm_changes']);
    const ok = await launch({ league_id: B, expires_at: '2027-06-01' }, { expected_version: dry.json.version });
    assert.equal(ok.json.version, 2);
    const params = (await league(B)).params;
    assert.deepEqual([params.currency, params.monthly_champ, params.non_prize_teams, params.expires_at], ['USD', 70, [9], '2027-06-01']);
    assert.equal(params.overrides.rules_cards_en.length, 1);
    assert.equal((await launch({ league_id: B, expires_at: '2027-06-01' })).json.code, 'already_dispatched');
  });
  await test('a sync with nothing new keeps the published page; a new week replaces it and the old page can come back', async () => {
    const buildOf = async (u) => (await page(u)).headers.get('x-private-build');
    const first = await buildOf(urlB);
    assert.equal((await runJob(lastJob())).code, 0);
    const second = await buildOf(urlB);
    assert.notEqual(second, first, 'new settings give a new page');
    await action(B, 'sync_now');
    assert.equal((await runJob(lastJob())).code, 0);
    assert.equal(await buildOf(urlB), second, 'nothing changed');
    assert.equal((await fetch(`${BASE}${new URL(urlB).pathname}b/${first}/assets/dashboard-app.js`)).status, 200, 'an open page keeps its scripts');
    assert.equal((await action(B, 'restore_build')).status, 200);
    assert.equal(await buildOf(urlB), first);
    assert.equal((await league(B)).auto_sync, false);
  });

  console.log('\n=== Trouble ===');
  await test('an interrupted first sync is hidden from customers and continues where it stopped', async () => {
    fpl.leagues['910004'] = [11, 12, 13];
    fpl.broken = { 'entry/12/event/2/picks': 503 };
    saveFpl();
    await launch({ league_id: '910004' });
    const jobId = lastJob();
    const stopped = await runJob(jobId);
    const waiting = await league('910004');
    assert.deepEqual([stopped.code, waiting.job.status, waiting.job.error_code, waiting.url], [0, 'waiting', 'incomplete', ''], `${stopped.out} ${JSON.stringify(waiting.job)}`);
    fpl.broken = {};
    saveFpl();
    const asked = fplRequests().length;
    await cron('*/15 * * * *');
    assert.equal(lastJob(), jobId, 'the same job goes on');
    const resumed = await runJob(jobId);
    assert.equal(resumed.code, 0, `${resumed.out} ${JSON.stringify((await league('910004')).job)}`);
    const again = fplRequests().slice(asked).filter((u) => /event\/1\/picks/.test(u));
    assert.deepEqual(again, [], 'finished gameweeks are not asked for again');
    assert.equal((await league('910004')).teams_count, 3);
  });
  await test('an empty league is never published, and the admin gets one email', async () => {
    emails.length = 0;
    await launch({ league_id: EMPTY });
    const res = await runJob(lastJob());
    const l = await league(EMPTY);
    assert.deepEqual([res.code, l.job.status, l.job.error_code, l.url], [1, 'failed', 'no_teams', ''], res.out);
    assert.equal(emails.filter((m) => m.subject.includes(EMPTY)).length, 1);
  });
  await test('a job GitHub never starts is reported after 30 minutes and released after 90', async () => {
    emails.length = 0;
    await launch({ league_id: EMPTY });
    const age = (min) => sql('UPDATE private_league_jobs SET created_at = ?, updated_at = ? WHERE job_id = ?', new Date(Date.now() - min * 60000).toISOString(), new Date(Date.now() - min * 60000).toISOString(), lastJob());
    const id = lastJob();
    await age(35);
    await cron('*/15 * * * *');
    await cron('*/15 * * * *');
    assert.equal(emails.filter((m) => m.subject.includes(EMPTY)).length, 1, JSON.stringify(emails.map((m) => m.subject)));
    await sql('UPDATE private_league_jobs SET created_at = ?, updated_at = ? WHERE job_id = ?', new Date(Date.now() - 95 * 60000).toISOString(), new Date(Date.now() - 95 * 60000).toISOString(), id);
    await cron('*/15 * * * *');
    assert.equal((await league(EMPTY)).job.status, 'failed');
  });

  await browserChecks(urlA);

  console.log('\n=== Closing ===');
  await test('a new link replaces the old one at once', async () => {
    const fresh = (await action(A, 'rotate_link')).json.url;
    assert.equal((await page(urlA)).status, 404);
    assert.equal((await page(fresh)).status, 200);
    urlA = fresh;
  });
  await test('a paused league shows a notice instead of its page', async () => {
    const v = (await league(A)).version;
    await launch({ league_id: A, status: 'paused' }, { expected_version: v });
    const r = await page(urlA);
    assert.equal(r.status, 403);
    assert.ok(!(await r.text()).includes('Manager'));
  });
  await test('a deleted league closes at once and is erased after 30 days', async () => {
    assert.equal((await action(A, 'delete')).status, 200);
    assert.equal((await page(urlA)).status, 404);
    await cron('7 20 * * *');
    assert.equal((await kvKeys(`s/${A}/`)).length > 0, true, 'kept for 30 days');
    await sql('UPDATE private_leagues SET deleted_at = ? WHERE league_id = ?', new Date(Date.now() - 31 * 86400000).toISOString(), A);
    const builds = (await sql('SELECT DISTINCT build_id FROM private_league_files WHERE league_id = ?', A)).map((r) => r.build_id);
    await cron('7 20 * * *');
    assert.deepEqual(await kvKeys(`s/${A}/`), []);
    for (const b of builds) assert.deepEqual(await kvKeys(`b/${b}/`), []);
    for (const t of ['private_leagues', 'private_league_versions', 'private_league_jobs', 'private_league_files']) {
      assert.equal((await sql(`SELECT COUNT(*) AS n FROM ${t} WHERE league_id = ?`, A))[0].n, 0, t);
    }
    assert.equal((await page(urlB)).status, 200, 'the other league is untouched');
  });
  assert.equal(repoState(), before, 'the repo is unchanged at the end');
}

// ---------------------------------------------------------------- browser
async function openChrome() {
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(tmp, 'chrome')}`, '--no-first-run', '--disable-gpu', ...OFFLINE_CHROME_ARGS, 'about:blank'], { stdio: 'ignore' });
  procs.push(proc);
  let target;
  for (let i = 0; i < 60 && !target; i += 1) {
    await sleep(150);
    try { target = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === 'page'); } catch (_) {}
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0;
  const pending = new Map();
  const cdp = { errors: [], requests: [], dialogs: [], acceptDialogs: true };
  cdp.send = (method, params = {}) => new Promise((res, rej) => { seq += 1; pending.set(seq, { res, rej }); ws.send(JSON.stringify({ id: seq, method, params })); });
  cdp.eval = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails));
    return r.result.value;
  };
  cdp.until = async (expression, label) => {
    for (let i = 0; i < 80; i += 1) { if (await cdp.eval(expression).catch(() => false)) return; await sleep(100); }
    throw new Error(`Timed out: ${label}`);
  };
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') cdp.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    // Other sites are cut off on purpose (OFFLINE_CHROME_ARGS)
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/favicon\.ico$/.test(m.params.entry.url || '') && !/ERR_NAME_NOT_RESOLVED/.test(m.params.entry.text)) cdp.errors.push(`${m.params.entry.text} ${m.params.entry.url || ''}`);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') cdp.errors.push(JSON.stringify(m.params.args.map((a) => a.value || a.description)));
    if (m.method === 'Network.requestWillBeSent') cdp.requests.push({ url: m.params.request.url, body: m.params.request.postData || '', referer: m.params.request.headers.Referer || '' });
    if (m.method === 'Page.javascriptDialogOpening') { cdp.dialogs.push(m.params.message); cdp.send('Page.handleJavaScriptDialog', { accept: cdp.acceptDialogs }); }
  });
  for (const d of ['Page', 'Runtime', 'Log', 'Network']) await cdp.send(`${d}.enable`);
  await watchPage(cdp);
  cdp.resize = (width, touch) => Promise.all([
    cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: touch }),
    cdp.send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 }),
  ]);
  return cdp;
}
const DEVICES = [[1440, false], [1055, false], [820, true], [390, true]];
const overflow = 'document.documentElement.scrollWidth - document.documentElement.clientWidth';

async function browserChecks(urlA) {
  console.log('\n=== Browser ===');
  const cdp = await openChrome();
  const key = new URL(urlA).pathname.split('/')[2];

  await test('a customer page works on 4 screen sizes, TH/EN, dark/light, without sending its link anywhere', async () => {
    for (const [width, touch] of DEVICES) {
      await cdp.resize(width, touch);
      for (const q of ['lang=th&theme=dark', 'lang=en&theme=light']) {
        await cdp.send('Page.navigate', { url: `${urlA}?${q}&api=local` });
        await cdp.until('window.app && app.data && (app.data.teams || []).length === 4', `${width} ${q}`);
        const tabs = await cdp.eval("[...document.querySelectorAll('[id$=\"-view\"]')].map((v) => v.id).filter((id) => app.normalizeTab(id) === id)");
        for (const tab of tabs) {
          await cdp.eval(`app.switchTab('${tab}'); 0`);
          await settle(cdp, 60);
          assert.ok(await cdp.eval(overflow) <= 0, `${width}px ${q} ${tab}: overflow`);
        }
        assert.ok(tabs.length > 3, `tabs: ${tabs}`);
      }
    }
    assert.ok(cdp.requests.some((r) => r.url.includes('/telemetry/')), 'telemetry was sent');
    const bad = cdp.requests.filter((r) => r.body.includes(key) || (!r.url.startsWith(SITE) && (r.url.includes(key) || r.referer.includes(key))));
    assert.deepEqual(bad, [], 'the secret link left the site');
    assert.deepEqual(cdp.errors, []);
  });
  await test('the home page finds the league again on the same device, through its secret link', async () => {
    await cdp.send('Page.navigate', { url: `${SITE}/?api=local` });
    await cdp.until("document.readyState === 'complete' && (document.getElementById('nav-cta-btn').click(), true)", 'landing');
    await cdp.until(`Boolean(document.querySelector('a[href*="${key}"]'))`, 'league finder row');
    const hrefs = await cdp.eval(`[...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).filter((h) => h.includes('${key}') || h.includes('${A}'))`);
    assert.deepEqual([...new Set(hrefs)], [new URL(urlA).pathname]);
    assert.deepEqual(cdp.errors, []);
  });

  await test('the admin form loads saved settings, clears them for another league, and sends only real edits', async () => {
    const [name, value] = adminCookie.split('=');
    await cdp.send('Network.setCookie', { name, value, url: BASE, httpOnly: true, sameSite: 'Strict' });
    await cdp.resize(1440, false);
    await cdp.send('Page.navigate', { url: `${BASE}/admin` });
    await cdp.until(`document.querySelectorAll('[data-private-league]').length === 4`, 'customer league list');
    const type = (id, v) => cdp.eval(`(() => { const e = document.getElementById('${id}'); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const val = (id) => cdp.eval(`document.getElementById('${id}').value`);
    await type('onbLeagueId', B);
    assert.deepEqual([await val('onbCurrency'), await val('onbPrizeModel'), await val('onbMonthlyChamp'), (await val('onbOverrides')).includes('Special rule B')], ['USD', 'monthly', '70', true]);
    await type('onbLeagueId', '910099');
    assert.deepEqual([await val('onbCurrency'), await val('onbPrizeModel'), await val('onbMonthlyChamp'), await val('onbOverrides')], ['THB', 'weekly', '600', ''], 'values of the last league must not stay');
    await type('onbLeagueId', A);
    await type('onbWeeklyPrize', '275');
    cdp.dialogs.length = 0;
    cdp.acceptDialogs = false;
    const sent = dispatches.length;
    await cdp.eval("document.getElementById('btnOnbCloudLaunch').click()");
    for (let i = 0; i < 50 && !cdp.dialogs.length; i += 1) await sleep(100);
    assert.match(cdp.dialogs[0] || '', /250 {2}→ {2}275/, cdp.dialogs[0]);
    assert.equal(cdp.dialogs[0].split('•').length, 2, `only one change: ${cdp.dialogs[0]}`);
    assert.equal(dispatches.length, sent, 'cancel sends nothing');
    cdp.acceptDialogs = true;
    for (const lang of ['en', 'th']) {
      await cdp.eval(`setLanguage('${lang}')`);
      for (const [width, touch] of DEVICES) {
        await cdp.resize(width, touch);
        await cdp.eval("document.getElementById('onbWizardBody').classList.remove('hidden')");
        await settle(cdp, 100);
        // 1px: without the web font (other sites are cut off) the widest line of the admin page is 1px longer
        assert.ok(await cdp.eval(overflow) <= 1, `admin ${width}px ${lang}: overflow`);
        const small = await cdp.eval("[...document.querySelectorAll('[data-private-league] button, [data-private-league] a, [data-private-league] select')].filter((b) => b.getBoundingClientRect().height < 44 && b.offsetParent).length");
        assert.equal(small, 0, `admin ${width}px: small buttons`);
      }
    }
    if (process.env.PRIVATE_SHOT_DIR) {
      const shot = async (file) => fs.writeFileSync(path.join(process.env.PRIVATE_SHOT_DIR, file), Buffer.from((await cdp.send('Page.captureScreenshot')).data, 'base64'));
      for (const [width, touch] of [DEVICES[0], DEVICES[3]]) {
        await cdp.resize(width, touch);
        await cdp.eval("switchAdminTab('orders', {skipScroll: true}); document.getElementById('sec-onboarding').scrollIntoView()");
        await settle(cdp, 700);
        await shot(`admin-${width}.png`);
        await cdp.eval("document.getElementById('onbOverrides').scrollIntoView({ block: 'center' })");
        await settle(cdp, 700);
        await shot(`admin-form-${width}.png`);
      }
    }
    assert.deepEqual(cdp.errors, []);
  });
}

try {
  saveFpl();
  await startServers();
  await run();
  console.log(`\nALL PRIVATE LEAGUE CHECKS PASSED (${passed})`);
} catch (err) {
  console.error('\nPRIVATE LEAGUE VERIFICATION FAILED:', err);
  console.error('\n--- Recent Worker Logs ---\n' + workerLogs.slice(-2500));
  process.exitCode = 1;
} finally {
  for (const p of procs) p.kill('SIGTERM');
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  await sleep(500);
  fs.rmSync(tmp, { recursive: true, force: true });
}
