import {
  buildFixturesIndex,
  computeBramannChallengeData,
  computeBramannPredictionData,
  computeShi62SpecialData,
} from '../workers/minigame-engine.js';

function captureBaselines(app) {
  if (!app) return;
  if (app.bramannPredData && !app._baseBramannPredData) {
    app._baseBramannPredData = app.bramannPredData;
  }
  if (app.bramannChalData && !app._baseBramannChalData) {
    app._baseBramannChalData = app.bramannChalData;
  }
  if (app.shi62Data && !app._baseShi62Data) {
    app._baseShi62Data = app.shi62Data;
  }
}

export function applyOverridesToApp(app, leagueId, publicPayload, fixturesJson = null) {
  if (!app) return false;
  captureBaselines(app);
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

  if (feat.has_bramann_prediction || feat.prize_model === 'bramann_dual_prize') {
    const basePred = app._baseBramannPredData || app.bramannPredData || { league_id: Number(lid) || 5349, gameweeks: [] };
    const rows = Array.isArray(overrides.bramann_prediction) ? overrides.bramann_prediction : [];
    app.bramannPredData = computeBramannPredictionData(basePred, rows, fixturesIndex, extraTeams);
    if (app.bramannPredData.gameweeks.length > 0) {
      const hasActive = app.bramannPredData.gameweeks.some(g => g.name === app.activeBramannPredGW);
      if (!hasActive || !app._userPickedBramannPredGW) {
        app.activeBramannPredGW = app.bramannPredData.gameweeks[app.bramannPredData.gameweeks.length - 1].name;
      }
    }
  }

  if (feat.has_bramann_challenge || feat.prize_model === 'bramann_dual_prize') {
    const baseChal = app._baseBramannChalData || app.bramannChalData || { league_id: Number(lid) || 5349, gameweeks: [] };
    const rows = Array.isArray(overrides.bramann_challenge) ? overrides.bramann_challenge : [];
    app.bramannChalData = computeBramannChallengeData(baseChal, rows, leagueData, extraTeams);
    if (app.bramannChalData.gameweeks.length > 0) {
      const hasActive = app.bramannChalData.gameweeks.some(g => g.name === app.activeBramannChalGW);
      if (!hasActive || !app._userPickedBramannChalGW) {
        app.activeBramannChalGW = app.bramannChalData.gameweeks[app.bramannChalData.gameweeks.length - 1].name;
      }
    }
  }

  if (feat.has_shi62_special) {
    const baseShi = app._baseShi62Data || app.shi62Data || { league_id: Number(lid) || 187827, gameweeks: [] };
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
