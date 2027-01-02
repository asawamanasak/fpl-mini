import {
  buildFixturesIndex,
  computeBramannChallengeData,
  computeBramannPredictionData,
  computeShi62SpecialData,
} from '../workers/minigame-engine.js';

const MINIGAME_DATA_FIELD = {
  bramann_prediction: 'bramannPredData',
  bramann_challenge: 'bramannChalData',
  shi62_special: 'shi62Data',
};

/**
 * The results built into the site for one league, before any change made in the admin page.
 * Kept per league: one league's matches must never be the starting point of another league's table.
 */
export function getMinigameBase(app, gameType, leagueId) {
  const lid = String(leagueId || '').trim();
  const empty = { league_id: Number(lid) || 0, gameweeks: [] };
  if (!app) return empty;
  if (!app._minigameBases) app._minigameBases = {};
  const key = `${gameType}:${lid}`;
  const current = app[MINIGAME_DATA_FIELD[gameType]];
  if (!app._minigameBases[key] && current && String(current.league_id) === lid) {
    app._minigameBases[key] = current;
  }
  return app._minigameBases[key] || empty;
}

/** True when the visitor has moved on and another league's data is already in place: a late answer must not replace it. */
function heldByOpenLeague(app, gameType, lid) {
  const current = app[MINIGAME_DATA_FIELD[gameType]];
  if (!current || String(current.league_id) === lid) return false;
  return ![app.activeLeagueId, app._switchingTargetId].some(id => String(id || '') === lid);
}

export function applyOverridesToApp(app, leagueId, publicPayload, fixturesJson = null) {
  if (!app) return false;
  const lid = String(leagueId || app.activeLeagueId || '').trim();
  const cfg = (app.configs && app.configs[lid]) || {};
  const feat = cfg.features || {};
  const leagueData = (app.multiData && app.multiData.leagues && app.multiData.leagues[lid]) || app.data || {};
  const extraTeams = Array.isArray(leagueData.teams) ? leagueData.teams : [];
  const overrides = (publicPayload && publicPayload.overrides) || {};
  const liveFixtures = (publicPayload && publicPayload.fixtures_live) || null;
  const fxJson = fixturesJson || app._fixturesResultsJson || null;
  if (fxJson && !app._fixturesResultsJson) app._fixturesResultsJson = fxJson;
  const fixturesIndex = buildFixturesIndex(fxJson, liveFixtures);

  if (!app._minigamePublicPayloads) app._minigamePublicPayloads = {};
  app._minigamePublicPayloads[lid] = publicPayload || {
    league_id: lid,
    overrides: { bramann_prediction: [], bramann_challenge: [], shi62_special: [] },
  };

  if ((feat.has_bramann_prediction || feat.prize_model === 'bramann_dual_prize') && !heldByOpenLeague(app, 'bramann_prediction', lid)) {
    const basePred = getMinigameBase(app, 'bramann_prediction', lid);
    const rows = Array.isArray(overrides.bramann_prediction) ? overrides.bramann_prediction : [];
    app.bramannPredData = computeBramannPredictionData(basePred, rows, fixturesIndex, extraTeams);
    if (app.bramannPredData.gameweeks.length > 0) {
      const hasActive = app.bramannPredData.gameweeks.some(g => g.name === app.activeBramannPredGW);
      if (!hasActive || !app._userPickedBramannPredGW) {
        app.activeBramannPredGW = app.bramannPredData.gameweeks[app.bramannPredData.gameweeks.length - 1].name;
      }
    }
  }

  if ((feat.has_bramann_challenge || feat.prize_model === 'bramann_dual_prize') && !heldByOpenLeague(app, 'bramann_challenge', lid)) {
    const baseChal = getMinigameBase(app, 'bramann_challenge', lid);
    const rows = Array.isArray(overrides.bramann_challenge) ? overrides.bramann_challenge : [];
    app.bramannChalData = computeBramannChallengeData(baseChal, rows, leagueData, extraTeams);
    if (app.bramannChalData.gameweeks.length > 0) {
      const hasActive = app.bramannChalData.gameweeks.some(g => g.name === app.activeBramannChalGW);
      if (!hasActive || !app._userPickedBramannChalGW) {
        app.activeBramannChalGW = app.bramannChalData.gameweeks[app.bramannChalData.gameweeks.length - 1].name;
      }
    }
  }

  if (feat.has_shi62_special && !heldByOpenLeague(app, 'shi62_special', lid)) {
    const baseShi = getMinigameBase(app, 'shi62_special', lid);
    const rows = Array.isArray(overrides.shi62_special) ? overrides.shi62_special : [];
    app.shi62Data = computeShi62SpecialData(baseShi, rows, fixturesIndex, extraTeams);
    if (app.shi62Data.gameweeks.length > 0) {
      const hasActive = app.shi62Data.gameweeks.some(g => g.name === app.activeShi62GW);
      if (!hasActive || !app._userPickedShi62GW) {
        app.activeShi62GW = app.shi62Data.gameweeks[0].name;
      }
    }
  }

  // Invalidate Bramann & Standard/Shi62 prizes fast-path caches so combined totals refresh immediately
  if (typeof document !== 'undefined') {
    const bInput = document.getElementById('bramann-prizes-search-input');
    if (bInput) bInput.dataset.renderedSig = '';
    const sInput = document.getElementById('standard-prizes-search-input');
    if (sInput) sInput.dataset.renderedSig = '';
  }

  if (typeof app.renderAll === 'function' && String(app.activeLeagueId) === lid) {
    if (app.activeTab === 'bramann-prediction-view' && typeof app.renderBramannPrediction === 'function') {
      app.renderBramannPrediction();
    } else if (app.activeTab === 'bramann-challenge-view' && typeof app.renderBramannChallenge === 'function') {
      app.renderBramannChallenge();
    } else if (app.activeTab === 'shi62-special-view' && typeof app.renderShi62Special === 'function') {
      app.renderShi62Special();
    } else if (app.activeTab === 'prizes-view' && typeof app.renderPrizesView === 'function') {
      app.renderPrizesView();
    }
  }
  return true;
}

if (typeof window !== 'undefined') {
  window.FPLMinigameRuntime = {
    applyOverridesToApp,
  };
}
