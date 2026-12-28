'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const { hasTeamAdminAccess } = require('./team-admin-access-core.cjs');
const { getTeamScorePair } = require('./score-orientation-core.cjs');
const { getGameNotificationLifecycle } = require('./game-notification-core.cjs');

const DRAFT_TTL_MS = 15 * 60 * 1000;
const SCORES = ['homeScore', 'awayScore'];
const NON_DIRECT_FIELDS = [
  'sharedScheduleId', 'sharedScheduleSourceTeamId', 'sharedScheduleOpponentTeamId',
  'sharedScheduleOpponentGameId', 'sharedGameId', 'sharedGamePath', '_sharedGamePath',
  'diamondSharedGamePath',
  'opponentTeamId', 'teamScore', 'opponentScore'
];
const DIAMOND_FIELDS = [
  'diamondScorebookInstanceId', 'diamondInstanceId', 'activationId', 'diamondLifecycle',
  'diamondStatConfigSnapshotHash', 'diamondPublicTeamStats', 'diamondRevision', 'diamondAiState',
  'diamondHighlightClipsRevision', 'diamondHighlightClipsEffectKey',
  'trackingEngineActivatedAt', 'trackingEngineActivatedBy', 'trackingEngineRevision'
];

function isObject(value) {
  return value != null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.trim() === id &&
    !id.includes('/') && id !== '.' && id !== '..' && !/^__.*__$/s.test(id) &&
    Buffer.byteLength(id, 'utf8') <= 1500;
}

