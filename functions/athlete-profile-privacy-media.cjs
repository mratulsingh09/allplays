const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const tokenField = 'firebaseStorageDownloadTokens';
const firebaseHost = 'firebasestorage.googleapis.com';
const firebaseBase = 'https://' + firebaseHost;
const primaryPath = 'primary://';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const invalid = () => fail('failed-precondition');
const incomplete = () => fail('unavailable');
const conflict = () => fail('aborted');
const map = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 128 &&
  value.isWellFormed() && value === value.trim() && !/[\\/%?#\s\x00-\x1f\x7f]|^\.{1,2}$/.test(value);
const bucketName = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(value);
const decimal = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const token = value => typeof value === 'string' && /^[A-Za-z0-9._~-]+$/.test(value);
const key = (bucket, name) => bucket + '/' + name;

function text(value) {
  if (value == null) return '';
  if (typeof value !== 'string') invalid();
  return value.trim();
}

function rows(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !Array.from(value).every(map)) invalid();
  return value;
}

function scoped(prefix, name) {
  if (typeof name !== 'string' || !name.startsWith(prefix)) return false;
  const filename = name.slice(prefix.length);
  return /^[\w.-]+$/.test(filename) && filename !== '.' && filename !== '..';
}

function decode(value) {
  try { return decodeURIComponent(value); } catch { invalid(); }
}

