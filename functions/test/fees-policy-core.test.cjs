const assert = require('node:assert/strict');
const test = require('node:test');
const {
  getEnabledFeesVersion, readFeesVersion, readFeesVersionInTransaction, FeesPolicyReadError, classifyRegistrationPrice
} = require('../fees-policy-core.cjs');
const vectors = require('./registration-price-vectors.json');

const validTime = { seconds: 1000, nanoseconds: 1 };
const snap = (data, updateTime = validTime) => ({ exists: true, data: () => data, updateTime });

test('accepts only exact true and valid full-precision timestamp metadata', () => {
  assert.equal(getEnabledFeesVersion(snap({ enabled: true })), '1000:1');
  assert.equal(getEnabledFeesVersion(snap({ enabled: true }, { ...validTime, nanoseconds: 2 })), '1000:2');
  for (const data of [null, [], {}, { enabled: false }, { enabled: 'true' }, { enabled: 1 },
    { enabled: true, extra: false }, Object.create({ enabled: true })]) {
    assert.equal(getEnabledFeesVersion(snap(data)), null);
  }
  for (const time of [null, {}, { toMillis: () => 1000000 },
    ...[-62135596801, 253402300800, 0.5, '1000'].map(seconds => ({ ...validTime, seconds })),
    ...[-1, 1000000000, 0.5, '1'].map(nanoseconds => ({ ...validTime, nanoseconds }))]) {
    assert.equal(getEnabledFeesVersion(snap({ enabled: true }, time)), null);
  }
  assert.equal(getEnabledFeesVersion({ exists: false }), null);
});

test('each reader checks the exact path anew and only transaction read failures propagate', async () => {
  let current = snap({ enabled: true });
  let directReads = 0;
  let transactionReads = 0;
  const failure = new Error('unreadable');
  const read = () => {
    if (current === failure) throw failure;
    return current;
  };
  const ref = { get() { directReads++; return read(); } };
  const firestore = { doc(path) { assert.equal(path, 'platformConfig/fees'); return ref; } };
  const transaction = { get(value) { assert.equal(value, ref); transactionReads++; return read(); } };
  for (const [next, expected] of [[current, '1000:1'], [{ exists: false }, null],
    [snap({ enabled: false }), null], [snap({ enabled: true, other: true }), null],
    [snap({ enabled: true }, { ...validTime, nanoseconds: 2 }), '1000:2']]) {
    current = next;
    assert.equal(await readFeesVersion(firestore), expected);
    assert.equal(await readFeesVersionInTransaction(firestore, transaction), expected);
  }
  current = failure;
  assert.equal(await readFeesVersion(firestore), null);
  await assert.rejects(readFeesVersionInTransaction(firestore, transaction),
    error => error instanceof FeesPolicyReadError && error.cause === failure);
  assert.equal(directReads, 6);
  assert.equal(transactionReads, 6);
});

test('standalone checks time out at five seconds and ignore late success and rejection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const shouldReject of [false, true]) {
    let resolveRead, rejectRead, settled = false;
    const late = new Promise((resolve, reject) => { resolveRead = resolve; rejectRead = reject; });
    const firestore = { doc: () => ({ get: () => late }) };
    const result = readFeesVersion(firestore).then(value => { settled = true; return value; });
    t.mock.timers.tick(4999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    assert.equal(await result, null);
    if (shouldReject) rejectRead(new Error('late rejection'));
    else resolveRead(snap({ enabled: true }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await result, null);
    assert.equal(await readFeesVersion({ doc: () => ({ get: () => ({ exists: false }) }) }), null);
  }
});

test('classifies shared raw vectors before normalization without modifying them', () => {
  for (const { form, expected } of vectors) {
    const original = structuredClone(form);
    assert.equal(classifyRegistrationPrice(form), expected, JSON.stringify(form));
    assert.deepEqual(form, original);
  }
});
