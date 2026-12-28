import { expect, it, vi } from 'vitest';
import { persistLiveAggregateSnapshot, persistLiveEpochWrites } from '../../js/live-aggregate-persistence.js';
import { liveStatsMetadata } from '../../js/live-aggregate-stats.js';

function fixture(game, existing = {}) {
    const set = vi.fn(), remove = vi.fn();
    const gameRef = { path: 'fixture/game' }, statsRef = { path: 'fixture/stats' };
    const runTransaction = vi.fn(async (_db, callback) => callback({
        get: async ref => ({ data: () => ref === gameRef ? game : existing }),
        set, delete: remove
    }));
    return { set, remove, options: { db: {}, runTransaction, gameRef, statsRef,
        payload: { stats: { pts: 12 }, timeMs: 123 }, expectedEpoch: liveStatsMetadata(game).liveStatsEpoch } };
}

it('refuses delayed old-epoch writes before staging any mutation', async () => {
    const f = fixture({ liveResetEventId: 'new' });
    await expect(persistLiveAggregateSnapshot({ ...f.options, expectedEpoch: 'id:old' })).rejects.toThrow('reset changed');
    expect(f.set).not.toHaveBeenCalled();
});

it('never replaces ambiguous untagged historical totals with a partial snapshot', async () => {
    const f = fixture({ liveResetAt: 1000 }, { stats: { pts: 10, reb: 4 } });
    await expect(persistLiveAggregateSnapshot(f.options)).rejects.toThrow('unknown reset epoch');
    expect(f.set).not.toHaveBeenCalled();
});

it('replaces the complete map and participation metadata only within the checked epoch', async () => {
    const game = { liveResetEventId: 'new' };
    const f = fixture(game, { stats: { pts: 10 }, ...liveStatsMetadata(game) });
    await persistLiveAggregateSnapshot(f.options);
    expect(f.set).toHaveBeenCalledExactlyOnceWith(f.options.statsRef,
        { stats: { pts: 12 }, timeMs: 123, liveStatsVersion: 1, liveStatsEpoch: 'id:new' },
        { mergeFields: ['stats', 'timeMs', 'liveStatsVersion', 'liveStatsEpoch'] });
});

it('does not expose private fields in the public aggregate transaction write', async () => {
    const f = fixture({});
    const privateRef = { path: 'fixture/private' };
    await persistLiveAggregateSnapshot({ ...f.options, privateRef, privatePayload: { stats: { privateNotes: 1 } } });
    expect(f.set.mock.calls[0][1]).not.toHaveProperty('privateNotes');
    expect(f.set.mock.calls[1]).toEqual([privateRef, { stats: { privateNotes: 1 }, liveStatsVersion: 1, liveStatsEpoch: '' }]);
});

it('refuses an older queued finalization with no captured epoch', async () => {
    const f = fixture({});
    await expect(persistLiveAggregateSnapshot({ ...f.options, expectedEpoch: undefined })).rejects.toThrow('Missing');
    expect(f.options.runTransaction).not.toHaveBeenCalled();
});

it('guards zero-player completion and rejects a reset after the last stat write', async () => {
    const update = vi.fn(), set = vi.fn();
    let game = { liveResetEventId: 'old' };
    const options = { db: {}, gameRef: {}, expectedEpoch: 'id:old',
        writes: [{ kind: 'update', ref: {}, data: { status: 'completed', homeScore: 12 } }],
        runTransaction: async (_db, callback) => callback({ get: async () => ({ data: () => game }), update, set }) };
    await persistLiveEpochWrites(options);
    expect(update).toHaveBeenCalledTimes(1);
    update.mockClear();
    game = { liveResetEventId: 'new' };
    await expect(persistLiveEpochWrites(options)).rejects.toThrow('reset changed');
    expect(update).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    await expect(persistLiveEpochWrites({ ...options, writes: [{ kind: 'set', ref: {}, data: { text: 'old event' } }] })).rejects.toThrow('reset changed');
    expect(set).not.toHaveBeenCalled();
});

