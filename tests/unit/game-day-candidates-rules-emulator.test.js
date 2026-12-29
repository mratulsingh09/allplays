import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { collection, connectFirestoreEmulator, doc, getDocFromServer, getDocsFromServer, getFirestore } from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';
import { pickBestGameId } from '../../js/game-day-entry.js';

const requireFunctions = createRequire(new URL('../../functions/package.json', import.meta.url));
const projectId = 'demo-game-day-candidates';
const team = 'teams/private-team';
const password = 'emulator-only-password';
const selected = (memberIds) => ({ mode: 'selected', memberIds });
const confirmed = { mode: 'all_confirmed' };
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const hub = process.env.FIREBASE_EMULATOR_HUB;
const loopback = /^(?:127\.0\.0\.1|localhost):\d+$/;

describe.skipIf(process.env.GAME_DAY_CANDIDATES_EMULATOR !== '1')('Game Day callable and scoped Firestore rules', () => {
    const apps = [];
    let appNumber = 0;
    let adminApp, db, functionsPort;
    const email = uid => `${uid}@fixture.invalid`;

    beforeAll(async () => {
        // Never run the fixture against anything but the isolated demo suite.
        expect([authHost, firestoreHost, hub].every(host => loopback.test(host))).toBe(true);
        expect(process.env.GCLOUD_PROJECT).toBe(projectId);
        const response = await fetch(`http://${hub}/emulators`);
        const emulators = await response.json();
        expect(loopback.test(`${emulators.functions.host}:${emulators.functions.port}`)).toBe(true);
        functionsPort = emulators.functions.port;
        const admin = requireFunctions('firebase-admin');
        adminApp = admin.initializeApp({ projectId }, projectId);
        db = adminApp.firestore();

        await Promise.all(['owner', 'score', 'stream', 'video', 'legacy', 'unverified', 'parent',
            'confirmed-video', 'other', 'legacy-admin'].map(uid => adminApp.auth().createUser({
            uid, email: email(uid), password, emailVerified: ['legacy', 'legacy-admin'].includes(uid)
        })));
        const docs = {
            [team]: {
                ownerId: 'owner', isPublic: false, streamAccessMode: 'selected_volunteers',
                streamVolunteerEmails: [email('legacy'), email('unverified')],
                adminEmails: [` ${email('legacy-admin')} `],
                teamPermissions: {
                    scorekeeping: confirmed, streaming: selected(['stream']), videography: selected(['video'])
                }
            },
            [`${team}/games/a`]: { type: 'game', liveStatus: 'live', date: 0 },
            [`${team}/games/b`]: { id: 'stored-id', type: 'game', date: 1000, sharedGameId: 'other-game', extra: 'private' },
            [`${team}/games/practice`]: { type: 'practice' },
            [`${team}/games/shared::synthetic`]: { type: 'game' },
            [`${team}/games/deleted`]: { status: 'deleted', liveStatus: 'live' },
            [`${team}/players/player`]: { name: 'fixture' },
            [`${team}/games/b/coachNotes/main`]: { text: 'private fixture' },
            [`${team}/games/a/rsvps/score`]: { response: '', status: 'yes' },
            [`${team}/games/b/rsvps/score`]: { status: 'attending', note: 'private fixture' },
            [`${team}/games/b/rsvps/parent`]: { response: 'going' },
            'users/parent': { parentTeamIds: ['private-team'] },
            'teams/other': { ownerId: 'other', teamPermissions: { videography: confirmed } },
            'teams/other/games/game': { type: 'game' },
            'teams/other/games/game/rsvps/confirmed-video': { response: 'confirmed' }
        };
        const batch = db.batch();
        for (const [path, value] of Object.entries(docs)) batch.set(db.doc(path), value);
        await batch.commit();
    }, 60_000);

    afterAll(async () => {
        await Promise.all(apps.map(deleteApp));
        if (adminApp) await adminApp.delete();
    });

    async function client(uid = 'signed-out') {
        const app = initializeApp({ projectId, apiKey: 'emulator-only' }, `client-${++appNumber}`);
        apps.push(app);
        const auth = getAuth(app);
        connectAuthEmulator(auth, `http://${authHost}`, { disableWarnings: true });
        if (uid !== 'signed-out') await signInWithEmailAndPassword(auth, email(uid), password);
        const firestore = getFirestore(app);
        connectFirestoreEmulator(firestore, '127.0.0.1', Number(firestoreHost.split(':')[1]));
        const functions = getFunctions(app);
        connectFunctionsEmulator(functions, '127.0.0.1', functionsPort);
        const callable = httpsCallable(functions, 'listGameDayCandidates');
        return {
            entry: async (data = { teamId: 'entry-team' }) => (await httpsCallable(functions, 'getGameDayEntryContext')(data)).data,
            general: async data => (await httpsCallable(functions, 'getDelegatedTeamContext')(data)).data.item,
            list: async (teamId = 'private-team') => (await callable({ teamId })).data.items,
            read: path => getDocFromServer(doc(firestore, path)),
            listGames: (path = team) => getDocsFromServer(collection(firestore, `${path}/games`))
        };
    }

    it('uses exact scoped grants and leaves private reads protected', async () => {
        for (const uid of ['owner', 'stream', 'video', 'legacy', 'legacy-admin']) {
            const actor = await client(uid);
            const items = await actor.list();
            expect(items).toEqual([
                { id: 'a', type: 'game', date: 0, status: 'scheduled', liveStatus: 'live' },
                { id: 'b', type: 'game', date: 1000, status: 'scheduled', liveStatus: '' }
            ]);
            for (const item of items) expect((await actor.read(`${team}/games/${item.id}`)).exists()).toBe(true);
        }
        const score = await client('score');
        const parent = await client('parent');
        expect((await parent.read(`${team}/games/a`)).exists()).toBe(true);
        for (const actor of [score, parent]) {
            const items = await actor.list();
            expect(items.map(({ id }) => id)).toEqual(['b']);
            expect(pickBestGameId(items, null, new Date(0))).toBe('b');
            expect(pickBestGameId(items, 'a', new Date(0))).toBe('b');
            expect((await actor.read(`${team}/games/b`)).exists()).toBe(true);
        }
        for (const path of [`${team}/games/a`, `${team}/players/player`,
            `${team}/games/b/coachNotes/main`, 'teams/other/games/game']) {
            await expect(score.read(path)).rejects.toMatchObject({ code: 'permission-denied' });
        }
        await expect(score.listGames()).rejects.toMatchObject({ code: 'permission-denied' });

        const video = await client('confirmed-video');
        expect((await video.read('teams/other/games/game')).exists()).toBe(true);
        await expect(video.list('other')).rejects.toMatchObject({ code: 'functions/permission-denied' });
        for (const uid of ['other', 'unverified']) {
            const actor = await client(uid);
            await expect(actor.read(`${team}/games/b`)).rejects.toMatchObject({ code: 'permission-denied' });
            await expect(actor.list()).rejects.toMatchObject({ code: 'functions/permission-denied' });
        }
        await expect((await client()).list()).rejects.toMatchObject({ code: 'functions/unauthenticated' });

        await db.doc(`${team}/games/b/rsvps/score`).delete();
        await expect(score.list()).rejects.toMatchObject({ code: 'functions/permission-denied' });
    }, 90_000);

    it('keeps entry grants separate from general context and server reads through revocation', async () => {
        const root = 'teams/entry-team';
        const scope = { teamId: 'entry-team', gameId: 'game' };
        const game = `${root}/games/game`;
        const note = `${game}/coachNotes/main`;
        const notAllowed = { code: 'functions/permission-denied', message: expect.stringMatching(/^No current Game Day access was found\.(?: \[403\])?$/) };
        const deniedRead = { code: 'permission-denied' };
        const permissions = { scorekeeping: confirmed, streaming: selected(['stream']), videography: selected(['legacy-admin', 'video']) };
        const teamFixture = { ownerId: 'owner', adminEmails: [` ${email('legacy-admin')} `],
            streamAccessMode: 'selected_volunteers', streamVolunteerEmails: [email('legacy'), email('unverified')],
            teamPermissions: permissions, privateField: 'sentinel' };
        const fixtures = {
            [root]: teamFixture,
            [game]: { id: 'not-the-path', sharedGameId: 'legacy-link', privateField: 'sentinel' },
            [note]: { text: 'sentinel' },
            [`${root}/games/empty-mask`]: { privateField: 'sentinel' },
            [`${root}/games/practice`]: { type: 'practice' },
            [`${game}/rsvps/video`]: { status: 'attending', privateField: 'sentinel' },
            [`${game}/rsvps/score`]: { response: 'confirmed' },
            'users/other': { isAdmin: true },
            'users/legacy-admin': { parentTeamIds: [scope.teamId], isPlatformAdmin: true },
            'users/score': { parentTeamIds: [scope.teamId] },
            'users/parent': { parentTeamIds: ['private-team', scope.teamId] },
            'teams/entry-legacy-owner': { ownerId: '', ownerEmail: email('legacy') },
            'teams/entry-legacy-owner/games/game': { type: 'game' },
            'teams/entry-legacy-owner/games/game/coachNotes/main': { text: 'sentinel' }
        };
        const batch = db.batch();
        for (const [path, value] of Object.entries(fixtures)) batch.set(db.doc(path), value);
        await batch.commit();

        const manager = await client('legacy-admin');
        const global = await client('other');
        const owner = await client('owner');
        const legacy = await client('legacy');
        for (const [actor, path] of [[owner, root], [manager, root], [global, root], [legacy, 'teams/entry-legacy-owner']]) {
            const scoped = { ...scope, teamId: path.split('/')[1] };
            const { item } = await actor.entry(scoped);
            expect(item.delegatedAccess).toMatchObject({ full: true,
                modes: { scorekeeping: 'full', streaming: 'full', videography: 'full', media: 'full' } });
            expect(item).not.toHaveProperty('privateField');
            expect((await actor.listGames(path)).size).toBeGreaterThan(0);
            expect((await actor.read(`${path}/games/game`)).exists()).toBe(true);
            expect((await actor.read(`${path}/games/game/coachNotes/main`)).exists()).toBe(true);
        }
        expect((await owner.entry({ ...scope, gameId: 'empty-mask' })).item.id).toBe(scope.teamId);
        await expect(owner.entry({ ...scope, gameId: 'missing' })).rejects.toMatchObject({ code: 'functions/not-found', message: expect.stringMatching(/^Game not found\.(?: \[404\])?$/) });
        await expect(owner.entry({ teamId: 'missing' })).rejects.toMatchObject({ code: 'functions/not-found', message: expect.stringMatching(/^Team not found\.(?: \[404\])?$/) });
        await expect(owner.entry({ ...scope, gameId: 'practice' })).rejects.toMatchObject(notAllowed);
        await expect(owner.entry({ ...scope, gameId: 'shared::game' })).rejects.toMatchObject({ code: 'functions/invalid-argument' });
        await expect((await client()).entry()).rejects.toMatchObject({ code: 'functions/unauthenticated' });

        for (const [uid, key] of [['stream', 'streaming'], ['legacy', 'streaming'], ['video', 'videography']]) {
            const actor = await client(uid);
            expect((await actor.entry()).item.teamPermissions).toEqual({ [key]: selected([uid]) });
            expect((await actor.read(game)).exists()).toBe(true);
            await expect(actor.read(note)).rejects.toMatchObject(deniedRead);
            if (uid === 'video') expect((await actor.entry(scope)).item.teamPermissions).toEqual({
                videography: selected([uid]), scorekeeping: { ...confirmed, memberIds: [] }
            });
        }
        const unverified = await client('unverified');
        await expect(unverified.entry(scope)).rejects.toMatchObject(notAllowed);
        await expect(unverified.read(game)).rejects.toMatchObject(deniedRead);
        const videoOnly = await client('confirmed-video');
        await expect(videoOnly.entry({ teamId: 'other', gameId: 'game' })).rejects.toMatchObject(notAllowed);
        expect((await videoOnly.read('teams/other/games/game')).exists()).toBe(true);

        const expectReader = async actor => {
            expect((await actor.listGames(root)).size).toBeGreaterThan(0);
            expect((await actor.read(game)).exists()).toBe(true);
            await expect(actor.read(note)).rejects.toMatchObject(deniedRead);
        };
        const parent = await client('parent');
        await expectReader(parent);
        await expect(parent.entry(scope)).rejects.toMatchObject(notAllowed);

        await db.doc(root).update({ adminEmails: [] });
        const { item } = await manager.entry(scope);
        expect(item.delegatedAccess).toMatchObject({ full: false, parent: true, modes: { videography: 'selected' } });
        expect(item.teamPermissions).toEqual({ videography: selected(['legacy-admin']) });
        await expectReader(manager);
        await db.doc(root).update({ 'teamPermissions.videography': selected(['video']) });
        await expect(manager.entry(scope)).rejects.toMatchObject(notAllowed);
        await expectReader(manager);
        expect((await manager.general(scope)).delegatedAccess.full).toBe(true);
        await expect(manager.list(scope.teamId)).rejects.toMatchObject(notAllowed);

        const score = await client('score');
        await expect(score.entry({ ...scope, gameId: 'empty-mask' })).rejects.toMatchObject(notAllowed);
        expect((await score.entry(scope)).item.teamPermissions).toEqual({ scorekeeping: { ...confirmed, memberIds: [] } });
        expect((await score.list(scope.teamId)).map(({ id }) => id)).toEqual(['game']);
        await db.doc(`${game}/rsvps/score`).delete();
        await expect(score.entry(scope)).rejects.toMatchObject(notAllowed);
        await expectReader(score);
        await db.doc(`${game}/rsvps/score__player`).set({
            userId: 'score', playerIds: ['player'], playerId: 'player', childId: 'player', response: 'going'
        });
        await expect(score.entry(scope)).rejects.toMatchObject(notAllowed);
        await db.doc('users/score').set({ parentTeamIds: [] });
        await db.doc(`${game}/rsvps/score`).set({ response: 'going' });
        expect((await score.entry(scope)).item.delegatedAccess.modes).toEqual({ scorekeeping: 'all_confirmed' });
        expect((await score.read(game)).exists()).toBe(true);
        await db.doc(`${game}/rsvps/score`).delete();
        await expect(score.entry(scope)).rejects.toMatchObject(notAllowed);
        await expect(score.read(game)).rejects.toMatchObject(deniedRead);
        await expect(score.listGames(root)).rejects.toMatchObject(deniedRead);
    }, 90_000);
});
