'use strict';
const test = require('node:test');
const { strict: assert } = require('node:assert');
const { buildSharedGameSyntheticId } = require('../officiating-self-assignment-core.cjs');
const { standardFixtures } = require('./standard-stat-fixtures.cjs');
const { getPublicOpponentStatKeys, serializePublicOpponentStats } = require('../public-team-api-core.cjs');
const { resolveStandardStatPolicy: resolve, classifyStandardStat: classify } = require('../standard-stat-visibility.cjs');

const { scope, gamePath, configPath, snapshot, fresh, game, config } = standardFixtures();
const lookup = (readDocument, ids = scope) => resolve({ ...ids, readDocument });
const policy = (data, record = game) => lookup(path => snapshot(path, path === gamePath ? record : data));
const decide = (p, key, source = fresh) => classify(p, source, key).decision;
const canonical = (p, keys, source = fresh) => keys.map(k => classify(p, source, k).key);
const history = (evidence, source = fresh) => ({ ...source, status: 'historical-complete', history: [evidence] });

test('exact physical game and config only; check eligibility before config lookup', async () => {
  for (const trackingEngine of [undefined, null, '', 'legacy', 'legacy-v1', 'classic', 'standard']) {
    const { documents } = standardFixtures(), paths = [];
    documents[gamePath] = snapshot(gamePath, { ...game, trackingEngine, id: 'other', status: 'cancelled' });
    const p = await lookup(path => { paths.push(path); return documents[path]; });
    assert.deepEqual(paths, [gamePath, configPath]);
    assert.equal(p.status, 'configured');
    assert.deepEqual([p.teamId, p.gameId], ['t1', 'g1']);
  }
  const shortId = buildSharedGameSyntheticId('organizations/o1/sharedGames/g1');
  const longId = buildSharedGameSyntheticId('organizations/o1/sharedGames/' + 'g'.repeat(128));
  assert.match(shortId, /^shared_/);
  assert.match(longId, /^sharedh_/);
  for (const gameId of [shortId, longId, 'shared::b']) {
    assert.equal((await lookup(() => assert.fail('Synthetic game must not be read'), { ...scope, gameId })).status, 'unavailable');
  }
  for (const patch of [{ trackingEngine: 'diamond' }, { trackingEngine: 'Standard' }, { type: 'practice' },
    { isSharedGame: true }, { _sharedGamePath: 'a/b' }, { sharedScheduleSourceTeamId: 't2' },
    { isVirtual: true }, { isPractice: true }, { isDbGame: false }, { sourceType: 'calendar' }, { type: undefined, opponent: undefined, sport: 'soccer' }]) {
    assert.equal((await lookup(path => {
      assert.equal(path, gamePath);
      return snapshot(path, { ...game, ...patch });
    })).status, 'unavailable');
  }
  assert.equal((await policy(config, { opponent: 'o1', statTrackerConfigId: 'cfg' })).status, 'configured');
});

test('invalid references, partial snapshots and read failures never substitute defaults', async () => {
  for (const bad of ['', ' ', ' cfg', 'cfg ', 'a/b', '..', 1, {}, undefined]) {
    for (const field of ['teamId', 'gameId']) {
      assert.equal((await lookup(assert.fail, { ...scope, [field]: bad })).status, 'unavailable');
    }
    assert.equal((await lookup(path => {
      assert.equal(path, gamePath);
      return snapshot(path, { ...game, statTrackerConfigId: bad });
    })).status, 'unavailable');
  }
  for (const target of [gamePath, configPath]) {
    const { documents } = standardFixtures();
    for (const patch of [{ exists: false }, { ref: { path: 'other' } }, { data: () => null },
      { createTime: null }, { updateTime: { seconds: 9, nanoseconds: 0 } }, { updateTime: { seconds: 12 } }]) {
      const p = await lookup(path => path === target ? { ...documents[path], ...patch } : documents[path]);
      assert.equal(decide(p, 'PTS'), 'unavailable');
    }
    await assert.rejects(lookup(path => path === target ? Promise.reject(Error('offline')) : documents[path]), /offline/);
    assert.equal(decide(await lookup(path => documents[path]), 'pts'), 'public');
  }
});

