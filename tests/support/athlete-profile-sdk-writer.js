import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import * as firestore from 'firebase/firestore';
import * as firebaseStorage from 'firebase/storage';
import * as draftUtils from '../../js/athlete-profile-utils.js';
import { loadCompleteAthleteProfileSeasonStats } from '../../js/diamond-legacy-game-context.js';
import { createSecureUploadToken } from '../../js/secure-upload-token.js';

const source = (path) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const legacy = source('js/db.js');
const service = source('apps/app/src/lib/playerService.ts');

function range(sourceText, from, to) {
    const start = sourceText.indexOf(from);
    const end = sourceText.indexOf(to, start + from.length);
    if (start === -1 || end === -1) throw new Error('Missing athlete writer source boundary: ' + from);
    return sourceText.slice(start, end).replace(/^export /gm, '');
}

function hydrate(sourceText, names, bindings) {
    return new Function(...Object.keys(bindings), `${sourceText}\nreturn { ${names.join(', ')} };`)(...Object.values(bindings));
}

// Only Firebase initialization and season-query plumbing are replaced. The editor writer,
// reservation transactions, normalization, app orchestration and upload/rollback code are real.
export function bindAthleteSdkWriters({ context, uid, beforeSet, beforeDelete, uploadCandidate }) {
    const db = context.firestore();
    const storage = context.storage();
    const fresh = async (path) => (await firestore.getDocFromServer(firestore.doc(db, path))).data();
    const writer = hydrate(
        range(legacy, 'async function getDownloadUrlOrDeleteUpload(', 'export async function deleteLegacyImageUpload(') +
        range(legacy, 'function buildParentSeasonKey(', '// Team Chat Functions'),
        ['reserveAthleteProfileMediaOwnership', 'releaseAthleteProfileMediaReservation', 'uploadAthleteProfileMedia',
            'deleteAthleteProfileMediaByPath', 'getAthleteProfile', 'listAthleteProfilesForParent', 'saveAthleteProfile'],
        {
            ...firestore, ...firebaseStorage, ...draftUtils, db, storage,
            auth: { currentUser: { uid } },
            imageStorage: null,
            getDoc: firestore.getDocFromServer,
            getDocs: firestore.getDocsFromServer,
            getUserProfile: (userId) => fresh('users/' + userId),
            getTeam: (teamId) => fresh('teams/' + teamId),
            getGames: async (teamId) => (await firestore.getDocsFromServer(
                firestore.collection(db, 'teams', teamId, 'games')
            )).docs.map((snap) => ({ ...snap.data(), id: snap.id })),
            getGameDocRef: (teamId, gameId) => firestore.doc(db, 'teams', teamId, 'games', gameId),
            loadCompleteAthleteProfileSeasonStats,
            createSecureUploadToken,
            setDoc: async (...args) => {
                if (beforeSet) await beforeSet(...args);
                return firestore.setDoc(...args);
            },
            deleteObject: async (objectRef) => {
                if (beforeDelete) await beforeDelete(objectRef);
                return firebaseStorage.deleteObject(objectRef);
            },
            uploadBytes: uploadCandidate ?? firebaseStorage.uploadBytes
        }
    );
    const appSource =
        range(service, 'export async function saveParentAthleteProfileDraft(', 'function normalizePrivateProfile(') +
        range(service, 'function assertLinkedParent(', 'function isParentLinkedToTeam(') +
        range(service, 'function validateImageFile(', 'function findLinkedChild(') +
        range(service, 'function safeDecode(', 'function startOfDay(');
    const app = hydrate(stripTypeScriptTypes(appSource), ['saveParentAthleteProfileDraft'], {
        ...writer, createSecureUploadToken,
        safeAthleteClipUrl: draftUtils.normalizeAthleteProfileClipUrl,
        buildAthleteProfileShareUrl: draftUtils.buildAthleteProfileShareUrl
    });
    return { ...writer, ...app };
}
