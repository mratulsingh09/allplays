import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import * as brackets from '../../js/tournament-brackets.js';
import { decodeSharedGameSyntheticId, mergeGamesForTeam } from '../../js/shared-games.js';
import { getGameReplayLifecycle } from '../../js/game-replay-video.js';
import { escapeHtml } from '../../js/utils.js';
import { buildSeasonRecordGameFields } from '../../js/edit-schedule-season-record.js';
import { mapScheduleEventRecord } from '../../apps/app/src/lib/firestore/mappers.ts';
import { getScheduleTournamentInfo } from '../../apps/app/src/lib/scheduleLogic.ts';

function readEditSchedule() {
  return readFileSync(new URL('../../edit-schedule.html', import.meta.url), 'utf8');
}

describe('edit schedule tournament wiring', () => {
  it('includes tournament bracket configuration fields in the game form', () => {
    const source = readEditSchedule();

    expect(source).toContain('id="tournament-settings"');
    expect(source).toContain('id="tournamentBracketName"');
    expect(source).toContain('id="tournamentRoundName"');
    expect(source).toContain('id="tournamentHomeSourceType"');
    expect(source).toContain('id="tournamentAwaySourceType"');
  });

  it('renders admin-only tournament standings editor controls in the schedule flow', () => {
    const source = readEditSchedule();

    expect(source).toContain('id="tournament-standings-admin-panel"');
    expect(source).toContain('id="tournament-standings-modal"');
    expect(source).toContain('renderTournamentStandingsAdminPanel(');
    expect(source).toContain('openTournamentStandingsEditor(');
    expect(source).toContain('if (!canManageTournamentStandings() || pools.length === 0)');
  });

  it('progressively discloses slot-specific tournament source fields', () => {
    const source = readEditSchedule();

    ['Home', 'Away'].forEach((slot) => {
      expect(source).toContain(`id="tournament${slot}TeamFields" data-tournament-slot-fields="team"`);
      expect(source).toContain(`id="tournament${slot}PoolSeedFields" data-tournament-slot-fields="pool_seed" class="grid grid-cols-2 gap-2 hidden"`);
      expect(source).toContain(`id="tournament${slot}GameResultFields" data-tournament-slot-fields="game_result" class="grid grid-cols-2 gap-2 hidden"`);
    });
  });

  it('wires source type changes and slot population to visibility updates', () => {
    const source = readEditSchedule();
    const populateIndex = source.indexOf('function populateTournamentSlot(prefix, slot = {}) {');
    const populateEndIndex = source.indexOf('\n        }\n\n        function resetTournamentForm', populateIndex);
    expect(populateIndex).toBeGreaterThanOrEqual(0);
    expect(populateEndIndex).toBeGreaterThan(populateIndex);

    const populateBlock = source.slice(populateIndex, populateEndIndex);
    expect(source).toContain('function updateTournamentSlotVisibility(prefix)');
    expect(source).toContain("document.getElementById('tournamentHomeSourceType').addEventListener('change', () => updateTournamentSlotVisibility('Home')); ".trim());
    expect(source).toContain("document.getElementById('tournamentAwaySourceType').addEventListener('change', () => updateTournamentSlotVisibility('Away')); ".trim());
    expect(populateBlock).toContain('updateTournamentSlotVisibility(prefix);');
  });

  it('persists tournament metadata into saved game data', () => {
    const source = readEditSchedule();
    const submitIndex = source.indexOf("document.getElementById('add-game-form').addEventListener('submit', async (e) => {");
    const endIndex = source.indexOf('// ===== PRACTICE FORM HANDLERS =====');
    expect(submitIndex).toBeGreaterThanOrEqual(0);
    expect(endIndex).toBeGreaterThan(submitIndex);

    const block = source.slice(submitIndex, endIndex);
    const tournamentDataMatches = block.match(/const tournamentData = readTournamentFormState\(\);/g) || [];
    expect(tournamentDataMatches).toHaveLength(1);
    expect(block).toContain('if (tournamentData) {');
    expect(block).toContain('gameData.tournament = tournamentData;');
  });

  it('wires the pool advancement action through the full team game list', () => {
    const source = readEditSchedule();

    expect(source).toContain('applyTournamentAdvancementPatches');
    expect(source).toContain('planTournamentPoolAdvancement');
    expect(source).toContain('class="advance-tournament-pool-btn');
    expect(source).toContain('data-advance-tournament-pool');
    expect(source).toContain('formatTournamentAdvancementPreviewMessage');
    expect(source).toContain('formatTournamentPoolProtectionOverrideMessage');
    expect(source).toContain('plan.requiresPoolProtectionOverride && !confirm(formatTournamentPoolProtectionOverrideMessage(plan))');
    expect(source).toContain('Pool-protection conflicts require an audit note before saving:');
    expect(source).toContain('Pool-protection warnings:');
    expect(source).toContain('poolProtectionWarnings');
    expect(source).toContain('buildFinalizedTournamentAdvancementPlan');
    expect(source).toContain("document.querySelectorAll('.advance-tournament-pool-btn').forEach(btn => {");
    expect(source).toContain('let allTeamGamesCache = {};');
    expect(source).toContain('let tournamentAdvancementGames = [];');
    expect(source).toContain('allTeamGamesCache = {};');
    expect(source).toContain('tournamentAdvancementGames = resolvedDbEvents.filter');
    expect(source).toContain('allTeamGamesCache[event.id] = eventRecord;');
    expect(source).toContain('const games = Object.values(allTeamGamesCache).filter((candidate) => candidate?.id);');
    expect(source).toContain('const plan = planTournamentPoolAdvancement(games, {');
    expect(source).toContain('promptTournamentPoolProtectionOverride(plan);');
    expect(source).toContain('buildTournamentAdvancementPatchesForSave(plan, poolProtectionOverride)');
    expect(source).toContain('await applyTournamentAdvancementPatches(currentTeamId, buildTournamentAdvancementPatchesForSave(plan, poolProtectionOverride), games);');
    expect(source).toContain('await applyTournamentAdvancementPatches(currentTeamId, buildTournamentAdvancementPatchesForSave(plan, poolProtectionOverride), tournamentAdvancementGames);');
    expect(source).toContain('Skipped advancement for ${poolName}. ${plan.reason}');
  });

  it('requires and displays pool-protection override audit notes', () => {
    const source = readEditSchedule();

    expect(source).toContain('function promptTournamentPoolProtectionOverride(plan = {})');
    expect(source).toContain('Same-pool bracket conflicts are being overridden. Enter a short audit note before saving.');
    expect(source).toContain('timestamp: Timestamp.now()');
    expect(source).toContain('conflicts');
    expect(source).toContain('Pool-protection conflict intentionally overridden:');
    expect(source).toContain('Same-pool conflicts require an override note.');
  });

  it('wires persistence helpers for saving and clearing pool ranking overrides', () => {
    const source = readEditSchedule();

    expect(source).toContain('saveTournamentPoolOverride');
    expect(source).toContain('clearTournamentPoolOverride');
    expect(source).toContain('persistTournamentStandingsOverride');
    expect(source).toContain('handleClearTournamentStandingsOverride');
  });
});

