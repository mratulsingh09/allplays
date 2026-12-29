const FEES_PATH = 'platformConfig/fees';

function isPlainMap(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function getEnabledFeesVersion(snapshot) {
  if (!snapshot?.exists) return null;
  const data = snapshot.data();
  if (!isPlainMap(data) || Reflect.ownKeys(data).length !== 1
      || !Object.hasOwn(data, 'enabled') || data.enabled !== true) return null;
  const { seconds, nanoseconds } = snapshot.updateTime || {};
  if (!Number.isInteger(seconds) || seconds < -62135596800 || seconds > 253402300799
      || !Number.isInteger(nanoseconds) || nanoseconds < 0 || nanoseconds > 999999999) return null;
  return `${seconds}:${nanoseconds}`;
}

class FeesPolicyReadError extends Error {}

async function readFeesVersion(firestore) {
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 5000); });
    return await Promise.race([
      timeout,
      Promise.resolve().then(async () => getEnabledFeesVersion(await firestore.doc(FEES_PATH).get()))
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readFeesVersionInTransaction(firestore, transaction) {
  try {
    return getEnabledFeesVersion(await transaction.get(firestore.doc(FEES_PATH)));
  } catch (cause) {
    throw new FeesPolicyReadError('Unable to read platform fees policy.', { cause });
  }
}

function rawPriceCents(record) {
  if (!isPlainMap(record)) return NaN;
  if (!Object.hasOwn(record, 'feeAmountCents')) return 0;
  const raw = record.feeAmountCents;
  const amount = typeof raw === 'string' && /^[0-9]+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : NaN;
}

function classifyRegistrationPrice(form) {
  const base = rawPriceCents(form);
  if (Number.isNaN(base)) return 'invalid';
  let priced = base > 0;
  for (const key of ['registrationOptions', 'options']) {
    if (!Object.hasOwn(form, key)) continue;
    if (!Array.isArray(form[key])) return 'invalid';
    for (const option of form[key]) {
      const amount = rawPriceCents(option);
      if (Number.isNaN(amount)) return 'invalid';
      priced ||= amount > 0;
    }
  }
  return priced ? 'priced' : 'free';
}

module.exports = {
  getEnabledFeesVersion, readFeesVersion, readFeesVersionInTransaction, FeesPolicyReadError, classifyRegistrationPrice
};
