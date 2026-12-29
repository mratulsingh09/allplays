import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';

const require = createRequire(new URL('../../functions/package.json', import.meta.url));
const { Firestore } = require('@google-cloud/firestore');
const { createRemoveParentFromPlayerHandler } = require('./parent-link-removal-core.cjs');
const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
const dbSource = readFileSync(resolve(process.cwd(), 'js/db.js'), 'utf8');
const editRosterSource = readFileSync(resolve(process.cwd(), 'edit-roster.html'), 'utf8');

describe('parent link removal client and UI contracts (#4981)', () => {
    it('routes js/db.js removeParentFromPlayer strictly through the server callable without direct player or user writes', () => {
        const fnStart = dbSource.indexOf('export async function removeParentFromPlayer(');
        const fnEnd = dbSource.indexOf('function sortParentMembershipRequests(', fnStart);
        const fnSlice = dbSource.slice(fnStart, fnEnd);

        expect(fnSlice).toContain("httpsCallable(functions, 'removeParentFromPlayer')");
        expect(fnSlice).not.toContain('updateDoc(');
        expect(fnSlice).not.toContain('setDoc(');
        expect(fnSlice).not.toContain('syncPublicUserProfile(');
    });

    it('requires confirmed ok response in edit-roster.html before refreshing roster', () => {
        expect(editRosterSource).toContain('const result = await removeParentFromPlayer(removalTeamId, playerId, parentId);');
        expect(editRosterSource).toContain('if (!result || result.ok !== true)');
    });
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('post-removal private profile and fee-recipient rules enforcement (#4981)', () => {
    let testEnv;
    let firestore;

    beforeAll(async () => {
        if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
            throw new Error('Parent-link fixtures require a local Firestore emulator.');
        }
        const projectId = 'demo-allplays';
        firestore = new Firestore({ projectId });
        testEnv = await initializeTestEnvironment({
            projectId,
            firestore: { rules }
        });
    }, 60000);

    beforeEach(async () => {
        await testEnv.clearFirestore();
        await testEnv.withSecurityRulesDisabled(async (context) => {
            const db = context.firestore();
            await setDoc(doc(db, 'teams/team-1'), {
                ownerId: 'owner-1',
                adminEmails: ['admin@example.com'],
                isPublic: true
            });
            await setDoc(doc(db, 'teams/team-1/players/player-1'), {
                name: 'Removed Player',
                active: true
            });
            await setDoc(doc(db, 'teams/team-1/players/player-1/private/profile'), {
                medicalInfo: 'Sensitive medical details',
                parents: [{ authUid: 'parent-1' }]
            });
            await setDoc(doc(db, 'teams/team-1/players/player-2'), {
                name: 'Sibling Player',
                active: true
            });
            await setDoc(doc(db, 'teams/team-1/players/player-2/private/profile'), {
                medicalInfo: 'Sibling medical details',
                parents: [{ userId: 'parent-1', email: 'parent1@example.com' }]
            });
            await setDoc(doc(db, 'teams/team-1/feeBatches/batch-1/feeRecipients/rec-1'), {
                teamId: 'team-1',
                batchId: 'batch-1',
                playerId: 'player-1',
                playerKey: 'team-1::player-1',
                amountCents: 5000,
                status: 'unpaid'
            });
            await setDoc(doc(db, 'teams/team-1/feeBatches/batch-1/feeRecipients/rec-2'), {
                teamId: 'team-1',
                batchId: 'batch-1',
                playerId: 'player-2',
                playerKey: 'team-1::player-2',
                amountCents: 5000,
                status: 'unpaid'
            });
            await setDoc(doc(db, 'users/parent-1'), {
                parentOf: ['player-1', 'player-2'].map((playerId) => ({ teamId: 'team-1', playerId })),
                parentTeamIds: ['team-1'],
                parentPlayerKeys: ['team-1::player-1', 'team-1::player-2']
            });
        });
    });

    afterAll(async () => {
        await firestore?.terminate();
        if (testEnv) {
            await testEnv.cleanup();
        }
    });

    it('denies the removed parent private-profile and fee-recipient reads while preserving sibling access', async () => {
        const parentDb = () => testEnv.authenticatedContext('parent-1', {
            email: 'parent1@example.com',
            email_verified: true
        }).firestore();
        const targetProfile = 'teams/team-1/players/player-1/private/profile';
        const targetFee = 'teams/team-1/feeBatches/batch-1/feeRecipients/rec-1';
        const before = parentDb();
        await assertSucceeds(getDoc(doc(before, targetProfile)));
        await assertSucceeds(getDoc(doc(before, targetFee)));

        const remove = createRemoveParentFromPlayerHandler({ firestore });
        await expect(remove({ teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' }, {
            auth: { uid: 'admin-1', token: { email: 'admin@example.com', email_verified: true } }
        })).resolves.toEqual({ ok: true });
        expect((await firestore.doc(targetProfile).get()).data().parents).toEqual([]);

        const after = parentDb();
        await assertFails(getDoc(doc(after, 'teams/team-1/players/player-1/private/profile')));
        await assertFails(getDoc(doc(after, 'teams/team-1/feeBatches/batch-1/feeRecipients/rec-1')));

        await assertSucceeds(getDoc(doc(after, 'teams/team-1/players/player-2/private/profile')));
        await assertSucceeds(getDoc(doc(after, 'teams/team-1/feeBatches/batch-1/feeRecipients/rec-2')));
    });
});
