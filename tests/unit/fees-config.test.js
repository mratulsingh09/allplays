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
    function fixture(beforeLifecycle) {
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
        beforeLifecycle?.(win);
        const store = createBrowserFeesConfigStore(win, load);
        const task = () => vi.advanceTimersByTimeAsync(1);
        const flush = async () => { await task(); await task(); };
        async function confirmAuth() {
            await flush();
            authCallbacks.at(-1)(auth.currentUser);
            await task();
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
            await f.flush();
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
        await f.flush();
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
            await f.flush();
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

    it.each(['before the initial callback', 'after the initial callback'])(
        'fails closed and retries once when Auth registration throws %s', async phase => {
            const f = fixture(), seen = [];
            let staleNext, staleError;
            f.firebase.onAuthStateChanged.mockImplementationOnce((_, next, error) => {
                staleNext = next;
                staleError = error;
                if (phase === 'after the initial callback') next(null);
                throw Error('synthetic Auth registration failure');
            });
            const stop = f.store.subscribe(() => seen.push(f.store.getSnapshot()));
            await expect(f.flush()).resolves.toBeUndefined();
            const failed = f.store.getSnapshot();
            expect(failed).toMatchObject({ state: 'unavailable', enabled: false, exists: null });
            expect(f.firebase.doc).not.toHaveBeenCalled();
            expect(f.firebase.onSnapshot).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(1);

            staleNext(null);
            staleError();
            await vi.advanceTimersByTimeAsync(4998);
            expect(f.store.getSnapshot()).toBe(failed);
            expect(f.load).toHaveBeenCalledTimes(1);
            expect(f.firebase.onSnapshot).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1);
            const fresh = await f.confirmAuth();
            expect(f.load).toHaveBeenCalledTimes(2);
            expect(f.firebase.onAuthStateChanged).toHaveBeenCalledTimes(2);
            expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(1);
            for (const enabled of [false, true]) {
                fresh.next(snap({ enabled }));
                await f.flush();
                const replacement = f.store.getSnapshot();
                staleNext(null);
                staleError();
                await f.flush();
                expect(f.store.getSnapshot()).toBe(replacement);
                expect(replacement).toMatchObject({ state: 'ready', enabled });
            }
            expect(seen.map(value => value.enabled)).toEqual([false, false, true]);
            stop();
            expect(fresh.stop).toHaveBeenCalledTimes(1);
            expect(f.firebase.onAuthStateChanged.mock.results[1].value).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);
        }
    );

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

    const races = ['snapshot', 'auth', 'import', 'retry', 'retry timer'];
    it.each(races.flatMap(phase => ['offline', 'hidden'].map(condition => [phase, condition])))(
        'suspends %s when already %s before the lifecycle event arrives', async (phase, condition) => {
            const f = fixture(), received = [];
            let finishImport;
            if (phase === 'import') {
                f.load.mockReturnValueOnce(new Promise(resolve => { finishImport = resolve; }));
            }
            const stop = f.store.subscribe(() => received.push(f.store.getSnapshot()));
            await f.flush();
            const attached = ['snapshot', 'retry', 'retry timer'].includes(phase);
            const old = attached ? await f.confirmAuth() : undefined;
            if (phase === 'retry') {
                old.next(snap({ enabled: true }));
                await f.flush();
            }
            if (phase === 'retry timer') old.fail();
            received.length = 0;

            // Change the live property without dispatching its event yet.
            const offline = condition === 'offline';
            const target = offline ? f.win : f.win.document;
            const event = offline ? 'offline' : 'visibilitychange';
            if (offline) f.win.navigator.onLine = false;
            else f.win.document.visibilityState = 'hidden';

            if (phase === 'snapshot') old.next(snap({ enabled: true }));
            if (phase === 'auth') f.authCallbacks[0](null);
            if (phase === 'import') finishImport(f.firebase);
            if (phase === 'retry') f.store.retry();
            if (phase === 'retry timer') vi.advanceTimersByTime(5000);
            await f.flush();
            expect(received.every(snapshot => !snapshot.enabled)).toBe(true);
            expect(f.store.getSnapshot()).toMatchObject({ state: 'checking', enabled: false });
            expect(f.load).toHaveBeenCalledTimes(1);
            expect(f.firebase.onAuthStateChanged).toHaveBeenCalledTimes(phase === 'import' ? 0 : 1);
            expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(attached ? 1 : 0);
            if (old) expect(old.stop).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);

            const suspended = f.store.getSnapshot();
            target.dispatchEvent(new Event(event));
            f.store.retry();
            expect(f.store.getSnapshot()).toBe(suspended);
            expect(f.load).toHaveBeenCalledTimes(1);

            if (offline) f.win.navigator.onLine = true;
            else f.win.document.visibilityState = 'visible';
            target.dispatchEvent(new Event(offline ? 'online' : event));
            const fresh = await f.confirmAuth();
            expect(f.load).toHaveBeenCalledTimes(2);
            expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(attached ? 2 : 1);
            old?.next(snap({ enabled: true }));
            old?.fail();
            expect(f.store.getSnapshot()).toMatchObject({ state: 'checking', enabled: false });
            fresh.next(snap({ enabled: true }));
            await f.flush();
            expect(f.store.getSnapshot().enabled).toBe(true);
            stop();
            expect(fresh.stop).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);
        }
    );

    it.each(['reset notification', 'later pagehide handler', 'after pageshow'])(
        'keeps pagehide suspended through a remount from %s even while visible', async remount => {
            const f = fixture(), seen = [];
            const observe = () => seen.push(f.store.getSnapshot().enabled);
            let replacement;
            // Some Window targets invoke an earlier ordinary handler before
            // the capture handler. Model their current event during that call.
            f.win.addEventListener('pagehide', event => {
                f.win.event = event;
                try { f.store.retry(); } finally { delete f.win.event; }
            }, { once: true });
            const stop = f.store.subscribe(() => {
                if (f.store.getSnapshot().enabled) return;
                stop();
                if (remount === 'reset notification') replacement = f.store.subscribe(observe);
            });
            const old = await f.confirmAuth();
            old.next(snap({ enabled: true }));
            await f.flush();

            f.win.addEventListener('pagehide', () => {
                if (remount === 'later pagehide handler') replacement = f.store.subscribe(observe);
                f.store.retry();
            }, { once: true });
            f.win.dispatchEvent(new Event('pagehide'));
            await f.flush();
            old.next(snap({ enabled: true }));
            old.fail();

            expect(f.win.document.visibilityState).toBe('visible');
            expect(f.load).toHaveBeenCalledTimes(1);
            expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(1);
            expect(old.stop).toHaveBeenCalledTimes(1);
            expect(f.store.getSnapshot().enabled).toBe(false);
            expect(seen).not.toContain(true);
            expect(vi.getTimerCount()).toBe(0);

            f.win.dispatchEvent(new Event('pageshow'));
            if (remount === 'after pageshow') {
                expect(f.load).toHaveBeenCalledTimes(1);
                replacement = f.store.subscribe(observe);
            }
            const fresh = await f.confirmAuth();
            expect(f.load).toHaveBeenCalledTimes(2);
            expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(2);
            expect(f.store.getSnapshot().enabled).toBe(false);
            fresh.next(snap({ enabled: true }));
            await f.flush();
            expect(seen).toContain(true);
            replacement();
            expect(fresh.stop).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);
        }
    );

    it.each(['snapshot', 'retry', 'remount', 'auth', 'import'])(
        'blocks %s forwarded through a nested event in an earlier pagehide handler', async action => {
            const f = fixture(win => win.addEventListener('pagehide', () => {
                const nested = new Event('app-signal');
                win.event = nested; // Window exposes the inner event, not pagehide.
                try { win.dispatchEvent(nested); } finally { delete win.event; }
            }, { once: true }));
            const seen = [];
            const observe = () => seen.push(f.store.getSnapshot().enabled);
            const attached = ['snapshot', 'retry', 'remount'].includes(action);
            let stop, old, finishImport;
            if (action === 'import') f.load.mockReturnValueOnce(new Promise(resolve => { finishImport = resolve; }));
            f.win.addEventListener('app-signal', () => {
                if (action === 'snapshot') old.next(snap({ enabled: true }));
                if (action === 'retry') f.store.retry();
                if (action === 'remount') {
                    stop();
                    stop = f.store.subscribe(observe);
                }
                if (action === 'auth') f.authCallbacks[0](null);
                if (action === 'import') finishImport(f.firebase);
            });
            stop = f.store.subscribe(observe);
            if (attached) old = await f.confirmAuth();
            else await f.flush();

            f.win.dispatchEvent(new Event('pagehide'));
            await f.flush();
            expect(f.win.document.visibilityState).toBe('visible');
            expect(seen).not.toContain(true);
            expect(f.load).toHaveBeenCalledTimes(1);
            expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(attached ? 1 : 0);
            expect(f.store.getSnapshot().enabled).toBe(false);
            expect(vi.getTimerCount()).toBe(0);

            f.win.dispatchEvent(new Event('pageshow'));
            const fresh = await f.confirmAuth();
            old?.next(snap({ enabled: true }));
            old?.fail();
            expect(f.store.getSnapshot().enabled).toBe(false);
            fresh.next(snap({ enabled: true }));
            await f.flush();
            expect(f.store.getSnapshot().enabled).toBe(true);
            expect(f.load).toHaveBeenCalledTimes(2);
            expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(attached ? 2 : 1);
            stop();
            expect(vi.getTimerCount()).toBe(0);
        }
    );

    it.each(['false', 'cache', 'error', 'account switch'])(
        'retires queued enabled evidence when superseded by %s', async invalidation => {
            const f = fixture(), seen = [];
            const stop = f.store.subscribe(() => seen.push(f.store.getSnapshot().enabled));
            const old = await f.confirmAuth();
            old.next(snap({ enabled: true }));
            if (invalidation === 'false') old.next(snap({ enabled: false }));
            if (invalidation === 'cache') old.next(snap({ enabled: true }, { fromCache: true }));
            if (invalidation === 'error') old.fail();
            if (invalidation === 'account switch') f.auth.currentUser = { uid: 'next' };
            await f.flush();
            expect(seen).not.toContain(true);
            expect(f.store.getSnapshot().enabled).toBe(false);
            stop();
            expect(vi.getTimerCount()).toBe(0);
        }
    );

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
        await f.flush();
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
        expect(f.load).toHaveBeenCalledTimes(3);
        // Start the import, then stop before its queued auth registration.
        vi.advanceTimersByTime(1);
        expect(f.load).toHaveBeenCalledTimes(4);
        stop();
        await f.flush();
        expect(f.firebase.onSnapshot).toHaveBeenCalledTimes(2);
    });
});
