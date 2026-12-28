import { getLiveStatsEpoch, liveStatsMetadata, readLiveStatsForWrite } from './live-aggregate-stats.js?v=2';
import { getTeamScorePair } from './season-record.js';
import { isSharedGameSyntheticId } from './shared-games.js';

const lifecycle = ['scheduled', 'live', 'completed'];
const tagged = outcome => ({ outcome });
const refused = cause => ({ outcome: 'refused', cause });
const hasScores = ({ homeScore, awayScore }) => Number.isFinite(homeScore) && Number.isFinite(awayScore);
const plainMap = value => value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

// Snapshot mutable containers without converting SDK values into plain objects.
function captureValue(value) {
    if (Array.isArray(value)) return value.map(captureValue);
    if (plainMap(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, captureValue(entry)]));
    if (value instanceof Date) return new Date(value.getTime());
    return value;
}

function sameValue(a, b) {
    if (a === b || Object.is(a, b)) return true;
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
            Object.keys(a).length === Object.keys(b).length &&
            Object.keys(a).every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
    }
    if (!plainMap(a) || !plainMap(b)) return false;
    return Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

function comparableResult(game) {
    return { ...getTeamScorePair(game),
        summary: Object.hasOwn(game, 'summary') ? game.summary : '',
        opponentStats: Object.hasOwn(game, 'opponentStats') ? game.opponentStats : {} };
}

// Use the initiating game metadata, never metadata from the saved winner, to
// resolve absent orientation fields and the effective value of an omitted summary.
function captureFinish(context, gameRef) {
    const { phase, gamePath, uid, getCurrentUid, getActiveGamePath, Timestamp, serverTimestamp,
        resultPatch, gameAtCapture = {}, replay } = context || {};
    if (!['details', 'final'].includes(phase) || typeof gamePath !== 'string' ||
        !/^teams\/[^/]+\/games\/[^/]+$/.test(gamePath) || gameRef?.path !== gamePath ||
        typeof uid !== 'string' || !uid.trim() ||
        [getCurrentUid, getActiveGamePath, Timestamp, serverTimestamp].some(fn => typeof fn !== 'function') ||
        typeof replay !== 'boolean' || !plainMap(gameAtCapture) || !plainMap(resultPatch) || !hasScores(resultPatch)) {
        throw new Error('Invalid Live Finish context.');
    }
    const patch = captureValue(resultPatch);
    const result = comparableResult(captureValue({ ...gameAtCapture, ...patch }));
    for (const field of Object.keys(patch)) {
        if (['completedBy', 'completedByName', 'completedAt'].includes(field.split('.')[0])) delete patch[field];
    }
    return { phase, gamePath, uid, getCurrentUid, getActiveGamePath, Timestamp, serverTimestamp, replay, patch, result };
}

function checkLiveSession(context) {
    const uid = context.getCurrentUid();
    if (!uid) return refused('signed-out');
    if (uid !== context.uid) return refused('account-changed');
    if (context.getActiveGamePath() !== context.gamePath) return refused('game-changed');
    return null;
}

function checkLiveGame(context, game, expectedEpoch) {
    const session = checkLiveSession(context);
    if (session) return session;
    if (!game) return refused('missing-game');
    if (getLiveStatsEpoch(game) !== expectedEpoch) return refused('reset-changed');
    const { status = 'scheduled', liveStatus = 'scheduled' } = game;
    if (!lifecycle.includes(status) || !lifecycle.includes(liveStatus)) return refused('unsupported-lifecycle');
    return null;
}

const isCompleted = game => game.status === 'completed' || game.liveStatus === 'completed';

function decideFinish(finish, game, expectedEpoch) {
    const guard = checkLiveGame(finish, game, expectedEpoch);
    if (guard || !isCompleted(game)) return guard;
    const { status, liveStatus } = game;
    if (typeof game.completedBy !== 'string' || !game.completedBy.trim() ||
        !(game.completedAt instanceof finish.Timestamp)) return refused('invalid-attribution');
    if (finish.replay && game.completedBy !== finish.uid) return refused('replay-scorer-mismatch');
    if (!hasScores(game) || !sameValue(comparableResult(game), finish.result)) return tagged('conflict');
    return tagged(status === liveStatus ? 'matched' : 'half-matched');
}

function childPath(ref, gameRef, pattern) {
    if (!ref || ref.firestore !== gameRef.firestore || typeof ref.path !== 'string' ||
        !ref.path.startsWith(gameRef.path + '/')) return null;
    return ref.path.slice(gameRef.path.length + 1).match(pattern);
}

