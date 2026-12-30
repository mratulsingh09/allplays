// Run: node tests/integration/firebase-write-transport.mjs
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDocFromServer, setDoc, Timestamp } from 'firebase/firestore';
import { build } from '../../apps/app/node_modules/vite/dist/node/index.js';

const root = resolve(import.meta.dirname, '../..');
const project = 'demo-allplays';
const host = '127.0.0.1';
const overrides = /^(?:GCLOUD_PROJECT|GOOGLE_CLOUD_PROJECT|GCP_PROJECT|FIREBASE_CONFIG|FIREBASE_PROJECT(?:_ID)?|[A-Z_]+_EMULATOR_HOST|FIREBASE_EMULATOR_HUB)$/;
const isolationKey = 'ALLPLAYS_WRITE_TRANSPORT_EMULATORS';
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const listen = async (server) => {
    server.listen(0, host);
    await once(server, 'listening');
    return server.address().port;
};
const close = server => new Promise((done, fail) => server.close(error => error ? fail(error) : done()));

async function launch() {
    assert(!Object.keys(process.env).some(key => overrides.test(key)), 'Remove project/emulator overrides');
    assert.equal(git('status', '--porcelain'), '', 'Run from a clean checkout');
    const dir = await mkdtemp(join(tmpdir(), 'allplays-write-owner-'));
    const reservations = Array.from({ length: 5 }, () => createServer());
    try {
        const [auth, firestore, websocket, hub, logging] = await Promise.all(reservations.map(listen));
        await copyFile(join(root, 'firestore.rules'), join(dir, 'firestore.rules'));
        await writeFile(join(dir, 'firebase.json'), JSON.stringify({
            firestore: { rules: 'firestore.rules' },
            emulators: {
                auth: { host, port: auth }, firestore: { host, port: firestore, websocketPort: websocket },
                hub: { host, port: hub }, logging: { host, port: logging },
                ui: { enabled: false }, singleProjectMode: true
            }
        }));
        await Promise.all(reservations.map(close));
        const { PATH, HOME, JAVA_HOME, XDG_CACHE_HOME } = process.env;
        const child = spawn(join(root, 'node_modules/.bin/firebase'), [
            'emulators:exec', '--config', 'firebase.json', '--only', 'auth,firestore',
            '--project', project, 'node "$ALLPLAYS_WRITE_TRANSPORT_SCRIPT"'
        ], {
            cwd: dir, stdio: 'inherit',
            env: { PATH, HOME, JAVA_HOME, XDG_CACHE_HOME, XDG_CONFIG_HOME: dir, CI: 'true', FIREBASE_CLI_DISABLE_TELEMETRY: '1',
                ALLPLAYS_WRITE_TRANSPORT_SCRIPT: import.meta.filename,
                [isolationKey]: JSON.stringify({ auth, firestore, websocket, hub, logging }) }
        });
        const [status] = await once(child, 'exit');
        assert.equal(status, 0, 'Isolated browser run did not complete');
    } finally {
        await Promise.all(reservations.filter(server => server.listening).map(close));
        await rm(dir, { recursive: true, force: true });
    }
}

function checkedEndpoints() {
    const ports = JSON.parse(process.env[isolationKey]);
    const names = ['auth', 'firestore', 'websocket', 'hub', 'logging'];
    assert(names.every(name => Number.isInteger(ports[name]) && ports[name] > 0 && ports[name] <= 65535)
        && new Set(names.map(name => ports[name])).size === names.length, 'Invalid isolated port assignments');
    assert(process.env.GCLOUD_PROJECT === project
        && JSON.parse(process.env.FIREBASE_CONFIG || '{}').projectId === project, 'Expected demo project');
    const expected = {
        FIREBASE_AUTH_EMULATOR_HOST: `${host}:${ports.auth}`,
        FIRESTORE_EMULATOR_HOST: `${host}:${ports.firestore}`,
        FIREBASE_EMULATOR_HUB: `${host}:${ports.hub}`
    };
    assert(Object.entries(expected).every(([key, value]) => process.env[key] === value)
        && Object.keys(process.env).filter(key => overrides.test(key)).every(key =>
            key in expected || key === 'GCLOUD_PROJECT' || key === 'FIREBASE_CONFIG'),
    'Missing or conflicting local emulator environment');
    return ports;
}

