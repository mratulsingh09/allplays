'use strict';

// Drop the final acknowledgement inside the local Admin RPC transport, after
// Firestore replies successfully. Count every invocation here, below GAX retry.
require('./resource-packets-network-guard.cjs');
const { AsyncLocalStorage } = require('node:async_hooks');
const { status, InterceptingCall } = require('@grpc/grpc-js');
const grpc = require('@grpc/grpc-js/build/src/client-interceptors');
const loss = new AsyncLocalStorage();
const originalIntercept = grpc.getInterceptingCall;
grpc.getInterceptingCall = function (interceptors, method, ...rest) {
  const state = loss.getStore();
  if (!state || method.path !== '/google.firestore.v1.Firestore/Commit') {
    return originalIntercept(interceptors, method, ...rest);
  }
  const fault = (options, next) => {
    let selected = false;
    return new InterceptingCall(next(options), {
      sendMessage(message, send) {
        selected = message.writes?.some(write => write.update?.name.includes('/athleteProfilePrivacyReceipts/') &&
          write.update.fields?.profileId?.stringValue === state.profileId);
        if (selected) state.sends++;
        send(message);
      },
      start(metadata, _listener, start) {
        start(metadata, {
          onReceiveStatus(result, receive) {
            if (selected && result.code === status.OK && ++state.accepted === 1) {
              receive({ ...result, code: status.UNAVAILABLE, details: 'Synthetic acknowledgement dropped' });
            } else receive(result);
          }
        });
      }
    });
  };
  return originalIntercept({ ...interceptors, callInterceptors: [...interceptors.callInterceptors, fault] }, method, ...rest);
};

const { bucketNames, isolatedAdmin, storageOrigin } = require('./athlete-profile-privacy-local.cjs');
const app = isolatedAdmin();
const firestore = app.firestore();
const functions = require('firebase-functions/v1');
const { FieldValue } = require('firebase-admin/firestore');
const { registerAthleteProfilePrivacy } = require('../athlete-profile-privacy-callable.cjs');
const { createAthleteProfileProjectionSaveHandler } = require('../athlete-profile-projection-core.cjs');
const { createDeletedAthleteProfilePrivacyHandler } = require('../account-deletion-core.cjs');
const { createVerifiedEmailSensitiveActionGuard } = require('../verified-email-policy.cjs');
const HttpsError = functions.https.HttpsError;
const deps = {
  firestore, auth: app.auth(), FieldValue, HttpsError,
  assertSensitiveWrite: createVerifiedEmailSensitiveActionGuard({ firestore, HttpsError }),
  getBuckets: () => ({ primaryBucket: app.storage().bucket(bucketNames[0]), imageBucket: app.storage().bucket(bucketNames[1]) })
};

function fixtureBucket(bucket) {
  return {
    name: bucket.name, getFiles: options => bucket.getFiles(options),
    file(name) {
      const file = bucket.file(name);
      return {
        getMetadata: () => file.getMetadata(),
        async setMetadata(patch, condition) {
          const profileId = name.split('/')[2];
          if (bucket.name === bucketNames[1] && (await gate(profileId).get()).data()?.failSecondary) {
            throw new Error('Synthetic second bucket patch failed');
          }
          await file.setMetadata(patch, condition);
          // The emulator adds tokens on PATCH. Use its local token deletion
          // command to model a confirmed replacement without faking readback.
          const key = 'firebaseStorageDownloadTokens';
          const [updated] = await file.getMetadata();
          for (const token of updated.metadata[key].split(',')) {
            if (token === patch.metadata[key]) continue;
            const url = new URL(storageOrigin + '/v0/b/' + bucket.name + '/o/' + encodeURIComponent(name));
            url.searchParams.set('delete_token', token);
            const response = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer owner' } });
            if (!response.ok) throw new Error('Synthetic token replacement failed');
          }
          return file.getMetadata();
        }
      };
    }
  };
}
const fixtureDeps = {
  ...deps, getBuckets: () => Object.fromEntries(
    Object.entries(deps.getBuckets()).map(([name, bucket]) => [name, fixtureBucket(bucket)]))
};
Object.assign(exports, registerAthleteProfilePrivacy(functions, deps));
exports.startUnmodifiedFixture = registerAthleteProfilePrivacy(functions, { ...deps, enabled: true }).updateAthleteProfilePrivacy;
exports.startFixture = registerAthleteProfilePrivacy(functions, { ...fixtureDeps, enabled: true }).updateAthleteProfilePrivacy;
exports.recoverFixture = registerAthleteProfilePrivacy(functions, fixtureDeps).updateAthleteProfilePrivacy;
exports.saveAthleteProfileProjection = functions.https.onCall(createAthleteProfileProjectionSaveHandler(deps));
exports.cleanupDeletedAthleteProfilePrivacy = functions.firestore.document('athleteProfiles/{profileId}')
  .onDelete(createDeletedAthleteProfilePrivacyHandler(deps));

const { createAthleteProfilePrivacyHandler, createAthletePrivacyReceiptWitness } = require('../athlete-profile-privacy-core.cjs');
const transitionWithLoss = createAthleteProfilePrivacyHandler({ ...fixtureDeps, enabled: true });
const gate = profileId => firestore.doc('privacyTestGates/' + profileId);
exports.loseCommitFixture = functions.https.onCall(async (data, context) => {
  const state = { profileId: data.profileId, sends: 0, accepted: 0 };
  return loss.run(state, async () => {
    try {
      return await transitionWithLoss(data, context);
    } finally {
      await gate(state.profileId).update({ sends: state.sends, accepted: state.accepted });
    }
  });
});
const witness = createAthletePrivacyReceiptWitness(deps);
const stamp = t => ({ seconds: t.seconds, nanoseconds: t.nanoseconds });
exports.witnessAthleteProfilePrivacyCommit = functions.runWith({ failurePolicy: true })
  .firestore.document('athleteProfiles/{profileId}').onUpdate(async change => {
    const { before, after } = change;
    const controls = gate(after.id);
    if (!(await controls.get()).data()?.holdWitness ||
        (after.data().mediaHold === true || before.data().privacy === after.data().privacy)) return witness(change);
    await controls.update({
      before: stamp(before.updateTime), after: stamp(after.updateTime),
      eventBytes: Buffer.byteLength(JSON.stringify([before.data(), after.data()]))
    });
    const until = Date.now() + 15000;
    while (!(await controls.get()).data()?.release && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if ((await controls.get()).data()?.release) await witness(change);
  });