// Pure dependency-injected transaction boundary; callers supply existing SDK access.
export async function persistLiveAggregateSnapshot(options) {
    const { db, runTransaction, gameRef, statsRef, payload, expectedEpoch, privateRef, privatePayload } = options;
    if (typeof expectedEpoch !== 'string') throw new Error('Missing player totals reset epoch.');
    function stageTotals(transaction, game, statsSnapshot, privateSnapshot, publicData, privateData) {
        readLiveStatsForWrite(statsSnapshot.data() || {}, game);
        if (privateSnapshot) readLiveStatsForWrite(privateSnapshot.data() || {}, game);
        const data = { ...publicData, ...liveStatsMetadata(game) };
        transaction.set(statsRef, data, { mergeFields: Object.keys(data) });
        if (privateRef) {
            if (privateData) transaction.set(privateRef, { ...privateData, ...liveStatsMetadata(game) });
            else transaction.delete(privateRef);
        }
    }
    if (Object.hasOwn(options, 'finishContext')) {
        const finish = captureFinish(options.finishContext, gameRef);
        const statId = childPath(statsRef, gameRef, /^aggregatedStats\/([^/]+)$/)?.[1];
        if (finish.phase !== 'details' || !statId ||
            childPath(privateRef, gameRef, /^privatePlayerStats\/([^/]+)$/)?.[1] !== statId) {
            throw new Error('Invalid Live Finish aggregate targets.');
        }
        const publicData = captureValue(payload), privateData = captureValue(privatePayload);
        return runTransaction(db, async transaction => {
            const game = (await transaction.get(gameRef)).data();
            const decision = decideFinish(finish, game, expectedEpoch);
            if (decision) return decision;
            const [stats, privateStats] = await Promise.all([transaction.get(statsRef), transaction.get(privateRef)]);
            const recheck = decideFinish(finish, game, expectedEpoch);
            if (recheck) return recheck;
            stageTotals(transaction, game, stats, privateStats, publicData, privateData);
            return tagged('details-saved');
        });
    }
    return runTransaction(db, async transaction => {
        const [gameSnapshot, statsSnapshot, privateSnapshot] = await Promise.all([
            transaction.get(gameRef), transaction.get(statsRef),
            privateRef ? transaction.get(privateRef) : Promise.resolve(null)
        ]);
        const game = gameSnapshot.data() || {};
        if (getLiveStatsEpoch(game) !== expectedEpoch) throw new Error('Tracking reset changed; totals were not saved.');
        stageTotals(transaction, game, statsSnapshot, privateSnapshot, payload, privatePayload);
    });
}

// Reject values the SDK could omit, reinterpret, or reject; compare the
// actual persisted map against an independent copy of this same intent.
function isEventValue(value, depth = 0, inArray = false) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return true;
    if (depth > 20) return false;
    if (Array.isArray(value)) {
        return !inArray && Reflect.ownKeys(value).length === value.length + 1 &&
            Array.from(value, (entry, i) => Object.hasOwn(value, i) && isEventValue(entry, depth + 1, true)).every(Boolean);
    }
    return plainMap(value) && Reflect.ownKeys(value).every(key => {
        const field = Object.getOwnPropertyDescriptor(value, key);
        return typeof key === 'string' && key && !/^__.*__$/.test(key) && field.enumerable &&
            Object.hasOwn(field, 'value') && isEventValue(field.value, depth + 1);
    });
}

function authoritativeExists(snapshot) {
    const exists = snapshot.exists();
    if (snapshot.metadata?.fromCache !== false || snapshot.metadata.hasPendingWrites !== false ||
        typeof exists !== 'boolean') throw new Error('Could not verify Live event transaction snapshot.');
    return exists;
}

