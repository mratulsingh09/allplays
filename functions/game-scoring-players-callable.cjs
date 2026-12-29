'use strict';

const { createGameScoringPlayersHandler } = require('./delegated-team-context-core.cjs');

function registerGameScoringPlayers(https, firestore) {
  return https.onCall(createGameScoringPlayersHandler({
    firestore,
    makeError: (code, message) => new https.HttpsError(code, message)
  }));
}

module.exports = { registerGameScoringPlayers };
