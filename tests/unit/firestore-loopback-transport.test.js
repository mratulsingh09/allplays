import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as h2 } from 'node:http2';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { launchLocal, validate, receipt, loadBound, openLocal, uploadRules, createScope, dispatch } from './helpers/firestore-loopback-transport.js';

const host = '127.0.0.1', project = 'demo-allplays', content = 'fixture ✓ 雪';
const env = endpoint => ({ GCLOUD_PROJECT: project, FIRESTORE_EMULATOR_HOST: endpoint });
const deferred = Promise.withResolvers.bind(Promise);
async function listen(server, run, port = 0) {
    const owned = new Map();
    const own = resource => owned.set(resource, new Promise(done => resource.once('close', () => { owned.delete(resource); done(); })));
    server.on('session', own).on('connection', own).listen(port, host);
    await once(server, 'listening');
    try { return await run(host + ':' + server.address().port); }
    finally {
        const closed = new Promise(done => server.close(done));
        for (const resource of owned.keys()) resource.destroy();
        await Promise.all([closed, ...owned.values()]); assert.equal(owned.size, 0);
    }
}
const base = 'projects/demo-allplays/databases/(default)/documents', url = 'https://firestore.googleapis.com/v1/' + base;
const path = 'a/b', name = base + '/' + path, version = new Date(1000).toISOString();
const fields = { flag: { booleanValue: false }, n: { integerValue: '0' } }, document = { name, fields, updateTime: version };
const writes = [{ path: 'c/d', create: true, fields: { text: { stringValue: '' }, date: { timestampValue: version }, nil: { nullValue: null } } }, { path, fields }];
const payload = { writes: [{ update: { name: base + '/c/d', fields: writes[0].fields }, currentDocument: { exists: false } },
    { update: { name, fields }, updateMask: { fieldPaths: ['flag', 'n'] } }] };
const input = [{ pathSegments: ['c','d'], data: { text: '', date: new Date(1000), nil: null }, createOnly: true },
    { pathSegments: ['a','b'], data: { flag: false, n: 0, omitted: undefined } }];
