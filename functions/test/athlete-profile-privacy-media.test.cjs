const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prepareAthleteMedia } = require('../athlete-profile-privacy-media.cjs');

const prefix = 'athlete-profile-media/owner/profile/';
const name = prefix + 'test..png';
const generation = '9007199254740993';
const tokenKey = 'firebaseStorageDownloadTokens';
const url = (bucket, object = name, token = 'old') =>
  'https://firebasestorage.googleapis.com/v0/b/' + bucket + '/o/' +
  encodeURIComponent(object) + '?alt=media&token=' + token;
const error = code => ({ code, message: code });
const [unavailable, invalid, aborted] = ['unavailable', 'failed-precondition', 'aborted'].map(error);
const fault = code => Object.assign(new Error('synthetic private diagnostic'), { code });

function fixture() {
  const writes = [], lists = [], reads = [];
  function store(bucket) {
    const objects = new Map([name, prefix + 'removed', 'athlete-profile-media/owner/sibling/test..png']
      .map((name, i) => [name, { name, bucket, generation, metageneration: '1', size: '42',
        ...(i === 0 ? { metadata: { [tokenKey]: 'old,alternate', keep: 'yes' } } : {}) }]));
    const hooks = {};
    return {
      name: bucket, objects, hooks,
      async getFiles(options) {
        lists.push([bucket, options]);
        assert.deepEqual([options.prefix, options.autoPaginate, options.delimiter], [prefix, false, undefined]);
        const first = !options.pageToken, mid = options.pageToken === 'middle';
        const items = first ? [...objects.values()].filter(m => m.name.startsWith(prefix))
          : mid ? [] : [objects.get(name)].filter(Boolean);
        const nextPageToken = first ? 'middle' : mid ? 'last' : undefined;
        const page = [items.map(m => ({ name: m.name, metadata: structuredClone(m) })),
          nextPageToken ? { ...options, pageToken: nextPageToken } : null,
          { kind: 'storage#objects', ...(items.length ? { items: structuredClone(items) } : {}), nextPageToken }];
        return hooks.list ? hooks.list(page, options) : page;
      },
      file: object => ({
        async getMetadata() {
          reads.push([bucket, object]);
          const m = structuredClone(objects.get(object));
          return [hooks.read ? hooks.read(m) : m];
        },
        async setMetadata({ metadata }, conditions) {
          writes.push([bucket, object, conditions]);
          const m = objects.get(object);
          if (hooks.before) hooks.before(m);
          if (conditions.ifGenerationMatch !== m.generation || conditions.ifMetagenerationMatch !== m.metageneration) throw fault(412);
          m.metadata = metadata;
          m.metageneration = String(BigInt(m.metageneration) + 1n);
          return [structuredClone(hooks.patch ? hooks.patch(m) : m)];
        }
      })
    };
  }
  const primaryBucket = store('primary.test'), imageBucket = store('image.test');
  const roster = url(imageBucket.name, 'player-photos/roster.png');
  const clip = { url: url(primaryBucket.name, name, 'alternate'), startTime: 3 };
  const profile = { parentUserId: 'owner', athlete: {}, profilePhotoUrl: url(primaryBucket.name),
    profilePhoto: { storagePath: 'primary://' + name, width: 10 },
    clips: [{ storagePath: name }, { url: url(primaryBucket.name), previewUrl: clip.url },
      { url: 'https://example.test/video' }, { url: url(primaryBucket.name, 'team-videos/replay.mp4') }],
    seasons: [{ playerPhotoUrl: roster, gameClips: [clip, { url: '', startTime: 5 }] }],
    gameClips: [{ ...clip, storagePath: 'primary://' + name }, { url: '', startTime: 5 }] };
  const input = { uid: 'owner', profileId: 'profile', privacy: 'private', primaryBucket, imageBucket, profile };
  return { profile, primaryBucket, imageBucket, lists, reads, writes,
    prepare: options => prepareAthleteMedia({ ...input, ...options }) };
}
const current = async () => true;
const savedProfile = () => ({ parentUserId: 'owner', athlete: {}, seasons: [{}] });
function freeze(value) {
  if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(freeze);
  return value;
}

