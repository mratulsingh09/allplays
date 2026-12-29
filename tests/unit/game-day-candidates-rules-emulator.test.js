import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore } from 'firebase/firestore';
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
            list: async (teamId = 'private-team') => (await callable({ teamId })).data.items,
            read: path => getDoc(doc(firestore, path)),
            listGames: () => getDocs(collection(firestore, `${team}/games`))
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
});
