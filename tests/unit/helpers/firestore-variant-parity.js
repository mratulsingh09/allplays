import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { compactFirestoreRules } from '../../../scripts/compact-firestore-rules.mjs';
import { buildCertificateDefaultsCompatibilityRules } from '../../../scripts/build-certificate-defaults-compat-rules.mjs';
import { createScope, dispatch, launchLocal, loadBound, localToken, openLocal, receipt, uploadRules, validate } from './firestore-loopback-transport.js';

const scenarios = {
    normal: ['raw', 'final', 'compatibility', 'raw'],
    induced: ['raw', 'final', 'raw'],
    faults: ['raw', 'raw']
};
const faults = ['collision', 'owner-first', 'auth-timeout', 'headers-timeout', 'caller-timeout',
    'clone-timeout', 'stale-version', 'unrelated-descendant', 'combined-primary-and-cleanup-failure'];
let cached;
function inputs(raw) {
    if (cached?.raw !== raw) cached = Object.freeze({ raw, final: compactFirestoreRules(raw),
        compatibility: compactFirestoreRules(buildCertificateDefaultsCompatibilityRules(raw)) });
    return cached;
}
const fingerprint = source => ({ bytes: Buffer.byteLength(source), hash: hash('sha256', source) });
const bound = 64 * 1024;

// Every scope contributes one ordered record, including verification, cleanup and re-entry.
// Columns: case, actor.step, status, public, verdict, SDK calls, REST sends, diagnostic.
function summary(scenario, uploads, rows) {
    const sum = i => rows.reduce((total, row) => total + row[i], 0);
    const core = ['owner.create', 'owner.present', 'owner.missing', 'owner.ordered',
        'peer.get', 'peer.update', 'owner.update', 'owner.local'];
    return { scenario, uploads, rows, sdk: sum(5), sends: sum(6),
        core: scenario === 'normal' ? rows.filter(r => core.includes(r[1])).length : 0,
        faults: scenario === 'faults' ? rows.filter(r => r[1] === 'peer.setup').map(r => r[0]) : [],
        cleanup: rows.filter(r => r[1].startsWith('delete.') && r[4] === 'success').length,
        recovery: rows.filter(r => r[0] === 'restore' && r[1] !== 'rules.put').length };
}
export function expectedReport(scenario, raw) {
    assert(Object.hasOwn(scenarios, scenario));
    const sources = inputs(raw), rows = [];
    let phase;
    function rest(step, status = 200, verdict = 'success', diagnostic = '-', result = 'ok', sends = 1) {
        rows.push([phase, step, status, result, verdict, 0, sends, diagnostic]);
    }
    const read = (step, calls = 1, status = 'present') => rows.push([phase, step, status, 'ok', 'success', calls, 0, '-']);
    const inspect = (n = 2) => read('observer.check', n, 'verified');
    const denied = step => rows.push([phase, step, 'permission-denied', 'failed', 'failed', 1, 0, 'get']);
    const refuse = () => rest('peer.update', 403, 'denied', 'update', 'failed');
    const change = () => { rest('owner.update'); rest('version.a'); inspect(); read('owner.reread'); };
    const remove = key => { rest('delete.' + key); read('observer.absent', 1, 'absent'); };
    const put = key => { phase = key; rest('rules.put', 'uploaded'); };
    function setup() {
        rest('peer.setup'); rest('version.profile');
        rest('owner.create'); rest('version.a'); rest('version.b'); inspect(3);
    }
    function cleanup(unknown = false) {
        remove('profile');
        if (!unknown) remove('a');
        remove('b');
    }
    if (scenario === 'normal') {
        for (const variant of ['raw', 'final', 'compatibility']) {
            put(variant); setup();
            read('owner.present'); read('owner.missing', 1, 'absent'); read('owner.ordered'); denied('peer.get');
            refuse(); inspect(); change();
            rest('owner.local', 'local', 'local', '-', 'failed', 0); inspect();
            if (variant !== 'compatibility') cleanup();
        }
    } else if (scenario === 'induced') {
        put('raw'); setup(); put('final');
    } else {
        put('raw');
        for (phase of ['collision', 'owner-first', 'auth-timeout', 'headers-timeout', 'caller-timeout',
            'clone-timeout', 'stale-version', 'unrelated-descendant', 'combined-primary-and-cleanup-failure']) {
            setup();
            if (phase === 'collision') {
                rest('owner.collision', 409, 'http', 'conflict', 'failed'); inspect(3); cleanup();
            } else if (phase === 'owner-first') {
                change(); refuse(); inspect(); cleanup();
            } else if (phase.endsWith('-timeout')) {
                const sent = ['caller-timeout', 'clone-timeout'].includes(phase);
                rest('owner.timeout', sent ? 200 : 'local', sent ? 'uncertain' : 'local', 'expired',
                    phase === 'clone-timeout' ? 'ok' : 'failed', +sent);
                inspect(); cleanup(sent);
                if (sent) inspect();
            } else if (phase === 'unrelated-descendant') {
                rest('keeper.create'); rest('version.history'); read('keeper.legacy');
                rows.push([phase, 'observer.interrupt', 'interrupted', 'failed', 'failed', 1, 0, 'expired']);
                inspect(1); cleanup(); inspect(2); remove('history');
            } else {
                change(); remove('profile'); rest('delete.a', 400, 'http', 'stale'); remove('b');
                inspect(); remove('a');
            }
        }
    }
    put('restore');
    if (scenario !== 'faults') {
        for (const pass of [1, 2]) { read('owner.restore' + pass); denied('peer.restore' + pass); }
        phase = 'cleanup'; cleanup();
    }
    return summary(scenario, scenarios[scenario].map(key => fingerprint(sources[key])), rows);
}