test('concurrent reads bind both versions independently regardless of order, failure or retry', async () => {
  for (const held of [gamePath, configPath]) for (const first of [0, 1]) {
    for (const olderPrivate of [true, false]) for (const reject of [true, false]) {
      const gates = [Promise.withResolvers(), Promise.withResolvers()];
      const started = gates.map(() => Promise.withResolvers());
      const changed = held === gamePath ? 'new' : 'cfg';
      const reads = [0, 1].map(i => path => snapshot(path, path === gamePath ?
        { ...game, statTrackerConfigId: i ? changed : 'cfg' } :
        { statDefinitions: [{ id: 'pts', visibility: (i === 0) === olderPrivate ? 'private' : 'public' }] }, i + 1));
      const jobs = reads.map((read, i) => lookup(path => {
        if (path !== held) return read(path);
        started[i].resolve();
        return gates[i].promise;
      }));
      await Promise.all(started.map(stage => stage.promise));
      for (const i of [first, 1 - first]) {
        if (!i && reject) {
          gates[i].reject(Error('offline'));
          await assert.rejects(jobs[i], /offline/);
          continue;
        }
        gates[i].resolve(reads[i](held));
        const result = await jobs[i];
        const expectedPath = i ? configPath.replace(/cfg$/, changed) : configPath;
        for (const [field, path] of [['gameVersion', gamePath], ['configVersion', expectedPath]]) {
          assert.deepEqual(result[field], { path, createTime: { seconds: 10, nanoseconds: 0 },
            updateTime: { seconds: 10, nanoseconds: i + 1 } });
        }
      }
      const expected = olderPrivate ? 'public' : 'private';
      assert.equal(decide(await jobs[1], 'PTS'), expected);
      if (!reject) assert.equal(decide(await jobs[0], 'PTS'), olderPrivate ? 'private' : 'public');
      assert.equal(decide(await lookup(reads[1]), 'PTS'), expected);
    }
  }
});

test('site split, React columns and Standard Finish: original labels and emitted IDs', async () => {
  const { normalizeStatTrackerConfig, getPrivatePlayerStatIds, splitPlayerStatsByVisibility } = await import('../../js/stat-leaderboards.js');
  const { buildStandardTrackerColumns } = await import('../../apps/app/src/lib/standardTrackerViewModel.ts');
  const { buildAggregatedStatsWrites } = await import('../../js/track-finish.js');
  const { soccer, legacy, players } = standardFixtures();
  for (const [input, ids, values] of [[soccer, ['goals', 'saves'], [0, 3]], [legacy, ['3pt', 'fg'], [1, 0]],
    [config, ['pts', 'effort', 'wins'], [0, -1, 2]]]) {
    for (const cfg of [input, normalizeStatTrackerConfig(input)]) {
      const p = await policy(cfg), custom = input === config;
      const app = buildStandardTrackerColumns(cfg).map(c => c.key);
      assert.deepEqual(app, cfg === legacy ? ['3-pt', 'fg%'] : ids);
      assert.deepEqual([...getPrivatePlayerStatIds(cfg)], custom ? ['effort'] : []);
      for (const columns of [cfg.columns, app]) {
        const p1 = Object.fromEntries(columns.map((k, i) => [k, values[i]]));
        const split = splitPlayerStatsByVisibility(cfg, p1);
        const [a, b] = buildAggregatedStatsWrites({ players, columns, statTrackerConfig: cfg,
          playerStatsByPlayerId: { p1, p2: { [columns[1]]: 3 } } });
        assert.deepEqual(a.publicData.stats, split.publicStats);
        assert.deepEqual(a.privateData?.stats || {}, split.privateStats);
        const expected = custom ? ['pts', undefined, 'wins'] : ids;
        assert.deepEqual(canonical(p, columns), expected);
        for (const row of [a, b]) {
          const stats = { ...row.publicData.stats, ...row.privateData?.stats };
          assert.equal(row.publicData.participated, true);
          const keys = custom && columns === cfg.columns ? ['pts', 'workrate', 'cleanplays'] : ids;
          assert.deepEqual(canonical(p, keys), expected);
          assert.deepEqual(keys.map(k => stats[k]), row === a ? values : values.map((_, i) => i === 1 ? 3 : 0));
        }
        if (custom) assert.deepEqual(split.privateStats, columns === app ? { effort: -1 } : {});
      }
    }
  }
});