const path = 'teams/fixture/games/game';
const scores = { homeScore: 0, awayScore: 7 };
class Timestamp {}
const history = { ...scores, status: 'completed', liveStatus: 'completed',
    completedBy: 'scorer', completedByName: 'Original scorer', completedAt: new Timestamp() };

function guarded(game = {}, context = {}) {
    const ref = suffix => ({ path: path + suffix });
    const gameRef = ref(''), statsRef = ref('/aggregatedStats/player'), privateRef = ref('/privatePlayerStats/player');
    const onRead = vi.fn(async () => {});
    const attempt = () => ({
        get: vi.fn(async target => {
            await onRead(target);
            return { data: () => target === gameRef ? state.game : state.row };
        }),
        set: vi.fn(), update: vi.fn(), delete: vi.fn()
    });
    const tx = attempt(), state = { game, uid: 'scorer', activePath: path, row: undefined };
    const options = { db: {}, gameRef, statsRef, privateRef, expectedEpoch: '', payload: { stats: { pts: 2 } },
        runTransaction: vi.fn(async (_, fn) => fn(tx)),
        writes: [{ kind: 'set', ref: ref('/events/play'), data: { points: 2 } }],
        finishContext: { phase: 'details', gamePath: path, uid: 'scorer', getActiveGamePath: () => state.activePath,
            getCurrentUid: () => state.uid, Timestamp, serverTimestamp: vi.fn(() => Symbol('server timestamp')),
            resultPatch: { ...scores }, replay: false, ...context } };
    const final = (overrides = {}) => persistLiveEpochWrites({ ...options,
        writes: [{ kind: 'update', ref: gameRef, data: { homeScore: 999 } }],
        finishContext: { ...options.finishContext, phase: 'final' }, ...overrides });
    const noWrites = (t = tx) => [t.set, t.update, t.delete].forEach(mock => expect(mock).not.toHaveBeenCalled());
    return { options, state, tx, attempt, onRead, final, noWrites, ref };
}

it('returns the SDK rerun result and stages nothing in the attempt that sees the winning Final', async () => {
    const f = guarded();
    f.options.runTransaction.mockImplementation(async (_, callback) => {
        expect(await callback(f.tx)).toEqual({ outcome: 'committed' });
        f.state.game = { ...history, awayScore: 3 };
        const rerun = f.attempt();
        const outcome = await callback(rerun);
        f.noWrites(rerun);
        return outcome;
    });
    expect(await f.final()).toEqual({ outcome: 'conflict' });
});

it.each([persistLiveEpochWrites, persistLiveAggregateSnapshot])('refuses stale context after the last read (%p)', async save => {
    for (const [change, cause] of [
        [{ uid: null }, 'signed-out'], [{ uid: 'other' }, 'account-changed'],
        [{ activePath: path + '-other' }, 'game-changed'], [{ game: { liveResetAt: 123 } }, 'reset-changed'],
        [{ game: null }, 'missing-game'], [{ game: { liveStatus: null } }, 'unsupported-lifecycle']
    ]) {
        const f = guarded();
        f.onRead.mockImplementation(async ref => {
            const lastRelevantRef = change.game !== undefined || save === persistLiveEpochWrites
                ? f.options.gameRef : f.options.privateRef;
            if (ref === lastRelevantRef) Object.assign(f.state, change);
        });
        expect(await save(f.options)).toEqual({ outcome: 'refused', cause });
        f.noWrites();
    }
});

