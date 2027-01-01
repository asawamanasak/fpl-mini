#!/usr/bin/env node
/**
 * Publishing saved mini-games to the public page (audit Med #19).
 * Runs the real Worker functions against in-memory D1/KV stand-ins, no browser or network needed.
 */
import assert from 'node:assert/strict';
import { handlePublicMinigamesGet, rebuildLeagueMinigameKvSnapshot } from '../workers/minigame-api.js';

const MAX_AGE_SECONDS = 600;
const LID = '5349';
const KEY = `minigames:public:${LID}`;

// GW1 is settled by hand, so no live fixtures are fetched
const row = (version) => ({
  game_type: 'bramann_prediction', gw_key: 'GW1', gw_num: 1, sort_order: 1, is_deleted: 0, version,
  payload_json: JSON.stringify({ gw_key: 'GW1', gw_num: 1, matches: [] }), updated_by_name: 'Oak', updated_at: '2027-01-01',
});

function makeEnv(rows) {
  const store = new Map();
  const env = {
    store,
    writes: [],
    failPut: false,
    failDelete: false,
    rows,
    DB: {
      batch: async () => [],
      prepare: () => {
        const stmt = { bind: () => stmt, all: async () => ({ results: env.rows }), first: async () => null, run: async () => ({}) };
        return stmt;
      },
    },
    ANALYTICS_KV: {
      get: async (key) => (store.has(key) ? JSON.parse(store.get(key)) : null),
      put: async (key, value, opts) => {
        if (env.failPut) throw new Error('KV PUT failed: 429 Too Many Requests');
        env.writes.push({ key, ttl: opts && opts.expirationTtl });
        store.set(key, value);
      },
      delete: async (key) => {
        if (env.failDelete) throw new Error('KV DELETE failed');
        store.delete(key);
      },
    },
  };
  return env;
}

async function publicVersion(env, league = LID) {
  const resp = await handlePublicMinigamesGet(
    new Request(`https://api.example.test/api/minigames/public?league=${league}`),
    env,
    null,
    { CORS_HEADERS: {}, FPL_HEADERS: {}, fetchUpstreamWithTimeout: async () => { throw new Error('no network in this test'); } }
  );
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.ok(!('cached_at' in body), 'cached_at is internal and must not be published');
  const first = body.overrides.bramann_prediction[0];
  return first ? first.version : null;
}

const realWarn = console.warn;
console.warn = () => {};

// 1. Normal save: the public page shows the new version and the copy is short-lived
let env = makeEnv([row(1)]);
let res = await rebuildLeagueMinigameKvSnapshot(env, LID, null, '');
assert.equal(res.public_delayed, false);
assert.equal(res.snapshot.overrides.bramann_prediction[0].version, 1);
assert.deepEqual(env.writes, [{ key: KEY, ttl: MAX_AGE_SECONDS }]);
assert.equal(await publicVersion(env), 1);

// 2. KV write fails but the old copy can be removed: the public page reads D1 and is up to date
env.rows = [row(2)];
env.failPut = true;
res = await rebuildLeagueMinigameKvSnapshot(env, LID, null, '');
assert.equal(res.public_delayed, false);
assert.equal(await publicVersion(env), 2, 'Public page must show v2 after a failed KV write');

// 3. KV write and delete both fail: the admin is told, and the old copy expires within 10 minutes
env = makeEnv([row(1)]);
await rebuildLeagueMinigameKvSnapshot(env, LID, null, '');
env.rows = [row(2)];
env.failPut = true;
env.failDelete = true;
res = await rebuildLeagueMinigameKvSnapshot(env, LID, null, '');
assert.equal(res.public_delayed, true, 'The admin must be warned when visitors can still see old results');
assert.equal(await publicVersion(env), 1);
const old = JSON.parse(env.store.get(KEY));
env.store.set(KEY, JSON.stringify({ ...old, cached_at: Date.now() - (MAX_AGE_SECONDS + 1) * 1000 }));
assert.equal(await publicVersion(env), 2, 'A copy older than 10 minutes must be ignored');

// 4. Copies written by the previous release (7-day life, no cached_at) are ignored
env = makeEnv([row(2)]);
env.store.set(KEY, JSON.stringify({ league_id: LID, updated_at: '', overrides: { bramann_prediction: [row(1)] } }));
assert.equal(await publicVersion(env), 2);
assert.deepEqual(env.writes, [{ key: KEY, ttl: MAX_AGE_SECONDS }]);

// 5. Random league ids never use up KV writes
env = makeEnv([]);
for (let n = 0; n < 20; n++) assert.equal(await publicVersion(env, String(900000 + n)), null);
assert.equal(env.writes.length, 0, 'Leagues without mini-game rows must not write to KV');

console.warn = realWarn;
console.log('✅ Mini-game publishing OK (failed KV writes, 10-minute limit, old copies, random league ids)');