const graph = prefix => `
    export * as bootstrap from '${prefix}firebase.js';
    export * as app from '${prefix}vendor/firebase-app.js';
    export * as auth from '${prefix}vendor/firebase-auth.js';
    export * as store from '${prefix}vendor/firebase-firestore.js';
`;
const stubs = {
    'firebase-runtime-config.js': `export const resolvePrimaryFirebaseConfig = async () =>
        ({ projectId: '${project}', apiKey: 'demo-only', appId: 'demo-only' });`,
    'firebase-app-check.js': "export const initializePrimaryAppCheck = async () => ({ state: 'skipped' });"
};

async function serveGraphs() {
    const built = await build({
        configFile: false, envDir: false, logLevel: 'warn', publicDir: false, root,
        plugins: [{
            name: 'isolated-bootstrap-config',
            enforce: 'pre',
            resolveId(id) {
                if (id.endsWith('/write-owner-entry')) return '\0write-owner-entry';
                const base = id.split('/').pop().split('?')[0];
                if (Object.hasOwn(stubs, base)) return '\0' + base;
            },
            load(id) {
                if (id === '\0write-owner-entry') return graph(join(root, 'js') + '/');
                return stubs[id.slice(1)];
            }
        }],
        build: { write: false, target: 'esnext', lib: { entry: 'write-owner-entry', formats: ['es'] } }
    });
    const output = [built].flat().flatMap(result => result.output);
    const chunks = new Map(output.filter(item => item.type === 'chunk')
        .map(item => ['/' + item.fileName, item.code]));
    const entry = output.find(item => item.type === 'chunk' && item.isEntry);
    assert(entry, 'Expected a Vite entry chunk');
    chunks.set('/bundle.js', entry.code);
    const server = createServer(async (req, res) => {
        const { pathname } = new URL(req.url, 'http://loopback');
        try {
            if (pathname === '/') {
                res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>SDK owner test</title>');
                return;
            }
            let body;
            if (pathname === '/raw.js') body = graph('/js/');
            else if (chunks.has(pathname)) body = chunks.get(pathname);
            else if (/^\/js\/(?:vendor\/)?[\w.-]+\.js$/.test(pathname)) {
                body = stubs[pathname.split('/').pop()] ?? await readFile(join(root, pathname));
            }
            if (!body) res.writeHead(404).end();
            else res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(body);
        } catch {
            res.writeHead(500).end();
        }
    });
    return { server, origin: `http://${host}:${await listen(server)}` };
}

