'use strict';

function standardFixtures() {
  const scope = { teamId: 't1', gameId: 'g1' };
  const game = { type: 'game', trackingEngine: 'standard', statTrackerConfigId: 'cfg', opponent: 'o1' };
  const gamePath = 'teams/t1/games/g1', configPath = 'teams/t1/statTrackerConfigs/cfg';
  const config = {
    columns: ['PTS', 'Work Rate', 'Clean Plays'], scoringColumn: 'PTS',
    statDefinitions: [
      { id: 'effort', label: 'Work Rate', acronym: 'WR', visibility: 'private' },
      { id: 'wins', label: 'Clean Plays', acronym: 'CP', scope: 'player', visibility: 'public' }
    ]
  };
  const identity = { ...scope, instanceId: 'i1', resetEpoch: '', side: 'team', playerId: 'p1',
    kind: 'liveEvents', rowId: 'e1', metricId: 'm1' };
  const fresh = { status: 'fresh', identity };
  const prior = { identity, aliases: ['pts'], decision: 'public' };
  const privatePlayerStats = { identity, participated: true, stats: { effort: 0 } };
  const live = { type: 'stat', playerId: 'p1', statKey: 'point', value: 2, isOpponent: false };
  const finish = { ...live, statKey: 'EFFORT', value: 1, text: '+1 Work Rate' };
  function snapshot(path, data, revision = 1) {
    return { ref: { path }, exists: data != null, data: () => data,
      createTime: { seconds: 10, nanoseconds: 0 }, updateTime: { seconds: 10, nanoseconds: revision } };
  }
  return {
    scope, game, config, gamePath, configPath, snapshot, fresh, prior, privatePlayerStats,
    documents: { [gamePath]: snapshot(gamePath, game), [configPath]: snapshot(configPath, config) },
    otherGame: { ...identity, gameId: 'g2' }, players: [{ id: 'p1' }, { id: 'p2' }],
    soccer: { columns: ['Goals', 'Saves'] }, legacy: { columns: ['3-Pt', 'FG%'], statDefinitions: [] },
    opponentEntries: [{ id: 'o1', name: 'O1', stats: { goals: 0, saves: 3, 'clean plays': 2 } }],
    opponentStats: { o1: { name: 'O1', pts: 0, effort: 2 } },
    totals: [{ playerId: 'p1', stats: { PTS: 2, EFFORT: 0 } }, { playerId: 'p2', EFFORT: 3 }],
    liveEvents: [live, { type: 'undo', description: 'Undo: +2' },
      { ...live, value: -2, description: 'UNDO +2' }, { type: 'log_remove', description: 'Removed' },
      { ...finish, value: -1, description: 'REMOVE +1' }, { type: 'game_log', description: '+2 PTS' }],
    events: [finish, { ...live, statKey: 'points', value: -2, text: 'UNDO +2' },
      { type: 'game_log', text: '+1 EFFORT' }],
    score: { homeScore: 2, awayScore: 0 }, participation: { participated: true, participationStatus: 'appeared' },
    clock: { period: 1, gameClockMs: 4000 }
  };
}

module.exports = { standardFixtures };
