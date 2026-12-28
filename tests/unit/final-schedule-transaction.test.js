import { describe, expect, it } from 'vitest';
import { Timestamp, serverTimestamp } from 'firebase/firestore';
import { createFinalSchedulePairWriter } from '../../js/shared-schedule-sync.js';

const teams = ['alpha', 'beta'];
const games = ['one', 'two'];
const paths = teams.map((team, i) => `teams/${team}/games/${games[i]}`);
const failure = { message: 'Could not confirm both schedules.' };
const deletion = Symbol('delete');
const fixtures = teams.map((team, i) => ({
    type: 'game', status: i ? 'live' : ' Completed ', ...(i && { liveStatus: ' FINAL ' }),
    opponentTeamId: teams[1 - i], sharedScheduleId: 'linked',
    sharedScheduleOpponentTeamId: teams[1 - i], sharedScheduleOpponentGameId: games[1 - i],
    ...(i && { sharedScheduleSourceTeamId: teams[0] }),
    homeScore: i + 3, score: i + 8, isHome: !i, trackerConfig: { period: i },
    liveStartedAt: new Timestamp(1, i), createdBy: 'fixture', summary: 'Local'
}));

function setup() {
    const rows = fixtures.map(row => ({ ...row }));
    const user = { uid: 'owner' };
    const state = { user, writes: [], meta: {}, beforeRead() {}, afterAttempt() {}, retry: false };
    const writer = createFinalSchedulePairWriter({
        currentUser: () => state.user, gameRef: (team, game) => ({ path: `teams/${team}/games/${game}` }),
        Timestamp, deleteField: () => deletion,
        transact: async (run) => {
            for (let attempt = 0; ; attempt++) {
                const writes = [];
                const result = await run({
                    get: async ref => {
                        const index = paths.indexOf(ref.path);
                        await state.beforeRead(index);
                        return { ref, exists: () => Boolean(rows[index]), data: () => ({ ...rows[index] }),
                            metadata: { fromCache: false, hasPendingWrites: false, ...state.meta } };
                    },
                    update: (ref, patch) => writes.push([ref.path, patch])
                });
                if (state.retry && !attempt) {
                    await state.afterAttempt();
                    continue;
                }
                state.writes.push(...writes);
                for (const [path, patch] of writes) {
                    const row = rows[paths.indexOf(path)];
                    for (const [key, value] of Object.entries(patch)) {
                        if (value === deletion) delete row[key];
                        else row[key] = value;
                    }
                }
                await state.afterAttempt();
                return result;
            }
        }
    });
    return { ...writer, rows, state, open: (i = 0) => writer.openFinalSchedulePair(teams[i], games[i]) };
}