test('collisions, generated defaults, private time and scoring aliases are order independent', async () => {
  const { normalizeStatTrackerConfig } = await import('../../js/stat-leaderboards.js');
  const defs = ['point', 'goal', 'runs', 'FLS', 'time_ms'].map(id => ({ id, visibility: 'private' }));
  defs.push({ id: 'count', label: 'PTS' }, { id: 'one', label: 'A' }, { id: 'two', acronym: 'A' });
  const scoring = await policy({ statDefinitions: [{ id: 'tally', label: 'Points' }] });
  assert.deepEqual(canonical(scoring, ['point', 'PTS', 'tally']), ['tally', 'tally', 'tally']);
  assert.equal(decide(await policy({ columns: ['points', 'pts'] }), 'pt'), 'unknown');
  for (const statDefinitions of [defs, defs.slice().reverse()]) {
    const raw = { statDefinitions, columns: ['PTS', 'Goals', 'R', 'Fouls', 'Minutes'], scoringColumn: 'Goals' };
    for (const cfg of [raw, normalizeStatTrackerConfig(raw)]) {
      const p = await policy(cfg);
      for (const k of ['count', 'pt', 'points', 'PTS', 'goal', 'Goals', 'run', 'R', 'foul', 'fouls',
        'time', 'Playing-Time', 'timeMs', 'min', 'mins', 'minute', 'minutes']) assert.equal(decide(p, k), 'private', k);
      for (const k of ['one', 'two', 'A']) assert.equal(decide(p, k), 'unknown');
    }
    const duplicate = { id: 'goal', visibility: 'public' };
    for (const pair of [[defs[1], duplicate], [duplicate, defs[1]]]) {
      assert.equal(decide(await policy({ statDefinitions: pair }), 'Goals'), 'private');
    }
  }
});

test('malformed entries, derived, team, metadata and reserved keys cannot grant', async () => {
  const p = await policy({ statDefinitions: [{ acronym: 'OK', label: 'Safe' }, { id: 'sum', formula: 'ok+1' },
    { id: 'bad', visibility: null }, { id: 'rate', type: 'derived' }, { id: 'all', scope: 'team' },
    { id: 'x', scope: '' }, { id: 1, label: 'broken' }, { id: 'same' }, { id: 'Same!' }],
    columns: ['constructor', 'prototype', '__proto__', 'playerId', 'name', 'score', 'participated', 'gameClockMs'] });
  assert.deepEqual(canonical(p, ['safe', 'OK']), ['ok', 'ok']);
  for (const k of ['sum', 'bad', 'rate', 'all', 'x', 'broken', 'same', 'unknown', 'oks', '', '.', null, 2, {},
    'constructor', 'prototype', '__proto__', 'name', 'playerId', 'score', 'participated', 'gameClockMs']) {
    assert.equal(decide(p, k), 'unknown');
  }
  for (const cfg of [{ columns: [3] }, { columns: null }, { columns: undefined },
    { columns: ['X'], statDefinitions: undefined }, { statDefinitions: {} }, { statDefinitions: [null] },
    { statDefinitions: [{ id: '.' }] }]) assert.equal((await policy(cfg)).status, 'unavailable');
});

