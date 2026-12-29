import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteField, doc, getDoc, getDocFromServer, getDocs, query, runTransaction, serverTimestamp, setDoc, Timestamp, updateDoc, where, writeBatch } from 'firebase/firestore';
import { createFinalSchedulePairWriter } from '../../js/shared-schedule-sync.js';

const teams = ['final-alpha', 'final-beta'];
const games = ['first', 'second'];
const path = i => `teams/${teams[i]}/games/${games[i]}`;
const fixtures = teams.map((team, i) => ({
    type: 'game', status: i ? 'live' : 'completed', liveStatus: i ? ' FINAL ' : 'scheduled',
    opponentTeamId: teams[1 - i], sharedScheduleId: 'fixture',
    sharedScheduleOpponentTeamId: teams[1 - i], sharedScheduleOpponentGameId: games[1 - i],
    sharedScheduleSourceTeamId: teams[0], location: 'Original', isHome: !i, homeScore: i + 4,
    score: i + 6, summary: 'Local', liveStartedAt: new Timestamp(1, 32000),
    tournament: { seed: i + 1 }, officiatingAuthorizedUserIds: ['official'],
    ...(i && { trackingEngine: 'diamond-v2', badgeScoreControl: true })
}));
const claim = email_verified => ({ email: 'fixture@example.invalid', email_verified });
const denied = { message: 'Could not confirm both schedules.' };

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('linked Finals under existing Firestore rules', () => {
    let env;
    beforeAll(async () => {
        env = await initializeTestEnvironment({
            projectId: `demo-final-pair-${process.pid}`,
            firestore: { rules: readFileSync('firestore.rules', 'utf8') }
        });
        await env.clearFirestore();
    }, 60_000);
    afterAll(() => env?.cleanup());

    async function seed(owners, uid, profile = {}, teamFields = {}) {
        await env.withSecurityRulesDisabled(async context => {
            const db = context.firestore();
            await setDoc(doc(db, 'users', uid), { isAdmin: false, parentTeamIds: [], ...profile });
            await Promise.all(teams.flatMap((team, i) => [
                setDoc(doc(db, 'teams', team), { ownerId: owners[i], isPublic: false, ...teamFields }),
                setDoc(doc(db, path(i)), fixtures[i])
            ]));
        });
    }

    function session(uid, claims) {
        const db = (uid ? env.authenticatedContext(uid, claims) : env.unauthenticatedContext()).firestore();
        const user = uid && { uid };
        const { openFinalSchedulePair, saveFinalSchedulePair } = createFinalSchedulePairWriter({
            currentUser: () => user, gameRef: (team, game) => doc(db, 'teams', team, 'games', game),
            transact: run => runTransaction(db, run), Timestamp, deleteField
        });
        return { db, open: i => openFinalSchedulePair(teams[i], games[i]), save: saveFinalSchedulePair };
    }

    async function readback(expected) {
        await env.withSecurityRulesDisabled(async context => {
            for (let i = 0; i < 2; i++) expect((await getDoc(doc(context.firestore(), path(i)))).data()).toEqual(expected[i]);
        });
    }

    it.each(['owner', 'legacy', 'assistant', 'global'])('lets %s with both grants save in either direction', async role => {
        const owners = role === 'owner' ? [role, role] : ['', ''];
        await seed(owners, role, { isAdmin: role === 'global' },
            role === 'legacy' ? { ownerEmail: claim(true).email }
                : role === 'assistant' ? { adminEmails: [claim(true).email] } : {});
        const { open, save } = session(role, claim(true));
        for (let i = 0; i < 2; i++) {
            const location = `Changed ${i}`;
            expect(await save(await open(i), { location, tournament: null })).toBe('confirmed');
            await readback(fixtures.map((row, j) => {
                const expected = { ...row, location, tournament: null };
                if (i === j) delete expected.tournament;
                return expected;
            }));
        }
    }, 30_000);

    it('does not rewrite a cleared tournament but deletes a present source null', async () => {
        await seed(['owner', 'owner'], 'owner');
        const { open, save } = session('owner');
        const clear = { tournament: null };
        expect(await save(await open(0), clear)).toBe('confirmed');
        const expected = fixtures.map(row => ({ ...row, tournament: null }));
        delete expected[0].tournament;
        expect(await save(await open(0), clear)).toBe('unchanged');
        await readback(expected);
        expect(await save(await open(1), clear)).toBe('confirmed');
        expected[0].tournament = null;
        delete expected[1].tournament;
        await readback(expected);
    }, 30_000);

    it('keeps both Finals discoverable by timestamp range after a string date edit', async () => {
        await seed(['owner', 'owner'], 'owner');
        const { db, open, save } = session('owner');
        const date = '2026-12-31T23:15:00-05:00';
        const timestamp = Timestamp.fromDate(new Date('2027-01-01T04:15:00Z'));
        expect(await save(await open(1), { date })).toBe('confirmed');
        for (let i = 0; i < 2; i++) {
            const matches = await getDocs(query(collection(db, 'teams', teams[i], 'games'),
                where('date', '>=', Timestamp.fromMillis(timestamp.toMillis() - 1000)),
                where('date', '<=', Timestamp.fromMillis(timestamp.toMillis() + 1000))));
            expect(matches.docs.map(game => [game.id, game.data()])).toEqual([
                [games[i], { ...fixtures[i], date: timestamp }]
            ]);
        }
    }, 30_000);

    it.each([{ date: null }, { arrivalTime: 'not a date' }])(
        'rejects a mixed edit with an invalid time without changing either Final: %j', async patch => {
            await seed(['owner', 'owner'], 'owner');
            const { open, save } = session('owner');
            const date = Timestamp.fromDate(new Date('2027-01-01T04:15:00Z'));
            expect(await save(await open(0), { date })).toBe('confirmed');
            const expected = fixtures.map(row => ({ ...row, date }));
            for (const i of [0, 1]) {
                await expect(save(await open(i), { ...patch, location: 'Changed' })).rejects.toMatchObject(denied);
                await readback(expected);
            }
        }, 30_000);

    it.each([0, 1])('denies partial writes in either direction when only side %i is writable', async owned => {
        const uid = 'one-owner';
        const owners = teams.map((_, i) => i === owned ? uid : 'other');
        await seed(owners, uid, { parentTeamIds: [teams[1 - owned]] });
        const { open, save } = session(uid);
        for (let i = 0; i < 2; i++) await expect(save(await open(i), { location: 'Denied' })).rejects.toMatchObject(denied);
        await readback(fixtures);
        await seed(owners, uid);
        await expect(open(owned)).rejects.toMatchObject(denied);
        await expect(open(1 - owned)).rejects.toMatchObject(denied);
    }, 30_000);

    it.each(['parent', 'second-parent', 'helper', 'official', 'volunteer', 'unverified-assistant',
        'unverified-owner', 'coach-title', 'player', 'newcomer', 'visitor'])('retains existing limits for %s', async role => {
        const parent = role === 'parent' || role === 'second-parent';
        const teamFields = {
            ownerEmail: role === 'unverified-owner' ? claim(false).email : '',
            adminEmails: role === 'unverified-assistant' ? [claim(false).email] : [],
            teamPermissions: { scorekeeping: { mode: 'selected', memberIds: ['helper'] },
                streaming: { mode: 'selected', memberIds: ['volunteer'] } }
        };
        await seed(['', ''], role, { role: role === 'coach-title' ? 'coach' : role,
            parentTeamIds: parent ? teams : [] }, teamFields);
        const { open, save } = session(role === 'visitor' ? null : role, claim(false));
        for (let i = 0; i < 2; i++) {
            if (parent || ['official', 'helper', 'volunteer'].includes(role)) {
                await expect(save(await open(i), { location: 'Denied' })).rejects.toMatchObject(denied);
            } else {
                await expect(open(i)).rejects.toMatchObject(denied);
            }
        }
        await readback(fixtures);
    }, 30_000);

    it.each([
        ['owner', true, true], ['legacy', true, true], ['assistant', true, true], ['global', true, true],
        ['parent', true, false], ['second-parent', true, false], ['helper', true, false], ['volunteer', true, false],
        ['player', false, false], ['other-coach', false, false], ['newcomer', false, false],
        ['visitor', false, false], ['unverified-owner', false, false], ['unverified-assistant', false, false]
    ])('keeps tournament advancement restricted for %s', async (role, canRead, canAdvance) => {
        const parent = ['parent', 'second-parent'].includes(role);
        const email = claim(true).email;
        await seed(role === 'owner' ? [role, 'other'] : ['', ''], role, {
            isAdmin: role === 'global', parentTeamIds: parent ? [teams[0]] : []
        }, {
            ownerEmail: ['legacy', 'unverified-owner'].includes(role) ? email : '',
            adminEmails: ['assistant', 'unverified-assistant'].includes(role) ? [email] : [],
            teamPermissions: { scorekeeping: { mode: 'selected', memberIds: ['helper'] },
                streaming: { mode: 'selected', memberIds: ['volunteer'] } }
        });
        const before = { type: 'game', status: 'scheduled', tournament: { roundName: 'Final' } };
        await env.withSecurityRulesDisabled(async context => {
            const db = context.firestore();
            await setDoc(doc(db, path(0)), before);
            if (role === 'other-coach') await setDoc(doc(db, 'teams', teams[1]), { ownerId: role });
        });
        const claims = ['legacy', 'assistant', 'unverified-owner', 'unverified-assistant'].includes(role)
            ? claim(!role.startsWith('unverified')) : {};
        const { db } = session(role === 'visitor' ? null : role, claims);
        const ref = doc(db, path(0));
        const denied = { code: 'permission-denied' };
        if (canRead) expect((await getDocFromServer(ref)).data()).toEqual(before);
        else await expect(getDocFromServer(ref)).rejects.toMatchObject(denied);
        const score = { status: 'completed', homeScore: 2, awayScore: 1, completedBy: 'helper' };
        if (role === 'helper') await updateDoc(ref, { ...score, completedAt: serverTimestamp() });
        const patch = { tournament: { ...before.tournament, resolved: { matchupLabel: 'Visitor vs Host' } } };
        const batch = writeBatch(db);
        batch.update(ref, patch);
        const newRef = doc(db, 'teams', teams[0], 'games', `fixture-${role}`);
        if (canAdvance) {
            await setDoc(newRef, before);
            expect((await getDocFromServer(newRef)).data()).toEqual(before);
            await batch.commit();
            expect((await getDocFromServer(ref)).data()).toEqual({ ...before, ...patch });
        } else {
            await expect(setDoc(newRef, before)).rejects.toMatchObject(denied);
            await expect(batch.commit()).rejects.toMatchObject(denied);
            await env.withSecurityRulesDisabled(async context => {
                const actual = (await getDocFromServer(doc(context.firestore(), path(0)))).data();
                if (role === 'helper') {
                    const { completedAt, ...fields } = actual;
                    expect(completedAt).toBeInstanceOf(Timestamp);
                    expect(fields).toEqual({ ...before, ...score });
                } else expect(actual).toEqual(before);
            });
        }
    }, 30_000);

    it('allows only team managers to clear a premature live start without changing scores', async () => {
        const game = 'teams/live-repair/games/future';
        const before = { type: 'game', status: 'scheduled', liveStatus: 'live',
            date: Timestamp.fromDate(new Date('2099-01-01T00:00:00Z')), liveStartedAt: new Timestamp(1, 0),
            homeScore: 3, awayScore: 0, liveHasData: true };
        const patch = { liveStatus: 'scheduled', liveStartedAt: null };
        const seedGame = () => env.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), game), before));
        await env.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), 'teams/live-repair'), {
            ownerId: 'repair-owner', adminEmails: [claim(true).email],
            teamPermissions: { scorekeeping: { mode: 'selected', memberIds: ['repair-scorer'] } }
        }));
        await seedGame();
        for (const [uid, claims] of [[null, {}], ['repair-outsider', {}], ['repair-scorer', {}],
            ['repair-unverified-admin', claim(false)]]) {
            await expect(updateDoc(doc(session(uid, claims).db, game), patch)).rejects.toMatchObject({ code: 'permission-denied' });
        }
        for (const [uid, claims] of [['repair-owner', {}], ['repair-admin', claim(true)]]) {
            await updateDoc(doc(session(uid, claims).db, game), patch);
            await env.withSecurityRulesDisabled(async context => {
                expect((await getDoc(doc(context.firestore(), game))).data()).toEqual({ ...before, ...patch });
            });
            await seedGame();
        }
    }, 30_000);

    it('keeps both records when a grant is revoked after open but the read grant remains', async () => {
        await seed(['owner', 'owner'], 'owner', { parentTeamIds: teams });
        const { open, save } = session('owner');
        const baseline = await open(0);
        await env.withSecurityRulesDisabled(context => updateDoc(doc(context.firestore(), 'teams', teams[1]), {
            ownerId: 'other'
        }));
        await expect(save(baseline, { location: 'Denied' })).rejects.toMatchObject(denied);
        await readback(fixtures);
    }, 30_000);
});