describe('linked Final SDK writer', () => {
    const timestamp = new Timestamp(1767225600, 123456000);
    const assignment = [{ role: 'helper', status: { confirmed: false } }];
    const bracket = { round: 'Final', sides: [{ seed: 2 }] };
    const edits = [
        ['date', timestamp, timestamp], ['location', 'Field '.repeat(55), 'Field '.repeat(55)],
        ['arrivalTime', null, null], ['arrivalTime', '', ''],
        ['arrivalTime', '2026-12-31T23:00:00-05:00', '2026-12-31T23:00:00-05:00'], ['competitionType', 'tournament', 'tournament'],
        ['seasonLabel', '', ''], ['countsTowardSeasonRecord', false, false],
        ['notes', '[SHARED SOURCE NOTES] Memo', '[SHARED SOURCE NOTES] Memo'],
        ['notes', '[SHARED SOURCE NOTES] [SHARED SOURCE NOTES] Memo', '[SHARED SOURCE NOTES] Memo'],
        ['assignments', assignment, assignment], ['tournament', bracket, bracket],
        ['tournament', null, null], ['notes', '', null], ['assignments', [], []]
    ];
    it.each([0, 1])('updates exactly one allowed field at a time from side %i', async i => {
        for (const [key, value, mirror] of edits) {
            const { open, saveFinalSchedulePair, rows, state } = setup();
            if (key === 'tournament' && value === null) rows[i].tournament = null;
            const baseline = await open(i);
            expect(await saveFinalSchedulePair(baseline, { [key]: value })).toBe('confirmed');
            const remove = key === 'tournament' && value === null;
            expect(state.writes).toEqual([[paths[i], { [key]: remove ? deletion : value }], [paths[1-i], { [key]: mirror }]]);
            const source = { ...fixtures[i], [key]: value };
            if (remove) delete source[key];
            expect(rows[i]).toEqual(source);
            expect(rows[1-i]).toEqual({ ...fixtures[1-i], [key]: mirror });
        }
    });

    it.each([0, 1])('skips an already-cleared tournament from side %i', async i => {
        const { open, saveFinalSchedulePair, rows, state } = setup();
        rows[1 - i].tournament = null;
        expect(await saveFinalSchedulePair(await open(i), { tournament: null })).toBe('unchanged');
        expect(state.writes).toEqual([]);
        expect(rows[i]).not.toHaveProperty('tournament');
        expect(rows[1 - i].tournament).toBeNull();
    });

    it('clears a stale mirror tournament even when the source key is absent', async () => {
        const { open, saveFinalSchedulePair, rows, state } = setup();
        rows[1].tournament = bracket;
        expect(await saveFinalSchedulePair(await open(), { tournament: null })).toBe('confirmed');
        expect(state.writes).toEqual([[paths[0], { tournament: deletion }], [paths[1], { tournament: null }]]);
    });

    it.each([
        { date: null }, { date: '' }, { arrivalTime: 'not a date' }, { arrivalTime: new Date(NaN) }
    ])('rejects invalid times before any write: %j', async patch => {
        const { open, saveFinalSchedulePair, rows, state } = setup();
        rows.forEach(row => { row.date = timestamp; });
        const before = rows.map(row => ({ ...row }));
        for (const i of [0, 1]) {
            await expect(saveFinalSchedulePair(await open(i), { ...patch, location: 'Changed' }))
                .rejects.toMatchObject(failure);
        }
        expect(state.writes).toEqual([]);
        expect(rows).toEqual(before);
    });

    it('rejects invalid date strings and treats the same timestamp as unchanged', async () => {
        const { open, saveFinalSchedulePair, rows, state } = setup();
        const date = '2026-12-31T23:15:00-05:00';
        rows[0].date = Timestamp.fromDate(new Date(date));
        const baseline = await open();
        await expect(saveFinalSchedulePair(baseline, { date: 'not a date', location: 'Changed' }))
            .rejects.toMatchObject(failure);
        expect(await saveFinalSchedulePair(baseline, { date })).toBe('unchanged');
        expect(state.writes).toEqual([]);
    });

    it('accepts the organization shape from either side but pins the home hint', async () => {
        const { open, saveFinalSchedulePair, rows } = setup();
        rows[0].sharedScheduleSourceTeamId = teams[0];
        await open(0);
        const baseline = await open(1);
        rows[0].sharedScheduleSourceTeamId = teams[1];
        await expect(saveFinalSchedulePair(baseline, { location: 'Moved' })).rejects.toMatchObject(failure);
    });

    it.each([
        [0, { sharedScheduleOpponentGameId: 'one' }], [0, { sharedScheduleOpponentTeamId: 'alpha' }],
        [1, { sharedScheduleId: 'other' }], [0, { sharedScheduleId: ' ' }],
        [0, { sharedScheduleOpponentTeamId: 'path/segment' }], [1, { opponentTeamId: null }],
        [0, { sharedScheduleSourceTeamId: 'outside' }], [1, { liveStatus: 'live' }],
        [0, { isPublicProjection: true }], [0, { type: 'practice' }]
    ])('rejects malformed pair at index %i (%j)', async (i, patch) => {
        const { open, rows } = setup();
        Object.assign(rows[i], patch);
        await expect(open()).rejects.toMatchObject(failure);
    });

    it('rejects cache, pending writes, missing and synthetic documents', async () => {
        const { open, rows, state, openFinalSchedulePair } = setup();
        for (const meta of [{ fromCache: true }, { hasPendingWrites: true }]) {
            state.meta = meta;
            await expect(open()).rejects.toMatchObject(failure);
        }
        state.meta = {};
        rows[1] = null;
        await expect(open()).rejects.toMatchObject(failure);
        for (const game of ['shared::synthetic', 'shared_synthetic', '.', 'foo/bar']) {
            await expect(openFinalSchedulePair(teams[0], game)).rejects.toMatchObject(failure);
        }
    });

    it.each([
        [0, 'date', new Timestamp(1, 1000), new Timestamp(1, 2000)],
        [1, 'location', undefined, null], [1, 'assignments', [{ a: [1, 2] }], [{ a: [2, 1] }]],
        [0, 'status', 'completed', 'live'], [1, 'sharedScheduleOpponentGameId', games[0], 'relinked']
    ])('does not rebase a retry (%i, %s)', async (i, key, initial, raced) => {
        const { open, saveFinalSchedulePair, rows, state } = setup();
        if (initial !== undefined) rows[i][key] = initial;
        const baseline = await open();
        state.retry = true;
        state.afterAttempt = () => { rows[i][key] = raced; };
        await expect(saveFinalSchedulePair(baseline, { location: 'Changed', date: timestamp, assignments: [] }))
            .rejects.toMatchObject(failure);
        expect(state.writes).toEqual([]);
    });

    it('copies the patch before reading, preserves unrelated races and supports a fresh reverse save', async () => {
        const { open, saveFinalSchedulePair, rows, state } = setup();
        rows[1].assignments = [{ a: 1, b: 2 }];
        const baseline = await open();
        baseline.source.location = 'Changed';
        state.retry = true;
        state.afterAttempt = () => {
            rows[1].homeScore = 99;
            if (!state.writes.length) rows[1].assignments = [{ b: 2, a: 1 }];
        };
        const patch = { location: 'Changed', assignments: [{ role: 'helper' }] };
        const saving = saveFinalSchedulePair(baseline, patch);
        patch.assignments[0].role = 'mutated';
        await expect(saveFinalSchedulePair(baseline, patch)).rejects.toMatchObject(failure);
        expect(await saving).toBe('confirmed');
        expect(rows[1]).toMatchObject({ location: 'Changed', homeScore: 99, assignments: [{ role: 'helper' }] });
        state.retry = false;
        expect(await saveFinalSchedulePair(await open(1), { location: 'Again' })).toBe('confirmed');
        expect(rows[0].location).toBe('Again');
    });

    it.each(['read', 'account', 'acknowledgement'])('does not disclose, replay or compensate on %s failure', async mode => {
        const { open, saveFinalSchedulePair, state, rows } = setup();
        const baseline = await open();
        if (mode === 'acknowledgement') state.afterAttempt = () => { throw Error(paths[1]); };
        else state.beforeRead = i => {
            if (i !== 1) return;
            if (mode === 'read') throw Error(paths[1]);
            state.user = { uid: state.user.uid };
        };
        await expect(saveFinalSchedulePair(baseline, { location: 'Changed' })).rejects.toMatchObject(failure);
        await expect(saveFinalSchedulePair(baseline, { location: 'Changed' })).rejects.toMatchObject(failure);
        expect(rows.map(row => row.location)).toEqual(Array(2).fill(mode === 'acknowledgement' ? 'Changed' : undefined));
    });

    it('does not return opening data or confirm a commit after an account change', async () => {
        const { open, saveFinalSchedulePair, state } = setup();
        state.afterAttempt = () => { state.user = { uid: state.user.uid }; };
        await expect(open()).rejects.toMatchObject(failure);
        state.afterAttempt = () => {};
        const baseline = await open();
        state.afterAttempt = () => { state.user = null; };
        await expect(saveFinalSchedulePair(baseline, { location: 'Changed' })).rejects.toMatchObject(failure);
        expect(state.writes).toHaveLength(2);
    });

    it('rejects forged handles, transforms, invalid values and protected keys; no-ops do not write', async () => {
        const { open, saveFinalSchedulePair, state, rows } = setup();
        rows[0].tournament = { a: 1, b: 2 };
        const baseline = await open();
        await expect(saveFinalSchedulePair({ ...baseline }, {})).rejects.toMatchObject(failure);
        for (const patch of [{}, { tournament: { b: 2, a: 1 } }]) {
            expect(await saveFinalSchedulePair(baseline, patch)).toBe('unchanged');
        }
        for (const key of ['homeScore', 'summary', 'stream', 'clips', 'replay', 'scheduleNotifications', 'officials', 'tournament.round']) {
            for (const allowed of [{}, { location: 'Changed' }]) {
                await expect(saveFinalSchedulePair(baseline, { ...allowed, [key]: rows[0][key] ?? null })).rejects.toMatchObject(failure);
            }
        }
        for (const tournament of [undefined, { nested: serverTimestamp() }, { nested: [[1]] }, [], 1]) {
            await expect(saveFinalSchedulePair(baseline, { tournament })).rejects.toMatchObject(failure);
        }
        expect(state.writes).toEqual([]);
    });
});