test('tracker metadata stays reserved in raw and site-normalized player configs', async () => {
  const { normalizeStatTrackerConfig } = await import('../../js/stat-leaderboards.js');
  const metadata = ['eventId', 'clientCreatedAt', 'note', 'noteType', 'onCourt', 'bench',
    'opponentStats', 'videoTimestampUnavailableReason', 'createdBy', 'gameClockMs'];
  const keys = ['PTS', ...metadata];
  for (const [shape, raw] of [['column-only', { columns: keys }],
    ['explicit', { columns: keys, statDefinitions: keys.map(id => ({ id, label: id })) }]]) {
    for (const [format, cfg] of [['raw', raw], ['normalized', normalizeStatTrackerConfig(raw)]]) {
      const p = await policy(cfg);
      assert.equal(p.status, 'configured');
      assert.equal(classify(p, fresh, 'PTS').key, 'pts');
      for (const key of metadata) {
        const result = classify(p, fresh, key);
        assert.deepEqual([result.decision, result.key], ['unknown', undefined], `${shape}/${format}: ${key}`);
      }
    }
  }
});

test('Live snapshot and serializer use observed allowed keys, never a default list', async () => {
  const { buildOpponentStatsSnapshotFromEntries } = await import('../../js/live-tracker-finish.js');
  const { soccer, opponentEntries } = standardFixtures();
  for (const cfg of [soccer, { ...config, columns: ['Clean Plays'] }]) {
    const raw = buildOpponentStatsSnapshotFromEntries({ opponentEntries, columns: cfg.columns });
    const p = await policy(cfg), isSoccer = cfg === soccer;
    const opponent = { ...fresh, identity: { ...fresh.identity, kind: 'opponents', side: 'opponent', playerId: 'o1' } };
    const allowed = Object.keys(raw.o1).filter(k => decide(p, k, opponent) === 'public');
    assert.deepEqual(allowed, isSoccer ? ['goals', 'saves'] : ['clean plays']);
    assert.deepEqual(canonical(p, allowed, opponent), isSoccer ? ['goals', 'saves'] : ['wins']);
    assert.deepEqual(raw.o1, { name: 'O1', number: '', photoUrl: '', playerId: null, fouls: 0,
      ...(isSoccer ? { goals: 0, saves: 3 } : { 'clean plays': 2 }) });
    assert.deepEqual(getPublicOpponentStatKeys(cfg), isSoccer ? allowed : ['cleanplays', 'wins']);
    assert.deepEqual(serializePublicOpponentStats(raw, allowed), { o1: isSoccer ?
      { name: 'O1', goals: 0, saves: 3 } : { name: 'O1', 'clean plays': 2 } });
    assert.deepEqual(serializePublicOpponentStats(raw, []), { o1: { name: 'O1' } });
  }
});

test('carry restrictions through replacement, deletion and relaxation, independently by player', async () => {
  const { privatePlayerStats, fresh: a } = standardFixtures();
  const b = { ...a, identity: { ...a.identity, playerId: 'p2' } };
  const initial = await policy({ columns: ['Effort'] });
  const restricted = classify(initial, { ...a, privatePlayerStats }, 'EFFORT');
  const secondRow = { ...a, identity: { ...a.identity, kind: 'events', rowId: 'e2' }, privatePlayerStats };
  assert.equal(decide(initial, 'effort', secondRow), 'private');
  assert.equal(decide(initial, 'effort', { ...secondRow, privatePlayerStats: { identity: a.identity } }), 'unknown');
  const open = classify(initial, { ...b, privatePlayerStats }, 'EFFORT');
  assert.equal(restricted.decision, 'private');
  assert.equal(open.decision, 'public');
  const missing = classify(await policy(null), history(restricted.evidence), 'Effort');
  assert.equal(missing.decision, 'unavailable');
  assert.deepEqual(missing.evidence, restricted.evidence);
  const renamed = await policy({ statDefinitions: [{ id: 'pace', label: 'Effort' }] },
    { ...game, statTrackerConfigId: 'replacement' });
  const kept = classify(renamed, history(missing.evidence), 'pace');
  const allowed = classify(renamed, history(open.evidence, b), 'pace');
  assert.deepEqual(kept.evidence, { identity: a.identity, aliases: ['effort', 'pace'], decision: 'private' });
  assert.equal(allowed.key, 'pace');
  const relaxed = await policy({ columns: ['Pace'] });
  assert.equal(decide(relaxed, 'pace', history(kept.evidence)), 'private');
  assert.equal(decide(relaxed, 'EFFORT', history(allowed.evidence, b)), 'public');
  assert.equal(decide(relaxed, 'pace', { ...a, identity: { ...a.identity, rowId: 'new' } }), 'public');
  const tight = await policy({ statDefinitions: [{ id: 'pace', visibility: 'private' }] });
  assert.equal(decide(tight, 'pace', history(allowed.evidence, b)), 'private');
  const original = classify(await policy(config), fresh, 'WR');
  assert.equal(decide(initial, 'effort', { ...history(original.evidence), value: 99 }), 'private');
});

