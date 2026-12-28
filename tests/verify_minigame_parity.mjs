#!/usr/bin/env node
/**
 * Exact THB-level Parity Verification:
 * Compares workers/minigame-engine.js against Python-generated outputs:
 *   - data/bramann_prediction.json
 *   - data/bramann_challenge.json
 *   - data/shi62_special.json
 * Also verifies exportGwToEditableDraft() round-trip on every historical GW1-GW14.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildFixturesIndex,
  computeBramannChallengeData,
  computeBramannPredictionData,
  computeShi62SpecialData,
  exportGwToEditableDraft,
  LIVESCORE_TEAMS,
  parseBramannPredictionText,
  parseShi62PredictionText,
  stripInvisibleChars,
  validateMinigameGwPayload,
} from '../workers/minigame-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const readTxt = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const fixturesJson = readJson('data/fixtures_results.json');
const fixturesIndex = buildFixturesIndex(fixturesJson);

const pyBramannPred = readJson('data/bramann_prediction.json');
const pyBramannChal = readJson('data/bramann_challenge.json');
const pyShi62 = readJson('data/shi62_special.json');
const league5349Data = readJson('data/leagues/5349.json');

console.log('1. Testing Bramann Prediction text parser & compute parity...');
const rawBramannTxt = readTxt('config/bramann_prediction.txt');
const parsedBramann = parseBramannPredictionText(rawBramannTxt);
const bpredOverrides = parsedBramann.gameweeks.map((gw) => ({
  game_type: 'bramann_prediction',
  gw_key: gw.gw_key,
  gw_num: gw.gw_num,
  sort_order: gw.sort_order,
  is_deleted: 0,
  payload_json: JSON.stringify(gw),
}));
const jsBramannPred = computeBramannPredictionData({ league_id: 5349 }, bpredOverrides, fixturesIndex);

assert.equal(jsBramannPred.gameweeks.length, pyBramannPred.gameweeks.length, 'Bramann Pred GW count mismatch');
assert.equal(jsBramannPred.total_season_matches, pyBramannPred.total_season_matches, 'Bramann Pred total_season_matches mismatch');
assert.equal(jsBramannPred.total_season_turnover, pyBramannPred.total_season_turnover, 'Bramann Pred total_season_turnover mismatch');

for (let gi = 0; gi < pyBramannPred.gameweeks.length; gi++) {
  const pyGw = pyBramannPred.gameweeks[gi];
  const jsGw = jsBramannPred.gameweeks[gi];
  assert.equal(jsGw.name, pyGw.name, `Bramann Pred GW name mismatch at ${gi}`);
  assert.equal(jsGw.matches.length, pyGw.matches.length, `Bramann Pred match count mismatch in ${pyGw.name}`);
  for (let mi = 0; mi < pyGw.matches.length; mi++) {
    const pm = pyGw.matches[mi];
    const jm = jsGw.matches[mi];
    assert.equal(jm.pool, pm.pool, `${pyGw.name} M${mi + 1} pool mismatch`);
    assert.equal(jm.status, pm.status, `${pyGw.name} M${mi + 1} status mismatch`);
    assert.equal(jm.winning_side, pm.winning_side, `${pyGw.name} M${mi + 1} winning_side mismatch`);
    assert.equal(jm.settled_by, pm.settled_by, `${pyGw.name} M${mi + 1} settled_by mismatch`);
    assert.deepEqual(jm.payouts, pm.payouts, `${pyGw.name} M${mi + 1} payouts mismatch`);
  }
}

assert.equal(jsBramannPred.cumulative_standings.length, pyBramannPred.cumulative_standings.length, 'Bramann Pred cum length mismatch');
for (let i = 0; i < pyBramannPred.cumulative_standings.length; i++) {
  const pc = pyBramannPred.cumulative_standings[i];
  const jc = jsBramannPred.cumulative_standings[i];
  assert.equal(jc.player.display_name, pc.player.display_name, `Bramann Pred cum rank ${i + 1} player mismatch`);
  assert.equal(jc.net, pc.net, `Bramann Pred cum net mismatch for ${pc.player.display_name}`);
  assert.equal(jc.won, pc.won, `Bramann Pred cum won mismatch for ${pc.player.display_name}`);
  assert.equal(jc.lost, pc.lost, `Bramann Pred cum lost mismatch for ${pc.player.display_name}`);
  assert.equal(jc.push, pc.push, `Bramann Pred cum push mismatch for ${pc.player.display_name}`);
  assert.equal(jc.legs_total, pc.legs_total, `Bramann Pred cum legs mismatch for ${pc.player.display_name}`);
}

// Round-trip via exportGwToEditableDraft
const bpredRoundTripOverrides = pyBramannPred.gameweeks.map((gw) => {
  const draft = exportGwToEditableDraft('bramann_prediction', gw);
  return {
    game_type: 'bramann_prediction',
    gw_key: draft.gw_key,
    gw_num: draft.gw_num,
    sort_order: draft.sort_order,
    is_deleted: 0,
    payload_json: JSON.stringify(draft),
  };
});
const jsBramannPredRt = computeBramannPredictionData({ league_id: 5349 }, bpredRoundTripOverrides, fixturesIndex);
assert.equal(jsBramannPredRt.total_season_turnover, pyBramannPred.total_season_turnover, 'Bramann Pred round-trip turnover mismatch');
assert.deepEqual(
  jsBramannPredRt.cumulative_standings.map(c => [c.player.display_name, c.net]),
  pyBramannPred.cumulative_standings.map(c => [c.player.display_name, c.net]),
  'Bramann Pred round-trip standings mismatch'
);
console.log(`   ✅ Bramann Prediction OK (${pyBramannPred.gameweeks.length} GWs, ${pyBramannPred.total_season_matches} matches, turnover ${pyBramannPred.total_season_turnover} THB)`);

console.log('2. Testing Shi\'62 Special text parser & compute parity...');
const rawShi62Txt = readTxt('config/shi62_special.txt');
const parsedShi62 = parseShi62PredictionText(rawShi62Txt);
const shi62Overrides = parsedShi62.gameweeks.map((gw) => ({
  game_type: 'shi62_special',
  gw_key: gw.gw_key,
  gw_num: gw.gw_num,
  sort_order: gw.sort_order,
  is_deleted: 0,
  payload_json: JSON.stringify(gw),
}));
const jsShi62 = computeShi62SpecialData({ league_id: 187827 }, shi62Overrides, fixturesIndex);

assert.equal(jsShi62.gameweeks.length, pyShi62.gameweeks.length, 'Shi62 GW count mismatch');
assert.equal(jsShi62.total_season_matches, pyShi62.total_season_matches, 'Shi62 total_season_matches mismatch');
assert.equal(jsShi62.total_season_turnover, pyShi62.total_season_turnover, 'Shi62 total_season_turnover mismatch');

for (let gi = 0; gi < pyShi62.gameweeks.length; gi++) {
  const pyGw = pyShi62.gameweeks[gi];
  const jsGw = jsShi62.gameweeks[gi];
  assert.equal(jsGw.name, pyGw.name, `Shi62 GW name mismatch at ${gi}`);
  assert.equal(jsGw.total_pool, pyGw.total_pool, `Shi62 total_pool mismatch in ${pyGw.name}`);
  assert.equal(jsGw.matches.length, pyGw.matches.length, `Shi62 match count mismatch in ${pyGw.name}`);
  for (let mi = 0; mi < pyGw.matches.length; mi++) {
    const pm = pyGw.matches[mi];
    const jm = jsGw.matches[mi];
    assert.equal(jm.pool, pm.pool, `Shi62 ${pyGw.name} M${mi + 1} pool mismatch`);
    assert.equal(jm.status, pm.status, `Shi62 ${pyGw.name} M${mi + 1} status mismatch`);
    assert.equal(jm.winning_option, pm.winning_option, `Shi62 ${pyGw.name} M${mi + 1} winning_option mismatch`);
    assert.deepEqual(jm.payouts, pm.payouts, `Shi62 ${pyGw.name} M${mi + 1} payouts mismatch`);
  }
}

assert.equal(jsShi62.cumulative_standings.length, pyShi62.cumulative_standings.length, 'Shi62 cum length mismatch');
for (let i = 0; i < pyShi62.cumulative_standings.length; i++) {
  const pc = pyShi62.cumulative_standings[i];
  const jc = jsShi62.cumulative_standings[i];
  assert.equal(jc.player.display_name, pc.player.display_name, `Shi62 cum rank ${i + 1} player mismatch`);
  assert.equal(jc.net, pc.net, `Shi62 cum net mismatch for ${pc.player.display_name}`);
  assert.equal(jc.won, pc.won, `Shi62 cum won mismatch for ${pc.player.display_name}`);
  assert.equal(jc.lost, pc.lost, `Shi62 cum lost mismatch for ${pc.player.display_name}`);
  assert.equal(jc.push, pc.push, `Shi62 cum push mismatch for ${pc.player.display_name}`);
}

const shi62RoundTripOverrides = pyShi62.gameweeks.map((gw) => {
  const draft = exportGwToEditableDraft('shi62_special', gw);
  return {
    game_type: 'shi62_special',
    gw_key: draft.gw_key,
    gw_num: draft.gw_num,
    sort_order: draft.sort_order,
    is_deleted: 0,
    payload_json: JSON.stringify(draft),
  };
});
const jsShi62Rt = computeShi62SpecialData({ league_id: 187827 }, shi62RoundTripOverrides, fixturesIndex);
assert.equal(jsShi62Rt.total_season_turnover, pyShi62.total_season_turnover, 'Shi62 round-trip turnover mismatch');
assert.deepEqual(
  jsShi62Rt.cumulative_standings.map(c => [c.player.display_name, c.net]),
  pyShi62.cumulative_standings.map(c => [c.player.display_name, c.net]),
  'Shi62 round-trip standings mismatch'
);
console.log(`   ✅ Shi'62 Special OK (${pyShi62.gameweeks.length} GWs, ${pyShi62.total_season_matches} matches, turnover ${pyShi62.total_season_turnover} THB)`);

console.log('3. Testing Bramann Challenge compute & round-trip parity...');
const rawChalConfig = readJson('config/bramann_challenge.json');
const chalOverrides = (rawChalConfig.gameweeks || []).map((gw) => ({
  game_type: 'bramann_challenge',
  gw_key: gw.name || `GW${gw.gw}`,
  gw_num: gw.gw,
  sort_order: 1,
  is_deleted: 0,
  payload_json: JSON.stringify({ gw_key: gw.name || `GW${gw.gw}`, gw_num: gw.gw, sort_order: 1, matches: gw.matches }),
}));
const jsBramannChal = computeBramannChallengeData({ league_id: 5349 }, chalOverrides, league5349Data);

assert.equal(jsBramannChal.gameweeks.length, pyBramannChal.gameweeks.length, 'Challenge GW count mismatch');
assert.equal(jsBramannChal.total_season_matches, pyBramannChal.total_season_matches, 'Challenge matches count mismatch');
assert.equal(jsBramannChal.total_season_turnover, pyBramannChal.total_season_turnover, 'Challenge turnover mismatch');

for (let gi = 0; gi < pyBramannChal.gameweeks.length; gi++) {
  const pyGw = pyBramannChal.gameweeks[gi];
  const jsGw = jsBramannChal.gameweeks[gi];
  for (let mi = 0; mi < pyGw.matches.length; mi++) {
    const pm = pyGw.matches[mi];
    const jm = jsGw.matches[mi];
    assert.equal(jm.team1_pts, pm.team1_pts, `Challenge ${pyGw.name} M${mi + 1} team1_pts mismatch`);
    assert.equal(jm.team2_pts, pm.team2_pts, `Challenge ${pyGw.name} M${mi + 1} team2_pts mismatch`);
    assert.equal(jm.winning_side, pm.winning_side, `Challenge ${pyGw.name} M${mi + 1} winning_side mismatch`);
    assert.equal(jm.pool, pm.pool, `Challenge ${pyGw.name} M${mi + 1} pool mismatch`);
    assert.deepEqual(jm.payouts, pm.payouts, `Challenge ${pyGw.name} M${mi + 1} payouts mismatch`);
  }
}
assert.deepEqual(
  jsBramannChal.cumulative_standings.map(c => [c.player.display_name, c.net, c.won, c.lost]),
  pyBramannChal.cumulative_standings.map(c => [c.player.display_name, c.net, c.won, c.lost]),
  'Challenge cumulative standings mismatch'
);

const chalRoundTripOverrides = pyBramannChal.gameweeks.map((gw) => {
  const draft = exportGwToEditableDraft('bramann_challenge', gw);
  return {
    game_type: 'bramann_challenge',
    gw_key: draft.gw_key,
    gw_num: draft.gw_num,
    sort_order: draft.sort_order,
    is_deleted: 0,
    payload_json: JSON.stringify(draft),
  };
});
const jsBramannChalRt = computeBramannChallengeData({ league_id: 5349 }, chalRoundTripOverrides, league5349Data);
assert.equal(jsBramannChalRt.total_season_turnover, pyBramannChal.total_season_turnover, 'Challenge round-trip turnover mismatch');
console.log(`   ✅ Bramann Challenge OK (${pyBramannChal.gameweeks.length} GWs, ${pyBramannChal.total_season_matches} matches, turnover ${pyBramannChal.total_season_turnover} THB)`);

const sharedTeams = readJson('config/minigame_teams.json');
assert.deepEqual(LIVESCORE_TEAMS, sharedTeams, 'workers/minigame-engine.js LIVESCORE_TEAMS must stay in parity with config/minigame_teams.json');

console.log('4. Testing LINE invisible Unicode (\\u200b / \\u00a0) sanitization...');
const zwBramannTxt = '\u200bGW17\u200b\n\u200bEVE -0.5 vs SUN\n\u200bEVE\u00a0Bx5\n\u200bSUN\u00a0Oakx5\n\n\u200bFUL v BHA -0.5\n\u200bFUL jrj\n\u200bBHA Dotmanx5';
const zwBramannParsed = parseBramannPredictionText(zwBramannTxt);
assert.equal(zwBramannParsed.gameweeks.length, 1, 'Zero-width space Bramann GW parse failed');
assert.equal(zwBramannParsed.gameweeks[0].gw_key, 'GW17');
assert.equal(zwBramannParsed.gameweeks[0].matches.length, 2);
assert.equal(zwBramannParsed.warnings.length, 0, `Unexpected warnings with zero-width chars: ${JSON.stringify(zwBramannParsed.warnings)}`);
for (const m of zwBramannParsed.gameweeks[0].matches) {
  assert(!/[\u200B-\u200D\uFEFF\u2060\u00AD\u00A0]/.test(JSON.stringify(m)), `Invisible char leaked into Bramann match: ${JSON.stringify(m)}`);
}
const zwBramannValidated = validateMinigameGwPayload('bramann_prediction', {
  ...zwBramannParsed.gameweeks[0],
  matches: [{
    ...zwBramannParsed.gameweeks[0].matches[0],
    title: '\u200bEVE -0.5 vs SUN',
    side1_code: '\u200bEVE',
  }],
});
assert.equal(zwBramannValidated.ok, true, 'validateMinigameGwPayload rejected sanitized Bramann payload');
assert.equal(zwBramannValidated.normalized.matches[0].title, 'EVE -0.5 vs SUN');
assert.equal(zwBramannValidated.normalized.matches[0].side1_code, 'EVE');

const zwShi62Txt = '\u200bGW17\u200b\n\u200bEVE -0.5 v SUN\n\u200bEVE / \u200bOo Totti\n\u200bSUN / \u200bDow\n\n\u200bFUL v BHA -0.5\n\u200bFUL / Oo\n\u200bBHA / Boy';
const zwShi62Parsed = parseShi62PredictionText(zwShi62Txt);
assert.equal(zwShi62Parsed.gameweeks.length, 1, 'Zero-width space Shi62 GW parse failed');
assert.equal(zwShi62Parsed.gameweeks[0].gw_key, 'GW17');
assert.equal(zwShi62Parsed.gameweeks[0].matches.length, 2);
assert.equal(zwShi62Parsed.warnings.length, 0, `Unexpected Shi62 warnings with zero-width chars: ${JSON.stringify(zwShi62Parsed.warnings)}`);
for (const m of zwShi62Parsed.gameweeks[0].matches) {
  assert(!/[\u200B-\u200D\uFEFF\u2060\u00AD\u00A0]/.test(JSON.stringify(m)), `Invisible char leaked into Shi62 match: ${JSON.stringify(m)}`);
}
assert.equal(stripInvisibleChars('\u200b\u00a0Hello\uFEFF'), ' Hello');
console.log('   ✅ Invisible LINE Unicode sanitization OK (Bramann + Shi62 + validateMinigameGwPayload)');

console.log('5. Testing P1-9 split Asian handicap (-0.5/-1), structured Shi62 handicap sync & payload validation...');
const splitBramann = parseBramannPredictionText('GW17\nARS -0.5/-1 : CHE\n\nARS Oak\n\nCHE Oo');
assert.equal(splitBramann.gameweeks.length, 1);
assert.equal(splitBramann.gameweeks[0].matches[0].side1_handicap, '-0.5/-1', `Expected -0.5/-1, got ${splitBramann.gameweeks[0].matches[0].side1_handicap}`);
const splitFixtures = buildFixturesIndex({
  events: { '17': [{ id: 999, home: 'ARS', away: 'CHE', home_score: 2, away_score: 0, started: true, finished: true, finished_provisional: true, postponed: false }] },
});
const splitBramannComputed = computeBramannPredictionData({ league_id: 5349 }, [{
  game_type: 'bramann_prediction', gw_key: 'GW17', gw_num: 17, sort_order: 1, is_deleted: 0,
  payload_json: JSON.stringify(splitBramann.gameweeks[0]),
}], splitFixtures);
assert.equal(splitBramannComputed.gameweeks[0].matches[0].settled_by, 'pending', 'Split handicap -0.5/-1 must stay pending for manual settlement');
assert.equal(splitBramannComputed.gameweeks[0].matches[0].winning_side, null);

const splitShi62 = parseShi62PredictionText('GW17\nARS -0.5/-1 v CHE\nARS / Oo\nCHE / Dow');
assert.equal(splitShi62.gameweeks[0].matches[0].side1_handicap, '-0.5/-1');
const splitShi62Computed = computeShi62SpecialData({ league_id: 187827 }, [{
  game_type: 'shi62_special', gw_key: 'GW17', gw_num: 17, sort_order: 1, is_deleted: 0,
  payload_json: JSON.stringify(splitShi62.gameweeks[0]),
}], splitFixtures);
assert.equal(splitShi62Computed.gameweeks[0].matches[0].settled_by, 'pending', 'Shi62 split handicap -0.5/-1 must stay pending');

// Structured Shi62 handicap edit should win even if stale title still says -0.5
const editedShi62Computed = computeShi62SpecialData({ league_id: 187827 }, [{
  game_type: 'shi62_special', gw_key: 'GW17', gw_num: 17, sort_order: 1, is_deleted: 0,
  payload_json: JSON.stringify({
    gw_key: 'GW17', gw_num: 17, sort_order: 1,
    matches: [{
      title: 'ARS (-0.5) vs CHE',
      side1_code: 'ARS', side2_code: 'CHE',
      side1_handicap: '-2.5', side2_handicap: '',
      options: [{ label: 'ARS', names: ['Oo'] }, { label: 'CHE', names: ['Dow'] }],
      result_mode: 'auto',
    }],
  }),
}], splitFixtures);
assert.equal(editedShi62Computed.gameweeks[0].matches[0].options[1].is_win, true, 'Structured side1_handicap=-2.5 must settle CHE winner on 2-0 score');
assert.ok(editedShi62Computed.gameweeks[0].matches[0].title.includes('-2.5'), `Title should sync to -2.5, got ${editedShi62Computed.gameweeks[0].matches[0].title}`);

// Payload validation guards
const badGwKey = validateMinigameGwPayload('bramann_prediction', {
  gw_num: 15, gw_key: 'GW16',
  matches: [{ side1_code: 'ARS', side2_code: 'CHE', side1_bets: [{ name: 'Oak', legs: 1 }], side2_bets: [{ name: 'Oo', legs: 1 }] }],
});
assert.equal(badGwKey.ok, false, 'Mismatched gw_key/gw_num must be rejected');

const badOpt2 = validateMinigameGwPayload('shi62_special', {
  gw_num: 17, gw_key: 'GW17',
  matches: [{
    side1_code: 'ARS', side2_code: 'CHE', side1_handicap: '-0.5', side2_handicap: '',
    options: [{ label: 'ARS', names: ['Oo'] }, { label: 'CHE', names: ['Dow'] }],
    result_mode: 'opt_2',
  }],
});
assert.equal(badOpt2.ok, false, 'opt_2 on 2-option Shi62 match must be rejected');
console.log('   ✅ Split handicap (-0.5/-1), structured Shi62 sync & payload validation OK');

console.log('\n🎉 ALL PARITY CHECKS PASSED (0 THB DELTA ACROSS ALL HISTORICAL DATA & DRAFT ROUND-TRIPS)');
