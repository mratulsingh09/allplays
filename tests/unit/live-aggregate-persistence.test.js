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
class Timestamp { toMillis() { return 1000; } }
const history = { ...scores, status: 'completed', liveStatus: 'completed',
    completedBy: 'scorer', completedByName: 'Original scorer', completedAt: new Timestamp() };

function guarded(game = {}, context = {}) {
    const db = {};
    const ref = suffix => ({ path: path + suffix, firestore: db });
    const gameRef = ref(''), statsRef = ref('/aggregatedStats/player'), privateRef = ref('/privatePlayerStats/player');
    const onRead = vi.fn(async () => {});
    const attempt = () => ({
        get: vi.fn(async target => {
            await onRead(target);
            const value = target === gameRef ? state.game : state.row;
            return { data: () => value, exists: () => value !== undefined,
                metadata: { fromCache: false, hasPendingWrites: false, ...state.metadata } };
        }),
        set: vi.fn(), update: vi.fn(), delete: vi.fn()
    });
    const tx = attempt(), state = { game, uid: 'scorer', activePath: path, row: undefined };
    const options = { db, gameRef, statsRef, privateRef, expectedEpoch: '', payload: { stats: { pts: 2 } },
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

const eventIntent = { eventId: 'play', createdBy: 'scorer', actorUid: 'scorer',
    liveStatsVersion: 1, liveStatsEpoch: '', clientCreatedAt: '2026-01-01T00:00:00.000Z',
    points: 2, score: [0, 7], video: { offset: 5, lineup: ['p1', 'p2'] } };

function eventFixture(mode = 'finish', game) {
    const f = guarded(game);
    const { finishContext, ...options } = f.options;
    const data = structuredClone(eventIntent), ref = f.ref('/liveEvents/play');
    const liveEventContext = { ...finishContext, mode };
    const eventOptions = { ...options, liveEventContext, writes: [{ kind: 'set', ref, data }] };
    return { ...f, ref, data, eventOptions, liveEventContext,
        save: overrides => persistLiveEpochWrites({ ...eventOptions, ...overrides }) };
}

it.each(['finish', 'standalone'])('creates once and acknowledges an exact immutable retry (%s)', async mode => {
    const f = eventFixture(mode);
    expect(await f.save()).toEqual({ outcome: 'details-saved' });
    const clock = f.liveEventContext.serverTimestamp;
    expect(f.tx.set).toHaveBeenCalledExactlyOnceWith(f.ref, { ...eventIntent, createdAt: clock.mock.results[0].value });
    f.state.row = { ...eventIntent, createdAt: new Timestamp() };
    f.state.row.video = { lineup: ['p1', 'p2'], offset: 5 };
    expect(await f.save()).toEqual({ outcome: 'details-saved' });
    expect(f.tx.get.mock.calls.flat()).toEqual([f.options.gameRef, f.ref, f.options.gameRef, f.ref]);
    expect(f.tx.set).toHaveBeenCalledTimes(1);
    expect(clock).toHaveBeenCalledTimes(1);
});

it('compares every stored field and requires a resolved positive Timestamp', async () => {
    const f = eventFixture();
    const zero = new Timestamp(), invalid = new Timestamp();
    zero.toMillis = () => 0;
    invalid.toMillis = () => Infinity;
    for (const change of [{ eventId: 'other' }, { createdBy: 'other' }, { actorUid: 'other' },
        { actorUid: undefined }, { liveStatsVersion: '1' }, { liveStatsEpoch: 'r' },
        { clientCreatedAt: '2026-01-01T00:00:01.000Z' }, { points: '2' }, { score: [7, 0] },
        { video: { offset: 5 } }, { video: { ...eventIntent.video, extra: true } },
        { video: { ...eventIntent.video, lineup: ['p2', 'p1'] } },
        ...[undefined, null, 'server', { toMillis: () => 1000 }, zero, invalid].map(createdAt => ({ createdAt }))]) {
        f.state.row = { ...eventIntent, createdAt: new Timestamp(), ...change };
        for (const key of Object.keys(f.state.row)) if (f.state.row[key] === undefined) delete f.state.row[key];
        expect(await f.save()).toEqual({ outcome: 'refused', cause: 'event-mismatch' });
    }
    f.noWrites();
    expect(f.liveEventContext.serverTimestamp).not.toHaveBeenCalled();
});

it('rejects malformed opt-ins, physical targets and incomplete intent before reading', async () => {
    const f = eventFixture(), [write] = f.eventOptions.writes;
    const { liveEventContext } = f;
    for (const overrides of [
        { liveEventContext: undefined }, { finishContext: undefined },
        { liveEventContext: { ...liveEventContext, phase: 'final' } },
        { writes: [] }, { writes: [write, write] }, { writes: [{ ...write, kind: 'update' }] },
        ...['-other/liveEvents/play', '/events/play', '/liveEvents/other', '/liveEvents/play/nested/x']
            .map(suffix => ({ writes: [{ ...write, ref: { ...write.ref, path: path + suffix } }] })),
        { writes: [{ ...write, ref: { ...write.ref, firestore: {} } }] },
        { writes: [{ ...write, ref: { ...write.ref, converter: {} } }] },
        ...['shared_demo', 'shared::demo'].map(id => {
            const gamePath = 'teams/fixture/games/' + id;
            return { gameRef: { ...f.options.gameRef, path: gamePath }, liveEventContext: { ...liveEventContext, gamePath },
                writes: [{ ...write, ref: { ...write.ref, path: gamePath + '/liveEvents/play' } }] };
        }),
        ...[{ createdBy: undefined }, { actorUid: '' }, { liveStatsVersion: undefined }, { liveStatsEpoch: undefined },
            { clientCreatedAt: '2026-01-01' }, { createdAt: null }, { video: { gap: undefined } },
            { score: [[1]] }, { score: Array(2) }, { points: NaN }, { video: new Timestamp() }]
            .map(change => ({ writes: [{ ...write, data: { ...f.data, ...change } }] }))
    ]) await expect(f.save(overrides)).rejects.toThrow('Invalid immutable Live event');
    expect(f.options.runTransaction).not.toHaveBeenCalled();
});

it.each([
    [history, 'matched'], [{ ...history, status: 'live' }, 'half-matched'],
    [{ ...history, liveStatus: 'live' }, 'half-matched'], [{ ...history, awayScore: 8 }, 'conflict'],
    [{ ...history, completedBy: 'other' }, 'replay-scorer-mismatch'],
    [{ ...history, completedAt: null }, 'invalid-attribution']
])('uses replay decisions before any child access on terminal games (%j)', async (game, result) => {
    for (const mode of ['finish', 'standalone']) {
        const f = eventFixture(mode, game);
        const expected = { matched: { outcome: 'matched' }, 'half-matched': { outcome: 'half-matched' },
            conflict: { outcome: 'conflict' } }[result] || { outcome: 'refused', cause: result };
        for (const replay of [false, true]) expect(await f.save({ liveEventContext: { ...f.liveEventContext, replay } }))
            .toEqual(mode === 'finish' ? expected : { outcome: 'refused', cause: 'game-completed' });
        expect(f.tx.get.mock.calls.flat()).toEqual([f.options.gameRef, f.options.gameRef]);
        f.noWrites();
        expect(f.liveEventContext.serverTimestamp).not.toHaveBeenCalled();
    }
});

it.each([[undefined, 'missing-game'], [{ liveResetAt: 2 }, 'reset-changed'],
    [{ status: 'cancelled' }, 'unsupported-lifecycle']])('stops on an ineligible game (%j)', async (game, cause) => {
    const f = eventFixture('standalone');
    f.state.game = game;
    expect(await f.save()).toEqual({ outcome: 'refused', cause });
    expect(f.tx.get).toHaveBeenCalledExactlyOnceWith(f.options.gameRef);
    f.noWrites();
});

it.each(['entry', 'game', 'child', 'rerun'])('rechecks the live session at %s', async point => {
    const f = eventFixture();
    const retire = () => { f.state.activePath = null; }; // A -> B -> A with generation retired
    if (point === 'entry') retire();
    f.onRead.mockImplementation(async target => {
        if (point === 'game' && target === f.options.gameRef) f.state.uid = null;
        if (point === 'child' && target === f.ref) f.state.activePath = path + '-other';
    });
    let last = f.tx;
    if (point === 'rerun') f.options.runTransaction.mockImplementation(async (_, callback) => {
        expect(await callback(f.tx)).toEqual({ outcome: 'details-saved' });
        retire();
        return callback(last = f.attempt());
    });
    expect(await f.save()).toEqual({ outcome: 'refused', cause: point === 'game' ? 'signed-out' : 'game-changed' });
    expect(last.get).toHaveBeenCalledTimes({ entry: 0, game: 1, child: 2, rerun: 0 }[point]);
    f.noWrites(last);
});

it.each([
    [{ row: { ...eventIntent, createdAt: new Timestamp() } }, { outcome: 'details-saved' }],
    [{ row: { ...eventIntent, points: 3, createdAt: new Timestamp() } }, { outcome: 'refused', cause: 'event-mismatch' }],
    [{ game: { liveResetAt: 2 } }, { outcome: 'refused', cause: 'reset-changed' }],
    [{ game: history }, { outcome: 'matched' }],
    [{}, { outcome: 'details-saved' }]
])('uses captured intent and only returns the last callback decision (%j)', async (change, expected) => {
    const f = eventFixture(), next = f.attempt(), clock = f.liveEventContext.serverTimestamp;
    f.onRead.mockImplementation(async () => { f.data.video.offset = 99; });
    f.options.runTransaction.mockImplementation(async (_, callback) => {
        expect(await callback(f.tx)).toEqual({ outcome: 'details-saved' });
        expect(f.tx.set).toHaveBeenCalledExactlyOnceWith(f.ref, { ...eventIntent, createdAt: clock.mock.results[0].value });
        Object.assign(f.state, change);
        const result = await callback(next);
        if (Object.keys(change).length) f.noWrites(next);
        else expect(next.set).toHaveBeenCalledExactlyOnceWith(f.ref, { ...eventIntent, createdAt: clock.mock.results[1].value });
        expect(next.get.mock.calls.flat()).toEqual(change.game ? [f.options.gameRef] : [f.options.gameRef, f.ref]);
        return result;
    });
    expect(await f.save()).toEqual(expected);
});

it('never treats denied, pending, cached or incomplete reads as a miss', async () => {
    const f = eventFixture(), denied = new Error('permission-denied');
    f.onRead.mockImplementationOnce(async () => {}).mockRejectedValueOnce(denied);
    await expect(f.save()).rejects.toBe(denied);
    for (const metadata of [{ fromCache: true }, { hasPendingWrites: true }, { fromCache: undefined }]) {
        f.onRead.mockImplementation(async ref => { f.state.metadata = ref === f.ref ? metadata : {}; });
        await expect(f.save()).rejects.toThrow('Could not verify');
    }
    f.tx.get.mockImplementationOnce(async () => ({ exists: () => undefined, metadata: {} }));
    await expect(f.save()).rejects.toThrow('Could not verify');
    f.noWrites();
});

it.each([true, false])('keeps a delayed commit result or rejection isolated from a later save (%s)', async reject => {
    const f = eventFixture(), fresh = eventFixture(), error = new Error('Interrupted');
    const delivery = Promise.withResolvers(), staged = Promise.withResolvers();
    f.options.runTransaction.mockImplementation(async (_, callback) => {
        const result = await callback(f.tx);
        staged.resolve();
        await delivery.promise;
        return result;
    });
    const late = f.save();
    const check = reject ? expect(late).rejects.toBe(error) : expect(late).resolves.toEqual({ outcome: 'details-saved' });
    await staged.promise;
    expect(await fresh.save()).toEqual({ outcome: 'details-saved' });
    if (reject) delivery.reject(error); else delivery.resolve();
    await check;
});