it('captures nested intent and uses fresh timestamp per attempt, not queued attribution or mutable write data', async () => {
    const patch = { ...scores, opponentStats: { p: { pts: 1 } }, completedAt: 12, completedBy: 'queued', completedByName: 'Queued',
        liveFootballState: { down: 1 } };
    const f = guarded({ summary: 'Preserve this' }, { resultPatch: patch, gameAtCapture: { summary: 'Preserve this' } });
    f.onRead.mockImplementation(async () => { patch.opponentStats.p.pts = 9; patch.homeScore = 9; });
    const rerun = f.attempt();
    f.options.runTransaction.mockImplementation(async (_, callback) => { await callback(f.tx); return callback(rerun); });
    expect(await f.final()).toEqual({ outcome: 'committed' });
    for (const [index, tx] of [f.tx, rerun].entries()) {
        expect(tx.update).toHaveBeenCalledExactlyOnceWith(f.options.gameRef, { ...scores, opponentStats: { p: { pts: 1 } },
            liveFootballState: { down: 1 }, status: 'completed', liveStatus: 'completed', completedBy: 'scorer',
            completedAt: f.options.finishContext.serverTimestamp.mock.results[index].value });
    }
    expect(f.options.finishContext.serverTimestamp).toHaveBeenCalledTimes(2);
});

it('writes tagged detail chunks, paired replacement/deletion, and propagates read and commit errors', async () => {
    const f = guarded({ liveResetAt: 123 });
    f.options.expectedEpoch = liveStatsMetadata(f.state.game).liveStatsEpoch;
    const metadata = liveStatsMetadata(f.state.game);
    expect(await persistLiveEpochWrites(f.options)).toEqual({ outcome: 'details-saved' });
    expect(f.tx.set).toHaveBeenCalledExactlyOnceWith(f.options.writes[0].ref, { points: 2, ...metadata });
    f.tx.set.mockClear();
    expect(await persistLiveAggregateSnapshot({ ...f.options, privatePayload: { stats: { internal: 1 } } }))
        .toEqual({ outcome: 'details-saved' });
    expect(f.tx.set.mock.calls).toEqual([
        [f.options.statsRef, { ...f.options.payload, ...metadata }, { mergeFields: ['stats', ...Object.keys(metadata)] }],
        [f.options.privateRef, { stats: { internal: 1 }, ...metadata }]
    ]);
    expect(await persistLiveAggregateSnapshot(f.options)).toEqual({ outcome: 'details-saved' });
    expect(f.tx.delete).toHaveBeenCalledExactlyOnceWith(f.options.privateRef);
    f.tx.set.mockClear(); f.tx.delete.mockClear();
    f.state.row = { stats: { old: 1 } };
    await expect(persistLiveAggregateSnapshot(f.options)).rejects.toThrow('unknown reset epoch');
    f.noWrites();
    const error = new Error('offline');
    f.onRead.mockRejectedValueOnce(error);
    await expect(f.final()).rejects.toBe(error);
    f.options.runTransaction.mockImplementationOnce(async (_, callback) => {
        await callback(f.tx); f.state.uid = null; throw error;
    });
    await expect(f.final()).rejects.toBe(error);
    expect(f.tx.update).toHaveBeenCalledTimes(1);
});

it.each([
    [{ isHome: false, scoreOrientation: 'venue', homeScore: 7, awayScore: 0 }, {}, 'matched'],
    [{ isHome: false, opponentStats: {} }, { isHome: false, opponentStats: {} }, 'matched'],
    [{ isHome: false, liveStartedAt: 5, opponentStats: {}, homeScore: 7, awayScore: 0 }, {}, 'matched'],
    [{ isHome: false, sharedScheduleSourceTeamId: 'source', scoreOrientation: 'venue' }, {}, 'matched'],
    [{ summary: 'keep' }, { summary: 'keep' }, 'matched'],
    [{ summary: 'keep' }, {}, 'conflict'],
    [{ homeScore: undefined }, {}, 'conflict'],
    [{ homeScore: NaN }, {}, 'conflict'],
    [{ awayScore: 6 }, {}, 'conflict'],
    [{ opponentStats: { a: [1, '2'], b: 0 } }, { opponentStats: { b: 0, a: [1, '2'] } }, 'matched'],
    [{ opponentStats: { a: [1, '2'] } }, { opponentStats: { a: ['2', 1] } }, 'conflict'],
    [{ opponentStats: { a: [1, '2'] } }, { opponentStats: { a: [1, 2] } }, 'conflict'],
    [{ completedAt: { seconds: 0 } }, {}, 'refused'],
    [{ completedBy: ' ' }, {}, 'refused']
])('reconciles by effective score, summary, nested values and attribution (%j)', async (saved, gameAtCapture, outcome) => {
    const f = guarded({ ...history, ...saved }, { gameAtCapture, replay: true });
    expect(await persistLiveAggregateSnapshot(f.options)).toMatchObject({ outcome });
    expect(await persistLiveEpochWrites(f.options)).toMatchObject({ outcome });
    expect(await f.final()).toMatchObject({ outcome });
    expect(f.tx.get.mock.calls).toEqual(Array.from({ length: 3 }, () => [f.options.gameRef]));
    f.noWrites();
});