test('positive history requires complete compatible source identity and metric proof', async () => {
  const { prior, otherGame } = standardFixtures(), p = await policy(config);
  const source = history(prior);
  assert.equal(decide(p, 'points', source), 'public');
  for (const key of Object.keys(prior.identity)) {
    const identity = { ...prior.identity, [key]: 'other' };
    assert.equal(decide(p, 'pts', history({ ...prior, identity })), 'unknown', key);
    assert.equal(decide(p, 'pts', { ...source, identity: { ...identity, [key]: undefined } }), 'unknown');
  }
  assert.equal(decide(p, 'pts', { ...source, identity: otherGame }), 'unknown');
  const other = await lookup(path => snapshot(path, path.endsWith('/g2') ? game : config), otherGame);
  assert.equal(decide(other, 'pts', { ...source, identity: otherGame }), 'unknown');
  assert.equal(decide(other, 'pts', { ...fresh, identity: otherGame }), 'public');
  assert.equal(decide(p, 'wins', source), 'unknown');
  assert.equal(decide(p, 'pts', { ...source, history: [prior, { ...prior, aliases: ['wins'] }] }), 'unknown');
  assert.equal(decide(p, 'pts', { ...source, history: [] }), 'unknown');
  assert.equal(decide(p, 'pts', { ...source, history: [prior, { ...prior, decision: 'private' }] }), 'private');
  for (const status of [undefined, 'incomplete']) assert.equal(decide(p, 'pts', { ...source, status }), 'unknown');
});

test('only attested historical default keys qualify without a reference', async () => {
  const { prior } = standardFixtures(), source = history(prior);
  for (const record of [{ type: 'game' }, { ...game, statTrackerConfigId: null }]) {
    const p = await lookup(path => { assert.equal(path, gamePath); return snapshot(path, record); });
    assert.equal(p.status, 'unconfigured');
    assert.equal(decide(p, 'PTS', source), 'public');
    assert.equal(decide(p, 'wins', history({ ...prior, aliases: ['wins'] })), 'unknown');
    for (const s of [fresh, {}, { ...source, status: 'incomplete' }, { ...source, history: [], stats: { pts: 2 } }]) {
      assert.equal(decide(p, 'PTS', s), 'unknown');
    }
  }
  const deleted = classify(await policy(null), source, 'PTS');
  assert.equal(deleted.decision, 'unavailable');
  assert.equal(deleted.evidence.decision, 'unknown');
  assert.equal(decide(await policy(config), 'PTS', history(deleted.evidence)), 'unknown');
});

test('only structured candidates qualify; fixture rows are independent', async () => {
  const { totals, liveEvents, events, clock, participation, score, prior } = standardFixtures();
  const p = await policy(config);
  assert.deepEqual(canonical(p, Object.keys(totals[0].stats)), ['pts', undefined]);
  assert.deepEqual(canonical(p, Object.keys(totals[1])), [undefined, undefined]);
  const classifyRow = (row, i) => {
    const identity = { ...prior.identity, kind: i < liveEvents.length ? 'liveEvents' : 'events', rowId: 'r' + i };
    const source = history({ ...prior, identity }, { identity });
    return classify(p, source, row.statKey).key;
  };
  assert.deepEqual([...liveEvents, ...events].map(classifyRow),
    ['pts', undefined, 'pts', undefined, undefined, undefined, undefined, 'pts', undefined]);
  for (const k of Object.keys({ ...clock, ...score, ...participation })) assert.equal(decide(p, k), 'unknown');
  totals[0].stats.PTS = 0;
  assert.equal(standardFixtures().totals[0].stats.PTS, 2);
});