export async function launchParity(scenario, env, raw, { start = spawn, timeout = 180000 } = {}) {
    const expected = JSON.stringify(expectedReport(scenario, raw));
    let pipe, bytes = 0, eof = false, failed = false;
    const chunks = [];
    const data = chunk => {
        bytes += chunk.length;
        if (bytes <= bound) chunks.push(chunk);
        else failed = true;
    };
    const end = () => { eof = true; };
    const error = () => { failed = true; };
    try {
        await launchLocal(import.meta.filename, scenario, env, { timeout, spawn(bin, args, options) {
            const child = start(bin, args, { ...options, stdio: [...options.stdio, 'pipe'] });
            pipe = child.stdio[3];
            pipe?.on('data', data).once('end', end).once('error', error);
            return child;
        } });
        // Child close follows stream closure. Canonical bytes reject duplicates and trailing output too.
        if (failed || !eof || !Buffer.concat(chunks).equals(Buffer.from(expected))) throw Error('Invalid parity report');
        return JSON.parse(Buffer.concat(chunks).toString());
    } finally {
        pipe?.off('data', data).off('end', end).off('error', error);
    }
}

const base = 'projects/demo-allplays/databases/(default)/documents';
const url = 'https://firestore.googleapis.com/v1/' + base;
const transport = channel('undici:client:sendHeaders');
const { createMockUserToken } = createRequire(import.meta.url)('@firebase/util');
const sentStages = ['send', 'wire', 'caller', 'callerGate', 'clone', 'cloneGate'];
const success = keys => Object.fromEntries(keys.map(k => [k, 'ok']));
const expired = Error('observer interrupted');
const stale = Error('stale cleanup');
const sentinel = Error('induced');
const deferred = () => Promise.withResolvers();

function checkBinding(s, uid, verified) {
    const claims = verified ? { email_verified: true } : {};
    assert(Object.isFrozen(s.plan) && s.actor === uid && s.plan.verifiedFixture === verified);
    if (verified) assert.throws(() => s.add('other'));
    const [ctx] = s.env.contexts;
    assert(isDeepStrictEqual(ctx.authToken, { ...claims, sub: uid, user_id: uid }));
    const token = createMockUserToken({ sub: uid, ...claims }, 'demo-allplays');
    assert(localToken(s) === token);
    const hold = s.hold;
    s.hold = (key, value, stage) => {
        if (key === 'auth') assert(value === token);
        if (key === 'headers') assert(value.Authorization === 'Bearer ' + token);
        return hold(key, value, stage);
    };
}

