import { createMockUserToken } from '@firebase/util';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    assertFails,
    assertSucceeds,
    initializeTestEnvironment
} from '@firebase/rules-unit-testing';
import {
    collection,
    collectionGroup,
    deleteDoc,
    doc,
    getDoc,
    getDocs,
    query,
    serverTimestamp,
    setDoc,
    Timestamp,
    where
} from 'firebase/firestore';

const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');

describe('coaches-only game note rules contract', () => {
    it('keeps direct and shared notes behind exact manager-only document rules', () => {
        expect(rules).toContain('match /coachNotes/main {');
        expect(rules).toContain('match /{sharedRoot}/{sharedParentId}/sharedGames/{gameId}/coachNotes/{teamId} {');
        expect(rules).toContain("return sharedRoot in ['organizations', 'tournaments'] &&");
        expect(rules).toContain('function isSharedGameCoachNoteManager(sharedRoot, sharedParentId, gameId, teamId)');
        expect(rules).toContain('function isTeamGameCoachNoteManager(teamId, gameId)');
        expect(rules).toContain("data.keys().hasOnly(['text', 'updatedAt', 'updatedBy'])");
        expect(rules).toContain('data.size() == 3');
        expect(rules).toContain('data.text.size() <= 5000');
        expect(rules).toContain('data.updatedAt == request.time');
        expect(rules).toContain('data.updatedBy == request.auth.uid');
        expect(rules).toContain('(request.resource == null || isCoachesOnlyGameNotePayloadValid(request.resource.data))');
        // No rule grants list on coach notes; collection reads are denied by default.
        const matchBlock = (header) => {
            const start = rules.indexOf(header);
            expect(start).toBeGreaterThan(-1);
            let depth = 0;
            for (let index = rules.indexOf('{', start + header.length - 1); index < rules.length; index += 1) {
                if (rules[index] === '{') depth += 1;
                if (rules[index] === '}' && --depth === 0) return rules.slice(start, index + 1);
            }
            throw new Error(`unterminated ${header}`);
        };
        for (const header of [
            'match /coachNotes/main {',
            'match /{sharedRoot}/{sharedParentId}/sharedGames/{gameId}/coachNotes/{teamId} {'
        ]) {
            expect(matchBlock(header)).not.toMatch(/allow (read|list)/);
        }
    });
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('coaches-only game note Firestore boundary', () => {
    let testEnv;

    beforeAll(async () => {
        testEnv = await initializeTestEnvironment({
            projectId: `allplays-coaches-only-notes-${Date.now()}`,
            firestore: { rules }
        });
    }, 30_000);

    beforeEach(async () => {
        await testEnv.clearFirestore();
        await testEnv.withSecurityRulesDisabled(async (context) => {
            const firestore = context.firestore();
            await setDoc(doc(firestore, 'teams/team-1'), {
                ownerId: 'owner-1',
                adminEmails: ['team-admin@example.com'],
                teamPermissions: {
                    scorekeeping: { mode: 'selected', memberIds: ['scorekeeper-1'] },
                    videography: { mode: 'selected', memberIds: ['videographer-1'] },
                    streaming: { mode: 'selected', memberIds: ['streamer-1'] }
                }
            });
            await setDoc(doc(firestore, 'teams/team-2'), {
                ownerId: 'other-owner',
                adminEmails: []
            });
            await setDoc(doc(firestore, 'teams/team-1/games/game-1'), {
                type: 'game',
                status: 'scheduled',
                liveStatus: 'scheduled',
                officiatingAuthorizedUserIds: ['official-1'],
                officiatingAuthorizedEmails: ['official@example.com']
            });
            await setDoc(doc(firestore, 'teams/team-1/games/game-2'), {
                type: 'game',
                status: 'scheduled',
                liveStatus: 'scheduled'
            });
            await setDoc(doc(firestore, 'teams/team-1/games/game-1/coachNotes/main'), {
                text: 'Private shape and matchup notes',
                updatedAt: Timestamp.fromMillis(1_720_000_000_000),
                updatedBy: 'owner-1'
            });
            for (const path of [
                'organizations/org-1/sharedGames/shared-game-1',
                'tournaments/tournament-1/sharedGames/shared-game-2'
            ]) {
                await setDoc(doc(firestore, path), {
                    type: 'game',
                    status: 'scheduled',
                    homeTeamId: 'team-1',
                    awayTeamId: 'team-2'
                });
                await setDoc(doc(firestore, `${path}/coachNotes/team-1`), {
                    text: 'Team one shared-game plan',
                    updatedAt: Timestamp.fromMillis(1_720_000_000_000),
                    updatedBy: 'owner-1'
                });
                await setDoc(doc(firestore, `${path}/coachNotes/team-2`), {
                    text: 'Team two shared-game plan',
                    updatedAt: Timestamp.fromMillis(1_720_000_000_000),
                    updatedBy: 'other-owner'
                });
            }
            await setDoc(doc(firestore, 'users/parent-1'), {
                isAdmin: false,
                parentTeamIds: ['team-1'],
                parentPlayerKeys: ['team-1::player-1']
            });
            for (const uid of [
                'owner-1',
                'team-admin-1',
                'scorekeeper-1',
                'videographer-1',
                'streamer-1',
                'official-1',
                'legacy-coach-1',
                'unrelated-1',
                'other-owner'
            ]) {
                await setDoc(doc(firestore, `users/${uid}`), {
                    isAdmin: false,
                    parentTeamIds: [],
                    parentPlayerKeys: []
                }, { merge: true });
            }
            await setDoc(doc(firestore, 'users/platform-admin-1'), {
                isAdmin: true,
                parentTeamIds: [],
                parentPlayerKeys: []
            });
            await setDoc(doc(firestore, 'users/legacy-coach-1'), {
                isAdmin: false,
                coachOf: ['team-1'],
                parentTeamIds: [],
                parentPlayerKeys: []
            }, { merge: true });
        });
    });

    afterAll(async () => {
        await testEnv?.cleanup();
    });

    function authedDb(uid, email = `${uid}@example.com`, emailVerified = true) {
        return testEnv.authenticatedContext(uid, {
            email,
            email_verified: emailVerified
        }).firestore();
    }

    function directNoteRef(firestore, teamId = 'team-1', gameId = 'game-1', noteId = 'main') {
        return doc(firestore, `teams/${teamId}/games/${gameId}/coachNotes/${noteId}`);
    }

    function sharedNoteRef(
        firestore,
        root = 'organizations',
        scopeId = 'org-1',
        gameId = 'shared-game-1',
        teamId = 'team-1'
    ) {
        return doc(firestore, `${root}/${scopeId}/sharedGames/${gameId}/coachNotes/${teamId}`);
    }

    function validPayload(uid, text = 'Protect the top of the box.') {
        return {
            text,
            updatedAt: serverTimestamp(),
            updatedBy: uid
        };
    }

    it('allows canonical team managers to get and write direct, organization, and tournament notes', async () => {
        for (const [uid, email] of [
            ['owner-1', 'owner@example.com'],
            ['team-admin-1', 'team-admin@example.com'],
            ['platform-admin-1', 'platform-admin@example.com']
        ]) {
            const firestore = authedDb(uid, email);
            await assertSucceeds(getDoc(directNoteRef(firestore)));
            await assertSucceeds(setDoc(directNoteRef(firestore), validPayload(uid, `Direct save by ${uid}`)));
            await assertSucceeds(getDoc(sharedNoteRef(firestore)));
            await assertSucceeds(setDoc(sharedNoteRef(firestore), validPayload(uid, `Organization save by ${uid}`)));
            await assertSucceeds(getDoc(sharedNoteRef(firestore, 'tournaments', 'tournament-1', 'shared-game-2')));
            await assertSucceeds(setDoc(
                sharedNoteRef(firestore, 'tournaments', 'tournament-1', 'shared-game-2'),
                validPayload(uid, `Tournament save by ${uid}`)
            ));
        }
    });

    it('keeps each shared note private to the linked team manager represented by its document id', async () => {
        const teamOneOwner = authedDb('owner-1', 'owner@example.com');
        const teamTwoOwner = authedDb('other-owner', 'other-owner@example.com');
        await assertSucceeds(getDoc(sharedNoteRef(teamOneOwner)));
        await assertFails(getDoc(sharedNoteRef(teamOneOwner, 'organizations', 'org-1', 'shared-game-1', 'team-2')));
        await assertSucceeds(getDoc(sharedNoteRef(teamTwoOwner, 'organizations', 'org-1', 'shared-game-1', 'team-2')));
        await assertFails(getDoc(sharedNoteRef(teamTwoOwner)));
        await assertFails(setDoc(
            sharedNoteRef(teamOneOwner, 'organizations', 'org-1', 'shared-game-1', 'unlinked-team'),
            validPayload('owner-1')
        ));
    });

    it('denies parents, scoped helpers, officials, legacy coach grants, unrelated users, and anonymous callers', async () => {
        const deniedCallers = [
            ['parent-1', 'parent@example.com'],
            ['scorekeeper-1', 'scorekeeper@example.com'],
            ['videographer-1', 'videographer@example.com'],
            ['streamer-1', 'streamer@example.com'],
            ['official-1', 'official@example.com'],
            ['legacy-coach-1', 'legacy-coach@example.com'],
            ['unrelated-1', 'unrelated@example.com']
        ];

        for (const [uid, email] of deniedCallers) {
            const firestore = authedDb(uid, email);
            for (const reference of [directNoteRef(firestore), sharedNoteRef(firestore)]) {
                await assertFails(getDoc(reference));
                await assertFails(setDoc(reference, validPayload(uid)));
                await assertFails(deleteDoc(reference));
            }
        }

        const anonymousDb = testEnv.unauthenticatedContext().firestore();
        await assertFails(getDoc(directNoteRef(anonymousDb)));
        await assertFails(getDoc(sharedNoteRef(anonymousDb)));
        await assertFails(setDoc(directNoteRef(anonymousDb), {
            text: 'Anonymous',
            updatedAt: serverTimestamp(),
            updatedBy: 'anonymous'
        }));
    });

    it('lets a parent read direct and shared games without revealing either private note', async () => {
        const parentDb = authedDb('parent-1', 'parent@example.com');
        await assertSucceeds(getDoc(doc(parentDb, 'teams/team-1/games/game-1')));
        await assertSucceeds(getDoc(doc(parentDb, 'organizations/org-1/sharedGames/shared-game-1')));
        await assertFails(getDoc(directNoteRef(parentDb)));
        await assertFails(getDoc(sharedNoteRef(parentDb)));
    });

    it('authorizes both shared schedule queries only for viewers with team-wide access', async () => {
        for (const uid of ['owner-1', 'parent-1']) {
            const db = authedDb(uid);
            for (const field of ['homeTeamId', 'awayTeamId']) {
                await assertSucceeds(getDocs(query(collectionGroup(db, 'sharedGames'), where(field, '==', 'team-1'))));
            }
        }
        const db = authedDb('scorekeeper-1');
        await assertFails(getDocs(query(collectionGroup(db, 'sharedGames'), where('homeTeamId', '==', 'team-1'))));
    });

    it('denies note collection listing while allowing an exact missing note only beneath an existing game', async () => {
        const ownerDb = authedDb('owner-1', 'owner@example.com');
        await assertFails(getDocs(collection(ownerDb, 'teams/team-1/games/game-1/coachNotes')));
        await assertFails(getDocs(collection(ownerDb, 'organizations/org-1/sharedGames/shared-game-1/coachNotes')));
        const missingDirect = await assertSucceeds(getDoc(directNoteRef(ownerDb, 'team-1', 'game-2')));
        expect(missingDirect.exists()).toBe(false);
        await assertFails(getDoc(directNoteRef(ownerDb, 'team-1', 'missing-game')));
        await assertFails(getDoc(sharedNoteRef(ownerDb, 'organizations', 'org-1', 'missing-game')));
    });

    it('enforces the allowlisted payload, server timestamp, caller attribution, note id, and length limit', async () => {
        const ownerDb = authedDb('owner-1', 'owner@example.com');
        for (const reference of [directNoteRef(ownerDb), sharedNoteRef(ownerDb)]) {
            await assertSucceeds(setDoc(reference, validPayload('owner-1', 'x'.repeat(5000))));
            await assertSucceeds(setDoc(reference, validPayload('owner-1', '')));
            await assertFails(setDoc(reference, validPayload('owner-1', 'x'.repeat(5001))));
            await assertFails(setDoc(reference, {
                ...validPayload('owner-1'),
                publicSummary: 'do not allow this field'
            }));
            await assertFails(setDoc(reference, validPayload('another-user')));
            await assertFails(setDoc(reference, {
                text: 'Client timestamp',
                updatedAt: Timestamp.fromMillis(1_720_000_000_000),
                updatedBy: 'owner-1'
            }));
        }
        await assertFails(setDoc(directNoteRef(ownerDb, 'team-1', 'game-1', 'another-note'), validPayload('owner-1')));
    });

    it('revokes direct access after game deletion and shared access after team unlink or game deletion', async () => {
        const ownerDb = authedDb('owner-1', 'owner@example.com');
        await testEnv.withSecurityRulesDisabled(async (context) => {
            const firestore = context.firestore();
            await deleteDoc(doc(firestore, 'teams/team-1/games/game-1'));
            await setDoc(doc(firestore, 'organizations/org-1/sharedGames/shared-game-1'), {
                type: 'game',
                status: 'scheduled',
                homeTeamId: 'team-3',
                awayTeamId: 'team-2'
            });
            await deleteDoc(doc(firestore, 'tournaments/tournament-1/sharedGames/shared-game-2'));
        });

        await assertFails(getDoc(directNoteRef(ownerDb)));
        await assertFails(setDoc(directNoteRef(ownerDb), validPayload('owner-1')));
        await assertFails(getDoc(sharedNoteRef(ownerDb)));
        await assertFails(setDoc(sharedNoteRef(ownerDb), validPayload('owner-1')));
        const deletedTournamentNote = sharedNoteRef(ownerDb, 'tournaments', 'tournament-1', 'shared-game-2');
        await assertFails(getDoc(deletedTournamentNote));
        await assertFails(setDoc(deletedTournamentNote, validPayload('owner-1')));
    });

    it('requires verified admin-email authority and honors enforced verified-email write policy', async () => {
        const unverifiedAdminDb = authedDb('team-admin-1', 'team-admin@example.com', false);
        await assertFails(getDoc(directNoteRef(unverifiedAdminDb)));
        await assertFails(getDoc(sharedNoteRef(unverifiedAdminDb)));
        await assertFails(setDoc(directNoteRef(unverifiedAdminDb), validPayload('team-admin-1')));

        await testEnv.withSecurityRulesDisabled(async (context) => {
            await setDoc(doc(context.firestore(), 'securityPolicies/verifiedEmail'), {
                mode: 'enforce',
                exemptUserIds: []
            });
        });
        const unverifiedOwnerDb = authedDb('owner-1', 'owner@example.com', false);
        await assertSucceeds(getDoc(directNoteRef(unverifiedOwnerDb)));
        await assertSucceeds(getDoc(sharedNoteRef(unverifiedOwnerDb)));
        await assertFails(setDoc(directNoteRef(unverifiedOwnerDb), validPayload('owner-1')));
        await assertFails(setDoc(sharedNoteRef(unverifiedOwnerDb), validPayload('owner-1')));
    });

    // Team, first/second player, games, practices, home, away. Keep partial grants visible.
    const all = '1111111', none = '0000000', teams = ['team-1', 'team-2'], childIds = ['player-1', 'player-2'];
    // [principal, first team, second team, verified]; missing permissions default to none.
    const roles = [
        ['owner-1', all], ['other-owner', none, all], ['team-admin', all], ['team-admin', none, none, false],
        ['platform-admin-1', all, all], ['parent-1', all], ['guardian', all, all], ['guardian', all, all, false],
        ['streamer-1', all], ['team-only', '1001111'], ['key-only', '0100000'], ['partial', '1101111'],
        ['legacy-coach-1'], ['player'], ['scorekeeper-1'], ['videographer-1'], ['volunteer'], ['unrelated-1'], ['new'], [null]
    ];

    async function seedInventory() {
        await testEnv.withSecurityRulesDisabled(async context => {
            const db = context.firestore(), date = new Timestamp(-1, 123456789);
            const put = (path, data) => setDoc(doc(db, path), data, { merge: true });
            const keys = teams.flatMap(t => childIds.map(p => t + '::' + p));
            for (const team of teams) {
                await put('teams/' + team, { isPublic: false });
                for (const id of childIds) await put('teams/' + team + '/players/' + id, { active: true });
                await put('teams/' + team + '/games/game-1', { date });
                await put('teams/' + team + '/practiceSessions/p', { date, eventId: null });
            }
            await put('teams/team-1/games/game-2', { date, active: false });
            for (const path of ['organizations/org-1/sharedGames/shared-game-1', 'tournaments/tournament-1/sharedGames/shared-game-2']) {
                await put(path, { date });
            }
            for (const parent of ['organizations/a', 'tournaments/b']) {
                await put(parent + '/sharedGames/s', { date, homeTeamId: teams[1], awayTeamId: teams[0] });
            }
            for (const uid of ['guardian', 'parent-1', 'streamer-1', 'team-only', 'key-only', 'partial']) {
                const both = uid === 'guardian';
                const count = both ? 4 : uid === 'team-only' ? 0 : ['partial', 'key-only'].includes(uid) ? 1 : 2;
                await put('users/' + uid, { isAdmin: false, parentTeamIds: both ? teams : uid === 'key-only' ? [] : [teams[0]],
                    parentPlayerKeys: keys.slice(0, count) });
            }
            await put('users/player', { playerKeys: [keys[0]] });
            await put('users/volunteer', { isAdmin: false });
            await put('teams/team-1', { teamPermissions: { streaming: { memberIds: ['streamer-1', 'volunteer'] } } });
        });
    }

    it('checks each private inventory source independently and stops both SDK and REST batches at first refusal', async () => {
        await seedInventory();
        let db;
        const { projectId } = testEnv, host = process.env.FIRESTORE_EMULATOR_HOST, send = globalThis.fetch;
        expect(host).toMatch(/^(127\.0\.0\.1|localhost):\d+$/);
        const origin = 'https://firestore.googleapis.com', base = origin + '/v1/projects/' + projectId + '/databases/(default)/documents';
        const auth = { currentUser: null, app: { options: { projectId } } }, write = vi.fn(), starts = vi.fn();
        const bind = fn => (_, ...args) => fn(db, ...args);
        const observe = fn => ref => { starts(ref); return fn(ref); };
        const boundary = {
            db: {}, auth, Timestamp, query, where, doc: bind(doc), collection: bind(collection), collectionGroup: bind(collectionGroup),
            getDoc: observe(getDoc), getDocs: observe(getDocs), setDoc: write, updateDoc: write, deleteDoc: write, runTransaction: write,
            increment: vi.fn(), serverTimestamp, deleteField: vi.fn()
        };
        vi.doMock('@legacy/firebase.js', () => boundary);
        vi.doMock('@legacy/firebase.js?v=4433199', () => boundary);
        vi.doMock('@legacy/vendor/firebase-firestore.js', () => ({ waitForPendingWrites: write }));
        vi.doMock('@legacy/db.js', () => ({ upsertPracticePacketCompletion: write }));
        vi.doMock('../../apps/app/src/lib/firebaseAuthRuntime', () => ({ auth, onAuthStateChanged: vi.fn() }));
        vi.doMock('../../apps/app/src/lib/adapters/legacyFirebaseAppCheck', () => ({ getGuardedPrimaryAppCheckHeaders: h => h }));
        const { readPacketInventory } = await import('../../apps/app/src/lib/parentPacketTransport');
        const { capturePacketSession } = await import('../../apps/app/src/lib/authService');
        for (const [uid, first = none, second = none, verified = true] of roles) {
            const token = uid && createMockUserToken({ sub: uid, email: uid + '@example.com', email_verified: verified }, projectId);
            auth.currentUser = uid ? { uid, getIdToken: async () => token } : null;
            db = uid ? authedDb(uid, undefined, verified) : testEnv.unauthenticatedContext().firestore();
            for (const [index, teamId] of teams.entries()) {
                const expected = index ? second : first, root = 'teams/' + teamId;
                const reads = [
                    () => getDoc(doc(db, root)), ...childIds.map(id => () => getDoc(doc(db, root + '/players/' + id))),
                    ...['games', 'practiceSessions'].map(key => () => getDocs(collection(db, root + '/' + key))),
                    ...['homeTeamId', 'awayTeamId'].map(key => () => getDocs(query(collectionGroup(db, 'sharedGames'), where(key, '==', teamId))))
                ];
                const paths = [root, ...childIds.map(id => root + '/players/' + id), root + '/games?pageSize=100',
                    root + '/practiceSessions?pageSize=100'];
                const probes = paths.map(path => [base + '/' + path, 'GET', undefined]);
                for (const fieldPath of ['homeTeamId', 'awayTeamId']) {
                    probes.push([base + ':runQuery', 'POST', { structuredQuery: {
                        from: [{ collectionId: 'sharedGames', allDescendants: true }],
                        where: { fieldFilter: { field: { fieldPath }, op: 'EQUAL', value: { stringValue: teamId } } }
                    } }]);
                }
                const headers = token ? { Authorization: 'Bearer ' + token } : {};
                const bridge = async (url, init, i) => {
                    expect([url, init.method, init.body && JSON.parse(init.body)]).toEqual(probes[i]);
                    expect(init.headers.Authorization === headers.Authorization).toBe(true);
                    const response = await send('http://' + host + url.slice(origin.length), init);
                    return Object.defineProperty(response, 'url', { value: url });
                };
                const raw = [];
                for (const [i, read] of reads.entries()) {
                    const [url, method, body] = probes[i];
                    const response = await bridge(url, { method, body: JSON.stringify(body), headers: {
                        ...headers, 'Content-Type': 'application/json'
                    } }, i);
                    expect(response.status).toBe(expected[i] === '1' ? 200 : 403);
                    await response.json();
                    raw.push(await (expected[i] === '1' ? assertSucceeds : assertFails)(read()));
                }
                starts.mockClear();
                const caller = { signal: new AbortController().signal, deadline: Date.now() + 15000, check() {} };
                if (!uid) expect(() => capturePacketSession('visitor')).toThrow();
                const result = readPacketInventory(uid ? capturePacketSession(uid) : null, caller, 'sdk', { teamId, childIds });
                let batch;
                if (expected === all) {
                    batch = await result;
                    expect(batch.players.map(p => p.id)).toEqual(childIds);
                    for (const [i, key] of ['games', 'sessions', 'home', 'away'].entries()) {
                        expect(batch[key]).toEqual(raw[3 + i].docs.map(d => ({ path: d.ref.path, id: d.id, data: d.data() })));
                    }
                    expect(batch.sessions[0].data.date).toBeInstanceOf(Timestamp);
                } else await expect(result).rejects.toThrow('Practice packet unavailable.');
                expect(starts).toHaveBeenCalledTimes(!uid ? 0 : expected === all ? reads.length : expected.indexOf('0') + 1);
                const statuses = [], dispatch = vi.fn(async (url, init) => {
                    const response = await bridge(url, init, statuses.length);
                    statuses.push(response.status);
                    return response;
                });
                vi.stubGlobal('fetch', dispatch);
                try {
                    const rest = readPacketInventory(uid ? capturePacketSession(uid) : null, caller, 'rest', { teamId, childIds });
                    if (batch) {
                        const rows = await rest;
                        const byPath = list => [...list].sort((a, b) => a.path.localeCompare(b.path));
                        expect(rows.team).toStrictEqual(batch.team);
                        for (const key of ['players', 'games', 'sessions', 'home', 'away'])
                            expect(byPath(rows[key])).toStrictEqual(byPath(batch[key]));
                    } else await expect(rest).rejects.toThrow('Practice packet unavailable.');
                    expect(dispatch).toHaveBeenCalledTimes(starts.mock.calls.length);
                    expect(statuses).toEqual([...expected.slice(0, starts.mock.calls.length)].map(bit => bit === '1' ? 200 : 403));
                } finally { vi.unstubAllGlobals(); }
                expect(write).not.toHaveBeenCalled();
            }
        }
    }, 60000);
});