async function inBrowser({ order, reject, ports, paths, summaries }) {
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const equal = (a, b, message) => check(a === b, message);
    const readKey = Symbol.for('allplays.firebaseReadTransport.v1');
    const writeKey = Symbol.for('allplays.firebaseWriteTransport.v1');
    const dbKey = '__allplaysFirebaseDb';
    const keys = [dbKey, readKey, writeKey];
    const prior = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
    check(prior.every(value => value === undefined), 'New context must not retain owners');
    const copies = [];
    let shared, sentinel, actions = 0;
    try {
        for (const name of order) {
            const sdk = await import('/' + name + '.js');
            copies.push(sdk);
            sdk.auth.connectAuthEmulator(sdk.bootstrap.auth, 'http://127.0.0.1:' + ports.auth, { disableWarnings: true });
            await sdk.auth.setPersistence(sdk.bootstrap.auth, sdk.auth.inMemoryPersistence);
            if (copies.length === 1) {
                shared = sdk.bootstrap.db;
                sdk.store.connectFirestoreEmulator(shared, '127.0.0.1', ports.firestore);
                sentinel = sdk.app.initializeApp(shared.app.options, 'unrelated');
            }
        }
        const [owner, other] = copies;
        const service = owner.store;
        const localOwner = owner.bootstrap;
        const foreign = other.bootstrap;
        const getter = foreign.getFirebaseWriteTransport;
        const tuple = getter();
        equal(tuple, localOwner.getFirebaseWriteTransport(), 'Write tuple identity');
        check(Object.isFrozen(tuple), 'Frozen tuple');
        equal(foreign.firebaseReadTransport, localOwner.firebaseReadTransport, 'Read record identity');
        for (const key of ['db', 'doc', 'updateDoc', 'auth', 'Timestamp']) equal(tuple[key], localOwner[key], key);
        for (const key of ['doc', 'updateDoc', 'auth', 'Timestamp']) check(foreign[key] !== tuple[key], 'Different local ' + key);
        equal(foreign.db, shared, 'Shared DB identity');
        equal(other.app.getApp(), foreign.auth.app, 'Other registered app');
        check(foreign.auth.app !== tuple.auth.app, 'Different default app identity');

        const { user } = await owner.auth.signInAnonymously(tuple.auth);
        await globalThis.seed(user.uid);
        async function open(path) {
            const ref = getter().doc(tuple.db, path);
            const snap = await service.getDocFromServer(ref);
            equal(snap.ref.firestore, tuple.db, 'Owner snapshot DB');
            equal(snap.ref.path, path, 'Snapshot path');
            equal(snap.id, path.split('/').at(-1), 'Snapshot ID');
            equal(snap.ref.converter, null, 'No converter');
            equal(snap.metadata.fromCache, false, 'Server snapshot');
            equal(snap.metadata.hasPendingWrites, false, 'Confirmed snapshot');
            check(snap.exists(), 'Fixture exists');
            check(snap.data().date instanceof tuple.Timestamp, 'Owner Timestamp constructor');
            return snap;
        }
        const initial = await Promise.all(paths.map(open));
        const target = initial[0];
        check(!Object.hasOwn(target.data(), 'summary'), 'No initial recap');
        function foreignThrows(dispatch) {
            let error;
            try { dispatch(); } catch (caught) { error = caught; }
            equal(error?.code, 'invalid-argument', 'Wrong SDK must throw synchronously');
        }
        foreignThrows(() => foreign.doc(shared, paths[0]));
        foreignThrows(() => foreign.updateDoc(target.ref, { summary: 'foreign' }));
        const companion = globalThis[writeKey];
        for (const replacement of [undefined, Object.freeze({ ...companion })]) {
            globalThis[writeKey] = replacement;
            equal(getter(), undefined, 'Missing or mismatched owner');
            equal(localOwner.getFirebaseWriteTransport(), undefined, 'Invalid for first module too');
        }
        globalThis[writeKey] = companion;
        equal(getter(), tuple, 'Restored original');
        equal(actions, 0, 'No owner dispatch during controls');
        await globalThis.readback(-1);

        async function send(ref, index) {
            const [summary, millis] = summaries[index];
            equal(getter(), tuple, 'Reacquire owner before dispatch');
            actions++;
            return tuple.updateDoc(ref, {
                summary, summaryUpdatedAt: new Date(millis), summaryUpdatedBy: user.uid
            });
        }
        if (reject) {
            await owner.auth.deleteUser(user);
            equal(tuple.auth.currentUser, null, 'Disposable account signed out');
            try {
                await send(target.ref, 0);
            } catch (error) {
                equal(error.code, 'permission-denied', 'SDK rejection code');
                equal(actions, 1, 'One refused owner dispatch');
                // Playwright does not serialize arbitrary properties on errors.
                throw new Error('Owner update rejected: permission-denied');
            }
            throw new Error('Signed-out write unexpectedly succeeded');
        }
        let snap = target;
        for (const [index, [summary, millis]] of summaries.entries()) {
            equal(tuple.auth.currentUser.uid, user.uid, 'Same owner');
            await send(snap.ref, index);
            await globalThis.readback(index);
            snap = await open(paths[0]);
            const data = snap.data();
            equal(data.summary, summary, 'Exact string, including explicit clear');
            equal(data.summaryUpdatedBy, user.uid, 'Saved Auth UID');
            check(data.summaryUpdatedAt instanceof tuple.Timestamp, 'Saved Timestamp type');
            check(data.summaryUpdatedAt.isEqual(tuple.Timestamp.fromMillis(millis)), 'Exact stored instant');
            equal(actions, index + 1, 'One owner update per action');
        }
    } finally {
        try {
            if (copies.length) {
                if (shared) await copies[0].store.terminate(shared);
                for (const sdk of copies) {
                    const auth = sdk.bootstrap.auth;
                    if (auth.currentUser) await sdk.auth.deleteUser(auth.currentUser);
                    await sdk.auth.signOut(auth);
                    equal(auth.currentUser, null, 'No remaining session');
                    await sdk.app.deleteApp(auth.app);
                }
                equal(copies[0].app.getApps().length, sentinel ? 1 : 0, 'Owner registry contains no owned apps');
                if (copies[1]) equal(copies[1].app.getApps().length, 0, 'Other registry empty');
                if (sentinel) {
                    equal(copies[0].app.getApp('unrelated'), sentinel, 'Unrelated app untouched');
                    await copies[0].app.deleteApp(sentinel);
                    equal(copies[0].app.getApps().length, 0, 'Owner registry empty');
                }
            }
        } finally {
            keys.forEach((key, i) => {
                if (prior[i]) Object.defineProperty(globalThis, key, prior[i]);
                else delete globalThis[key];
                equal(Object.getOwnPropertyDescriptor(globalThis, key), prior[i], 'Restored global');
            });
        }
    }
}

