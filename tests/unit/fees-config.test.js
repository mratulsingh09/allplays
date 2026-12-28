import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserFeesConfigStore, decodeFeesConfig } from '../../js/fees-config.js';

const snap = (data, metadata = { fromCache: false, hasPendingWrites: false }) => ({
    metadata, exists: () => data !== undefined, data: () => data
});

it('decodes only exact existence and an own boolean data property', () => {
    const forbidden = vi.fn(() => { throw Error(); });
    expect(decodeFeesConfig({ ...snap(), data: forbidden })).toEqual({ state: 'ready', enabled: false, exists: false });
    expect(forbidden).not.toHaveBeenCalled();
    for (const enabled of [true, false]) {
        expect(decodeFeesConfig(snap({ enabled }))).toEqual({ state: 'ready', enabled, exists: true });
    }
    const malformed = [
        ...[null, [], {}, { enabled: 'true' }, { openToAll: true }, { enabled: true, updatedAt: 1 },
            Object.create({ enabled: true }), Object.defineProperty({}, 'enabled', { get: forbidden }),
            Object.defineProperty({ enabled: true }, 'extra', {}), { enabled: true, [Symbol()]: 1 }].map(data => snap(data)),
        {}, { ...snap(), data: null }, { ...snap(), exists: forbidden },
        { ...snap(), exists: () => 1 }, { ...snap({ enabled: true }), data: forbidden }
    ];
    for (const input of malformed) {
        expect(decodeFeesConfig(input)).toEqual({ state: 'unavailable', enabled: false, exists: null });
    }
    expect(forbidden).toHaveBeenCalledTimes(2);
});

