// Root CI installs both native bridge assets; the app-only runner does not.
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { vi } from 'vitest';

const asset = (path: string) => readFileSync(new URL('../../node_modules/@capacitor/' + path, import.meta.url), 'utf8');
const core = asset('core/dist/index.cjs.js');
const bridges = {
  android: asset('android/capacitor/src/main/assets/native-bridge.js'),
  ios: asset('ios/Capacitor/Capacitor/assets/native-bridge.js')
};
export const app = 'App', auth = 'FirebaseAuthentication';
export const events = ['appStateChange', 'authStateChange', 'idTokenChange'];
export const email = ['Fixture', 'example.invalid'].join('@');
export const user = { uid: 'native', emailVerified: true, email };
export const tokenResult = () => ({
  token: 'synthetic-credential',
  expirationTime: Date.now() + 60_000,
  claims: { sub: user.uid, user_id: user.uid, email_verified: true, email }
});
type Call = { pluginId: string; methodName: string; callbackId: string; options: Record<string, string | boolean> };
export function nativeFixture(platform: keyof typeof bridges = 'android') {
  const logs = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), log: vi.fn(), trace: vi.fn(), warn: vi.fn() };
  const host = createContext({ exports: {}, console: { ...logs }, Document: class {}, HTMLDocument: class {}, XMLHttpRequest: class {}, prompt: () => null, location: { href: 'https://localhost/' } });
  host.window = host;
  runInContext(core, host);
  vi.stubGlobal('window', host);
  const cap = host.Capacitor, calls: Call[] = [], owned = new Map<string, Call>();
  const f = {
    cap, host, calls, owned, logs, register: host.exports.registerPlugin,
    state: { isActive: true } as unknown, currentUser: { user } as unknown, claims: tokenResult() as unknown,
    hold: (_call: Call) => false,
    reply(call: Call, data?: unknown, success = true) {
      const result = { ...call, success, save: call.methodName === 'addListener', data, ...(success ? {} : { error: { message: 'synthetic-error' } }) };
      if (platform === 'android') receive({ data: JSON.stringify(result) });
      else receive(result);
    },
    bridge() {
      if (platform === 'android') host.androidBridge = endpoint;
      else host.webkit = { messageHandlers: { bridge: endpoint } };
      cap.PluginHeaders = [[app, 'getState'], [auth, 'getCurrentUser', 'getIdTokenResult']].map(([name, ...methods]) => ({
        name, methods: [...methods.map(name => ({ name, rtype: 'promise' })), { name: 'addListener' }, { name: 'removeListener' }]
      }));
      runInContext(bridges[platform], host);
      receive = platform === 'android' ? endpoint.onmessage! : cap.fromNative;
    }
  };
  let receive: (input: unknown) => void;
  const endpoint = { onmessage: undefined as undefined | typeof receive, postMessage(raw: string | Call) {
    const call: Call = typeof raw === 'string' ? JSON.parse(raw) : raw;
    calls.push(call);
    if (call.methodName === 'addListener') owned.set(call.callbackId, call);
    if (call.methodName === 'removeListener') owned.delete(String(call.options.callbackId));
    if (f.hold(call)) return;
    const data = call.methodName === 'getState' ? f.state : call.methodName === 'getCurrentUser' ? f.currentUser : f.claims;
    if (call.callbackId !== '-1' && call.methodName !== 'addListener') f.reply(call, data);
  }};
  return Object.assign(f, { endpoint });
}