// Inspect the original path, not URL.pathname (which can normalize dot segments).
function storageUrl(value, buckets, allowed) {
  let parsed;
  try { parsed = new URL(value); } catch { invalid(); }
  if (!['http:', 'https:'].includes(parsed.protocol)) invalid();
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (host !== firebaseHost) {
    if (/(^|\.)((?:storage|storage\.mtls|content-storage|firebasestorage)\.googleapis\.com|firebasestorage\.app|storage\.cloud\.google\.com|appspot\.com)$/.test(host) ||
        /^\/v0\/b\/[^/]+\/o(?:\/|$)/.test(parsed.pathname) ||
        (host === 'www.googleapis.com' && /^\/(?:download\/)?storage\//.test(parsed.pathname))) invalid();
    return null;
  }
  const match = /^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([a-z0-9._-]+)\/o\/([^/?#\\\s]+)\?([^#\s]+)$/.exec(value);
  if (!match || !buckets.includes(match[1])) invalid();
  const [, bucket, encoded, query] = match;
  const name = decode(encoded);
  const pairs = query.split('&').map(pair => pair.split('='));
  if (pairs.length !== 2 || pairs.some(pair => pair.length !== 2)) invalid();
  const params = Object.fromEntries(pairs.map(pair => pair.map(decode)));
  if (!Object.hasOwn(params, 'alt') || !Object.hasOwn(params, 'token') ||
      params.alt !== 'media' || !token(params.token)) invalid();
  if (!name.includes('/') || /[%\\?#\x00-\x1f\x7f]/.test(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..')) invalid();
  if (name.startsWith('athlete-profile-media/')) return { bucket, name, token: params.token };
  if (!allowed.test(name)) invalid();
  return null;
}

// Collect all aliases (including absent-vs-invalid legacy shapes) before talking to Storage.
function planAliases(profile, prefix, buckets) {
  const refs = new Map();
  const roster = /^(?:profile-photos|player-photos)\//;
  const sharedMedia = /^(?:profile-photos|player-photos|team-videos|game-clips)\//;
  const path = value => value.startsWith(primaryPath)
    ? { bucket: buckets[0], name: value.slice(primaryPath.length) } : { bucket: buckets[1], name: value };
  function alias(paths, urls, allowed, upload = false) {
    const parsed = urls.filter(Boolean).map(value => storageUrl(value, buckets, allowed));
    const candidates = [...paths.filter(Boolean).map(path), ...parsed.filter(Boolean)];
    if (!candidates.length) return upload ? invalid() : null;
    const object = candidates[0], identity = key(object.bucket, object.name);
    if (parsed.includes(null) || !scoped(prefix, object.name) ||
        candidates.some(item => key(item.bucket, item.name) !== identity)) invalid();
    if (!refs.has(identity)) refs.set(identity, new Set());
    for (const item of parsed) refs.get(identity).add(item.token);
    return identity;
  }
  function clips(value, intentional) {
    return rows(value).map(clip => {
      const preview = intentional && Object.hasOwn(clip, 'previewUrl');
      const identity = alias([text(clip.storagePath)], [text(clip.url), preview ? text(clip.previewUrl) : ''],
        sharedMedia, text(clip.source).toLowerCase() === 'upload');
      return { clip: identity ? { ...clip } : clip, identity, preview };
    });
  }
  const nested = profile.profilePhoto;
  if (nested != null && !map(nested)) invalid();
  const photo = alias([text(profile.profilePhotoPath), text(nested?.storagePath)],
    [text(profile.profilePhotoUrl), text(nested?.url)], roster);
  const nestedPhoto = nested && { ...nested };
  if (alias([], [text(profile.playerPhotoUrl)], roster)) invalid();
  const intentional = clips(profile.clips, true);
  const flat = clips(profile.gameClips, false);
  const seasons = rows(profile.seasons).map(season => {
    if (alias([], [text(season.playerPhotoUrl)], roster)) invalid();
    return { season, mirror: clips(season.gameClips, false) };
  });
  const positions = entries => entries.flatMap(({ identity }, index) => identity ? [[index, identity]] : []);
  if (profile.gameClips !== undefined && seasons.some(({ season }) => season.gameClips !== undefined) &&
      !isDeepStrictEqual(positions(flat), positions(seasons.flatMap(({ mirror }) => mirror)))) invalid();
  return { refs, patch(links) {
    const patch = {};
    const refresh = (entries, intentional) => entries.map(({ clip, identity, preview }) => {
      if (!identity) return clip;
      const { url, storagePath } = links.get(identity);
      return { ...clip, url, ...(preview ? { previewUrl: url } : {}), ...(intentional ? { storagePath } : {}) };
    });
    const changed = entries => entries.some(entry => entry.identity);
    if (photo) {
      const link = links.get(photo);
      patch.profilePhotoUrl = link.url;
      patch.profilePhotoPath = link.storagePath;
      if (nestedPhoto) patch.profilePhoto = { ...nestedPhoto, ...link };
    }
    if (changed(intentional)) patch.clips = refresh(intentional, true);
    if (changed(flat)) patch.gameClips = refresh(flat);
    if (seasons.some(({ mirror }) => changed(mirror))) patch.seasons = seasons.map(({ season, mirror }) =>
      changed(mirror) ? { ...season, gameClips: refresh(mirror) } : season);
    return patch;
  } };
}

async function storeCall(operation, versionSensitive = false) {
  try { return await operation(); } catch (error) {
    if (versionSensitive && [404, 412, '404', '412'].includes(error?.code)) conflict();
    incomplete();
  }
}

function version(record, bucket, name) {
  if (record?.bucket !== bucket || record?.name !== name ||
      !decimal(record.generation) || !decimal(record.metageneration)) incomplete();
  return { generation: record.generation, metageneration: record.metageneration };
}

async function readObject(bucket, name) {
  const response = await storeCall(() => bucket.file(name).getMetadata(), true);
  const record = response?.[0];
  const metadata = record?.metadata;
  if (metadata !== undefined && (!map(metadata) || Object.values(metadata).some(value => typeof value !== 'string'))) incomplete();
  return { ...version(record, bucket.name, name), metadata: { ...metadata } };
}

async function inventory(buckets, prefix) {
  const objects = new Map();
  for (const bucket of buckets) {
    const seen = new Set();
    let pageToken;
    do {
      const query = { prefix, autoPaginate: false, ...(pageToken ? { pageToken } : {}) };
      const response = await storeCall(() => bucket.getFiles(query));
      const [files, next, raw] = Array.isArray(response) ? response : [];
      const items = raw?.items === undefined ? [] : raw.items;
      if (raw?.kind !== 'storage#objects' || (raw.prefixes !== undefined &&
          (!Array.isArray(raw.prefixes) || raw.prefixes.length > 0)) ||
          !Array.isArray(items) || !Array.isArray(files) || files.length !== items.length) incomplete();
      for (const [index, item] of items.entries()) {
        const name = item?.name, file = files[index];
        if (!scoped(prefix, name) || file?.name !== name) incomplete();
        const listed = version(item, bucket.name, name);
        if (!isDeepStrictEqual(listed, version(file.metadata, bucket.name, name))) incomplete();
        const identity = key(bucket.name, name);
        if (objects.has(identity) && !isDeepStrictEqual(objects.get(identity).listed, listed)) incomplete();
        objects.set(identity, { bucket, name, listed });
      }
      pageToken = raw.nextPageToken;
      // The paginator strips autoPaginate before sending the request.
      if (pageToken === undefined ? next != null : typeof pageToken !== 'string' || !pageToken.trim() ||
          seen.has(pageToken) || !isDeepStrictEqual({ autoPaginate: false, ...next }, { ...query, pageToken })) incomplete();
      seen.add(pageToken);
    } while (pageToken);
  }
  for (const object of objects.values()) {
    const { bucket, name, listed } = object;
    const { metadata, ...live } = await readObject(bucket, name);
    if (!isDeepStrictEqual(listed, live)) conflict();
    object.metadata = metadata;
  }
  return objects;
}

async function prepareAthleteMedia({ primaryBucket, imageBucket, uid, profileId, profile, privacy } = {}) {
  const buckets = [primaryBucket, imageBucket];
  if (!['private', 'public'].includes(privacy) || !id(uid) || !id(profileId) ||
      !buckets.every(bucket => bucketName(bucket?.name) && typeof bucket.file === 'function' &&
        typeof bucket.getFiles === 'function') || primaryBucket.name === imageBucket.name ||
      !map(profile) || profile.parentUserId !== uid || (profile.id !== undefined && profile.id !== profileId) ||
      ![undefined, false].includes(profile.mediaUploadReservation) || !map(profile.athlete) ||
      !rows(profile.seasons).length) invalid();
  const prefix = 'athlete-profile-media/' + uid + '/' + profileId + '/';
  const aliases = planAliases(profile, prefix, buckets.map(bucket => bucket.name));
  const objects = await inventory(buckets, prefix);
  for (const identity of aliases.refs.keys()) if (!objects.has(identity)) invalid();

  // A recheck is required before commit, but it cannot lock the inventory or the profile.
  function result(links) {
    let invalidated = false;
    return { mediaPatch: aliases.patch(links), async recheck() {
      if (invalidated) conflict();
      try {
        const live = await inventory(buckets, prefix);
        if (live.size !== objects.size || [...objects].some(([identity, prior]) =>
          !isDeepStrictEqual(live.get(identity)?.listed, prior.listed))) conflict();
        if (invalidated) conflict();
        return true;
      } catch (error) {
        invalidated = true;
        throw error;
      }
    } };
  }
  function link({ bucket, name }, downloadToken) {
    return { url: firebaseBase + '/v0/b/' + bucket.name + '/o/' + encodeURIComponent(name) +
      '?alt=media&token=' + encodeURIComponent(downloadToken),
      storagePath: (bucket === primaryBucket ? primaryPath : '') + name };
  }
  if (privacy === 'public') {
    const links = new Map();
    for (const [identity, supplied] of aliases.refs) {
      const object = objects.get(identity);
      const tokens = (object.metadata[tokenField] || '').split(',').map(value => value.trim()).filter(token);
      if (!tokens.length || [...supplied].some(value => !tokens.includes(value))) invalid();
      links.set(identity, link(object, tokens[0]));
    }
    return result(links);
  }
  let consumed = false;
  return { async rotate(assertCurrent) {
    if (consumed) conflict();
    consumed = true;
    if (typeof assertCurrent !== 'function') conflict();
    const links = new Map();
    for (const [identity, object] of objects) {
      const { bucket, name, listed } = object;
      const fresh = randomUUID(), metadata = { ...object.metadata, [tokenField]: fresh };
      let current;
      try { current = await assertCurrent(); } catch { conflict(); }
      if (current !== true) conflict();
      const ack = await storeCall(() => bucket.file(name).setMetadata({ metadata: { ...metadata } }, {
        ifGenerationMatch: listed.generation, ifMetagenerationMatch: listed.metageneration
      }), true);
      const patched = version(ack?.[0], bucket.name, name);
      const { metadata: confirmed, ...live } = await readObject(bucket, name);
      if (!isDeepStrictEqual(live, patched) || live.generation !== listed.generation ||
          BigInt(live.metageneration) <= BigInt(listed.metageneration) ||
          !isDeepStrictEqual(confirmed, metadata)) incomplete();
      object.listed = live;
      if (aliases.refs.has(identity)) links.set(identity, link(object, fresh));
    }
    return result(links);
  } };
}

module.exports = { prepareAthleteMedia };