function diagnostic(s, error, phase) {
    const sdk = error?.code === 'permission-denied';
    if (!sdk && !s.clone?.error) return '-';
    const message = sdk ? error.message : s.clone.error.message;
    assert(typeof message === 'string' && message.length < 1024 && !/limit|exhaust|maximum/i.test(message));
    if (s.status === 409 || s.status === 400) {
        const conflict = s.status === 409;
        assert.equal(s.clone.error.status, conflict ? 'ALREADY_EXISTS' : 'FAILED_PRECONDITION');
        if (conflict) {
            assert(/^entity already exists: \w+\[\w+=\w+~demo-allplays, path=/.test(message));
            assert(message.endsWith('/' + s.plan.writes[0].path + ']'));
        } else assert(/^the stored version \(\d+\) does not match the \w+ \w+ version \(\d+\)$/.test(message));
        return conflict ? 'conflict' : 'stale';
    }
    if (!sdk) assert(s.status === 403 && s.clone.error.status === 'PERMISSION_DENIED');
    // Allow only the emulator's known alternate-grant traces. Locations move with the source.
    const compact = phase === 'final' || phase === 'compatibility';
    const evaluation = op => "evaluation error at L for '" + op + "' @ L";
    const deny = op => "false for '" + op + "' @ L";
    const operation = sdk ? 'get' : 'update';
    const trace = sdk ? [] : [evaluation('create')];
    if (!sdk && !compact) trace.push(deny('create'));
    trace.push(evaluation(operation), deny(operation));
    if (!compact) trace.push(deny(operation), deny(operation));
    assert(message.trim().replace(/L\d+(?::\d+)?/g, 'L') === trace.join(', '));
    return operation;
}

function runner(endpoint, expected) {
    let recover, restoring = false, current, unsafe = false, stopped = false, phase, calls;
    let emergency = false;
    const rows = [], uploads = [];
    const onSend = ({ request }) => {
        if (!current || request.origin !== 'http://' + endpoint) { stopped = true; return; }
        current.wire.push([request.method, request.path]);
    };
    transport.subscribe(onSend);

    async function operation(uid, step, plan, fn, { gate, release, verified = true, timeout } = {}) {
        assert(!unsafe && !stopped && !current);
        const spec = { ...plan, verifiedFixture: verified };
        const s = current = restoring ? recover(uid, spec) : createScope(endpoint, uid, spec, gate);
        s.wire = [];
        calls = 0;
        try {
            // openLocal drains on setup failure. Never substitute an older recovery factory.
            unsafe = true;
            await openLocal(s);
            const action = s.run(async () => {
                checkBinding(s, uid, verified);
                return fn(s);
            });
            const [settled, drained] = await Promise.allSettled([action, s.drain()]);
            assert.equal(drained.status, 'fulfilled');
            const { primary, verdict, ok } = drained.value;
            const observer = step.startsWith('observer.');
            const teardown = ['terminate0', 'delete0', 'cleanup'];
            if (observer) teardown.push('observerTerminate', 'observerDelete');
            assert(!stopped && !drained.value.teardownFailed && !s.pending.size && teardown.every(k => s.out[k] === 'ok'));
            if (!restoring) { recover = drained.value.recover; assert(recover); }
            unsafe = false;
            const isPut = step === 'rules.put';
            const native = plan.writes && !plan.writes[0].version && step !== 'owner.local';
            const stages = [...teardown, 'public'];
            if (native) stages.push('auth', 'headers', 'work');
            if (timeout) stages.push('trip');
            if (s.sends && !isPut) stages.push(...sentStages);
            if (s.legacy) stages.push('sdk');
            const outcomes = success(stages);
            const refusal = native && [403, 409].includes(s.status);
            const interruption = step === 'observer.interrupt';
            const denied = settled.reason?.code === 'permission-denied';
            const local = step === 'owner.local';
            if (interruption) outcomes.observerRead = 'failed';
            if (refusal || (timeout && !s.sends)) outcomes.work = 'failed';
            if (refusal || denied || local || interruption || (timeout && timeout !== 'clone')) outcomes.public = 'failed';
            assert.deepEqual(s.out, outcomes);
            assert.equal(primary, timeout || interruption ? 'expired' : refusal ? 'work' : outcomes.public === 'failed' ? 'public' : undefined);
            assert.equal(ok, verdict === 'success' && !primary);
            if (interruption) assert.equal(settled.reason, expired);
            if (timeout) {
                assert(s.signal.aborted && (!s.sends || s.wireSignal.aborted));
                assert.equal(!!settled.reason?.commitStateUnknown, timeout === 'caller');
            }
            if (local) {
                assert(!s.wireSignal);
                assert.equal(settled.reason?.message, 'Local verification failed');
            }
            if (refusal) assert(!settled.reason?.commitStateUnknown && !s.clone.writeResults);
            const path = isPut ? '/emulator/v1/projects/demo-allplays:securityRules' :
                '/v1/' + base + (plan.method === 'GET' ? '/' + plan.path : ':commit');
            assert.deepEqual(s.wire, s.sends ? [[isPut ? 'PUT' : plan.method, path]] : []);
            assert.equal(s.wire.length, s.sends);
            const status = isPut && ok ? 'uploaded' : s.status ?? (denied ? settled.reason.code :
                interruption ? 'interrupted' : s.readStatus ?? 'local');
            const diag = timeout || interruption ? 'expired' : diagnostic(s, settled.reason, phase);
            const row = [phase, step, status, s.out.public, verdict, calls, s.wire.length, diag];
            rows.push(row);
            if (!emergency) assert.deepEqual(row, expected.rows[rows.length - 1]);
            else assert(ok && (isPut || step.startsWith('delete.') || step === 'observer.absent'));
            if (s.sends && !isPut) assert.deepEqual(s.clone, s.caller);
            return isPut ? settled.value : s.clone;
        } finally {
            release?.();
            current = undefined;
        }
    }

    async function put(key, content) {
        phase = key;
        // Exercise the default, unverified binding before creating any verified actors.
        const result = await operation('loader', 'rules.put', {}, s => uploadRules(s, content), { verified: restoring });
        assert.deepEqual(result, fingerprint(content));
        uploads.push(result);
        if (!emergency) assert.deepEqual(result, expected.uploads[uploads.length - 1]);
    }
    return {
        operation, put, rows, uploads,
        start(key) { phase = key; },
        read(s, fn) { s.live(); assert(s === current); calls++; return fn(); },
        failed() { emergency = true; },
        restore() { assert(!unsafe && !stopped && !current && recover); restoring = true; },
        cancel() { stopped = true; current?.expire(); },
        safe() { return !unsafe && !stopped; },
        close() { transport.unsubscribe(onSend); }
    };
}

function fresh(snap) {
    assert(snap.metadata.fromCache === false && snap.metadata.hasPendingWrites === false);
}
function exact(snap, path, data) {
    fresh(snap);
    assert.equal(snap.ref.path, path);
    assert.equal(snap.exists(), data !== undefined);
    assert.deepEqual(snap.data(), data);
}

// The SDK drops the temporary context immediately after the callback, without joining app.delete().
async function observe(run, s, records, interrupt) {
    let deletion, restore;
    try {
        await s.env.withSecurityRulesDisabled(async ctx => {
            const db = ctx.firestore(), app = db.app, original = app.delete;
            let termination;
            const stop = () => termination ??= s.track('observerTerminate', Promise.resolve().then(() => db.terminate()));
            const gate = deferred();
            const abort = () => { stop(); gate.resolve(); };
            s.signal.addEventListener('abort', abort, { once: true });
            const prior = Object.getOwnPropertyDescriptor(app, 'delete');
            restore = () => prior ? Object.defineProperty(app, 'delete', prior) : delete app.delete;
            app.delete = () => {
                assert(!deletion);
                return deletion = s.track('observerDelete', original.call(app));
            };
            try {
                const f = db._delegate;
                assert(f._settings.host === s.endpoint && f._settings.ssl === false && f._databaseId.projectId === 'demo-allplays');
                for (const [path, data] of records) {
                    const ref = s.sdk.doc(f, path);
                    const pending = run.read(s, () => s.sdk.getDocFromServer(ref));
                    if (interrupt) {
                        const entered = deferred();
                        const held = s.track('observerRead', pending.then(async snap => {
                            exact(snap, path, data);
                            entered.resolve();
                            await gate.promise;
                            throw expired;
                        }));
                        await Promise.race([entered.promise, held]);
                        assert(s.pending.has(held));
                        s.expire();
                        assert(termination && s.signal.aborted);
                        assert.throws(() => s.live());
                        await held;
                    }
                    exact(await pending, path, data);
                }
            } finally {
                s.signal.removeEventListener('abort', abort);
                await stop();
            }
        });
        s.readStatus = records.every(([, data]) => data === undefined) ? 'absent' : 'verified';
    } finally {
        try { assert(deletion); await deletion; } finally { restore?.(); }
    }
}

const yes = { booleanValue: true }, no = { booleanValue: false };
const fields = { schedule: no, n: { integerValue: '0' }, txt: { stringValue: '' },
    nil: { nullValue: null }, at: { timestampValue: '1970-01-01T00:00:01.000Z' } };
const stored = { ...fields, at: { timestampValue: '1970-01-01T00:00:01Z' } };
const prefs = { liveChat: false, mentions: true, liveScore: false, gameDay: false, schedule: false,
    rsvp: true, fees: true, practice: false, access: true, rideshare: true, media: false, awards: false, officiating: false };
const history = { schedule: 'true', rsvp: null, fees: 0, practice: true };
const headers = s => ({ Authorization: 'Bearer ' + localToken(s), 'Content-Type': 'application/json' });
const post = writes => ({ method: 'POST', writes });
const native = (path, data, createOnly = true) => ({ pathSegments: path.split('/'), data, createOnly });
const create = (path, fields) => ({ path, fields, create: true });

function fixture(run) {
    const owner = randomUUID(), peer = randomUUID(), journal = new Map(), keeper = new Map();
    const root = 'users/' + owner + '/notificationPreferences';
    const paths = { profile: 'users/' + peer, a: root + '/a', b: root + '/b', c: root + '/c',
        history: 'users/' + peer + '/notificationPreferences/history' };
    const actor = key => ['profile', 'history'].includes(key) ? peer : owner;
    const data = { profile: { isAdmin: false }, b: { schedule: true }, history };
    const { operation } = run;
    function inspect(keys, step = 'observer.check') {
        return operation(owner, step, {}, s => observe(run, s, keys.map(k => [paths[k], data[k]]), step === 'observer.interrupt'));
    }

    async function acknowledge(keys, result, expectedFields, ledger = journal) {
        assert.equal(result.writeResults.length, keys.length);
        for (const [i, key] of keys.entries()) {
            const item = result.writeResults[i];
            assert.deepEqual(Object.keys(item), ['updateTime']);
            assert.notEqual(item.updateTime, journal.get(key));
            ledger.set(key, item.updateTime);
        }
        for (const [i, key] of keys.entries()) {
            const path = paths[key], version = ledger.get(key);
            const read = await operation(actor(key), 'version.' + key,
                { method: 'GET', path, fields: expectedFields[i], version },
                async s => (await dispatch(s, url + '/' + path, { method: 'GET', headers: headers(s) })).json());
            assert.equal(read.updateTime, version);
        }
    }
    async function setup() {
        const profile = await operation(peer, 'peer.setup', post([create(paths.profile, { isAdmin: no })]),
            s => loadBound(s).commit([native(paths.profile, data.profile)]));
        await acknowledge(['profile'], profile, [{ isAdmin: no }]);
        const result = await operation(owner, 'owner.create', post([create(paths.a, fields), create(paths.b, { schedule: yes })]), s => {
            data.a = { schedule: false, n: 0, txt: '', nil: null, at: s.sdk.Timestamp.fromMillis(1000) };
            return loadBound(s).commit([native(paths.a, { ...data.a, at: new Date(1000), omitted: undefined }), native(paths.b, data.b)]);
        });
        await acknowledge(['a', 'b'], result, [stored, { schedule: yes }]);
        await inspect(['profile', 'a', 'b']);
    }
    function legacy(step, key = 'a') {
        const uid = actor(key);
        return operation(uid, step, { path: paths[key] }, async s => {
            s.legacy = true;
            const reader = loadBound(s, { snapshot: async ref => {
                const snap = await run.read(s, () => s.sdk.getDocFromServer(ref));
                exact(snap, paths[key], data[key]);
                s.readStatus = snap.exists() ? 'present' : 'absent';
                return snap;
            } });
            const normalized = await reader.read(uid, key);
            assert.deepEqual(normalized, key === 'c' ? null : key === 'history' ?
                { ...prefs, rsvp: false, fees: false, practice: true } : { ...prefs, schedule: data.a.schedule });
        });
    }
    const peerGet = step => operation(peer, step, {}, s => run.read(s, () => s.sdk.getDocFromServer(s.sdk.doc(s.db, paths.a))));
    async function ordered() {
        await operation(owner, 'owner.ordered', {}, async s => {
            const { query, collection, orderBy, documentId, getDocsFromServer } = s.sdk;
            const q = query(collection(s.db, root), orderBy(documentId()));
            const result = await run.read(s, () => getDocsFromServer(q));
            fresh(result); assert.equal(result.size, 2);
            exact(result.docs[0], paths.a, data.a);
            exact(result.docs[1], paths.b, data.b);
            s.readStatus = 'present';
        });
    }

    const update = post([{ path: paths.a, fields: { schedule: yes } }]);
    const mutation = [native(paths.a, { schedule: true }, false)];
    const both = () => inspect(['a', 'b']);
    async function change(ledger = journal) {
        assert(journal.has('a'));
        let result;
        try { result = await operation(owner, 'owner.update', update, s => loadBound(s).commit(mutation)); }
        catch (error) { journal.delete('a'); throw error; }
        data.a.schedule = true;
        await acknowledge(['a'], result, [{ ...stored, schedule: yes }], ledger);
        await both();
        await legacy('owner.reread');
    }
    async function refuse() {
        await operation(peer, 'peer.update', update, s => loadBound(s).commit(mutation));
        await both();
    }
    async function race(ownerFirst) {
        const gate = deferred();
        let ready = false;
        const first = (async () => {
            try { await (ownerFirst ? change() : refuse()); ready = true; }
            finally { gate.resolve(); }
        })();
        const second = gate.promise.then(() => {
            if (ready) return ownerFirst ? refuse() : change();
        });
        const results = await Promise.allSettled([first, second]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
        assert(ready);
    }
    async function controls() {
        await legacy('owner.present'); await legacy('owner.missing', 'c');
        await ordered(); await peerGet('peer.get'); await race(false);
        await operation(owner, 'owner.local', update, s => dispatch(s, url + ':commit?other', {
            method: 'POST', headers: headers(s), body: JSON.stringify({ writes: [{
                update: { name: base + '/' + paths.a, fields: { schedule: yes } }, updateMask: { fieldPaths: ['schedule'] }
            }] })
        }));
        await both();
    }
    async function reenter() {
        for (const pass of [1, 2]) {
            await legacy('owner.restore' + pass);
            await peerGet('peer.restore' + pass);
        }
    }
    async function timeout(stage) {
        const hold = deferred(), entered = deferred();
        const sent = stage === 'caller' || stage === 'clone';
        const gate = key => { if (key === stage) { entered.resolve(); return hold.promise; } };
        const release = () => hold.resolve();
        if (sent) journal.delete('a');
        await operation(owner, 'owner.timeout', update, async s => {
            const work = loadBound(s).commit(mutation);
            s.signal.addEventListener('abort', () => { entered.resolve(); release(); }, { once: true });
            const trip = (async () => {
                try {
                    await entered.promise;
                    if (stage === 'clone') await work;
                    assert(s.pending.size && !s.signal.aborted);
                    s.expire();
                } finally { release(); }
            })();
            s.track('trip', trip);
            return work;
        }, { gate, release, timeout: stage });
        if (sent) data.a.schedule = true;
        await both();
    }
    async function remove(key, version) {
        const path = paths[key], spec = post([{ path, version }]);
        const result = await operation(actor(key), 'delete.' + key, spec, async s => {
            const body = JSON.stringify({ writes: [{ delete: base + '/' + path, currentDocument: { updateTime: version } }] });
            return (await dispatch(s, url + ':commit', { method: 'POST', headers: headers(s), body })).json();
        });
        if (result.error?.status === 'FAILED_PRECONDITION') throw stale;
        assert.deepEqual(result.writeResults, [{}]);
        delete data[key];
        await inspect([key], 'observer.absent');
    }
    async function clean(ledgers = [journal], action) {
        const errors = [];
        try { await action?.(); } catch (error) { errors.push(error); }
        for (const ledger of ledgers) {
            for (const [key, version] of ledger) {
                if (!run.safe()) break;
                ledger.delete(key);
                try { await remove(key, version); } catch (error) { errors.push(error); }
            }
        }
        if (errors.length) throw new AggregateError(errors);
    }
    async function fault(key) {
        if (key === 'collision') {
            const writes = ['a', 'c'].map(k => create(paths[k], { schedule: yes }));
            await operation(owner, 'owner.collision', post(writes),
                s => loadBound(s).commit(['a', 'c'].map(k => native(paths[k], { schedule: true }))));
            await inspect(['a', 'b', 'c']);
        } else if (key === 'owner-first') await race(true);
        else if (key.endsWith('-timeout')) {
            await timeout(key.split('-')[0]);
            await clean();
            if (data.a) await both();
        } else if (key === 'unrelated-descendant') {
            const wire = { schedule: { stringValue: 'true' }, rsvp: { nullValue: null }, fees: { integerValue: '0' }, practice: yes };
            const response = await operation(peer, 'keeper.create', post([create(paths.history, wire)]),
                s => loadBound(s).commit([native(paths.history, history)]));
            await acknowledge(['history'], response, [wire], keeper);
            await legacy('keeper.legacy', 'history');
            await inspect(['history'], 'observer.interrupt');
            await inspect(['history']);
            await clean();
            await inspect(['profile', 'history']);
            await clean([keeper]);
        } else {
            await change(keeper);
            const combined = key === 'combined-primary-and-cleanup-failure';
            const primary = combined ? () => assert.fail('primary') : undefined;
            await assert.rejects(clean([journal], primary), error => {
                assert(error instanceof AggregateError && error.errors.length === (combined ? 2 : 1));
                if (combined) assert(error.errors[0] instanceof assert.AssertionError && error.errors[0].message === 'primary');
                return error.errors.at(-1) === stale;
            });
            await both();
            await clean([keeper]);
        }
    }
    return { setup, controls, reenter, clean: () => clean([journal, keeper]), fault };
}

export async function runFirestoreVariantParity(scenario, endpoint) {
    const deadline = Date.now() + 180000;
    assert.deepEqual({ ...process.env }, validate(process.env, endpoint));
    const raw = readFileSync(new URL('../../../firestore.rules', import.meta.url), 'utf8');
    const expected = expectedReport(scenario, raw), source = inputs(raw);
    const run = runner(endpoint, expected), errors = [];
    let active, induced = false;
    try {
        if (scenario === 'faults') {
            await run.put('raw', raw);
            for (const key of faults) {
                run.start(key);
                active = fixture(run);
                await active.setup();
                await active.fault(key);
                await active.clean();
                active = undefined;
            }
        } else {
            for (const key of ['raw', 'final', 'compatibility']) {
                await run.put(key, source[key]);
                if (scenario === 'induced' && key === 'final') throw sentinel;
                active = fixture(run);
                await active.setup();
                if (scenario === 'induced') continue;
                await active.controls();
                if (key !== 'compatibility') { await active.clean(); active = undefined; }
            }
        }
    } catch (error) {
        if (scenario === 'induced' && error === sentinel) induced = true;
        else errors.push(error);
    } finally {
        const timer = setTimeout(run.cancel, deadline - Date.now());
        try {
            if (errors.length) run.failed();
            run.restore();
            await run.put('restore', raw);
            if (!errors.length && scenario !== 'faults') await active.reenter();
        } catch (error) { errors.push(error); }
        try {
            if (errors.length) run.failed();
            run.start('cleanup');
            await active?.clean();
        } catch (error) { errors.push(error); }
        finally { clearTimeout(timer); run.close(); }
    }
    if (errors.length) throw new AggregateError(errors);
    assert(run.safe() && induced === (scenario === 'induced'));
    const report = summary(scenario, run.uploads, run.rows);
    assert.deepEqual(report, expected);
    assert.equal(report.core, scenario === 'normal' ? 24 : 0);
    assert.equal(report.recovery, scenario === 'faults' ? 0 : 4);
    assert.equal(report.faults.length, scenario === 'faults' ? 9 : 0);
    return report;
}

if (process.argv[1] === import.meta.filename && process.argv[2] === '--local') {
    try {
        const report = await runFirestoreVariantParity(...process.argv.slice(3));
        const body = Buffer.from(JSON.stringify(report));
        assert(body.length <= bound);
        writeFileSync(3, body);
        process.stdout.write(receipt(report.scenario));
    } catch { process.exitCode = 2; }
}