function isScore(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isEligible(game) {
  if (!game || (Object.hasOwn(game, 'type') && game.type !== 'game')) return false;
  const { hasFinalMarker, canceled, deleted } = getGameNotificationLifecycle(game);
  const engine = typeof game.trackingEngine === 'string' ? game.trackingEngine.trim() : '';
  return hasFinalMarker && !canceled && !deleted && SCORES.every((field) => isScore(game[field])) &&
    game.isSharedGame !== true && game.isPublicProjection !== true &&
    !NON_DIRECT_FIELDS.some((field) => game[field] != null) &&
    game.badgeScoreControl !== true && engine !== 'diamond-v2' &&
    !DIAMOND_FIELDS.some((field) => game[field] != null) &&
    !Object.keys(game).some((field) => /^(diamondProjection|diamondSource)/.test(field));
}

function snapshotVersion(snapshot) {
  const { seconds, nanoseconds } = snapshot.updateTime || {};
  return Number.isSafeInteger(seconds) && Number.isInteger(nanoseconds) &&
    nanoseconds >= 0 && nanoseconds < 1e9 ? [seconds, nanoseconds] : null;
}

function revisionMac(key, binding, expiry) {
  return createHmac('sha256', key)
    .update(JSON.stringify(['final-game-correction/v1', ...binding, expiry]))
    .digest();
}

function parseRevision(revision) {
  if (typeof revision !== 'string' || revision.length > 60) return null;
  const match = /^([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/.exec(revision);
  if (!match || match[0] !== revision) return null;
  const expiry = Number(match[1]);
  const mac = Buffer.from(match[2], 'base64url');
  return Number.isSafeInteger(expiry) && mac.toString('base64url') === match[2] ? { expiry, mac } : null;
}

function createFinalGameCorrection({
  enabled, getSigningKey, getAuth, firestore, HttpsError, assertSensitiveEmailVerified, now = Date.now
}) {
  const invalid = () => new HttpsError('invalid-argument', 'Invalid score correction.');
  const denied = () => new HttpsError('permission-denied', 'Team management required.');
  const unsupported = () => new HttpsError('failed-precondition', 'This game cannot be corrected.');
  const stale = () => new HttpsError('aborted', 'Reopen the correction and check the score.');

  async function correct(data, context, saving) {
    const key = enabled ? getSigningKey() : null;
    if (typeof key !== 'string' || !key.trim()) {
      throw new HttpsError('unavailable', 'Score corrections are unavailable.');
    }
    const { uid, token } = context?.auth || {};
    const provider = token?.firebase?.sign_in_provider;
    if (typeof uid !== 'string' || !uid || typeof provider !== 'string' || !provider || provider === 'anonymous') {
      throw new HttpsError('unauthenticated', 'Sign in to continue.');
    }
    const allowed = saving ? ['teamId', 'gameId', 'revision', 'patch'] : ['teamId', 'gameId'];
    if (!isObject(data) || Object.keys(data).length !== allowed.length ||
        !allowed.every((field) => Object.hasOwn(data, field)) ||
        !validId(data.teamId) || !validId(data.gameId) || /^(shared_|sharedh_|shared::)/.test(data.gameId)) {
      throw invalid();
    }
    const { teamId, gameId, patch } = data;
    const fields = isObject(patch) ? Object.keys(patch) : [];
    if (saving && (!fields.length || fields.some((field) => !SCORES.includes(field) || !isScore(patch[field])))) {
      throw invalid();
    }
    const revision = saving ? parseRevision(data.revision) : null;
    const teamRef = firestore.doc(`teams/${teamId}`);
    const gameRef = firestore.doc(`teams/${teamId}/games/${gameId}`);

    return firestore.runTransaction(async (tx) => {
      // Auth and eligibility are reloaded, not cached across an SDK retry.
      let user;
      try {
        user = await getAuth().getUser(uid);
      } catch (error) {
        if (error?.code === 'auth/user-not-found') throw denied();
        throw error;
      }
      if (user?.uid !== uid || user.disabled === true) throw denied();
      await assertSensitiveEmailVerified({ auth: { uid, token: {
        ...user.customClaims, email: user.email || '', email_verified: user.emailVerified === true
      } } }, 'final-game-correction');
      if (user.email && user.emailVerified !== true) throw denied();

      const currentEmail = String(user.email || '').trim().toLowerCase();
      const tokenEmail = String(token.email || '').trim().toLowerCase();
      const email = token.email_verified === true && tokenEmail === currentEmail ? currentEmail : '';
      const team = await tx.get(teamRef);
      if (!team.exists || !hasTeamAdminAccess({ team: team.data(), uid, email })) throw denied();
      const gameSnap = await tx.get(gameRef);
      const game = gameSnap.exists ? gameSnap.data() : null;
      if (!isEligible(game)) throw unsupported();
      const teamVersion = snapshotVersion(team);
      const gameVersion = snapshotVersion(gameSnap);
      if (!teamVersion || !gameVersion) throw stale();
      const binding = [uid, teamId, gameId, teamVersion, gameVersion];

      if (!saving) {
        const expiry = now() + DRAFT_TTL_MS;
        const pair = getTeamScorePair({ ...game, homeScore: 'homeScore', awayScore: 'awayScore' });
        return {
          homeScore: game.homeScore,
          awayScore: game.awayScore,
          scoreOrientation: typeof game.scoreOrientation === 'string' ? game.scoreOrientation : null,
          teamScoreField: pair.teamScore,
          opponentScoreField: pair.opponentScore,
          expiresAt: expiry,
          revision: `${expiry}.${revisionMac(key, binding, expiry).toString('base64url')}`
        };
      }

      if (!revision || !timingSafeEqual(revision.mac, revisionMac(key, binding, revision.expiry))) throw stale();
      const updates = { status: 'completed', liveStatus: 'completed' };
      for (const field of fields) {
        if (patch[field] === game[field]) throw invalid();
        updates[field] = patch[field];
      }
      if (now() >= revision.expiry) throw stale();
      tx.update(gameRef, updates);
      // The callable returns this only once runTransaction has committed.
      return { saved: true };
    });
  }
  return {
    begin: (data, context) => correct(data, context, false),
    save: (data, context) => correct(data, context, true)
  };
}

module.exports = { createFinalGameCorrection };