function scheduleFixture() {
  const pool = (poolName, seed) => ({ sourceType: 'pool_seed', poolName, seed });
  const result = outcome => ({ sourceType: 'game_result', gameId: 'semi', outcome });
  const row = (id, home, away, tournament = {}) => ({
    id, date: '2099-01-01T12:00:00Z', competitionType: 'tournament', status: 'scheduled',
    tournament: { roundName: 'Fixture round', custom: 'keep', slotAssignments: { home, away }, ...tournament }
  });
  const visitor = 'Visiting Club <North> & Long Synthetic Label';
  const semi = { ...row('semi', pool('A', 1), pool('B', 1)), isHome: false,
    status: 'completed', scoreOrientation: ' TEAM-OPPONENT ', homeScore: 3, awayScore: 1 };
  semi.tournament.resolved = { homeLabel: 'Host', awayLabel: visitor, homeTeamName: 'Host',
    awayTeamName: visitor, matchupLabel: `Host vs ${visitor}`, ready: true };
  const stored = new Map([
    semi, row('pool', { teamName: visitor }, { teamName: 'Runner' }, { poolName: 'B' }),
    row('final', result('winner'), result('loser')),
    row('winner', result('winner'), pool('B', 2)),
    row('loser', result('loser'), pool('B', 2))
  ].map(game => [game.id, game]));
  const document = new JSDOM('<div id="schedule-list"></div>').window.document;
  const list = document.getElementById('schedule-list');
  const collectionPath = 'teams/fixture/games';
  const writes = [];
  const commits = vi.fn();
  const getDocs = vi.fn(async path => ({
    docs: path === collectionPath
      ? [...stored].map(([id, data]) => ({ id, data: () => structuredClone(data) }))
      : []
  }));
  const poolTable = { groupKey: 'pool-b', poolName: 'B', override: {},
    rows: [{ teamName: visitor }, { teamName: 'Runner' }] };
  const context = {
    ...brackets, document, db: {}, currentTeam: {}, currentTeamId: 'fixture', currentUser: { uid: 'manager' },
    showPractices: true, scheduleViewFilter: 'upcoming-all', requestAnimationFrame: () => {},
    getPracticeSessions: async () => [], getTrackedCalendarEventUids: async () => [],
    buildTournamentPoolStandings: () => ({ b: poolTable }),
    renderTournamentStandingsAdminPanel: pools => { context.currentTournamentPoolStandings = pools; },
    buildSeasonRecordGameFields,
    getGameReplayLifecycle, hasReplayVideoEvidence: () => false, escapeHtml, decodeSharedGameSyntheticId, mergeGamesForTeam,
    mapLink: () => '', isCancelledGame: () => false, renderOfficiatingSummary: () => '',
    formatDate: () => '', formatTime: () => '',
    prompt: vi.fn(), confirm: vi.fn(() => true), alert: vi.fn(), Timestamp: { now: () => 1 },
    getDocs, collection: (_, path) => path, collectionGroup: (_, name) => name,
    query: path => path, where: () => null, orderBy: () => null,
    doc: (_, ...segments) => segments.join('/'),
    writeBatch: () => {
      const pending = [];
      return { update: (...args) => pending.push(args), commit: async () => {
        commits();
        for (const [path, patch] of pending) {
          const id = path.split('/').at(-1);
          stored.set(id, { ...stored.get(id), ...patch });
          writes.push([path, patch]);
        }
      } };
    }
  };
  const define = (source, indent, names) => runInNewContext(names.map(name => {
    const pattern = new RegExp(`^${indent}(?:export )?(?:async )?function ${name}\\([\\s\\S]*?^${indent}\\}`, 'm');
    const match = source.match(pattern);
    if (!match) throw new Error(`Missing ${name}`);
    return match[0].trimStart().replace(/^export /, '');
  }).join('\n'), context);
  define(readFileSync(new URL('../../js/db.js', import.meta.url), 'utf8'), '',
    ['getEvents', 'normalizeEvent', 'getGames', 'normalizeTournamentStandingsGroups', 'requireServerGameSnapshot',
      'getSharedGamesForTeam', 'getTeamGameCollectionRef', 'applyTournamentAdvancementPatches',
      'getSharedGameDocRefFromId', 'getGameDocRef', 'getTeamGameDocRef']);
  define(readEditSchedule(), '        ', [
    'loadSchedule', 'renderDbGame', 'renderTournamentSummary', 'handleAdvanceTournamentPool',
    'getTournamentStandingPoolName', 'buildTournamentRankingPromptDefault', 'parseTournamentRankingInput',
    'handleAdvanceFinalizedTournamentPool', 'getTournamentPoolStandingByKey', 'buildFinalizedTournamentAdvancementPlan',
    'getFinalizedTournamentRanking', 'formatTournamentAdvancementPreviewMessage',
    'formatTournamentPoolProtectionOverrideMessage', 'promptTournamentPoolProtectionOverride',
    'buildTournamentAdvancementPatchesForSave'
  ]);
  return { context, list, stored, semi, visitor, writes, commits };
}

