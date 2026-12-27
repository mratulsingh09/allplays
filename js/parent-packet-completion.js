import { auth, db, doc } from './firebase.js?v=4433197';
import { getDocFromServer } from './vendor/firebase-firestore.js';

export function validPacketId(id) {
    return typeof id === 'string' && id.length > 0 && id.trim() === id &&
        id !== '.' && id !== '..' && !id.includes('/');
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