function persistImmutableLiveEvent(options) {
    const { db, runTransaction, gameRef, expectedEpoch, writes, liveEventContext } = options;
    const { mode, phase, uid, gamePath, getCurrentUid, getActiveGamePath, Timestamp, serverTimestamp } = liveEventContext || {};
    const gameId = typeof gamePath === 'string' && gamePath.match(/^teams\/[^/]+\/games\/([^/]+)$/)?.[1];
    const { ref, data, kind } = writes?.[0] || {};
    const eventId = gameId && gameRef?.path === gamePath && childPath(ref, gameRef, /^liveEvents\/([^/]+)$/)?.[1];
    if (Object.hasOwn(options, 'finishContext') || !['finish', 'standalone'].includes(mode) ||
        (phase !== undefined && phase !== 'details') || !db || gameRef?.firestore !== db ||
        gameRef.converter != null || ref?.converter != null || isSharedGameSyntheticId(gameId) ||
        !eventId || !eventId.trim() || eventId !== eventId.trim() ||
        !Array.isArray(writes) || writes.length !== 1 || kind !== 'set' ||
        typeof uid !== 'string' || !uid.trim() ||
        [getCurrentUid, getActiveGamePath, Timestamp, serverTimestamp].some(fn => typeof fn !== 'function') ||
        !plainMap(data) || !isEventValue(data) || Object.hasOwn(data, 'createdAt') ||
        !['eventId', 'createdBy', 'liveStatsVersion', 'liveStatsEpoch', 'clientCreatedAt'].every(key => Object.hasOwn(data, key)) ||
        data.eventId !== eventId || data.createdBy !== uid ||
        (Object.hasOwn(data, 'actorUid') && data.actorUid !== uid) ||
        data.liveStatsVersion !== 1 || data.liveStatsEpoch !== expectedEpoch) {
        throw new Error('Invalid immutable Live event intent.');
    }
    const clientTime = typeof data.clientCreatedAt === 'string' ? Date.parse(data.clientCreatedAt) : NaN;
    if (!Number.isFinite(clientTime) || new Date(clientTime).toISOString() !== data.clientCreatedAt) {
        throw new Error('Invalid immutable Live event client time.');
    }
    const intent = captureValue(data);
    const session = { uid, gamePath, getCurrentUid, getActiveGamePath };
    const finish = mode === 'finish' && captureFinish({ ...liveEventContext, phase: 'details', replay: true }, gameRef);
    const decide = game => finish ? decideFinish(finish, game, expectedEpoch) :
        checkLiveGame(session, game, expectedEpoch) || (isCompleted(game) ? refused('game-completed') : null);
    return runTransaction(db, async transaction => {
        const entry = checkLiveSession(session);
        if (entry) return entry;
        const gameSnapshot = await transaction.get(gameRef);
        const game = authoritativeExists(gameSnapshot) ? gameSnapshot.data() : undefined;
        const decision = decide(game);
        if (decision) return decision;
        const row = await transaction.get(ref);
        const recheck = decide(game);
        if (recheck) return recheck;
        if (!authoritativeExists(row)) {
            transaction.set(ref, { ...intent, createdAt: serverTimestamp() });
        } else {
            const stored = row.data();
            if (!plainMap(stored)) return refused('event-mismatch');
            const { createdAt, ...payload } = stored;
            const millis = createdAt instanceof Timestamp ? createdAt.toMillis() : NaN;
            if (!Number.isFinite(millis) || millis <= 0 || !sameValue(payload, intent)) return refused('event-mismatch');
        }
        return tagged('details-saved');
    });
}

// Each finish chunk checks the epoch in the same transaction as its writes.
// This includes zero-player finishes and retries of persisted plans.
export async function persistLiveEpochWrites(options) {
    const { db, runTransaction, gameRef, expectedEpoch, writes } = options;
    if (typeof expectedEpoch !== 'string') throw new Error('Missing player totals reset epoch.');
    if (Object.hasOwn(options, 'liveEventContext')) return persistImmutableLiveEvent(options);
    if (Object.hasOwn(options, 'finishContext')) {
        const finish = captureFinish(options.finishContext, gameRef);
        const isFinal = finish.phase === 'final';
        const eventTarget = /^(events|liveEvents)\/[^/]+$/;
        const detailCollection = !isFinal && childPath(writes?.[0]?.ref, gameRef, eventTarget)?.[1];
        if (!Array.isArray(writes) || (isFinal ? writes.length !== 1 || writes[0]?.kind !== 'update' ||
            writes[0].ref?.path !== finish.gamePath || writes[0].ref?.firestore !== gameRef.firestore :
            writes.some(write => {
                const collection = childPath(write?.ref, gameRef, eventTarget)?.[1];
                return write?.kind !== 'set' || !collection || collection !== detailCollection;
            }))) {
            throw new Error('Invalid Live Finish write targets.');
        }
        const details = isFinal ? [] : writes.map(({ ref, data }) => ({ ref, data: captureValue(data) }));
        return runTransaction(db, async transaction => {
            const game = (await transaction.get(gameRef)).data();
            const decision = decideFinish(finish, game, expectedEpoch);
            if (decision) {
                if (!isFinal || decision.outcome !== 'half-matched') return decision;
                const field = game.status === 'completed' ? 'liveStatus' : 'status';
                transaction.update(gameRef, { [field]: 'completed' });
                return tagged('repaired');
            }
            if (isFinal) {
                transaction.update(gameRef, { ...finish.patch, status: 'completed', liveStatus: 'completed',
                    completedBy: finish.uid, completedAt: finish.serverTimestamp() });
                return tagged('committed');
            }
            for (const { ref, data } of details) transaction.set(ref, { ...data, ...liveStatsMetadata(game) });
            return tagged('details-saved');
        });
    }
    return runTransaction(db, async transaction => {
        const snapshot = await transaction.get(gameRef);
        const game = snapshot.data();
        if (!game || getLiveStatsEpoch(game) !== expectedEpoch) {
            throw new Error('Tracking reset changed; finish was not saved.');
        }
        for (const write of writes) {
            if (write.kind === 'update') transaction.update(write.ref, write.data);
            else {
                const isEvent = /\/(events|liveEvents)\//.test(write.ref.path);
                transaction.set(write.ref, isEvent ? { ...write.data, ...liveStatsMetadata(game) } : write.data);
            }
        }
    });
}