it.each(['missing', 'reversed', 'correct'])('rebuilds an escaped preview without saving (%s stored resolution)', async state => {
  const { context, list, stored, semi, visitor, writes } = scheduleFixture();
  const savedLabel = state === 'missing' ? 'Winner semi vs Loser semi'
    : state === 'reversed' ? `Host vs ${visitor}` : `${visitor} vs Host`;
  if (state !== 'missing') stored.get('final').tournament.resolved = { matchupLabel: savedLabel };
  const appLabel = () => getScheduleTournamentInfo(mapScheduleEventRecord(stored.get('final'))).matchupLabel;
  expect(appLabel()).toBe(savedLabel);
  await context.loadSchedule();
  expect(list.textContent).toContain(`${visitor} vs Host`);
  expect(list.querySelector('north')).toBeNull();
  expect(appLabel()).toBe(savedLabel);
  Object.assign(semi, { scoreOrientation: 'venue', homeScore: 1, awayScore: 3 });
  await context.loadSchedule();
  expect(list.textContent).toContain(`${visitor} vs Host`);
  Object.assign(semi, { scoreOrientation: 'team-opponent', homeScore: 0, awayScore: 4 });
  await context.loadSchedule();
  expect(list.textContent).toContain(`Host vs ${visitor}`);
  stored.delete('semi');
  await context.loadSchedule();
  expect(list.textContent).toContain('Winner semi vs Loser semi');
  expect(writes).toEqual([]);
});

