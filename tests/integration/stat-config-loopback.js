import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { createMockUserToken } from '@firebase/util';
import { collection, getDocsFromServer } from 'firebase/firestore';
import { normalizeStatTrackerConfig } from '../../js/stat-leaderboards.js';
import { hasFullTeamAccess } from '../../js/team-access.js';

export const projectId = 'demo-allplays-classic-contract';
export const configPath = 'teams/team-1/statTrackerConfigs';
const path = `/v1/projects/${projectId}/databases/(default)/documents/${configPath}`;
export const createUrl = 'https://firestore.googleapis.com' + path;

export function emulatorPort(address) {
    const port = Number(/^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(address)?.[1]);
    if (!port || port > 65535) throw new Error('Set FIRESTORE_EMULATOR_HOST=127.0.0.1:<port> for this demo-only contract.');
    return port;
}

export async function freshConfigs(db) {
    const snapshot = await getDocsFromServer(collection(db, configPath));
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) throw new Error('Expected fresh settings');
    return Object.fromEntries(snapshot.docs.map(item => [item.id, item.data()]));
}

// Local transport only. Do not install a global fetch override or retain request headers.
export function loopback(address) {
    const target = `http://127.0.0.1:${emulatorPort(address)}${path}`;
    const token = createMockUserToken({ sub: 'owner', email_verified: true }, projectId);
    const calls = [];
    return {
        token, calls,
        async fetch(url, { method, headers, body }) {
            if (url !== createUrl || method !== 'POST') throw new Error('Unexpected destination');
            if (headers?.Authorization !== 'Bearer ' + token) throw new Error('Unexpected identity');
            const call = { fields: JSON.parse(body).fields };
            calls.push(call);
            const response = await fetch(target, {
                method, headers: { Authorization: headers.Authorization, 'Content-Type': 'application/json' },
                body, redirect: 'error', signal: AbortSignal.timeout(4000)
            });
            call.status = response.status;
            return response;
        }
    };
}

// The rules job installs root dependencies only. Bind the app's actual create and REST code
// to local inputs, failing on source drift instead of substituting a serializer or response.
export function nativeCreate(bridge, createConfig) {
    const source = readFileSync('apps/app/src/lib/teamDetailService.ts', 'utf8');
    function section(start, end) {
        const from = source.indexOf(start);
        const to = source.indexOf(end);
        if (from < 0 || from >= to || from !== source.lastIndexOf(start) || to !== source.lastIndexOf(end)) {
            throw new Error('Unexpected service boundary: ' + start);
        }
        return source.slice(from, to);
    }
    const code = stripTypeScriptTypes([
        section('function withTimeout<', 'function cacheTeamDetailBaseSnapshot('),
        section('function getFirestoreBaseUrl(', 'async function nativeRunQuery('),
        section('function cleanString(', 'function normalizeTeamZip('),
        section('export async function createStatTrackerConfigForApp(', 'export async function updateStatTrackerConfigForApp(').replace(/^export /, '')
    ].join('\n'));
    const bindings = {
        createConfig, hasFullTeamAccess, normalizeStatTrackerConfig, fetch: bridge.fetch,
        loadTeamDetailBaseSnapshot: async () => ({ team: { ownerId: 'owner' } }),
        invalidateTeamDetailBaseSnapshotCache() {}, logger: { warn() {} },
        window: { setTimeout, clearTimeout }, primaryDataTimeoutMs: 5000, isNativeAppRuntime: () => true,
        firebaseAuth: { app: { options: { projectId } } }, getNativeAuthIdToken: async () => bridge.token,
        getPrimaryAppCheckHeaders: headers => headers, shouldDedupNativeRestRequest: () => false
    };
    return new Function(...Object.keys(bindings), code + '\nreturn createStatTrackerConfigForApp;')(...Object.values(bindings));
}
