import { auth, db, doc } from './firebase.js?v=4433200';
import { getDocFromServer } from './vendor/firebase-firestore.js';

export function validPacketId(id) {
    return typeof id === 'string' && id.length > 0 && id.trim() === id &&
        id !== '.' && id !== '..' && !id.includes('/');
}

function packetLinkKey(teamId, playerId) {
    return JSON.stringify([teamId, playerId]);
}

function packetLinkKeys(children) {
    return new Set((Array.isArray(children) ? children : [])
        .filter(child => validPacketId(child?.teamId) && validPacketId(child?.playerId))
        .map(child => packetLinkKey(child.teamId, child.playerId)));
}

// One Dashboard sign-in may lose links, but only a new roster load can add them.
export function createPacketEligibility(children) {
    const keys = packetLinkKeys(children);
    return {
        has: (teamId, playerId) => keys.has(packetLinkKey(teamId, playerId)),
        restrictTo(parentOf) {
            const current = packetLinkKeys(parentOf);
            let changed = false;
            for (const key of keys) {
                if (!current.has(key)) {
                    keys.delete(key);
                    changed = true;
                }
            }
            return changed;
        }
    };
}

export async function getConfirmedPacketProfile(uid) {
    const user = auth.currentUser;
    if (user?.uid !== uid || !validPacketId(uid)) throw new Error('Invalid packet account');
    const snapshot = await getDocFromServer(doc(db, 'users', uid));
    if (auth.currentUser !== user || snapshot.id !== uid ||
        snapshot.metadata?.hasPendingWrites !== false || snapshot.metadata?.fromCache !== false) {
        throw new Error('Unconfirmed packet account');
    }
    return snapshot.exists() ? snapshot.data() : null;
}

export async function getParentPracticePacketCompletion(teamId, sessionId, uid, childId) {
    const user = auth.currentUser;
    if (user?.uid !== uid || ![teamId, sessionId, uid, childId].every(validPacketId)) {
        throw new Error('Invalid packet scope');
    }
    const id = `${uid}__${childId}`;
    const snapshot = await getDocFromServer(doc(db, 'teams', teamId, 'practiceSessions', sessionId, 'packetCompletions', id));
    if (auth.currentUser !== user || user.uid !== uid || snapshot.id !== id ||
        snapshot.metadata?.hasPendingWrites !== false || snapshot.metadata?.fromCache !== false) {
        throw new Error('Unconfirmed packet status');
    }
    const exists = snapshot.exists();
    if (exists === false) return null;
    const row = snapshot.data();
    if (exists !== true || row?.parentUserId !== uid || row.childId !== childId || row.status !== 'completed') {
        throw new Error('Invalid packet status');
    }
    return { ...row, id };
}