it.each([
  ['manual', false, false], ['finalized', false, false], ['manual', true, true], ['finalized', true, true]
])('%s pool action keeps the current result lineage (corrected: %s; overwrite: %s)', async (action, corrected, overwrite) => {
  const { context: c, stored, semi, visitor, writes, commits } = scheduleFixture();
  await c.loadSchedule();
  if (corrected) {
    Object.assign(semi, { scoreOrientation: 'venue', homeScore: 4, awayScore: 0 });
    stored.get('winner').tournament.resolved = { awayTeamName: 'Old Seed' };
    await c.loadSchedule();
  }
  const manual = action === 'manual';
  const advance = () => manual ? c.handleAdvanceTournamentPool('pool') : c.handleAdvanceFinalizedTournamentPool('pool-b');
  const ranking = () => { if (manual) c.prompt.mockReturnValueOnce(`${visitor}\nRunner`); };
  if (manual) {
    c.prompt.mockReturnValueOnce(null);
    await advance();
  }
  ranking();
  c.confirm.mockReturnValueOnce(false);
  await advance();
  ranking();
  c.confirm.mockReturnValueOnce(true).mockReturnValueOnce(false);
  await advance();
  ranking();
  c.prompt.mockReturnValueOnce('   ').mockReturnValueOnce(null);
  await advance();
  expect(writes).toEqual([]);
  expect(commits).not.toHaveBeenCalled();
  ranking();
  c.prompt.mockReturnValueOnce('Fixture approval');
  await advance();
  const auditedId = corrected ? 'loser' : 'winner';
  const preview = c.confirm.mock.calls[0][0];
  expect(preview).toContain('Preview bracket advancement for B:');
  expect(preview.includes('Existing bracket assignments will be overwritten.')).toBe(overwrite);
  if (overwrite) expect(preview).toContain('Old Seed => Runner (overwrites existing team)');
  expect(c.confirm.mock.lastCall[0]).toContain(`• ${auditedId}: ${visitor} vs Runner from B`);
  expect(writes.map(([path]) => path)).toEqual(['teams/fixture/games/winner', 'teams/fixture/games/loser']);
  for (const [id, first] of [['winner', corrected ? 'Host' : visitor], ['loser', corrected ? visitor : 'Host']]) {
    const saved = stored.get(id);
    expect(saved.tournament).toMatchObject({ roundName: 'Fixture round', custom: 'keep',
      slotAssignments: { home: { gameId: 'semi' }, away: { poolName: 'B', seed: 2 } },
      resolved: { matchupLabel: `${first} vs Runner` } });
    const info = getScheduleTournamentInfo(mapScheduleEventRecord(saved));
    expect(info.matchupLabel).toBe(`${first} vs Runner`);
    if (id === auditedId) expect(saved.tournament.poolProtectionOverride.note).toBe('Fixture approval');
    else expect(saved.tournament).not.toHaveProperty('poolProtectionOverride');
  }
  expect(commits).toHaveBeenCalledTimes(1);
  ranking();
  await advance();
  expect(c.alert.mock.lastCall[0]).toBe('No bracket updates were needed for B.');
  expect(commits).toHaveBeenCalledTimes(1);
});
