'use strict';

const { hasTeamAdminAccess } = require('./team-admin-access-core.cjs');

function isDocId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value === value.trim() && !value.includes('/') && value !== '.' && value !== '..' &&
    !/^__.*__$/.test(value);
}

function isKeyComponent(value) {
  return isDocId(value) && !value.includes(':');
}

function readArray(data, field) {
  if (!Object.hasOwn(data, field)) return [];
  if (!Array.isArray(data[field])) throw new Error(`Invalid stored ${field} array.`);
  return data[field];
}

function buildUpdatedUserParentGrants(userData, teamId, playerId) {
  const targetKey = `${teamId}::${playerId}`;
  const currentLinks = readArray(userData, 'parentOf');
  const currentKeys = readArray(userData, 'parentPlayerKeys');
  // Match the current parent readers: a canonical playerId takes precedence over childId.
  const linkedPlayerId = (link) => link?.playerId || link?.childId;
  const parentOf = currentLinks.filter((link) => !(link?.teamId === teamId && linkedPlayerId(link) === playerId));
  const parentPlayerKeys = currentKeys.filter((key) => key !== targetKey);
  const changed = parentOf.length !== currentLinks.length || parentPlayerKeys.length !== currentKeys.length;
  const currentTeams = readArray(userData, 'parentTeamIds');
  const prefix = `${teamId}::`;
  const hasSibling = parentOf.some((link) => link?.teamId === teamId && isKeyComponent(linkedPlayerId(link))) ||
    parentPlayerKeys.some((key) => typeof key === 'string' && key.startsWith(prefix) &&
      isKeyComponent(key.slice(prefix.length)));
  return {
    parentOf,
    parentPlayerKeys,
    // Never add a grant on the removal path, even when a sibling is present.
    parentTeamIds: changed && !hasSibling ? currentTeams.filter((id) => id !== teamId) : currentTeams,
    changed
  };
}

function getParentContactUid(entry) {
  const value = entry?.userId || entry?.uid || entry?.authUid || entry?.accountUserId || entry?.memberUserId;
  if (!value) return '';
  if (typeof value !== 'string') throw new Error('Invalid stored parent contact ID.');
  return value.trim();
}

function createRemoveParentFromPlayerHandler({ firestore, HttpsError, nowProvider = () => new Date() }) {
  return async (data, context) => {
    const fail = (code, message) => {
      if (HttpsError) throw new HttpsError(code, message);
      throw Object.assign(new Error(message), { code });
    };
    const callerUid = context?.auth?.uid;
    if (!isDocId(callerUid)) fail('unauthenticated', 'Authentication is required.');

    const { teamId, playerId, parentUserId } = data || {};
    if (!isKeyComponent(teamId) || !isKeyComponent(playerId) || !isDocId(parentUserId)) {
      fail('invalid-argument', 'Valid team, player and parent IDs are required.');
    }
    const token = context.auth.token;
    const email = token?.email_verified === true ? token.email : '';
    const teamRef = firestore.doc(`teams/${teamId}`);
    const callerRef = firestore.doc(`users/${callerUid}`);
    const playerRef = firestore.doc(`teams/${teamId}/players/${playerId}`);
    const privateProfileRef = firestore.doc(`teams/${teamId}/players/${playerId}/private/profile`);
    const targetUserRef = firestore.doc(`users/${parentUserId}`);

    await firestore.runTransaction(async (tx) => {
      const [team, caller] = await Promise.all([tx.get(teamRef), tx.get(callerRef)]);
      if (!team.exists || !hasTeamAdminAccess({ team: team.data(), user: caller.data(), uid: callerUid, email })) {
        fail('permission-denied', 'Only team owners and admins can remove parent connections.');
      }

      const [player, profile, parent] = await Promise.all([
        tx.get(playerRef), tx.get(privateProfileRef), tx.get(targetUserRef)
      ]);
      const updates = [];
      try {
        for (const [ref, snap] of [[privateProfileRef, profile], [playerRef, player]]) {
          if (!snap.exists) continue;
          const stored = readArray(snap.data(), 'parents');
          const parents = stored.filter((entry) => getParentContactUid(entry) !== parentUserId);
          if (parents.length !== stored.length) updates.push([ref, { parents }]);
        }
        if (parent.exists) {
          const { changed, ...grants } = buildUpdatedUserParentGrants(parent.data(), teamId, playerId);
          if (changed) updates.push([targetUserRef, grants]);
        }
      } catch {
        fail('failed-precondition', 'Stored parent links could not be safely updated.');
      }
      if (updates.length) {
        const updatedAt = nowProvider();
        for (const [ref, update] of updates) tx.update(ref, { ...update, updatedAt });
      }
    });

    return { ok: true };
  };
}

module.exports = { buildUpdatedUserParentGrants, createRemoveParentFromPlayerHandler };
