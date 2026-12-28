import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { hasActiveLiveLifecycle } from '../../js/live-game-video.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getOverlayLiveClockMs } from '../../js/live-game-overlay-model.js';
import { mapScheduleEventRecord } from '../../apps/app/src/lib/firestore/mappers.ts';
import { getLiveClockViewModel } from '../../apps/app/src/lib/scheduleLogic.ts';
const core = createRequire(import.meta.url)('../../functions/badge-score-core.cjs');
const source = readFileSync(new URL('../../js/live-game.js', import.meta.url), 'utf8');
const extract = (name, next) => source.slice(source.indexOf(`function ${name}(`), source.indexOf(`function ${next}(`));
const now = Date.parse('2026-10-31T12:00:00Z');
const html = readFileSync(new URL('../../live-game.html', import.meta.url), 'utf8');

function createViewer() {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const state = {
        game: { liveStatus: 'live' }, gameClockMs: 0, isReplay: false,
        homeScore: 12, awayScore: 9, period: 'Q2', unsubscribers: []
    };
    const document = JSDOM.fragment(html);
    const els = Object.fromEntries(Object.entries({
        clock: 'clock', clockUnavailable: 'clock-unavailable',
        homeScore: 'home-score', awayScore: 'away-score', period: 'period'
    }).map(([key, id]) => [key, document.getElementById(id)]));
    const api = new Function(
        'state', 'els', 'window', 'getTimestampMs', 'getOverlayLiveClockMs',
        'hasActiveLiveLifecycle', 'startEngagements', 'startLiveEvents', 'setConnectionBanner', `
        let aggregateGeneration = 0;
        let unsubscribeAggregateTotals = null;
        ${extract('syncViewerClock', 'renderPlayByPlay')}
        ${extract('formatClock', 'formatChatMessage')}
        ${extract('startLiveMode', 'startEngagements')}
        ${extract('stopLiveMode', 'showNotLiveOverlay')}
        return { syncViewerClock, renderScoreboard, startLiveMode, stopLiveMode };
    `)(state, els, { setInterval, clearInterval }, t => typeof t === 'number' ? t : t?.toMillis?.(),
        getOverlayLiveClockMs, hasActiveLiveLifecycle, () => {}, () => {}, () => {});
    return { ...api, state, els };
}

function expectClock(els, value) {
    expect(els.clock.textContent).toBe(value);
    expect(els.clock.getAttribute('aria-hidden')).toBe(value === '--:--' ? 'true' : null);
    expect(els.clockUnavailable.textContent).toBe('Clock unavailable');
    expect(els.clockUnavailable.hidden).toBe(value !== '--:--');
}

afterEach(() => vi.useRealTimers());

it('maps the badge epoch and keeps a running React schedule clock advancing after 10 minutes', () => {
    const started = core.apply({ liveClockMs: 1000 }, { revision: 0 }, { action: 'clock', running: true, revision: 0 }, now, 'basketball');
    const mapped = mapScheduleEventRecord({ id: 'game', date: new Date(now), ...started.next });
    expect(mapped.liveClockUpdatedAt).toEqual(new Date(now));
    expect(getLiveClockViewModel(mapped, new Date(now + 5000)).clock).toBe('00:06');
    expect(getLiveClockViewModel(mapped, new Date(now + 900000)).clock).toBe('15:01');
    const paused = core.apply(started.next, started.control, { action: 'clock', running: false, revision: 1 }, now + 900000, 'basketball');
    const stopped = mapScheduleEventRecord({ id: 'game', date: new Date(now), ...paused.next });
    expect(getLiveClockViewModel(stopped, new Date(now + 950000)).clock).toBe('15:01');
});

describe('legacy viewer clock', () => {
    it('ticks between commands, reconciles delayed events, pauses and leaves replay time untouched', () => {
        const api = createViewer();
        const { state, els } = api;
        api.syncViewerClock({ type: 'clock_start', gameClockMs: 1000, createdAt: now, liveClockRunning: true });
        api.startLiveMode();
        vi.advanceTimersByTime(5000);
        expectClock(els, '0:06');
        api.syncViewerClock({ type: 'clock_sync', gameClockMs: 3000, createdAt: now + 2000, liveClockRunning: true });
        api.renderScoreboard();
        expectClock(els, '0:06');
        api.syncViewerClock({ type: 'period_change', gameClockMs: 6000, createdAt: now + 5000, liveClockRunning: false });
        vi.advanceTimersByTime(5000);
        expectClock(els, '0:06');
        api.syncViewerClock({ type: 'clock_start', gameClockMs: 1000, createdAt: now });
        api.renderScoreboard();
        expectClock(els, '0:06');
        state.isReplay = true; state.gameClockMs = 2000;
        vi.advanceTimersByTime(1000);
        expectClock(els, '0:02');
        api.stopLiveMode();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('legacy live clock display limit', () => {
    it.each([
        { type: 'clock_start', gameClockMs: 0, createdAt: now - 67 * 86400000 },
        { type: 'clock_pause', gameClockMs: 21600000, createdAt: now }
    ])('hides the unavailable clock after $type while keeping the score and period', (snapshot) => {
        const viewer = createViewer();
        viewer.syncViewerClock(snapshot);
        viewer.renderScoreboard();
        expectClock(viewer.els, '--:--');
        expect(viewer.els.homeScore.textContent).toBe('12');
        expect(viewer.els.awayScore.textContent).toBe('9');
        expect(viewer.els.period.textContent).toBe('Q2');
    });

    it('crosses the limit on a tick, recovers on a fresh sync, and holds a fresh pause', () => {
        const viewer = createViewer();
        viewer.syncViewerClock({ type: 'clock_start', gameClockMs: 21599750, createdAt: now });
        viewer.renderScoreboard();
        expectClock(viewer.els, '359:59');
        viewer.startLiveMode();
        vi.advanceTimersByTime(250);
        expectClock(viewer.els, '--:--');

        viewer.syncViewerClock({ type: 'clock_sync', gameClockMs: 7000, createdAt: Date.now(), liveClockRunning: true });
        viewer.renderScoreboard();
        expectClock(viewer.els, '0:07');
        vi.advanceTimersByTime(1000);
        expectClock(viewer.els, '0:08');
        viewer.syncViewerClock({ type: 'clock_pause', gameClockMs: 8000, createdAt: Date.now() });
        viewer.syncViewerClock({ type: 'clock_start', gameClockMs: 21599750, createdAt: now });
        vi.advanceTimersByTime(5000);
        expectClock(viewer.els, '0:08');
        viewer.stopLiveMode();
    });

    it.each(['replay', 'Final'])('restores long numeric times in %s', (mode) => {
        const viewer = createViewer();
        viewer.syncViewerClock({ type: 'clock_pause', gameClockMs: 21601000, createdAt: now });
        viewer.renderScoreboard();
        expectClock(viewer.els, '--:--');

        if (mode === 'replay') viewer.state.isReplay = true;
        else viewer.state.game.liveStatus = 'completed';
        viewer.renderScoreboard();
        expectClock(viewer.els, '360:01');
    });
});