async function scenario(browser, env, origin, ports, order, reject, sentinel) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const allowed = new Set([origin, `http://${host}:${ports.auth}`, `http://${host}:${ports.firestore}`]);
    let blocked = 0;
    const prefix = randomUUID();
    const teams = ['home', 'away', 'decoy'].map(id => 'write-' + prefix + '-' + id);
    const games = ['first', 'second', 'first'];
    const paths = teams.map((id, i) => `teams/${id}/games/${games[i]}`);
    const teamPaths = teams.map(id => 'teams/' + id);
    const summaries = [['First half\nRésumé 🏁', Date.parse('2026-12-31T23:59:59.123-05:00')],
        ['', Date.parse('2027-01-01T05:00:10.987Z')]];
    const fixtures = teams.map((_, i) => ({
        type: 'game', status: 'completed', isHome: i === 0, homeScore: 4 + i, date: new Timestamp(10 + i, 123000),
        ...(i < 2 ? {
            sharedScheduleId: prefix, sharedScheduleSourceTeamId: teams[0],
            sharedScheduleOpponentTeamId: teams[1 - i], sharedScheduleOpponentGameId: games[1 - i]
        } : { summary: 'Decoy' })
    }));
    let uid;
    const timeout = new AbortController();
    const privileged = fn => env.withSecurityRulesDisabled(ctx => fn(ctx.firestore()));
    async function compare(index) {
        await privileged(async db => {
            const snaps = await Promise.all(paths.map(path => getDocFromServer(doc(db, path))));
            const expected = fixtures.map(record => ({ ...record }));
            if (index >= 0) Object.assign(expected[0], {
                summary: summaries[index][0], summaryUpdatedAt: Timestamp.fromMillis(summaries[index][1]), summaryUpdatedBy: uid
            });
            assert.deepEqual(snaps.map(snap => snap.data()), expected);
        });
    }
    try {
        await context.route('**/*', route => {
            if (allowed.has(new URL(route.request().url()).origin)) return route.continue();
            blocked++;
            return route.abort();
        });
        await context.routeWebSocket('**/*', socket => { blocked++; return socket.close(); });
        const page = await context.newPage();
        await page.exposeFunction('seed', async ownerId => {
            assert(!uid && typeof ownerId === 'string' && ownerId.length > 0, 'Expected a single owner');
            uid = ownerId;
            await privileged(db => Promise.all([
                ...teamPaths.map(path => setDoc(doc(db, path), { ownerId, isPublic: false })),
                ...paths.map((path, i) => setDoc(doc(db, path), fixtures[i]))
            ]));
        });
        await page.exposeFunction('readback', compare);
        page.on('response', response => {
            if (response.status() >= 400 && new URL(response.url()).origin === origin) {
                console.error('Graph HTTP failure:', response.status(), new URL(response.url()).pathname);
            }
        });
        await page.goto(origin);
        const run = Promise.race([
            page.evaluate(inBrowser, { order, reject, ports, paths, summaries }),
            delay(60_000, undefined, { signal: timeout.signal }).then(() => {
                throw new Error('Browser scenario timed out');
            })
        ]);
        if (reject) {
            await assert.rejects(run, /Owner update rejected: permission-denied/);
            await compare(-1);
        } else {
            await run;
        }
        assert.equal(blocked, 0, 'Unexpected request outside the isolated HTTP endpoints');
        const accounts = await fetch(`http://${host}:${ports.auth}/identitytoolkit.googleapis.com/v1/projects/${project}/accounts:batchGet`, {
            headers: { Authorization: "Bearer owner" }, // Auth emulator fixture inspection only.
            signal: AbortSignal.timeout(10_000)
        });
        assert(accounts.ok, 'Could not verify disposable Auth cleanup');
        assert.equal((await accounts.json()).users?.length ?? 0, 0, 'Disposable Auth account survived');
    } finally {
        timeout.abort();
        try {
            await context.close();
        } finally {
            await privileged(async db => {
                const refs = [...paths, ...teamPaths].map(path => doc(db, path));
                await Promise.all(refs.map(ref => deleteDoc(ref)));
                const remaining = await Promise.all(refs.map(ref => getDocFromServer(ref)));
                assert(remaining.every(snap => !snap.exists()), 'Fixture cleanup incomplete');
                assert.deepEqual((await getDocFromServer(doc(db, sentinel))).data(), { marker: 'untouched' });
            });
        }
    }
}

