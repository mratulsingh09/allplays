import * as firebase from './firebase.js?v=4433199';
import { projectSharedGameForTeam } from './shared-games.js?v=2';

const segment = value => typeof value === 'string' && value.length > 0 && !value.includes('/') && value !== '.' && value !== '..';
const reserved = id => /^(shared_|shared::|sharedh_)/.test(id);
const loadError = () => new Error('Invalid or stale Game Day snapshot.');
const hasCode = (error, code) => error?.code === code || error?.code === `firestore/${code}`;

function requireFresh(snapshot) {
    if (snapshot?.metadata?.fromCache !== false || snapshot.metadata.hasPendingWrites !== false) throw loadError();
}

function queryRows(snapshot) {
    requireFresh(snapshot);
    if (!Array.isArray(snapshot.docs)) throw loadError();
    return Array.from(snapshot.docs);
}

function readRecord(snapshot, path, id, allowMissing = false) {
    requireFresh(snapshot);
    if (!segment(id) || snapshot.id !== id || snapshot.ref?.path !== path) throw loadError();
    const exists = snapshot.exists?.();
    if (exists === false && allowMissing) return null;
    if (exists !== true || typeof snapshot.data !== 'function') throw loadError();
    const data = snapshot.data();
    if (!data || typeof data !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(data))) throw loadError();
    return data;
}

function ordinaryRow(data, id, teamId) {
    const { _sharedGamePath, sharedGamePath, ...fields } = data;
    return { ...fields, id, teamId, isPublicProjection: false, isSharedGame: false };
}

function sharedRow(data, id, path, teamId) {
    return { ...data, id, teamId, sharedGameId: id, _sharedGamePath: path, sharedGamePath: path,
        isSharedGame: true, isPublicProjection: false };
}

export function createGameDayEntryReads(sdk) {
    const { db, functions, httpsCallable, collection, collectionGroup, doc, query, orderBy, where, getDocs, getDoc } = sdk;
    // Bind physical targets to original inventory rows, not copied route data.
    const sharedTargets = new WeakMap();
    const call = async (name, payload) => (await httpsCallable(functions, name)(payload)).data;

    return {
        context: (teamId, gameId) => call('getGameDayEntryContext', gameId == null ? { teamId } : { teamId, gameId }),
        candidates: teamId => call('listGameDayCandidates', { teamId }),

        async managerGames(teamId) {
            if (!segment(teamId)) throw loadError();
            const path = `teams/${teamId}/games`;
            const ref = collection(db, path);
            const ordered = query(ref, orderBy('date'));
            let result;
            try {
                result = await getDocs(ordered);
            } catch (error) {
                if (!hasCode(error, 'failed-precondition') || !/\b(?:requires an index|requires a composite index|missing index)\b/i.test(error.message)) throw error;
                result = await getDocs(ref);
            }
            return queryRows(result).flatMap(snapshot => {
                const id = snapshot?.id;
                const data = readRecord(snapshot, `${path}/${id}`, id);
                return reserved(id) ? [] : [ordinaryRow(data, id, teamId)];
            });
        },

        async sharedGames(teamId) {
            if (!segment(teamId)) throw loadError();
            const ref = collectionGroup(db, 'sharedGames');
            const columns = ['homeTeamId', 'awayTeamId'];
            const results = await Promise.allSettled(columns.map(async field => getDocs(query(ref, where(field, '==', teamId)))));
            // Preserve any non-permission SDK failure, even if another branch is denied.
            for (const result of results) {
                if (result.status === 'rejected' && !hasCode(result.reason, 'permission-denied')) throw result.reason;
            }
            const rows = new Map();
            results.forEach((result, index) => {
                if (result.status === 'rejected') return;
                for (const snapshot of queryRows(result.value)) {
                    const path = snapshot?.ref?.path;
                    const id = snapshot?.id;
                    const parts = typeof path === 'string' ? path.split('/') : [];
                    if (parts.length % 2 || !parts.every(segment) || parts.at(-2) !== 'sharedGames' || parts.at(-1) !== id) throw loadError();
                    const data = readRecord(snapshot, path, id);
                    if (data[columns[index]] !== teamId) throw loadError();
                    if (rows.has(path)) continue;
                    const row = sharedRow(data, id, path, teamId);
                    sharedTargets.set(row, Object.freeze({ teamId, path, id }));
                    rows.set(path, row);
                }
            });
            return [...rows.values()];
        },

        async detail(teamId, target) {
            if (!segment(teamId)) throw loadError();
            if (target?.kind === 'ordinary') {
                const { id } = target;
                if (!segment(id) || reserved(id)) throw loadError();
                const snapshot = await getDoc(doc(db, 'teams', teamId, 'games', id));
                const data = readRecord(snapshot, `teams/${teamId}/games/${id}`, id, true);
                return data === null ? null : ordinaryRow(data, id, teamId);
            }
            if (target?.kind !== 'shared') throw loadError();
            const { row } = target;
            const evidence = sharedTargets.get(row);
            if (!evidence || evidence.teamId !== teamId || row.teamId !== teamId) throw loadError();
            const { path, id } = evidence;
            if (row.id !== id || row.sharedGameId !== id || row._sharedGamePath !== path || row.sharedGamePath !== path) throw loadError();
            const snapshot = await getDoc(doc(db, path));
            const data = readRecord(snapshot, path, id, true);
            if (data === null) return null;
            const projected = projectSharedGameForTeam(sharedRow(data, id, path, teamId), teamId);
            if (!projected) throw Object.assign(new Error('Game is no longer shared with this team.'), { code: 'permission-denied' });
            return { ...projected, type: data.type ?? projected.type };
        }
    };
}

export const gameDayEntryReads = createGameDayEntryReads(firebase);