const post = { method: 'POST', writes }, commit = url + ':commit', patch = url + '/a/b?updateMask.fieldPaths=flag&updateMask.fieldPaths=n';
const get = { method: 'GET', path, fields, version }, update = { ...get, method: 'PATCH' }, remove = { method: 'POST', writes: [{ path, version }] };
const results = { writeResults: [{ updateTime: version }, { updateTime: new Date(2000).toISOString() }] };
async function wire(endpoint, scenario) {
    let reply, status, hits = [];
    const server = createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        hits.push([req.method, req.url, body, !!req.headers.authorization]);
        if (!status) return res.destroy();
        res.writeHead(status, { location: 'http://' + endpoint + '/second' }).end(typeof reply === 'string' ? reply : JSON.stringify(reply));
    });
    await listen(server, async () => {
        const guarded = { writes: [{ delete: name, currentDocument: { updateTime: version } }] };
        const send = async (plan, target, body, response, code = 200, ok = false, method = plan.method, abort = false) => {
            const s = createScope(endpoint, 'fixture', plan), before = hits.length;
            status = code; reply = response;
            const options = { method, body: JSON.stringify(body), headers: { Authorization: 'fixture' }, signal: abort === true ? AbortSignal.abort() : undefined };
            s.run(async () => { if (abort === 'stale') s.expire(); return (await dispatch(s, target, options)).json(); });
            const report = await s.drain();
            assert.equal(report.ok, ok); assert.equal(s.sends, hits.length - before);
            if (!response) assert.equal(report.verdict,'local');
            if (response) assert.deepEqual(hits.slice(before), [[method, new URL(target).pathname + new URL(target).search, options.body || '', true]]);
            else assert.equal(s.sends, 0);
        };
        if (scenario === 'T5d') {
            await send(get, url + '/a/b', undefined, document, 200, true);
            await send(update, patch, { name, fields }, document, 200, true);
            await send(remove, commit, guarded, { writeResults: [{}] }, 200, true);
            await send(remove, commit, guarded, { writeResults: [] });
            for (const bad of [{...document, name:'wrong'}, { name, fields }, { ...document, fields:{} }, {...document,updateTime:results.writeResults[1].updateTime}]) {
                await send(get, url + '/a/b', undefined, bad); await send(update, patch, { fields }, bad);
            }
            for (const target of [commit.replace('https:', 'http:'), commit.replace('(default)','other'), commit + '?x', commit + '/..'])
                await send(post, target, payload);
            for (const target of [patch.replace('flag','n'), patch.replace('/a/', '/b/'), patch + '&other', patch.replace('a/b','a%2Fb')])
                await send(update, target, { fields });
            await send(update, patch, { fields, name:'other' }); await send(update, patch, { fields:{} });
            await send(post, commit, JSON.parse(JSON.stringify(payload).replace('/a/b','/a/c')));
            await send(remove, commit, { writes:[{ delete:name }] }); await send(post, commit, payload, null, 200, false, 'GET');
            await send({method:'PUT'}, commit, payload);
            for (const abort of [true,'stale']) await send(post, commit, payload, null, 200, false, 'POST', abort);
            return send(post, commit, payload, {}, 307);
        }
        async function trial(stage, late, fault, code = 200, response = results, expected = 'success') {
            const entered = deferred(), gate = deferred(), before = hits.length;
            const s = createScope(endpoint, 'fixture', post, key => { if (key === stage) { entered.resolve(); return gate.promise; } });
            status = code; reply = response;
            const caller = s.run(() => loadBound(s).commit(input));
            const drained = s.drain();
            if (stage) try {
                await entered.promise;
                if (stage === 'clone') await (code === 403 ? assert.rejects(caller) : caller);
                else assert.equal(s.out.public, undefined);
                if (late) { s.expire(); await caller.catch(() => {}); assert(s.signal.aborted); assert.throws(() => s.run(() => {})); }
                assert(s.pending.size);
            } finally { fault ? gate.reject(Error()) : gate.resolve(); }
            const report = await drained, sent = !(['auth','headers'].includes(stage) && (fault || late));
            assert.equal(report.ok, !late && !fault && expected === 'success');
            assert.equal(s.sends, +sent); assert.equal(hits.length - before, +sent);
            if (report.ok) assert.deepEqual(s.clone.writeResults, results.writeResults);
            if (sent) assert.deepEqual(hits.at(-1), ['POST', '/v1/' + base + ':commit', JSON.stringify(payload), true]);
            if (late && sent) assert(s.wireSignal.aborted && report.verdict === 'uncertain');
            if (!stage) { assert.equal(report.verdict, expected); assert.equal(s.status, code || undefined); }
            else {
                assert.equal(s.out[stage], fault ? 'failed' : 'ok');
                assert.equal(s.out.public, (code === 403 || (late ? stage !== 'clone' : fault && !['caller','clone'].includes(stage))) ? 'failed' : 'ok');
                assert.equal(s.out.work, code === 403 || !sent || (stage === 'wire' && fault) ? 'failed' : 'ok');
                if (['caller','clone'].includes(stage)) assert.equal(s.out[stage === 'clone' ? 'caller' : 'clone'], 'ok');
            }
            assert.equal(s.pending.size, 0);
        }
        if (scenario === 'T6a') {
            for (const stage of ['auth','headers','wire','caller','clone']) for (const late of [false,true])
                for (const fault of [false,true]) await trial(stage, late, fault);
        } else {
            await trial();
            const refusal = {error:{status:'PERMISSION_DENIED'}};
            await trial(null, false, false, 403, refusal, 'denied');
            await trial('clone', true, false, 403, refusal, 'uncertain');
            for (const [code, response, verdict] of [[503,{},'http'],
                [200,'{','uncertain'],[200,{writeResults:[]},'uncertain'],[200,{writeResults:[{},{}]},'uncertain'],[0,{},'uncertain']])
                await trial(null, false, false, code, response, verdict);
        }
    }, +endpoint.split(':')[1]);
}
async function sdk(endpoint, scenario) {
    let streams = 0;
    const server = h2().on('stream', () => streams++), outsider = createScope(endpoint, 'other');
    await listen(server, async () => {
        const other = await openLocal(outsider), path = 'users/u/notificationPreferences/t';
        if (scenario === 'T5c') {
            let calls = 0;
            for (const row of ['user','team','absent','false','old','cache','pending','wrong','stale','metadata']) {
                const s = createScope(endpoint, 'fixture', {path}), db = await openLocal(s), before = calls;
                const read = loadBound(s, { db: row === 'wrong' ? other : db, snapshot(ref) {
                    assert(ref.firestore === db && ref.path === path); calls++;
                    if (row === 'stale') s.expire();
                    return { metadata: row === 'metadata' ? null : { fromCache: row === 'cache', hasPendingWrites: row === 'pending' },
                        exists: () => row !== 'absent', data: () => row === 'old' ? {schedule:'true',rsvp:null,fees:true,extra:true} : {schedule:false,rsvp:false} };
                }}).read;
                const value = await s.run(() => read(row === 'user' ? '' : 'u', row === 'team' ? '' : 't')).catch(() => undefined);
                assert.equal((await s.drain()).ok, ['user','team','absent','false','old'].includes(row));
                assert.equal(calls - before, +!['user','team','wrong'].includes(row));
                if (['false','old'].includes(row)) assert.deepEqual([value.schedule,value.rsvp,value.mentions,value.fees,value.extra],[false,false,true,true,undefined]);
                else if (row !== 'wrong') assert.equal(value, ['user','team','absent'].includes(row) ? null : undefined);
            }
        } else for (const fault of ['none','reject','sync','terminate']) {
            const s = createScope(endpoint, 'fixture', {path}), db = await openLocal(s);
            const second = s.add('second'), first = s.dbs[0], terminate = first.terminate.bind(first);
            const entered = deferred(), gate = deferred(), late = deferred(), registered = deferred();
            const provider = db.app.container.getProvider('fixture'), del = provider.delete.bind(provider);
            provider.delete = async () => { await del(); entered.resolve(); await gate.promise; };
            const original = second.app.delete.bind(second.app);
            if (fault === 'sync') s.add('third');
            if (fault === 'sync') second.app.delete = () => { s.track('original', original()); throw Error(); };
            let pending, done = false;
            first.terminate = async () => { pending = !s.out.sdk; await terminate(); if (fault === 'terminate') throw Error(); };
            const stream = once(server,'stream');
            s.run(() => loadBound(s).read('u','t'));
            const drain = s.drain().then(result => { done = true; return result; });
            try {
                await stream; s.expire(); await entered.promise;
                assert(pending && !done && !s.out.delete0); assert.throws(() => receipt('held')); assert.throws(() => outsider.run(() => {}));
                s.track('continuation', gate.promise.finally(() => { s.track('late', late.promise); registered.resolve(); }));
            } finally { fault === 'reject' ? gate.reject(Error()) : gate.resolve(); }
            try { await registered.promise; assert(!done && s.pending.size); } finally { late.resolve(); }
            const report = await drain;
            if (fault === 'sync') assert.equal(s.out.delete2, 'ok');
            assert.equal(!!report.recover, fault === 'none');
            assert(!report.ok && !s.pending.size && report.primary === 'expired' && other.app);
            for (const [key, error] of [['sdk',fault],['terminate0','terminate'],['delete0','reject'],['delete1','sync'],['late','']])
                assert.equal(s.out[key], error === fault ? 'failed' : 'ok');
            const fresh = report.recover?.('fresh') ?? createScope(endpoint, 'fresh'); await openLocal(fresh); assert((await fresh.drain()).ok);
        }
        assert.equal(streams, scenario === 'T5c' ? 0 : 4);
        assert.equal(outsider.sdk.doc(other,path).firestore,other);
        assert((await outsider.drain()).ok);
    }, +endpoint.split(':')[1]);
}
async function worker(scenario, endpoint) {
    assert.deepEqual({...process.env}, env(endpoint)); validate(process.env, endpoint);
    if (['T5c','T6c'].includes(scenario)) await sdk(endpoint, scenario);
    else if (['T5d','T6a','T6b'].includes(scenario)) await wire(endpoint, scenario);
    else if (['upload','held'].includes(scenario)) {
        const s = createScope(endpoint, 'fixture'); await openLocal(s);
        const upload = s.run(() => uploadRules(s, content, scenario === 'held' ? 500 : 60000));
        assert((await s.drain()).ok);
        assert.deepEqual(await upload, { bytes:Buffer.byteLength(content), hash:(await import('node:crypto')).hash('sha256',content) });
    } else if (scenario === 'missing') return;
    else if (scenario === 'bad') return process.stdout.write('{}');
    else if (scenario === 'extra') process.stdout.write(receipt(scenario));
    else if (scenario === 'stuck') { setInterval(() => {}, 1000); return process.stdout.write('{'); }
    else if (scenario === 'exit') process.exitCode = 1;
    else assert.fail();
    process.stdout.write(receipt(scenario));
}
if (process.argv[2] === '--local') {
    await worker(...process.argv.slice(3)).catch(() => { process.exitCode = 2; });
} else {
    const { test } = await import('vitest');
    const launch = (scenario, settings, opts) => launchLocal(import.meta.filename, scenario, settings, { timeout:20000, ...opts });
    const check = (title, fn) => test(title, {timeout: 210000}, fn);
    check('T5a rejects inconsistent settings before launch or discovery', async () => {
        let launches = 0, hits = 0;
        await listen(createServer((_,res) => { hits++; res.end(); }), async endpoint => {
            const invalid = { FIRESTORE_EMULATOR_HOST: [undefined,'localhost:1',host+':0',host+':01',host+':65536',host+':1/',host+':-1'],
                FIREBASE_EMULATOR_HUB:['external:1',host+':00'], FIREBASE_FIRESTORE_EMULATOR_ADDRESS:[host+':1'],
                FIREBASE_CONFIG:['{','null','[]','/file','{"projectId":"other"}'] };
            for (const key of ['GCLOUD_PROJECT','GOOGLE_CLOUD_PROJECT','FIREBASE_PROJECT','FIREBASE_PROJECT_ID']) invalid[key] = ['other'];
            for (const [key, values] of Object.entries(invalid)) for (const value of values)
                await assert.rejects(launch('upload',{...env(endpoint),[key]:value},{spawn(){ launches++; }}));
            for (const port of [1,65535]) validate({...env(host+':'+port), FIREBASE_EMULATOR_HUB:'localhost:1'});
            await assert.rejects(launch('upload',env(endpoint),{spawn(bin,args,opts){ return spawn(bin,[...args.slice(0,-1),host+':1'],opts); }}));
            assert.equal(launches + hits, 0);
        });
    });
    check('T5b isolated SDK and single bounded rules PUT', async () => {
        let mode, hops = 0, hits = [];
        await listen(createServer((_, res) => { hops++; res.end(); }), hub => listen(createServer(async (req,res) => {
            let body = ''; for await (const chunk of req.setEncoding('utf8')) body += chunk;
            hits.push([req.method,req.url,JSON.parse(body)]);
            if (mode === 'held') return res.write('partial');
            res.writeHead(mode === 'short' ? 200 : mode, { location:'http://'+hub, 'content-length':2, connection:'close' }).end(mode === 'short' ? 'x' : 'ok');
        }), async endpoint => {
            const settings = {...env(endpoint), FIREBASE_EMULATOR_HUB:hub, HTTP_PROXY:'unused', NODE_OPTIONS:'unused', FIREBASE_CONFIG:JSON.stringify({projectId:project})};
            const before = {...settings}, parent = {...process.env};
            for (mode of [200,503,'held','short',307,200]) {
                const run = launch(mode === 'held' ? mode : 'upload',settings);
                if (mode === 200) await run; else await assert.rejects(run);
                assert.deepEqual(hits.splice(0), [['PUT','/emulator/v1/projects/demo-allplays:securityRules',{rules:{files:[{content}]}}]]);
                assert.equal(hops,0); assert.deepEqual(settings,before); assert.deepEqual({...process.env},parent);
            }
        }));
    });
    for (const title of ['T5c actor-bound reader', 'T5d exact dispatch', 'T6a terminal work', 'T6b response evidence', 'T6c SDK shutdown']) check(title, async () => {
        const id = title.slice(0,3);
        const endpoint = await listen(createServer(), value => value);
        await launch(id, env(endpoint));
    });
    check('T6d boundaries, receipt and worker reaping', async () => {
        const source = file => readFileSync(file,'utf8'), legacy = source('js/db.js'), native = source('apps/app/src/lib/nativeFirestoreMutation.ts');
        const marker = 'export async function saveNotificationPreferencesForTeam';
        for (const [js, ts] of [['',native],[legacy+legacy,native],[legacy.split(marker).reverse().join(marker),native],
            [legacy,''],[legacy,native+native],[legacy,native+'x'],[legacy,native.replace('[timeout,','[other,')]])
            assert.throws(() => loadBound({}, {legacy:js,native:ts}));
        for (const id of ['exit','missing','extra','bad','stuck','spawn']) {
            let child, closed;
            await assert.rejects(launch(id,env(host+':1'),{timeout:2000, spawn(bin,args,opts) {
                child = spawn(id === 'spawn' ? '/missing-node' : bin,args,opts); child.once('close',()=>closed=true); return child;
            }}));
            if (id === 'stuck') assert.equal(child.signalCode,'SIGKILL');
            assert(closed && (id === 'spawn' || child.exitCode !== null || child.signalCode === 'SIGKILL'));
        }
    });
}