test('T1 validates trusted scope, finalized shape and distinct buckets before Storage', async () => {
  const f = fixture();
  for (const options of [{ uid: '' }, { uid: 'another' }, { profileId: 'bad/id' },
    { profileId: 'x'.repeat(129) }, { privacy: 'draft' }, { imageBucket: null },
    { imageBucket: f.primaryBucket }]) await assert.rejects(f.prepare(options), invalid);
  for (const fields of [{ id: 'other' }, { mediaUploadReservation: true }, { mediaUploadReservation: null },
    { athlete: [] }, { seasons: [] }, { seasons: [null] }, { clips: {} }, { profilePhoto: [] }, { profilePhotoUrl: 1 }])
    await assert.rejects(f.prepare({ profile: { ...f.profile, ...fields } }), invalid);
  assert.equal(f.lists.length, 0);
  await f.prepare({ profile: { ...savedProfile(), mediaUploadReservation: false } });
});

test('T2/T4 rotate distinct physical objects and refresh aliases without changing retained media', async () => {
  const f = fixture();
  const { normalizeAthleteProfileDraft, collectAthleteProfileMediaCleanupPaths } =
    await import('../../js/athlete-profile-utils.js');
  const original = freeze(f.profile);
  const { mediaPatch, recheck } = await (await f.prepare()).rotate(current);
  const saved = { ...original, ...mediaPatch };
  const fresh = (bucket, object = name) => {
    const tokens = bucket.objects.get(object).metadata[tokenKey];
    assert.ok(/^[a-f0-9-]{36}$/.test(tokens));
    return url(bucket.name, object, tokens);
  };
  const primary = fresh(f.primaryBucket);
  assert.ok(saved.profilePhotoUrl === primary && saved.profilePhoto.url === primary);
  assert.deepEqual([saved.profilePhoto.width, saved.profilePhotoPath], [10, 'primary://' + name]);
  assert.ok(saved.clips[0].url === fresh(f.imageBucket));
  assert.ok(saved.clips[1].url === primary && saved.clips[1].previewUrl === primary);
  assert.ok(!('previewUrl' in saved.clips[0]) && !('parentUserId' in mediaPatch));
  assert.ok(saved.clips[2] === original.clips[2] && saved.clips[3] === original.clips[3]);
  assert.ok(saved.gameClips[0].url === primary && saved.seasons[0].gameClips[0].url === primary);
  assert.ok(!('storagePath' in saved.seasons[0].gameClips[0]) && saved.gameClips[1] === original.gameClips[1]);
  assert.ok(saved.seasons[0].playerPhotoUrl === original.seasons[0].playerPhotoUrl);
  const normalized = normalizeAthleteProfileDraft(saved);
  assert.ok(normalized.profilePhoto.url === primary && normalized.clips[0].url === saved.clips[0].url);
  assert.deepEqual(collectAthleteProfileMediaCleanupPaths(original, normalized), []);
  assert.deepEqual(f.lists.map(([, options]) => options.pageToken), [undefined, 'middle', 'last', undefined, 'middle', 'last']);
  assert.deepEqual([f.writes.length, f.reads.length], [4, 8]);
  for (const bucket of [f.primaryBucket, f.imageBucket]) {
    fresh(bucket, prefix + 'removed');
    const { metadata, size } = bucket.objects.get(name);
    assert.deepEqual([metadata.keep, size], ['yes', '42']);
    assert.equal([...bucket.objects.values()].at(-1).metageneration, '1');
  }
  assert.equal(await recheck(), true);
});

test('T3 rejects invalid late aliases without writing', async () => {
  const f = fixture(), good = url(f.primaryBucket.name);
  for (const fields of [
    { url: good.replace('https:', 'http:') }, { url: good.replace('.com/', '.com:443/') },
    { url: good.replace('https://', 'https://user@') }, { url: good + '#extra' },
    { url: good + '&alt=media' }, { url: good.replace('alt=media&', '') },
    { url: good.replace('%2F', '%252F') }, { url: good.replace('%2F', '%zz') },
    { url: url('foreign.test') }, { url: url(f.primaryBucket.name, prefix + '../name') },
    { url: 'gs://primary.test/' + name }, { url: 'https://storage.googleapis.com/primary.test/file' },
    { url: good, storagePath: name }, { url: '', storagePath: prefix + 'missing' },
    { source: ' UPLOAD ', url: null }, { url: null, storagePath: 1 }
  ]) await assert.rejects(f.prepare({ profile: { ...f.profile, gameClips: undefined,
    seasons: [{}, { gameClips: [fields] }] } }), invalid);
  for (const patch of [
    { clips: [{ storagePath: name, previewUrl: good }] },
    { profilePhoto: { storagePath: name } },
    { gameClips: [{ storagePath: name }, { url: '' }] },
    { seasons: [{ ...f.profile.seasons[0], playerPhotoUrl: good }] }
  ]) await assert.rejects(f.prepare({ profile: { ...f.profile, ...patch } }), invalid);
  assert.equal(f.writes.length, 0);
});