async function run() {
    const ports = checkedEndpoints();
    const head = git('rev-parse', 'HEAD');
    assert.equal(git('status', '--porcelain'), '', 'Run from a clean checkout');
    const env = await initializeTestEnvironment({ projectId: project, firestore: { host, port: ports.firestore } });
    try {
        const sentinel = 'teams/sentinel-' + randomUUID();
        await env.withSecurityRulesDisabled(ctx => setDoc(doc(ctx.firestore(), sentinel), { marker: 'untouched' }));
        try {
            const { server, origin } = await serveGraphs();
            try {
                const browser = await chromium.launch();
                try {
                    let total = 0;
                    for (const order of [['raw', 'bundle'], ['bundle', 'raw']]) {
                        let count = 0;
                        for (const reject of [false, true, false]) {
                            await scenario(browser, env, origin, ports, order, reject, sentinel);
                            count++;
                        }
                        assert.equal(count, 3);
                        total += count;
                        console.log(`${order.join(' → ')}: ${count}/3 passed`);
                    }
                    assert.equal(total, 6);
                } finally {
                    await browser.close();
                }
            } finally {
                await close(server);
            }
        } finally {
            await env.withSecurityRulesDisabled(ctx => deleteDoc(doc(ctx.firestore(), sentinel)));
        }
    } finally {
        await env.cleanup();
    }
    console.log(`Exact head ${head}: 6 scenarios passed, 0 skipped`);
}

await (process.env[isolationKey] ? run : launch)();