// Live Tracker start-over has the same reset boundary as Standard/Beta: publish
// the new epoch first, then remove only rows that do not belong to that epoch.
// A final guarded patch makes completion fields authoritative after cleanup.
export async function resetLiveTrackerData({ db, runTransaction, gameRef, collectionRefs = [], getDocs,
    expectedEpoch, gamePatch = {}, resetEventId = crypto.randomUUID(), resetAt = Date.now(), chunkSize = 200 }) {
    if (typeof expectedEpoch !== 'string' || !resetEventId || typeof getDocs !== 'function') {
        throw new Error('Missing live tracker reset boundary.');
    }
    const patch = { ...gamePatch, liveResetEventId: resetEventId, liveResetAt: resetAt };
    const resetEpoch = getLiveStatsEpoch(patch);

    async function transact(epoch, callback) {
        await runTransaction(db, async transaction => {
            const game = (await transaction.get(gameRef)).data();
            if (!game || getLiveStatsEpoch(game) !== epoch) {
                throw new Error('Tracking reset changed; reload before resetting again.');
            }
            await callback(transaction, game);
        });
    }

    await transact(expectedEpoch, transaction => transaction.update(gameRef, patch));
    const snapshots = await Promise.all(collectionRefs.map(ref => getDocs(ref)));
    const refs = snapshots.flatMap(snapshot => snapshot.docs.map(row => row.ref));
    for (let start = 0; start < refs.length; start += chunkSize) {
        const chunk = refs.slice(start, start + chunkSize);
        await transact(resetEpoch, async transaction => {
            const rows = await Promise.all(chunk.map(ref => transaction.get(ref)));
            rows.forEach((row, index) => {
                const data = row.data();
                if (data?.liveStatsVersion === 1 && data.liveStatsEpoch === resetEpoch) return;
                transaction.delete(chunk[index]);
            });
        });
    }
    await transact(resetEpoch, transaction => transaction.update(gameRef, patch));
    return patch;
}

// A reviewed statsheet is a replacement generation. Keep the existing batch
// surface for callers, but bind all public/private rows and game metadata to
// one epoch-checked transaction. Retained old rows cannot become current totals.
export function createLiveStatsReplacementBatch({ db, runTransaction, gameRef, expectedEpoch,
    resetEventId = crypto.randomUUID(), resetAt = Date.now() }) {
    if (typeof expectedEpoch !== 'string') throw new Error('Missing player totals reset epoch.');
    const writes = [];
    const reset = { liveResetEventId: resetEventId, liveResetAt: resetAt };
    return {
        reset,
        set: (ref, data) => writes.push({ kind: 'set', ref, data }),
        delete: ref => writes.push({ kind: 'delete', ref }),
        update: (ref, data) => writes.push({ kind: 'update', ref, data }),
        commit: () => runTransaction(db, async transaction => {
            const game = (await transaction.get(gameRef)).data();
            if (!game || getLiveStatsEpoch(game) !== expectedEpoch) throw new Error('Tracking reset changed; import was not saved.');
            const metadata = liveStatsMetadata(reset);
            for (const write of writes) {
                if (write.kind === 'delete') transaction.delete(write.ref);
                else if (write.ref.path === gameRef.path) transaction.update(write.ref, { ...write.data, ...reset });
                else if (write.kind === 'set') transaction.set(write.ref,
                    /\/(aggregatedStats|privatePlayerStats)\//.test(write.ref.path) ? { ...write.data, ...metadata } : write.data);
                else transaction.update(write.ref, write.data);
            }
        })
    };
}

// Only explicit reset/cancel flows may remove ambiguous historical private rows.
// Reread under the game epoch: a saved current-generation row must survive a
// delayed cleanup, including replacement of a previously captured document ID.
export async function clearResetPrivateStats({ db, runTransaction, gameRef, privateRef, expectedEpoch }) {
    if (typeof expectedEpoch !== 'string') throw new Error('Missing player totals reset epoch.');
    return runTransaction(db, async transaction => {
        const [gameSnapshot, rowSnapshot] = await Promise.all([transaction.get(gameRef), transaction.get(privateRef)]);
        const game = gameSnapshot.data();
        if (!game || getLiveStatsEpoch(game) !== expectedEpoch) throw new Error('Tracking reset changed; private cleanup was not applied.');
        const row = rowSnapshot.data();
        if (!row || (row.liveStatsVersion === 1 && row.liveStatsEpoch === expectedEpoch)) return;
        transaction.delete(privateRef);
    });
}
