import { spawn as start } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { isDeepStrictEqual as equal } from 'node:util';
import { normalizeTeamNotificationPreferences } from '../../../js/notification-preferences.js';

const projectId = 'demo-allplays', host = '127.0.0.1', end = Date.now() + 180000;
const active = new Set();
let running; // One admitted operation, including its terminal work and shutdown.
const check = condition => { if (!condition) throw Error('Local verification failed'); };
function port(address) {
    check(typeof address === 'string' && /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address) && +address.split(':')[1] <= 65535);
    return +address.split(':')[1];
}
export function validate(env, expected = env.FIRESTORE_EMULATOR_HOST) {
    const { FIRESTORE_EMULATOR_HOST: endpoint, FIREBASE_CONFIG, FIREBASE_EMULATOR_HUB } = env;
    port(endpoint); check(endpoint === expected && env.GCLOUD_PROJECT === projectId);
    if ('FIREBASE_FIRESTORE_EMULATOR_ADDRESS' in env) check(env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS === endpoint);
    if ('FIREBASE_EMULATOR_HUB' in env) port(FIREBASE_EMULATOR_HUB.replace(/^localhost:/, host + ':'));
    for (const key of ['GOOGLE_CLOUD_PROJECT','FIREBASE_PROJECT','FIREBASE_PROJECT_ID']) check(!(key in env) || env[key] === projectId);
    if ('FIREBASE_CONFIG' in env) {
        let config;
        try { config = JSON.parse(FIREBASE_CONFIG); } catch { check(false); }
        check(config && typeof config === 'object' && !Array.isArray(config) && (!('projectId' in config) || config.projectId === projectId));
    }
    return { GCLOUD_PROJECT: projectId, FIRESTORE_EMULATOR_HOST: endpoint };
}
export function receipt(scenario) {
    check(!active.size && Date.now() < end);
    return JSON.stringify({ scenario, pending: 0, ok: true });
}
export async function launchLocal(file, scenario, settings, { spawn = start, timeout = 185000 } = {}) {
    const env = validate(settings);
    check(new URL(file, 'file:').pathname.startsWith(new URL('../',import.meta.url).pathname) && file.startsWith('/'));
    const expected = JSON.stringify({ scenario, pending: 0, ok: true });
    check(/^[a-zA-Z0-9_-]{1,40}$/.test(scenario));
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [file,'--local',scenario,env.FIRESTORE_EMULATOR_HOST], { env, stdio:['ignore','pipe','ignore'] });
        let output = '', exit, failure;
        const limit = setTimeout(() => reject(Error('Worker not reaped')), Math.min(timeout,185000) + 10000);
        const timer = setTimeout(() => { failure = 'watchdog'; child.kill('SIGKILL'); }, Math.min(timeout,185000));
        child.stdout.on('data', data => { if (output.length + data.length <= 256) output += data; else failure = 'size'; });
        child.once('error', () => failure = 'spawn');
        child.once('exit', (code, signal) => exit = !signal && code === 0);
        child.once('close', (code, signal) => {
            clearTimeout(timer); clearTimeout(limit);
            if (!failure && exit && code === 0 && !signal && output === expected) resolve();
            else reject(Error(failure || 'Worker close ' + code));
        });
    });
}
const digest = text => createHash('sha256').update(text).digest('hex');
export async function uploadRules(s, content, ms = 60000) {
    const body = JSON.stringify({rules:{files:[{content}]}}), sent = JSON.parse(body).rules.files[0].content;
    check(typeof content === 'string' && digest(content) === digest(sent) && Buffer.byteLength(content) === Buffer.byteLength(sent));
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), Math.min(ms,60000));
    try {
        s.live(); check(running === s && !s.sends); s.sends++;
        const response = await fetch('http://' + s.endpoint + '/emulator/v1/projects/demo-allplays:securityRules',
            {method:'PUT', body, redirect:'error', signal:AbortSignal.any([s.signal,abort.signal]), headers:{'Content-Type':'application/json'}});
        await response.arrayBuffer(); s.live(); check(response.ok && !abort.signal.aborted);
        return { bytes:Buffer.byteLength(sent), hash:digest(sent) };
    } finally { clearTimeout(timer); }
}
// Each operation owns its environment. Failed reads can depend on termination to settle.
export function createScope(endpoint, actor, spec = {}, gate = () => {}, deadline = end - 60000, recovery) {
    port(endpoint); check(actor && typeof actor === 'string' && Number.isFinite(deadline) && deadline <= (recovery === active ? end : end - 60000));
    const freeze = x => { if (x && typeof x === 'object') { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
    const abort = new AbortController(), pending = new Set(), out = {}, dbs = [], contexts = [];
    let primary, shutdown, closed, teardownFailed, expired;
    function fail(stage) {
        if (/^(terminate|binding|duplicate|missing|cleanup|delete)/.test(stage)) teardownFailed = true;
        primary ??= stage;
        abort.abort();
        stop();
    }
    function track(key, promise) {
        const observed = Promise.resolve(promise);
        pending.add(observed);
        observed.then(() => out[key] = 'ok', () => { out[key] = 'failed'; fail(key); }).then(() => pending.delete(observed));
        return observed;
    }
    const attempt = (key, fn) => track(key, Promise.resolve().then(fn));
    function stop() {
        return shutdown ??= Promise.resolve().then(async () => {
            await Promise.allSettled(dbs.map((db,i) => attempt('terminate'+i, () => db.terminate())));
            await s.initializing?.catch(() => {});
            if (!s.env) return;
            const restore = [], deletes = [];
            try {
                contexts.forEach((ctx,i) => {
                    const app = ctx.app, original = app?.delete;
                    if (!original || app !== dbs[i]?.app) fail('binding');
                    if (!original) return;
                    const prior = Object.getOwnPropertyDescriptor(app,'delete');
                    restore.push(() => prior ? Object.defineProperty(app,'delete',prior) : delete app.delete);
                    app.delete = () => {
                        if (i in deletes) return fail('duplicate');
                        try {
                            const result = original.call(app); check(typeof result?.then === 'function');
                            return deletes[i] = track('delete'+i, result);
                        }
                        catch { deletes[i] = track('delete'+i, Promise.reject()); }
                    };
                });
                await attempt('cleanup', () => s.env.cleanup()).catch(() => {});
                contexts.forEach((ctx,i) => { if (!deletes[i]) { fail('missing'); ctx.app?.delete?.(); } });
                await Promise.allSettled(deletes);
            } finally { restore.forEach(fn => fn()); }
        });
    }
    const expire = () => { expired = true; s.timeout?.(); fail('expired'); };
    const timer = setTimeout(expire, deadline - Date.now());
    const s = { dbs, pending, out, fail, track, expire, sends:0, signal:abort.signal,
        live() { check(!closed && !primary && Date.now() < deadline); },
        hold(key, value, stage = key) { return attempt(key, async () => { await gate(stage); return value; }); },
        add(uid) {
            s.live();
            if (s.plan.verifiedFixture === true) check(uid === s.actor);
            const ctx = s.env.authenticatedContext(uid, fixtureClaims(s)); contexts.push(ctx);
            const db = ctx.firestore(), f = db._delegate; dbs.push(db);
            check(ctx.app === db.app && f.app === db.app._delegate && f.app.options.projectId === projectId &&
                f._databaseId.projectId === projectId && f._databaseId.database === '(default)' && f._settings.host === endpoint && f._settings.ssl === false);
            return db;
        },
        run(fn) { s.live(); check(!running); running = s; return attempt('public', fn); },
        async drain() {
            const join = async () => { while (pending.size) await Promise.allSettled([...pending]); };
            await join(); closed = true;
            await stop(); await join(); clearTimeout(timer);
            if (Date.now() >= deadline) expire();
            const verdict = s.plan.method ? evidence(s,primary,expired) : primary ? 'failed' : 'success';
            active.delete(s);
            if (running === s) running = undefined;
            const recover = teardownFailed || recovery ? null : (uid, plan) => createScope(endpoint, uid, plan, undefined, end, active);
            return { primary, verdict, teardownFailed: !!teardownFailed, ok: !primary && verdict === 'success', recover };
        }
    };
    active.add(s);
    for (const [key,value] of Object.entries({ endpoint, actor, plan:freeze(structuredClone(spec)) })) Object.defineProperty(s,key,{value});
    return s;
}
export async function openLocal(s) {
    try {
        validate(process.env,s.endpoint); check(Object.keys(process.env).length === 2);
        const { initializeTestEnvironment } = await import('@firebase/rules-unit-testing');
        const firestore = { host, port:port(s.endpoint) };
        s.sdk = await import('firebase/firestore');
        s.live(); check(!s.initializing);
        s.initializing = initializeTestEnvironment({projectId,firestore}).then(env => s.env = env);
        await s.initializing;
        check(s.env.projectId === projectId && !s.env.emulators.hub && equal(s.env.emulators.firestore,firestore));
        Object.defineProperty(s, 'db', { value:s.add(s.actor)._delegate });
        return s.db;
    } catch { s.fail('setup'); await s.drain(); throw Error('SDK setup'); }
}

const base = 'projects/demo-allplays/databases/(default)/documents', origin = 'https://firestore.googleapis.com';
const version = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0,19) === value.slice(0,19);
function resource(path) {
    check(typeof path === 'string' && /^([\w-]+\/[\w-]+)(\/[\w-]+\/[\w-]+)*$/.test(path));
    return base + '/' + path;
}
function write({ path, fields, create, version: time }) {
    const name = resource(path);
    if (time !== undefined) {
        check(version(time) && !fields && !create);
        return {delete:name, currentDocument:{updateTime:time}};
    }
    const fieldPaths = Object.keys(fields), update = { name, fields };
    check(fieldPaths.length && fieldPaths.every(key => /^[a-zA-Z_]\w*$/.test(key)));
    return create ? { update, currentDocument:{exists:false} } : { update, updateMask:{fieldPaths} };
}
function match({method,path,fields,writes}, options) {
    check(options.method === method);
    if (method === 'POST') {
        check(Array.isArray(writes) && writes.length && equal(JSON.parse(options.body), {writes:writes.map(write)}));
        return base + ':commit';
    }
    const name = resource(path);
    if (method === 'GET') { check(options.body === undefined); return name; }
    const body = JSON.parse(options.body);
    check(method === 'PATCH' && (equal(body,{fields}) || equal(body,{name,fields})));
    return name + '?' + write({path,fields}).updateMask.fieldPaths.map(key => 'updateMask.fieldPaths=' + key).join('&');
}
function evidence(s, primary, expired) {
    if (!s.sends) return 'local';
    const {status,caller,clone,plan} = s;
    if (expired || (primary && !['work','public'].includes(primary)) || s.timedOut || !clone || !equal(caller,clone)) return 'uncertain';
    if (status === 403 && !clone.writeResults && clone.error?.status === 'PERMISSION_DENIED') return 'denied';
    if (status !== 200) return 'http';
    const results = clone.writeResults;
    const valid = plan.method === 'POST' ? Array.isArray(results) && results.length === plan.writes.length &&
        results.every((item,i) => item && typeof item === 'object' && !item.error && !Array.isArray(item) && (plan.writes[i].version || version(item.updateTime)))
        : clone.name === resource(plan.path) && version(clone.updateTime) && (!plan.version || clone.updateTime === plan.version)
            && !!clone.fields && equal(clone.fields,plan.fields);
    return valid && !clone.error && !s.wireSignal.aborted ? 'success' : 'uncertain';
}
export function observe(s, response) {
    s.status = response.status;
    const read = (key, json) => s.track(key, (async () => {
        const data = await json(); await s.hold(key + 'Gate', undefined, key);
        s[key] = structuredClone(data);
        return data;
    })());
    const copy = response.clone(), json = response.json.bind(response);
    read('clone', () => copy.json());
    response.json = () => read('caller', json);
    return response;
}
export async function dispatch(s, url, options) {
    check(url === origin + '/v1/' + match(s.plan,options));
    const signal = s.wireSignal = AbortSignal.any([s.signal,options.signal].filter(Boolean));
    s.live(); check(running === s && !s.sends && !signal.aborted); s.sends++;
    const response = await s.track('send',fetch('http://' + s.endpoint + url.slice(origin.length), {...options,signal,redirect:'error'}));
    try { return observe(s, await s.hold('wire',response)); }
    catch { await response.body?.cancel().catch(() => {}); throw Error('Response unavailable'); }
}

const source = file => readFileSync(new URL('../../../'+file,import.meta.url),'utf8');
function unique(text, marker) {
    const index = text.indexOf(marker);
    check(index >= 0 && index === text.lastIndexOf(marker)); return index;
}
function fixtureClaims(s) {
    return s.plan?.verifiedFixture === true ? { email_verified: true } : undefined;
}
export function localToken(s) {
    const { createMockUserToken } = createRequire(import.meta.url)('@firebase/util');
    return createMockUserToken({ sub: s.actor, ...fixtureClaims(s) }, projectId);
}
export function loadBound(s, {legacy = source('js/db.js'), native = source('apps/app/src/lib/nativeFirestoreMutation.ts'),
    db = s.db, snapshot = s.sdk?.getDocFromServer} = {}) {
    const first = unique(legacy,'export async function getNotificationPreferencesForTeam(');
    const last = unique(legacy,'export async function saveNotificationPreferencesForTeam(');
    const reader = legacy.slice(first,last).trimEnd(), mutation = native.slice(unique(native,'const nativeFirestoreWriteTimeoutMs =')).trimEnd();
    check(first < last && reader.endsWith('return normalizeTeamNotificationPreferences(snap.data());\n}'));
    check(unique(mutation,'export async function commitNativeFirestoreWrites(') < unique(mutation,'Promise.race'));
    check(unique(mutation,'await Promise.race([timeout, (async () => {') < unique(mutation,'})()]);\n  } catch (error)'));
    check(mutation.endsWith('if (timeoutId !== undefined) window.clearTimeout(timeoutId);\n  }\n}'));
    async function getDoc(ref) {
        const verify = () => { s.live(); check(running === s && ref.firestore === s.db && ref.path === s.plan.path && s.db._settings.host === s.endpoint && !s.db._settings.ssl); };
        verify();
        const snap = await s.track('sdk', snapshot(ref));
        verify(); check((!snap.ref || snap.ref.isEqual?.(ref) || s.sdk.refEqual(snap.ref,ref)) && snap.metadata?.fromCache === false && snap.metadata.hasPendingWrites === false);
        return snap;
    }
    const read = Function('db','doc','getDoc','normalizeTeamNotificationPreferences',
        reader.slice(7) + '\nreturn getNotificationPreferencesForTeam;')(db,s.sdk?.doc,getDoc,normalizeTeamNotificationPreferences);
    class LocalPromise extends Promise {
        static race(pair) { check(pair.length === 2); s.track('work',pair[1]); return Promise.race(pair); }
    }
    const window = {
        setTimeout(fn, ms) { s.timeout = () => { s.timedOut = true; fn(); }; return setTimeout(s.timeout,ms); },
        clearTimeout(id) { s.timeout = null; clearTimeout(id); }
    };
    const commit = Function('firebaseAuth','getNativeAuthIdToken','getPrimaryAppCheckHeaders','window','fetch','Promise',
        stripTypeScriptTypes(mutation.replaceAll('export ','')) + '\nreturn commitNativeFirestoreWrites;')(
        {app:{options:{projectId}}}, () => s.hold('auth',localToken(s)),
        headers => s.hold('headers',headers), window, (url,options) => dispatch(s,url,options), LocalPromise);
    return {read,commit};
}