it.each(['status', 'liveStatus'])('repairs only %s and refuses a bound replay of another scorer', async field => {
    const f = guarded({ ...history, [field]: 'live', completedBy: 'original' });
    expect(await persistLiveEpochWrites(f.options)).toEqual({ outcome: 'half-matched' });
    f.noWrites();
    f.options.finishContext.replay = true;
    expect(await f.final()).toEqual({ outcome: 'refused', cause: 'replay-scorer-mismatch' });
    f.noWrites();
    f.options.finishContext.replay = false;
    expect(await f.final()).toEqual({ outcome: 'repaired' });
    expect(f.tx.update).toHaveBeenCalledExactlyOnceWith(f.options.gameRef, { [field]: 'completed' });
});

it('rejects malformed opt-ins, phases, mixed chunks and mismatched targets before opening a transaction', async () => {
    const f = guarded();
    for (const finishContext of [null, undefined, {}, { ...f.options.finishContext, phase: 'final' }]) {
        await expect(persistLiveEpochWrites({ ...f.options, finishContext })).rejects.toThrow();
    }
    for (const suffix of ['/events/nested/play', '/aggregatedStats/player', '/liveEvents/mixed']) {
        await expect(persistLiveEpochWrites({ ...f.options, writes: [...f.options.writes,
            { kind: 'set', ref: f.ref(suffix), data: {} }] })).rejects.toThrow();
    }
    await expect(f.final({ writes: [{ kind: 'update', ref: f.ref('-wrong'), data: scores }] })).rejects.toThrow();
    await expect(persistLiveAggregateSnapshot({ ...f.options, privateRef: f.ref('/privatePlayerStats/other') })).rejects.toThrow();
    expect(f.options.runTransaction).not.toHaveBeenCalled();
});

it.each([
    [{ uid: null }, 'signed-out'], [{ uid: 'new' }, 'account-changed'],
    [{ activePath: path + '-new' }, 'game-changed'], [{ game: { liveResetAt: 123 } }, 'reset-changed']
])('does not carry the first decision over to a rerun (%j)', async (change, cause) => {
    for (const save of [persistLiveEpochWrites, persistLiveAggregateSnapshot]) {
        const f = guarded();
        f.options.runTransaction.mockImplementation(async (_, callback) => {
            expect(await callback(f.tx)).toEqual({ outcome: 'details-saved' });
            Object.assign(f.state, change);
            const next = f.attempt();
            const outcome = await callback(next);
            f.noWrites(next);
            return outcome;
        });
        expect(await save(f.options)).toEqual({ outcome: 'refused', cause });
    }
});

it('keeps a late successful transaction result bound to its original invocation', async () => {
    const f = guarded();
    f.options.runTransaction.mockImplementation(async (_, callback) => {
        const outcome = await callback(f.tx);
        Object.assign(f.state, { uid: 'other', activePath: path + '-new', game: { liveResetAt: 1 } });
        return outcome;
    });
    expect(await f.final()).toEqual({ outcome: 'committed' });
    expect(f.tx.update).toHaveBeenCalledTimes(1);
    expect(f.tx.update.mock.calls[0][1].completedBy).toBe('scorer');
});
