// Expected values for the browser suites, read from the config and the synced data of the current season.
// Team names, Gameweek numbers, team counts and prize money must come from here, never be typed into a suite (audit Med #30).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const cache = {};

export const CONFIG = readJson('config/leagues_config.json');
const SUMMARY = readJson('data/admin_summary.json');
export const SEASON = SUMMARY.season;
export const MAX_GW = Number(SUMMARY.max_gw) || 0;

/** data/leagues/{id}.json */
export const league = (lid) => (cache[lid] ||= readJson(`data/leagues/${lid}.json`));
const isPrizeTeam = (lid, entryId) => !(CONFIG[lid].non_prize_teams || []).map(Number).includes(Number(entryId));
export const thb = (n) => Number(n).toLocaleString('en-US');
const sum = (list) => list.reduce((a, b) => a + Number(b), 0);

/** Money that goes round each week: the weekly prizes, or for penalty leagues the fines minus the prize. */
export function weeklyBudget(lid) {
  const f = CONFIG[lid].features;
  return f.has_weekly_penalties ? sum(Object.values(f.weekly_penalty_tiers)) - f.weekly_prize_amount : f.weekly_prize_amount;
}

/** Share an amount equally, to the satang; the first teams get the satang that is left over. */
function split(total, ways) {
  const satang = Math.round(total * 100);
  return Array.from({ length: ways }, (_, i) => (Math.floor(satang / ways) + (i < satang % ways ? 1 : 0)) / 100);
}

/** The weekly side-pool by its rule (everyone pays the fee, 50/30/20), worked out apart from the prizes in the config. */
export function sidePool(lid) {
  const wa = CONFIG[lid].features.weekly_addon;
  const ids = wa.eligible_teams.map(Number);
  const podium = (teams) => [0.5, 0.3, 0.2].map((share) => Math.round(teams * wa.entry_fee_per_gw * share * 100) / 100);
  return {
    ids, teams: ids.length, tiers: podium(ids.length), reduced: podium(ids.length - 1),
    third: split(podium(ids.length)[2], 3), thirdHalves: split(podium(ids.length)[2], 2),
    outsider: league(lid).teams.find((t) => isPrizeTeam(lid, t.entry_id) && !ids.includes(Number(t.entry_id))),
  };
}

/**
 * A team that left the league in an earlier Gameweek: a real one when the season has one, else null and the suite
 * simulates it in the page. Its name must not belong to a team that is still there, because the suites search by name.
 */
export function departedTeam(lid) {
  const { teams, departed_teams: left = {} } = league(lid);
  const names = teams.map((t) => t.entry_name);
  return Object.values(left).find((d) => Number(d.last_gw) >= 1 && Number(d.last_gw) < MAX_GW
    && (CONFIG[lid].tier === 2 || !isPrizeTeam(lid, d.entry_id)) && !names.some((n) => n.includes(d.entry_name))) || null;
}

/** Say out loud what the data of this season cannot show yet, so a skipped check never looks like a passed one. */
export const skip = (why) => console.log(`  [SKIP] ${why}`);