describe('browser fees store', () => {
    function fixture() {
        const win = new EventTarget();
        win.navigator = { onLine: true };
        win.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
        const auth = { currentUser: null };
        const authCallbacks = [], streams = [];
        const firebase = {
            auth, db: {}, doc: vi.fn(),
            onAuthStateChanged: vi.fn((_, next) => {
                authCallbacks.push(next);
                return vi.fn();
            }),
            onSnapshot: vi.fn((_, options, next, fail) => {
                const stop = vi.fn();
                streams.push({ options, next, fail, stop });
                return stop;
            })
        };
        const load = vi.fn(async () => firebase);
        const store = createBrowserFeesConfigStore(win, load);
        const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
        async function confirmAuth() {
            await flush();
            authCallbacks.at(-1)(auth.currentUser);
            return streams.at(-1);
        }
        return { win, auth, authCallbacks, firebase, load, store, flush, confirmAuth };
    }

    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
    afterEach(() => vi.useRealTimers());

    it('shares revisions and one metadata-aware stream, stays ready when quiet and heals on that stream', async () => {
        const f = fixture(), a = vi.fn(), b = vi.fn();
        const initial = f.store.getSnapshot();
        expect(initial).toEqual({ state: 'checking', enabled: false, revision: 0, exists: null });
        expect(Object.isFrozen(initial)).toBe(true);
        expect(f.load).not.toHaveBeenCalled();
        const stopA = f.store.subscribe(a), stopB = f.store.subscribe(b);
        const stream = await f.confirmAuth();
        expect(f.firebase.doc).toHaveBeenCalledExactlyOnceWith(f.firebase.db, 'platformConfig', 'fees');
        expect(stream.options).toEqual({ includeMetadataChanges: true });
        for (const enabled of [undefined, false, true, false, true]) {
            stream.next(snap(enabled === undefined ? undefined : { enabled }));
            expect(f.store.getSnapshot()).toMatchObject({ state: 'ready', enabled: enabled === true, exists: enabled !== undefined });
        }
        const ready = f.store.getSnapshot();
        stream.next(snap({ enabled: true }));
        vi.advanceTimersByTime(10000);
        expect(f.store.getSnapshot()).toBe(ready);
        for (const metadata of [{}, { fromCache: true, hasPendingWrites: false }, { fromCache: false, hasPendingWrites: true }]) {
            stream.next(snap(undefined, metadata));
            expect(f.store.getSnapshot()).toMatchObject({ state: 'checking', enabled: false, exists: null });
        }
        stream.next(snap({ enabled: true, extra: 1 }));
        vi.advanceTimersByTime(10000);
        expect(f.store.getSnapshot().state).toBe('unavailable');
        stream.next(snap({ enabled: true }));
        expect(f.store.getSnapshot().enabled).toBe(true);
        expect(a.mock.calls.length).toBe(b.mock.calls.length);
        stopA(); stopB();
        expect(stream.stop).toHaveBeenCalledTimes(1);
        expect(f.store.getSnapshot()).toMatchObject({ state: 'checking', enabled: false });
        expect(vi.getTimerCount()).toBe(0);
    });

    it('bounds lost freshness and retries once; a retired stream cannot publish or fail the replacement', async () => {
        const f = fixture(), stop = f.store.subscribe(vi.fn());
        const old = await f.confirmAuth();
        old.next(snap({ enabled: true }));
        old.next(snap(undefined, {}));
        vi.advanceTimersByTime(4999);
        old.next(snap(undefined, {}));
        vi.advanceTimersByTime(1);
        expect(f.store.getSnapshot().state).toBe('unavailable');
        expect(old.stop).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(5000);
        const fresh = await f.confirmAuth();
        for (const enabled of [false, true]) {
            old.next(snap({ enabled: true })); old.fail();
            fresh.next(snap({ enabled }));
            const snapshot = f.store.getSnapshot();
            old.next(snap({ enabled: !enabled })); old.fail();
            expect(f.store.getSnapshot()).toBe(snapshot);
            expect(snapshot.enabled).toBe(enabled);
        }
        stop();
    });

    it.each(['import', 'auth', 'attachment'])('rejects %s completion after the deadline, even before the timer runs', async phase => {
        const f = fixture();
        let release;
        if (phase === 'import') f.load.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
        const stop = f.store.subscribe(vi.fn());
        await f.flush();
        const clock = vi.spyOn(performance, 'now').mockReturnValue(5001);
        const lateStop = vi.fn();
        if (phase === 'attachment') {
            clock.mockReturnValue(4999);
            f.firebase.onSnapshot.mockImplementationOnce((_, __, next) => {
                clock.mockReturnValue(5001);
                next(snap({ enabled: true }));
                return lateStop;
            });
        }
        if (release) release(f.firebase);
        else f.authCallbacks[0](null);
        await f.flush();
        expect(f.store.getSnapshot()).toMatchObject({ state: 'unavailable', enabled: false });
        expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(phase === 'attachment' ? 1 : 0);
        expect(lateStop).toHaveBeenCalledTimes(phase === 'attachment' ? 1 : 0);
        clock.mockRestore();
        stop();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('cleans up partial setup and cancels the terminal retry on suspension', async () => {
        const f = fixture();
        f.firebase.onSnapshot.mockImplementationOnce(() => { throw Error('synthetic attach failure'); });
        const stop = f.store.subscribe(vi.fn());
        await f.confirmAuth();
        expect(f.store.getSnapshot().state).toBe('unavailable');
        expect(f.firebase.onAuthStateChanged.mock.results[0].value).toHaveBeenCalledTimes(1);
        f.win.dispatchEvent(new Event('pagehide'));
        vi.advanceTimersByTime(10000);
        expect(f.load).toHaveBeenCalledTimes(1);
        stop();
    });

    it('checks the live UID, all visibility conditions and persisted restoration', async () => {
        const f = fixture(), stop = f.store.subscribe(vi.fn());
        const old = await f.confirmAuth();
        old.next(snap({ enabled: true }));
        f.authCallbacks[0](null);
        f.win.dispatchEvent(new Event('pageshow'));
        expect(f.load).toHaveBeenCalledTimes(1);
        f.auth.currentUser = { uid: 'synthetic' };
        old.next(snap({ enabled: true }));
        expect(f.store.getSnapshot().enabled).toBe(false);
        const fresh = await f.confirmAuth();
        fresh.next(snap({ enabled: true }));
        f.win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        expect(f.store.getSnapshot().enabled).toBe(false);
        f.win.dispatchEvent(new Event('pagehide'));
        f.win.navigator.onLine = false;
        f.win.dispatchEvent(new Event('offline'));
        f.win.document.visibilityState = 'hidden';
        f.win.dispatchEvent(new Event('pageshow'));
        f.win.navigator.onLine = true;
        f.win.dispatchEvent(new Event('online'));
        f.store.retry();
        expect(f.load).toHaveBeenCalledTimes(3);
        f.win.document.visibilityState = 'visible';
        f.win.document.dispatchEvent(new Event('visibilitychange'));
        expect(f.load).toHaveBeenCalledTimes(4);
        stop();
        await f.flush();
        expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(2);
    });
});