test('T5 rejects incomplete or inconsistent inventories before rotation', async () => {
  for (const modify of [
    (_, o) => { if (o.pageToken === 'last') throw fault(); return _; },
    ([a, b]) => [a, b, {}], ([a, b, c]) => [a, b, { ...c, items: null }],
    ([a, b, c]) => [a, b, { ...c, prefixes: ['unexpected/'] }],
    ([a, b, c]) => [a, b, { ...c, nextPageToken: 'different' }],
    ([, b, c]) => [[], b, c],
    ([a, b, c], o) => o.pageToken === 'middle' ? [a, o, { ...c, nextPageToken: 'middle' }] : [a, b, c],
    ([a, b, c], o) => { if (o.pageToken === 'last') a[0].metadata.metageneration = c.items[0].metageneration = '2'; return [a, b, c]; }
  ]) {
    const f = fixture();
    f.imageBucket.hooks.list = modify;
    await assert.rejects(f.prepare(), unavailable);
    assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  f.imageBucket.hooks.read = m => ({ ...m, metageneration: '2' });
  await assert.rejects(f.prepare(), aborted);
  delete f.imageBucket.hooks.read;
  for (const b of [f.primaryBucket, f.imageBucket]) b.objects.clear();
  const empty = await f.prepare({ profile: savedProfile() });
  assert.deepEqual((await empty.rotate(current)).mediaPatch, {});
});

test('T6 exact true is awaited per write and both versions guard the patch', async () => {
  for (const fence of [undefined, () => 1, async () => { throw fault(); }]) {
    const f = fixture();
    await assert.rejects((await f.prepare()).rotate(fence), aborted);
    assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  const pending = Promise.withResolvers(), entered = Promise.withResolvers(), attempt = await f.prepare();
  let calls = 0;
  const rotation = attempt.rotate(() => ++calls === 1 ? true : (entered.resolve(), pending.promise));
  await entered.promise;
  await assert.rejects(attempt.rotate(current), aborted);
  pending.resolve(false);
  await assert.rejects(rotation, aborted);
  assert.equal(f.writes.length, 1);
  for (const field of ['generation', 'metageneration']) {
    const race = fixture();
    const attempt = await race.prepare();
    await assert.rejects(attempt.rotate(() => Boolean(race.primaryBucket.objects.get(name)[field] = '9007199254740995')), aborted);
    assert.deepEqual(race.writes[0][2], { ifGenerationMatch: generation, ifMetagenerationMatch: '1' });
    assert.equal(race.writes.length, 1);
  }
});

test('T7 no patch on uncertain writes or unconfirmed readback; fresh attempts recover', async () => {
  for (const fail of [
    b => { b.hooks.before = m => { if (m.name.endsWith('removed')) throw fault(); }; },
    b => { b.hooks.patch = m => { if (m.name.endsWith('removed')) throw fault(); return m; }; },
    b => { b.hooks.patch = m => { if (m.name.endsWith('removed')) m.metadata[tokenKey] += ',old'; return m; }; },
    b => { b.hooks.patch = m => m.name.endsWith('removed') ? { ...m, metageneration: '3' } : m; },
    b => { b.hooks.patch = m => { if (m.name.endsWith('removed')) m.metageneration = '1'; return m; }; },
    b => { b.hooks.read = m => { if (m.name.endsWith('removed') && m.metageneration === '2') throw fault(); return m; }; }
  ]) {
    const f = fixture(), attempt = await f.prepare();
    fail(f.primaryBucket);
    await assert.rejects(attempt.rotate(current), unavailable);
    await assert.rejects(attempt.rotate(current), aborted);
    assert.equal(f.writes.length, 2);
    for (const key of Object.keys(f.primaryBucket.hooks)) delete f.primaryBucket.hooks[key];
    assert.equal(await (await (await f.prepare()).rotate(current)).recheck(), true);
  }
});

test('T8 public validates every alias token, chooses one current token and never writes', async () => {
  const f = fixture();
  const { mediaPatch, recheck, rotate } = await f.prepare({ privacy: 'public' });
  assert.equal(rotate, undefined);
  assert.ok(mediaPatch.clips[1].previewUrl === mediaPatch.clips[1].url && mediaPatch.clips[0].url === url(f.imageBucket.name));
  assert.equal(await recheck(), true);
  f.profile.clips[1].previewUrl = url(f.primaryBucket.name, name, 'historical');
  await assert.rejects(f.prepare({ privacy: 'public' }), invalid);
  f.profile.clips[1].previewUrl = null;
  f.profile.clips[0].storagePath = prefix + 'removed';
  await assert.rejects(f.prepare({ privacy: 'public' }), invalid);
  assert.equal(f.writes.length, 0);
});

test('T9 commit recheck rejects additions, loss, new versions and incomplete pages', async () => {
  for (const change of [
    b => b.objects.set(prefix + 'new', { ...b.objects.get(name), name: prefix + 'new' }),
    b => b.objects.delete(name),
    b => { b.objects.get(name).generation = '9007199254740995'; },
    b => { b.objects.get(name).metageneration = '3'; },
    b => { b.hooks.list = (p, o) => { if (o.pageToken === 'last') throw fault(); return p; }; }
  ]) {
    const f = fixture(), result = await f.prepare({ privacy: 'public' });
    assert.equal(await result.recheck(), true);
    change(f.imageBucket);
    await assert.rejects(result.recheck(), { code: f.imageBucket.hooks.list ? 'unavailable' : 'aborted' });
    assert.equal(f.writes.length, 0);
  }
});

test('T10 installed SDK sends both string preconditions and reads back from transport', async () => {
  const { Storage } = require('@google-cloud/storage');
  const storage = new Storage({ projectId: 'demo-media' });
  let m = { bucket: 'primary.test', name, generation, metageneration: '1', metadata: { [tokenKey]: 'old' } };
  const calls = [];
  let reject = true;
  function bucket(bucketName) {
    const handle = storage.bucket(bucketName);
    handle.request = ({ uri, method, qs, json }, done) => {
      if (uri === '/o') {
        calls.push([bucketName, qs.pageToken]);
        assert.equal(qs.prefix, prefix);
        return done(null, { kind: 'storage#objects', ...(bucketName === m.bucket && (!qs.pageToken ?
          { nextPageToken: 'next' } : { items: [structuredClone(m)] })) });
      }
      calls.push(method || 'GET');
      if (method !== 'PATCH') return done(null, structuredClone(m));
      assert.deepEqual([qs.ifGenerationMatch, qs.ifMetagenerationMatch], [generation, '1']);
      if (reject) return done(fault(412));
      m = { ...m, metageneration: '2', metadata: json.metadata };
      return done(null, structuredClone(m));
    };
    return handle;
  }
  const prepare = () => prepareAthleteMedia({ primaryBucket: bucket('primary.test'), imageBucket: bucket('image.test'),
    profile: { ...savedProfile(), profilePhotoPath: 'primary://' + name },
    uid: 'owner', profileId: 'profile', privacy: 'private' });
  await assert.rejects((await prepare()).rotate(current), aborted);
  reject = false;
  const result = await (await prepare()).rotate(current);
  assert.ok(result.mediaPatch.profilePhotoUrl === url(m.bucket, name, m.metadata[tokenKey]));
  assert.deepEqual(calls.slice(-6), [['primary.test', undefined], ['primary.test', 'next'],
    ['image.test', undefined], 'GET', 'PATCH', 'GET']);
});

test('T11 isolated worker has no Functions registration or caller', () => {
  const { readFileSync } = require('node:fs');
  const entry = readFileSync(require.resolve('../index.js'), 'utf8');
  assert.doesNotMatch(entry, /athlete-profile-privacy-media|prepareAthleteMedia/);
  assert.deepEqual(Object.keys(require('../athlete-profile-privacy-media.cjs')), ['prepareAthleteMedia']);
});
